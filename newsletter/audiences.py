"""List and query Resend audiences and their contacts. Thin wrapper around
the Resend Audiences + Contacts REST APIs."""

from __future__ import annotations

from typing import Any

import httpx


BASE = "https://api.resend.com"


def list_audiences(api_key: str) -> list[dict[str, Any]]:
    """GET /audiences. Returns a list of audience dicts with id and name."""
    with httpx.Client(timeout=30) as client:
        r = client.get(f"{BASE}/audiences",
                       headers={"Authorization": f"Bearer {api_key}"})
        r.raise_for_status()
        body = r.json()
    return body.get("data", body) if isinstance(body, dict) else body


def list_contacts(api_key: str, audience_id: str) -> list[dict[str, Any]]:
    """GET /audiences/{id}/contacts. Returns all contacts with status."""
    with httpx.Client(timeout=30) as client:
        r = client.get(
            f"{BASE}/audiences/{audience_id}/contacts",
            headers={"Authorization": f"Bearer {api_key}"},
        )
        r.raise_for_status()
        body = r.json()
    return body.get("data", body) if isinstance(body, dict) else body
