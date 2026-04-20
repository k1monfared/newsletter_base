"""Send rendered newsletters via Resend. Two modes:

1. Broadcast to a Resend audience (preferred: handles unsubscribe, bounces).
2. One-by-one to a CSV list (fallback when you want to send outside of
   Resend's managed audiences).
"""

from __future__ import annotations

import csv
import time
from pathlib import Path
from typing import Iterable

import httpx

from resend_broadcast import BroadcastError, send_broadcast


RESEND_EMAIL_ENDPOINT = "https://api.resend.com/emails"


def send_as_broadcast(
    *,
    api_key: str,
    audience_id: str,
    from_addr: str,
    subject: str,
    html: str,
    text: str | None = None,
    reply_to: str | None = None,
    name: str | None = None,
    scheduled_at: str | None = None,
) -> dict:
    """Create a Resend broadcast and send it (or schedule it).

    `scheduled_at`: ISO 8601 string (e.g. "2026-05-01T09:00:00Z"). When
    set, Resend queues the broadcast instead of sending immediately.
    Resend also accepts natural-language strings like "in 1 hour".
    """
    # send_broadcast does two calls: POST /broadcasts, then POST /broadcasts/{id}/send.
    # For scheduled sends, we need to inject scheduled_at on the send call.
    # Since the existing resend_broadcast module doesn't support scheduled_at,
    # we implement the two-step flow inline here for the scheduled case.
    if scheduled_at is None:
        return send_broadcast(
            api_key=api_key,
            audience_id=audience_id,
            from_addr=from_addr,
            subject=subject,
            html=html,
            reply_to=reply_to,
            text=text,
            name=name,
        )

    # Scheduled path.
    with httpx.Client(timeout=30) as client:
        headers = {"Authorization": f"Bearer {api_key}", "Content-Type": "application/json"}
        create_payload = {
            "audience_id": audience_id,
            "from": from_addr,
            "subject": subject,
            "html": html,
        }
        if text is not None:
            create_payload["text"] = text
        if reply_to is not None:
            create_payload["reply_to"] = reply_to
        if name is not None:
            create_payload["name"] = name

        create = client.post("https://api.resend.com/broadcasts", headers=headers, json=create_payload)
        if create.status_code < 200 or create.status_code >= 300:
            raise BroadcastError("create", create.status_code, create.text)
        broadcast_id = create.json().get("id")
        if not broadcast_id:
            raise BroadcastError("create", create.status_code, "no id in response")

        send = client.post(
            f"https://api.resend.com/broadcasts/{broadcast_id}/send",
            headers=headers,
            json={"scheduled_at": scheduled_at},
        )
        if send.status_code < 200 or send.status_code >= 300:
            raise BroadcastError("send", send.status_code, send.text)

    return {"broadcast_id": broadcast_id, "status": "scheduled", "scheduled_at": scheduled_at}


def iter_csv_emails(csv_path: Path, column: str | None = None) -> Iterable[str]:
    """Yield email addresses from a CSV file. Auto-detects the email column
    if not provided: looks for a header named 'email' (case-insensitive),
    otherwise uses the first column."""
    with csv_path.open(newline="", encoding="utf-8") as f:
        reader = csv.reader(f)
        header = next(reader, None)
        if header is None:
            return
        # Find the email column index.
        if column:
            try:
                idx = [c.lower() for c in header].index(column.lower())
            except ValueError:
                idx = 0
        else:
            lower = [c.lower() for c in header]
            idx = lower.index("email") if "email" in lower else 0
        for row in reader:
            if not row:
                continue
            email = row[idx].strip()
            if email and "@" in email:
                yield email


def send_to_csv(
    *,
    api_key: str,
    from_addr: str,
    subject: str,
    html: str,
    text: str | None,
    csv_path: Path,
    column: str | None = None,
    reply_to: str | None = None,
    delay_seconds: float = 0.1,
) -> dict:
    """Send the same email individually to each address in a CSV file via
    Resend's transactional /emails endpoint. Use this when the recipients
    are NOT stored in a Resend audience.

    Rate-limited client-side with `delay_seconds` between sends. Resend's
    default cap is ~2 req/sec for transactional sends.

    Returns a dict with counts of sent / failed.
    """
    headers = {"Authorization": f"Bearer {api_key}", "Content-Type": "application/json"}
    sent = 0
    failed: list[tuple[str, int, str]] = []

    with httpx.Client(timeout=30) as client:
        for email in iter_csv_emails(csv_path, column=column):
            payload: dict = {
                "from": from_addr,
                "to": email,
                "subject": subject,
                "html": html,
            }
            if text is not None:
                payload["text"] = text
            if reply_to is not None:
                payload["reply_to"] = reply_to
            resp = client.post(RESEND_EMAIL_ENDPOINT, headers=headers, json=payload)
            if 200 <= resp.status_code < 300:
                sent += 1
            else:
                failed.append((email, resp.status_code, resp.text[:200]))
            time.sleep(delay_seconds)

    return {"sent": sent, "failed": failed}
