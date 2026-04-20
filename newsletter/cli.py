"""newsletter command-line interface.

Usage examples:

    newsletter send 2026-05-01.md --to main
    newsletter send post.html --csv subscribers.csv
    newsletter audiences list
    newsletter audiences contacts main
    newsletter logs tail
    newsletter logs by-ip
    newsletter preview 2026-05-01.md > preview.html

Run `newsletter --help` for the full list of commands.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path

from . import audiences as aud_mod
from . import config as cfg_mod
from . import logs as logs_mod
from . import render as render_mod
from . import send as send_mod


def _print_table(rows: list[dict], columns: list[str]) -> None:
    if not rows:
        print("(no rows)")
        return
    widths = {c: max(len(c), *(len(str(r.get(c, "") or "")) for r in rows)) for c in columns}
    header = " | ".join(c.ljust(widths[c]) for c in columns)
    sep = "-+-".join("-" * widths[c] for c in columns)
    print(header)
    print(sep)
    for r in rows:
        print(" | ".join(str(r.get(c, "") or "").ljust(widths[c]) for c in columns))


# ---------------------------------------------------------------------------
# Command implementations
# ---------------------------------------------------------------------------


def cmd_send(args: argparse.Namespace) -> int:
    cfg = cfg_mod.load(args.config)
    cfg_mod.require(cfg, "api_key", "from_addr", "site_name")

    src = Path(args.file)
    if not src.exists():
        print(f"newsletter: file not found: {src}", file=sys.stderr)
        return 2

    rendered = render_mod.render_file(
        src,
        site_name=cfg.site_name,
        canonical_url=args.canonical_url or None,
        subject_override=args.subject or None,
        lang=args.lang or "en",
    )

    if args.dry_run:
        print(f"Subject: {rendered.subject}")
        print(f"From:    {args.from_addr or cfg.from_addr}")
        print(f"Length:  {len(rendered.html)} bytes HTML, {len(rendered.text)} bytes text")
        print("\n--- HTML ---")
        print(rendered.html)
        return 0

    if args.csv:
        csv_path = Path(args.csv)
        if not csv_path.exists():
            print(f"newsletter: csv not found: {csv_path}", file=sys.stderr)
            return 2
        print(f"Sending '{rendered.subject}' to CSV {csv_path} ...")
        result = send_mod.send_to_csv(
            api_key=cfg.api_key,
            from_addr=args.from_addr or cfg.from_addr,
            subject=rendered.subject,
            html=rendered.html,
            text=rendered.text,
            csv_path=csv_path,
            column=args.csv_column,
            reply_to=cfg.reply_to,
        )
        print(f"sent: {result['sent']}")
        if result["failed"]:
            print(f"failed: {len(result['failed'])}")
            for email, status, body in result["failed"][:10]:
                print(f"  {email}: {status} {body}")
            if len(result["failed"]) > 10:
                print(f"  ... and {len(result['failed']) - 10} more")
        return 0 if not result["failed"] else 1

    if not args.to:
        print("newsletter: --to <audience-name-or-id> OR --csv <path> is required",
              file=sys.stderr)
        return 2

    audience_id = cfg_mod.resolve_audience(cfg, args.to)
    print(f"Sending '{rendered.subject}' to audience {args.to} ({audience_id}) ...")
    try:
        result = send_mod.send_as_broadcast(
            api_key=cfg.api_key,
            audience_id=audience_id,
            from_addr=args.from_addr or cfg.from_addr,
            subject=rendered.subject,
            html=rendered.html,
            text=rendered.text,
            reply_to=cfg.reply_to,
            name=args.name,
            scheduled_at=args.schedule,
        )
    except Exception as e:
        print(f"send failed: {e}", file=sys.stderr)
        return 1
    print(json.dumps(result, indent=2))
    return 0


def cmd_audiences_list(args: argparse.Namespace) -> int:
    cfg = cfg_mod.load(args.config)
    cfg_mod.require(cfg, "api_key")
    items = aud_mod.list_audiences(cfg.api_key)
    if args.json:
        print(json.dumps(items, indent=2))
        return 0
    _print_table(items, columns=["id", "name", "created_at"])
    # Also show any nicknames from the config.
    if cfg.audiences:
        print("\nNicknames (from newsletter.toml):")
        for k, v in cfg.audiences.items():
            print(f"  {k:>16}  ->  {v}")
    return 0


def cmd_audiences_contacts(args: argparse.Namespace) -> int:
    cfg = cfg_mod.load(args.config)
    cfg_mod.require(cfg, "api_key")
    audience_id = cfg_mod.resolve_audience(cfg, args.audience)
    items = aud_mod.list_contacts(cfg.api_key, audience_id)
    if args.json:
        print(json.dumps(items, indent=2))
        return 0
    # The shape: [{id, email, created_at, unsubscribed, ...}, ...]
    # Normalize "status" for display.
    rows = [
        {
            "email": it.get("email", ""),
            "status": "unsubscribed" if it.get("unsubscribed") else "subscribed",
            "created_at": it.get("created_at", ""),
        }
        for it in items
    ]
    _print_table(rows, columns=["email", "status", "created_at"])
    print(f"\nTotal: {len(rows)}")
    return 0


def cmd_logs_tail(args: argparse.Namespace) -> int:
    cfg = cfg_mod.load(args.config)
    rows = logs_mod.tail(cfg.d1_database_name, n=args.n, cwd=args.cwd)
    if args.json:
        print(json.dumps(rows, indent=2))
        return 0
    _print_table(rows, columns=["ts", "event", "outcome", "email", "list", "ip", "country"])
    return 0


def cmd_logs_since(args: argparse.Namespace) -> int:
    cfg = cfg_mod.load(args.config)
    rows = logs_mod.since(cfg.d1_database_name, interval=args.interval, cwd=args.cwd)
    if args.json:
        print(json.dumps(rows, indent=2))
        return 0
    _print_table(rows, columns=["ts", "event", "outcome", "email", "list", "ip", "country"])
    print(f"\nTotal: {len(rows)}")
    return 0


def cmd_logs_by_ip(args: argparse.Namespace) -> int:
    cfg = cfg_mod.load(args.config)
    rows = logs_mod.by_ip(cfg.d1_database_name, interval=args.interval, cwd=args.cwd)
    if args.json:
        print(json.dumps(rows, indent=2))
        return 0
    _print_table(rows, columns=["ip", "country", "n"])
    return 0


def cmd_logs_by_email(args: argparse.Namespace) -> int:
    cfg = cfg_mod.load(args.config)
    rows = logs_mod.by_email(cfg.d1_database_name, email=args.email, cwd=args.cwd)
    if args.json:
        print(json.dumps(rows, indent=2))
        return 0
    _print_table(rows, columns=["ts", "event", "outcome", "ip", "country", "token_prefix"])
    return 0


def cmd_preview(args: argparse.Namespace) -> int:
    cfg = cfg_mod.load(args.config) if Path(args.config or "newsletter.toml").exists() else None
    site_name = (cfg.site_name if cfg else "") or args.site_name or "My Newsletter"
    src = Path(args.file)
    if not src.exists():
        print(f"newsletter: file not found: {src}", file=sys.stderr)
        return 2
    rendered = render_mod.render_file(
        src,
        site_name=site_name,
        canonical_url=args.canonical_url or None,
        subject_override=args.subject or None,
        lang=args.lang or "en",
    )
    if args.out:
        Path(args.out).write_text(rendered.html, encoding="utf-8")
        print(f"Wrote {args.out}")
    else:
        print(rendered.html)
    return 0


# ---------------------------------------------------------------------------
# Argparse setup
# ---------------------------------------------------------------------------


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="newsletter", description=__doc__)
    p.add_argument("--config", help="Path to newsletter.toml (default: ./newsletter.toml or $NEWSLETTER_CONFIG)")
    sub = p.add_subparsers(dest="cmd", required=True)

    # send
    s = sub.add_parser("send", help="Render a file and send as email")
    s.add_argument("file", help="Source file: .md, .html, or .txt")
    s.add_argument("--to", help="Audience nickname (from [audiences]) or UUID")
    s.add_argument("--csv", help="Send individually to emails in this CSV (bypasses audiences)")
    s.add_argument("--csv-column", help="Name of the email column in the CSV (default: 'email' or first column)")
    s.add_argument("--subject", help="Override subject line (default: first # heading)")
    s.add_argument("--from", dest="from_addr", help="Override From address")
    s.add_argument("--canonical-url", help="Optional 'view online' URL")
    s.add_argument("--lang", help="Language code (en, fa, ...) — sets dir and shell attrs")
    s.add_argument("--name", help="Internal broadcast label, visible in Resend dashboard")
    s.add_argument("--schedule", help="ISO 8601 time to schedule (e.g. 2026-05-01T09:00:00Z)")
    s.add_argument("--dry-run", action="store_true", help="Render only, do not send")
    s.set_defaults(func=cmd_send)

    # audiences
    a = sub.add_parser("audiences", help="Manage Resend audiences")
    asub = a.add_subparsers(dest="sub", required=True)

    al = asub.add_parser("list", help="List audiences")
    al.add_argument("--json", action="store_true")
    al.set_defaults(func=cmd_audiences_list)

    ac = asub.add_parser("contacts", help="List contacts of an audience")
    ac.add_argument("audience", help="Audience nickname or UUID")
    ac.add_argument("--json", action="store_true")
    ac.set_defaults(func=cmd_audiences_contacts)

    # logs
    lg = sub.add_parser("logs", help="Query the subscribe-proxy audit log (D1)")
    lsub = lg.add_subparsers(dest="sub", required=True)

    lt = lsub.add_parser("tail", help="Most recent N rows")
    lt.add_argument("-n", type=int, default=20)
    lt.add_argument("--json", action="store_true")
    lt.add_argument("--cwd", default="subscribe-proxy", help="Dir containing wrangler.toml")
    lt.set_defaults(func=cmd_logs_tail)

    ls = lsub.add_parser("since", help="Rows since an SQLite interval, e.g. '-24 hours'")
    ls.add_argument("interval", default="-24 hours", nargs="?")
    ls.add_argument("--json", action="store_true")
    ls.add_argument("--cwd", default="subscribe-proxy")
    ls.set_defaults(func=cmd_logs_since)

    lbi = lsub.add_parser("by-ip", help="Aggregate attempts by IP")
    lbi.add_argument("--interval", default="-24 hours")
    lbi.add_argument("--json", action="store_true")
    lbi.add_argument("--cwd", default="subscribe-proxy")
    lbi.set_defaults(func=cmd_logs_by_ip)

    lbe = lsub.add_parser("by-email", help="All events for a given email")
    lbe.add_argument("email")
    lbe.add_argument("--json", action="store_true")
    lbe.add_argument("--cwd", default="subscribe-proxy")
    lbe.set_defaults(func=cmd_logs_by_email)

    # preview
    pv = sub.add_parser("preview", help="Render a file to HTML without sending")
    pv.add_argument("file")
    pv.add_argument("--subject")
    pv.add_argument("--canonical-url")
    pv.add_argument("--lang")
    pv.add_argument("--site-name", help="Override site name when no newsletter.toml")
    pv.add_argument("--out", help="Write HTML to a file instead of stdout")
    pv.set_defaults(func=cmd_preview)

    return p


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    return args.func(args)


if __name__ == "__main__":
    raise SystemExit(main())
