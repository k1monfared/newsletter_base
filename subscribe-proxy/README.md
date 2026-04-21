# subscribe-proxy

Cloudflare Worker that implements **double-opt-in subscribe** for a static site backed by [Resend](https://resend.com). Handles:

- Rate limiting (one confirmation email per address per 24h)
- Permanent per-address block list ("never email me again" link in the confirmation email)
- Audit logging to Cloudflare D1 (every event with IP, country, user-agent)
- Multi-list routing (`list=en`, `list=fa`, etc.)
- Origin-locked POST endpoint
- **Two deployment modes** (pick one):
  - **Resend audiences** — confirmed subscribers go into a Resend audience you manage (default, simplest, capped at your Resend plan's audience count).
  - **Self-hosted D1** — confirmed subscribers go into this worker's D1 database, readable only by you, no audience cap. Adds `/broadcast` (send to all) and `/unsubscribe` (RFC 8058 one-click) endpoints, and per-day send dedup.

See the top-level project README for the big picture. This directory is the Cloudflare-side piece.

## Endpoints

| Route                   | Method     | Mode        | Purpose                                                    |
|-------------------------|------------|-------------|------------------------------------------------------------|
| `/`                     | POST       | both        | Subscribe form POST; sends confirmation email (one or many lists per submission) |
| `/confirm?token=…`      | GET        | both        | Confirmation click; writes to Resend and/or D1 once per list  |
| `/block?token=…`        | GET        | both        | "Never email me" link in the confirmation email            |
| `/unsubscribe?token=…`  | GET / POST | d1 only     | One-click unsub from a single list (RFC 8058)              |
| `/preferences?token=…`  | GET / POST | d1 only     | Full preference center — check which lists to keep         |
| `/broadcast`            | POST       | d1 only     | Send a list email to all confirmed subscribers (auth-gated)|

## Deploy (one-time setup)

```bash
npm install
npx wrangler login
cp wrangler.example.toml wrangler.toml
```

Edit `wrangler.toml`: set `SITE_NAME`, `FROM_ADDR`, `ALLOWED_ORIGINS`, and the redirect URLs.

**If you want Mode B (self-hosted D1)**, also uncomment `SUBSCRIBERS_TABLE = "true"` and set `UNSUBSCRIBED_URL` in `[vars]`.

Then:

```bash
# 1. KV namespace (tokens + rate-limit + block list)
npx wrangler kv namespace create SUBSCRIBE_KV
# paste the printed id into wrangler.toml [[kv_namespaces]]

# 2. D1 database (audit log + optionally subscribers/sends for Mode B)
npx wrangler d1 create subscribe-audit
# paste the printed database_id into wrangler.toml [[d1_databases]]

# 3. Apply the schema (idempotent — safe to re-run anytime you pull updates)
npx wrangler d1 execute subscribe-audit --remote --file=./schema.sql

# 4. Secrets — shared
npx wrangler secret put RESEND_API_KEY

# 4a. Mode A (Resend audiences) only:
npx wrangler secret put AUDIENCE_ID
# Optional per-language lists:
# npx wrangler secret put AUDIENCE_ID_FA

# 4b. Mode B (D1) only — any long random string; you'll also set it in your
# broadcast pipeline's env so it can authenticate to POST /broadcast:
openssl rand -hex 32 | xargs -I{} npx wrangler secret put BROADCAST_AUTH_KEY <<<"{}"
# Or interactively: npx wrangler secret put BROADCAST_AUTH_KEY

# 5. Deploy
npx wrangler deploy
```

Wrangler prints the Worker URL, e.g. `https://subscribe-proxy.<you>.workers.dev`. That's what your subscribe form posts to.

Or use the one-shot interactive script from the repo root: `scripts/setup-cloudflare.sh`.

## Querying the audit log

```bash
npx wrangler d1 execute subscribe-audit --remote \
  --command="SELECT ts, event, outcome, email, ip, country FROM subscribe_logs ORDER BY id DESC LIMIT 20"
```

Bot hunting:
```bash
npx wrangler d1 execute subscribe-audit --remote \
  --command="SELECT ip, country, count(*) AS n FROM subscribe_logs WHERE ts > datetime('now','-24 hours') GROUP BY ip, country ORDER BY n DESC"
```

Or use the CLI from the repo root: `newsletter logs tail`.

## Outcomes

| event                 | outcome                                                                           |
|-----------------------|-----------------------------------------------------------------------------------|
| `subscribe_attempt`   | `bad_origin`, `invalid_email`, `list_not_configured`, `rate_limited`, `blocked`, `send_failed`, `pending` |
| `confirm_attempt`     | `bad_token`, `expired_token`, `resend_error`, `db_error`, `confirmed`             |
| `block_attempt`       | `bad_token`, `expired_token`, `blocked`                                           |
| `unsubscribe_attempt` | `bad_token`, `not_found`, `unsubscribed` (d1 mode only)                           |
| `broadcast_attempt`   | `bad_auth`, `bad_body`, `bad_list`, `missing_content`, `nothing_to_send`, `sent_chunk`, `resend_error`, `fetch_error` (d1 mode only) |
| `preferences_attempt` | `bad_or_expired_token`, `viewed`, `saved` (d1 mode only)                          |

## Multi-list subscribe

The subscribe form can request multiple lists in a single submission. Either:

```html
<!-- checkboxes -->
<input type="checkbox" name="lists" value="en" checked>
<input type="checkbox" name="lists" value="fa">
```

or a single comma-separated field:

```html
<input type="hidden" name="lists" value="en,fa">
```

The single-list legacy `<input name="list" value="en">` form still works. On the confirmation email side, the Worker:

- Sends **one** email that mentions every selected list (via the `{list_labels}` placeholder in the template).
- On `/confirm`, in Mode A, calls the Resend audiences API once per list (each list's `AUDIENCE_ID_<LIST>` must be configured).
- On `/confirm`, in Mode B, inserts one `subscribers` row per list (each with its own `unsub_token`).

### Labels for the preference center (Mode B)

The preferences page shows each list the subscriber is on. By default it displays the raw list code. To make it human-readable, set per-list env vars:

```toml
[vars]
LIST_LABEL_EN = "English edition"
LIST_LABEL_FA = "نسخه فارسی"
```

These labels also appear in the confirmation email's `{list_labels}` slot.

## Preferences center (Mode B)

Every broadcast email includes a `{{PREFS_URL}}` placeholder alongside `{{UNSUB_URL}}`. The Worker substitutes a per-recipient URL at send time, pointing at `GET /preferences?token=<unsub_token>`.

- **GET** renders an HTML page listing every list that email is currently subscribed to, each as a checked checkbox. Unchecking one and clicking **Save changes** POSTs back and deletes those `subscribers` rows.
- If the subscriber unchecks everything, they're redirected to `UNSUBSCRIBED_URL`.
- If they want to *add* a new list they're not on, they go back through the subscribe form and re-confirm (no silent opt-ins).

Example email HTML template (snippet):

```html
<p>…main message…</p>
<p style="font-size:12px;color:#666;">
  <a href="{{UNSUB_URL}}">Unsubscribe from this list</a>
  &middot; <a href="{{PREFS_URL}}">Manage preferences</a>
</p>
```

## Mode B: /broadcast payload

Send an email to every confirmed subscriber of one list:

```bash
curl -X POST "$SUBSCRIBE_PROXY_URL/broadcast" \
  -H "Authorization: Bearer $BROADCAST_AUTH_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "list":    "main",
    "subject": "Big announcement",
    "html":    "<p>Hello — big announcement today. <a href=\"{{UNSUB_URL}}\">Unsubscribe</a></p>",
    "text":    "Hello — big announcement today.\nUnsubscribe: {{UNSUB_URL}}"
  }'
```

Response:
```json
{ "sent": 42, "skipped_dedup": 0, "failed": 0 }
```

`{{UNSUB_URL}}` is substituted by the worker with each recipient's unique unsubscribe URL. Each outgoing envelope also carries `List-Unsubscribe` and `List-Unsubscribe-Post: List-Unsubscribe=One-Click` headers so Gmail, Outlook, and Apple Mail show the native unsubscribe button directly in the inbox.

The worker writes a row to `sends` for each recipient *before* sending. The UNIQUE constraint on `(email, list, date_sent)` means running this curl twice in the same UTC day delivers only once — the second call returns `{sent: 0, skipped_dedup: 42, failed: 0}`.

## Adding a language

Email templates are in `src/worker.ts` as `TEMPLATES`. Add another key (e.g. `"es"`) with `subject` / `html` / `text` placeholders for `{site_name}`, `{email}`, `{confirm_url}`, `{block_url}`. Then the subscribe form can include `<input type="hidden" name="list" value="es">` to pick that template and (if present) the `AUDIENCE_ID_ES` secret.

### Per-language landing pages

The Worker resolves each redirect URL (`CONFIRMATION_SENT_URL`, `SUCCESS_URL`, `BLOCKED_URL`, `ERROR_URL`) in two tries: it looks for `${BASE}_${LIST.toUpperCase()}` first, then falls back to the plain name. So adding `CONFIRMATION_SENT_URL_FA = "..."` in `wrangler.toml` is enough to send Farsi subscribers to a Farsi "check your email" page after they submit the form, and likewise for the confirm / block / error redirects. Nothing to configure in code.

The `list` value comes from the subscribe form field on `POST /`, and from the KV token record on `GET /confirm` and `GET /block`, so the language stays consistent across the whole flow for one subscriber.
