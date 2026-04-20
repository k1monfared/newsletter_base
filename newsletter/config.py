"""Config loader for the newsletter CLI. Reads newsletter.toml from the
current directory (or NEWSLETTER_CONFIG env var) and merges in secrets
from the environment.

The config file holds non-secret project details: from-address, audience
IDs, Worker URL, site name. Secrets (Resend API key) always come from
environment variables, never from the file, so the file is safe to commit.
"""

from __future__ import annotations

import os
import sys
from dataclasses import dataclass, field
from pathlib import Path

try:
    import tomllib  # Python 3.11+
except ImportError:  # pragma: no cover
    import tomli as tomllib  # type: ignore[no-redef]


DEFAULT_CONFIG_PATH = "newsletter.toml"


@dataclass
class Config:
    # [resend]
    api_key: str = ""
    from_addr: str = ""
    reply_to: str | None = None

    # [audiences] — nickname -> UUID
    audiences: dict[str, str] = field(default_factory=dict)

    # [site]
    site_name: str = ""
    site_base_url: str = ""

    # [worker]
    worker_url: str = ""

    # [d1]
    d1_database_name: str = "subscribe-audit"

    # Raw dict for anything extension code wants to read.
    raw: dict = field(default_factory=dict)


def load(path: str | None = None) -> Config:
    config_path = path or os.environ.get("NEWSLETTER_CONFIG", DEFAULT_CONFIG_PATH)
    p = Path(config_path)
    if not p.exists():
        raise FileNotFoundError(
            f"newsletter config not found at {p.resolve()}. "
            f"Copy newsletter.example.toml to newsletter.toml and fill in."
        )
    with p.open("rb") as f:
        raw = tomllib.load(f)

    resend_cfg = raw.get("resend", {})
    audiences = raw.get("audiences", {})
    site = raw.get("site", {})
    worker = raw.get("worker", {})
    d1 = raw.get("d1", {})

    api_key = os.environ.get("RESEND_API_KEY", "").strip()

    cfg = Config(
        api_key=api_key,
        from_addr=resend_cfg.get("from_addr", ""),
        reply_to=resend_cfg.get("reply_to") or None,
        audiences={str(k): str(v) for k, v in audiences.items()},
        site_name=site.get("name", ""),
        site_base_url=site.get("base_url", ""),
        worker_url=worker.get("url", ""),
        d1_database_name=d1.get("database_name", "subscribe-audit"),
        raw=raw,
    )
    return cfg


def resolve_audience(cfg: Config, name_or_id: str) -> str:
    """Resolve a nickname from [audiences] to a UUID, or pass through if
    already a UUID-ish string."""
    if name_or_id in cfg.audiences:
        return cfg.audiences[name_or_id]
    return name_or_id


def require(cfg: Config, *fields: str) -> None:
    """Fail fast if required fields are empty. Used by commands that need
    specific config values before they can run."""
    missing = [f for f in fields if not getattr(cfg, f, None)]
    if missing:
        print(
            f"newsletter: missing required config: {', '.join(missing)}\n"
            f"Edit your newsletter.toml (or set RESEND_API_KEY).",
            file=sys.stderr,
        )
        sys.exit(2)
