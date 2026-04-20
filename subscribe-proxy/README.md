# subscribe-proxy

Cloudflare Worker that implements **double-opt-in subscribe** for a static site backed by [Resend](https://resend.com). Also handles:

- Rate limiting (one confirmation email per address per 24h)
- Permanent per-address block list ("never email me again" link in the confirmation email)
- Audit logging to Cloudflare D1 (every subscribe/confirm/block attempt with IP, country, user-agent)
- Multi-list routing (`list=en`, `list=fa`, etc.)
- Origin-locked POST endpoint

See the top-level project README for the big picture. This directory is the Cloudflare-side piece.

## Flow

1. **POST /** — subscriber submits `email`. If they're on the permanent block list, returns success silently. Otherwise generates a token, stores it in KV with a 24h TTL, rate-limits the address, sends a confirmation email via Resend transactional API, redirects to `CONFIRMATION_SENT_URL`.
2. **GET /confirm?token=...** — subscriber clicks the confirmation link. Worker adds the email to the Resend audience and redirects to `SUCCESS_URL`.
3. **GET /block?token=...** — recipient clicks "never email me again". Worker writes a 10-year block marker to KV and redirects to `BLOCKED_URL`.

## Deploy (one-time setup)

```
npm install
npx wrangler login
cp wrangler.example.toml wrangler.toml
```

Edit `wrangler.toml`: set `SITE_NAME`, `FROM_ADDR`, `ALLOWED_ORIGINS`, and the four URLs to your site's pages. Then:

```
# 1. KV namespace (tokens + rate-limit + block list)
npx wrangler kv namespace create SUBSCRIBE_KV
# paste the printed id into wrangler.toml [[kv_namespaces]]

# 2. D1 database (audit log)
npx wrangler d1 create subscribe-audit
# paste the printed database_id into wrangler.toml [[d1_databases]]

# 3. Apply the audit schema
npx wrangler d1 execute subscribe-audit --remote --file=./schema.sql

# 4. Secrets
npx wrangler secret put RESEND_API_KEY
npx wrangler secret put AUDIENCE_ID
# Optional per-language lists:
# npx wrangler secret put AUDIENCE_ID_FA

# 5. Deploy
npx wrangler deploy
```

Wrangler prints the Worker URL, e.g. `https://subscribe-proxy.<you>.workers.dev`. That's what your subscribe form posts to.

Or use the one-shot interactive script from the repo root: `scripts/setup-cloudflare.sh`.

## Querying the audit log

```
npx wrangler d1 execute subscribe-audit --remote \
  --command="SELECT ts, event, outcome, email, ip, country FROM subscribe_logs ORDER BY id DESC LIMIT 20"
```

Bot hunting:
```
npx wrangler d1 execute subscribe-audit --remote \
  --command="SELECT ip, country, count(*) AS n FROM subscribe_logs WHERE ts > datetime('now','-24 hours') GROUP BY ip, country ORDER BY n DESC"
```

Or use the CLI from the repo root: `newsletter logs tail`.

## Outcomes

| event | outcome |
|---|---|
| `subscribe_attempt` | `bad_origin`, `invalid_email`, `list_not_configured`, `rate_limited`, `blocked`, `send_failed`, `pending` |
| `confirm_attempt` | `bad_token`, `expired_token`, `resend_error`, `confirmed` |
| `block_attempt` | `bad_token`, `expired_token`, `blocked` |

## Adding a language

Email templates are in `src/worker.ts` as `TEMPLATES`. Add another key (e.g. `"es"`) with `subject` / `html` / `text` placeholders for `{site_name}`, `{email}`, `{confirm_url}`, `{block_url}`. Then the subscribe form can include `<input type="hidden" name="list" value="es">` to pick that template and (if present) the `AUDIENCE_ID_ES` secret.

### Per-language landing pages

The Worker resolves each redirect URL (`CONFIRMATION_SENT_URL`, `SUCCESS_URL`, `BLOCKED_URL`, `ERROR_URL`) in two tries: it looks for `${BASE}_${LIST.toUpperCase()}` first, then falls back to the plain name. So adding `CONFIRMATION_SENT_URL_FA = "..."` in `wrangler.toml` is enough to send Farsi subscribers to a Farsi "check your email" page after they submit the form, and likewise for the confirm / block / error redirects. Nothing to configure in code.

The `list` value comes from the subscribe form field on `POST /`, and from the KV token record on `GET /confirm` and `GET /block`, so the language stays consistent across the whole flow for one subscriber.
