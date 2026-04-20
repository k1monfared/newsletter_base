"""Query the subscribe-proxy audit log (D1 database). Shells out to
wrangler, which is the cleanest way to hit remote D1 from the host.

Requires npx/node and that the user has run `npx wrangler login` at
some point. The database_name comes from newsletter.toml ([d1] table).
"""

from __future__ import annotations

import json
import shlex
import subprocess


def _wrangler_d1(database_name: str, sql: str, cwd: str | None = "subscribe-proxy") -> list[dict]:
    """Run a SQL query on the remote D1 via wrangler and return rows."""
    cmd = [
        "npx", "wrangler", "d1", "execute", database_name,
        "--remote", "--json", "--command", sql,
    ]
    result = subprocess.run(
        cmd,
        cwd=cwd,
        capture_output=True,
        text=True,
        check=False,
    )
    if result.returncode != 0:
        raise RuntimeError(
            f"wrangler d1 execute failed ({result.returncode}):\n"
            f"  cmd: {' '.join(shlex.quote(c) for c in cmd)}\n"
            f"  stderr: {result.stderr.strip()}"
        )
    # wrangler --json prints an array with a single element that has {results: [...]}.
    try:
        parsed = json.loads(result.stdout)
    except json.JSONDecodeError as e:
        raise RuntimeError(
            f"could not parse wrangler JSON output: {e}\n--- raw ---\n{result.stdout[:500]}"
        )
    if isinstance(parsed, list) and parsed and "results" in parsed[0]:
        return parsed[0]["results"]
    return []


def tail(database_name: str, n: int = 20, cwd: str | None = "subscribe-proxy") -> list[dict]:
    sql = (
        "SELECT id, ts, event, outcome, email, list, ip, country, token_prefix "
        "FROM subscribe_logs ORDER BY id DESC LIMIT "
        + str(int(n))
    )
    return _wrangler_d1(database_name, sql, cwd=cwd)


def since(database_name: str, interval: str = "-24 hours",
          cwd: str | None = "subscribe-proxy") -> list[dict]:
    """Rows since a relative SQLite datetime modifier, e.g. '-24 hours',
    '-7 days'. Ordered newest-first."""
    sql = (
        "SELECT id, ts, event, outcome, email, list, ip, country, token_prefix "
        "FROM subscribe_logs WHERE ts > datetime('now', '"
        + interval.replace("'", "")
        + "') ORDER BY id DESC"
    )
    return _wrangler_d1(database_name, sql, cwd=cwd)


def by_ip(database_name: str, interval: str = "-24 hours",
          cwd: str | None = "subscribe-proxy") -> list[dict]:
    sql = (
        "SELECT ip, country, count(*) AS n FROM subscribe_logs "
        "WHERE ts > datetime('now', '"
        + interval.replace("'", "")
        + "') GROUP BY ip, country ORDER BY n DESC"
    )
    return _wrangler_d1(database_name, sql, cwd=cwd)


def by_email(database_name: str, email: str,
             cwd: str | None = "subscribe-proxy") -> list[dict]:
    safe = email.replace("'", "")
    sql = (
        "SELECT id, ts, event, outcome, ip, country, token_prefix "
        "FROM subscribe_logs WHERE email = '" + safe + "' ORDER BY id DESC"
    )
    return _wrangler_d1(database_name, sql, cwd=cwd)
