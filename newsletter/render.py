"""Render a newsletter source file (.md, .html, or .txt) into email-safe
HTML and a plain-text alternative.

The rendered HTML is wrapped in a minimal styled shell with a site-name
header and an unsubscribe footer. Most email clients strip <details>, so
any Markdown-embedded <details>/<summary> pairs are flattened into plain
paragraphs before conversion.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from pathlib import Path

import markdown as md_lib


EMAIL_CSS = """
body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif;
       line-height: 1.55; color: #1a1a1a; max-width: 640px; margin: 0 auto; padding: 16px; }
h1 { font-size: 22px; margin: 24px 0 8px; }
h2 { font-size: 17px; margin: 28px 0 8px; padding-bottom: 4px; border-bottom: 1px solid #ddd; }
h3 { font-size: 15px; margin: 20px 0 6px; }
p { margin: 10px 0; }
ul, ol { margin: 10px 0 10px 24px; }
li { margin: 4px 0; }
a { color: #0b5394; text-decoration: underline; }
blockquote { border-left: 3px solid #ccc; margin: 12px 0; padding: 4px 12px; color: #444; }
pre { background: #f5f5f5; padding: 12px; border-radius: 6px; overflow-x: auto; }
code { background: #f5f5f5; padding: 2px 4px; border-radius: 3px; font-size: 14px; }
img { max-width: 100%; height: auto; }
.email-header { color: #666; font-size: 13px; margin-bottom: 16px; }
.email-footer { margin-top: 32px; padding-top: 16px; border-top: 1px solid #ddd;
                font-size: 12px; color: #666; }
.email-footer a { color: #666; }
"""


@dataclass
class Rendered:
    subject: str
    html: str
    text: str


# ---------------------------------------------------------------------------
# File detection and conversion
# ---------------------------------------------------------------------------


def _flatten_details(markdown_body: str) -> str:
    pattern = re.compile(
        r'<details[^>]*>\s*<summary[^>]*>(.*?)</summary>\s*(.*?)\s*</details>',
        re.DOTALL,
    )

    def replace(match: re.Match[str]) -> str:
        summary = match.group(1).strip()
        body = match.group(2).strip()
        return f"\n\n{summary}\n\n{body}\n\n"

    return pattern.sub(replace, markdown_body)


def _md_to_html(markdown_text: str) -> str:
    flattened = _flatten_details(markdown_text)
    return md_lib.markdown(flattened, extensions=["extra"])


def _txt_to_html(plain_text: str) -> str:
    """Text to HTML: preserve paragraph breaks, linkify trivially, escape."""
    import html as html_mod

    escaped = html_mod.escape(plain_text)
    paragraphs = re.split(r"\n{2,}", escaped.strip())
    out = []
    for p in paragraphs:
        # Preserve single newlines as <br>
        p = p.replace("\n", "<br>\n")
        # Naive URL autolink
        p = re.sub(
            r"(https?://[^\s<]+)",
            r'<a href="\1">\1</a>',
            p,
        )
        out.append(f"<p>{p}</p>")
    return "\n".join(out)


def _subject_from_markdown(markdown_text: str, fallback: str) -> str:
    for line in markdown_text.splitlines():
        s = line.strip()
        if s.startswith("# "):
            return s[2:].strip()
        if s.startswith("#"):
            # Skip other headings like `## ...`
            continue
    return fallback


def _subject_from_html(html_text: str, fallback: str) -> str:
    m = re.search(r"<h1[^>]*>(.*?)</h1>", html_text, re.IGNORECASE | re.DOTALL)
    if m:
        return re.sub(r"<[^>]+>", "", m.group(1)).strip() or fallback
    m = re.search(r"<title[^>]*>(.*?)</title>", html_text, re.IGNORECASE | re.DOTALL)
    if m:
        return re.sub(r"<[^>]+>", "", m.group(1)).strip() or fallback
    return fallback


def _subject_from_text(plain_text: str, fallback: str) -> str:
    for line in plain_text.splitlines():
        s = line.strip()
        if s:
            return s[:120]
    return fallback


def _text_fallback_from_markdown(markdown_text: str) -> str:
    text = _flatten_details(markdown_text)
    text = re.sub(r"<[^>]+>", "", text)
    text = re.sub(r"\*\*(.*?)\*\*", r"\1", text)
    text = re.sub(r"\*(.*?)\*", r"\1", text)
    text = re.sub(r"\[(.*?)\]\((.*?)\)", r"\1 (\2)", text)
    text = re.sub(r"\n{3,}", "\n\n", text)
    return text.strip() + "\n"


def _text_fallback_from_html(html_text: str) -> str:
    text = re.sub(r"<[^>]+>", "", html_text)
    text = re.sub(r"\n{3,}", "\n\n", text)
    return text.strip() + "\n"


# ---------------------------------------------------------------------------
# Public API
# ---------------------------------------------------------------------------


def render_file(
    path: Path,
    *,
    site_name: str,
    canonical_url: str | None = None,
    subject_override: str | None = None,
    lang: str = "en",
) -> Rendered:
    """Render a source file to a Rendered(subject, html, text). Extension
    determines the parsing mode:
      .md, .markdown  -> markdown to html
      .html, .htm     -> html used as-is
      .txt, anything else -> plain text
    """
    raw = path.read_text(encoding="utf-8")
    ext = path.suffix.lower()

    if ext in (".md", ".markdown"):
        body_html = _md_to_html(raw)
        subject = subject_override or _subject_from_markdown(raw, fallback=path.stem)
        text = _text_fallback_from_markdown(raw)
    elif ext in (".html", ".htm"):
        body_html = raw
        subject = subject_override or _subject_from_html(raw, fallback=path.stem)
        text = _text_fallback_from_html(raw)
    else:
        body_html = _txt_to_html(raw)
        subject = subject_override or _subject_from_text(raw, fallback=path.stem)
        text = raw.rstrip() + "\n"

    wrapped = wrap_email(
        body_html=body_html,
        subject=subject,
        site_name=site_name,
        canonical_url=canonical_url,
        lang=lang,
    )
    return Rendered(subject=subject, html=wrapped, text=text)


def wrap_email(
    *,
    body_html: str,
    subject: str,
    site_name: str,
    canonical_url: str | None,
    lang: str = "en",
) -> str:
    direction = "rtl" if lang == "fa" else "ltr"
    header = (
        f'<div class="email-header"><strong>{site_name}</strong></div>'
        if site_name else ""
    )
    view_online = (
        f'<p><a href="{canonical_url}">View this email online</a> &middot; '
        if canonical_url else "<p>"
    )
    footer = (
        f'<div class="email-footer">{view_online}'
        f'<a href="{{{{{{RESEND_UNSUBSCRIBE_URL}}}}}}">Unsubscribe</a></p></div>'
    )
    return (
        f'<!doctype html><html lang="{lang}" dir="{direction}"><head>'
        f'<meta charset="utf-8">'
        f'<meta name="viewport" content="width=device-width,initial-scale=1">'
        f'<title>{subject}</title>'
        f'<style>{EMAIL_CSS}</style>'
        f'</head><body>{header}'
        f'<article>{body_html}</article>'
        f'{footer}'
        f'</body></html>'
    )
