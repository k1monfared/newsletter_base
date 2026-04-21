# newsletter_base

A minimal newsletter toolkit that runs on the free tiers of Cloudflare and [Resend](https://resend.com). Fork it, fill in a few values, and you have:

- A **subscribe form** that lives on your static site (GitHub Pages, Netlify, wherever), with double opt-in and per-address permanent block list.
- An **audit log** of every subscribe / confirm / block attempt, including IP and country, stored privately in your Cloudflare account.
- A **CLI** for sending newsletters from `.md`, `.html`, or `.txt` files to your list, or to any CSV of email addresses.
- Ready-to-copy **Jekyll templates** for the subscribe, thank-you, "you're blocked", and "you're unsubscribed" pages, in English and Farsi out of the box.

## Pick your mode

The toolkit ships two ways to store and email subscribers. Pick one per project. Both use the same worker, schema, templates, and CLI scaffolding — you flip a flag in `wrangler.toml` to choose.

| Concern                               | Mode A — Resend audiences (default)                  | Mode B — Self-hosted D1                              |
|---------------------------------------|------------------------------------------------------|------------------------------------------------------|
| Subscriber list location              | Resend, accessed via their dashboard                 | Your Cloudflare D1, accessed via `wrangler d1 execute`|
| Audience cap                          | Whatever your Resend plan allows (free: 3 total)     | None                                                 |
| Send via                              | Resend broadcast API (CLI included)                  | Resend transactional `/emails/batch` from worker     |
| Unsubscribe                           | Resend injects native one-click link                 | Worker issues RFC 8058 headers + `/unsubscribe` route|
| Per-day dedup                         | Not enforced at the tool level                       | Enforced by worker (`sends` table)                   |
| Export the list                       | Resend dashboard CSV export                          | `scripts/dump_subscribers.py` (one command → CSV)    |
| Privacy posture                       | List lives at Resend                                 | List never leaves your Cloudflare account            |
| Best for                              | Classic newsletters, quick start                     | Event-driven alerts, multi-project builds, privacy   |

If you're setting up your first project, start with **Mode A**. If you've already hit your Resend audience cap or want a fully self-hosted model, pick **Mode B**. You can also dual-write during a migration.

Either way: you do not store API keys in your repo and you do not run a server.

---

## Table of contents

- [For end users (you want to run a newsletter)](#for-end-users)
- [Mode B quick reference](#mode-b-quick-reference)
- [For developers (you want to extend or embed this)](#for-developers)

---

# For end users

This section assumes you want to **use** this toolkit to run your own newsletter. No deep technical details, just what to click and what to type.

## What you will get

A place on your site where someone can type their email address and click **Subscribe**. They get a confirmation email. If they click **Confirm**, they're on your list. If they click **"Never email me again"** in that same email (because they didn't ask for it), you will never email them again — even if someone else tries to subscribe them later.

Separately, you can type `newsletter send my-post.md` and everyone on your list gets that post as an email.

## What you need before you start

1. **A GitHub account.** Free.
2. **A domain name.** Around $10/year. Cloudflare Registrar is the cheapest option and plays well with the rest of this setup.
3. **A Cloudflare account.** Free, no credit card.
4. **A Resend account.** Free tier: 3000 emails/month, 100/day.
5. **A static site** (GitHub Pages, Cloudflare Pages, Netlify, etc.) where you can add a couple of new pages.
6. **Node.js and Python 3.10+** on your computer.

If any of the above is missing, go get it now. We'll wait.

## Setup, in six steps

### 1. Fork this repo

Click **Fork** on GitHub. Clone your fork:

```bash
git clone https://github.com/YOUR-USERNAME/newsletter_base.git
cd newsletter_base
```

### 2. Verify a sending domain at Resend

Log into Resend → **Domains** → **Add Domain**. Enter a subdomain of your domain (e.g. `mail.yourdomain.com` — safer than the apex domain).

Resend shows you several DNS records (SPF, DKIM, MX, optionally DMARC). Go to your DNS provider (Cloudflare DNS if you registered the domain there) and add each record exactly as shown. **Important on Cloudflare:** turn the orange cloud off on these mail records (DNS-only), otherwise email breaks.

Wait 10-30 minutes, then click **Verify** in Resend. Once it says "Verified," move on.

### 3. Create a Resend audience and API key

In Resend:
- **Audience** → create an audience with a descriptive name (e.g. `newsletter-main`). Copy its UUID.
- **API Keys** → **Create API Key** → Full access, scoped to your domain. Copy the key (starts with `re_...`). Resend shows it once, save it now.

### 4. Deploy the subscribe Worker to Cloudflare

From the repo root:

```bash
./scripts/setup-cloudflare.sh
```

This is an interactive walkthrough that:
- Copies `subscribe-proxy/wrangler.example.toml` to `wrangler.toml` and prompts you to edit a few values.
- Creates a KV namespace (for pending confirmation tokens and the block list).
- Creates a D1 database (for the audit log).
- Applies the audit log schema.
- Asks for your Resend API key and audience UUID, stores them as Cloudflare secrets.
- Deploys the Worker.

At the end it prints a URL like `https://subscribe-proxy.<you>.workers.dev`. Copy that URL.

### 5. Add the subscribe pages to your site

Copy the files from `docs-template/` into your site repo:

```bash
cp docs-template/subscribe.md          path/to/your-site/docs/
cp docs-template/subscribed.md         path/to/your-site/docs/
cp docs-template/confirmation-sent.md  path/to/your-site/docs/
cp docs-template/blocked.md            path/to/your-site/docs/
# Bilingual sites:
cp -r docs-template/fa                 path/to/your-site/docs/
```

In your site's `_config.yml`, add:

```yaml
subscribe_proxy_url: "https://subscribe-proxy.YOUR-SUBDOMAIN.workers.dev"
```

(paste the URL from step 4). The subscribe form auto-reads this value.

Open `path/to/your-site/docs/confirmation-sent.md` and replace `{{FROM_ADDR_LOCAL}}` with your actual from address (e.g. `news@mail.yourdomain.com`). Same for the Farsi version if you're using it.

If your site has a nav bar (most Jekyll themes do), add a **Subscribe** link pointing at `/subscribe/`.

Push those changes to your site repo. The pages will render at `https://yourusername.github.io/yoursite/subscribe/` etc.

### 6. Configure the CLI

Back in `newsletter_base/`:

```bash
cp newsletter.example.toml newsletter.toml
cp .env.example .env
```

Edit `newsletter.toml`: set `from_addr`, `site.name`, the audience UUID under `[audiences]`. Edit `.env`: paste your Resend API key.

Install Python deps:

```bash
pip install -r requirements.txt
```

Confirm everything is wired up:

```bash
./scripts/newsletter audiences list
```

You should see your audience. If you get an auth error, the API key is wrong.

## Daily use

### Send a newsletter from a Markdown file

Write `2026-05-01.md`:
```markdown
# Hello everyone

This is the first newsletter. Thanks for being here.
```

Preview how it will look:
```bash
./scripts/preview.sh 2026-05-01.md
```

When you're happy, send:
```bash
./scripts/newsletter send 2026-05-01.md --to main
```

The first `#` heading becomes the subject line. Everyone in the `main` audience gets the email.

### Send an HTML file

```bash
./scripts/newsletter send post.html --to main --subject "Optional subject override"
```

### Send a plain text file

```bash
./scripts/newsletter send post.txt --to main
```

### Send to a custom list (not managed by Resend)

Have a CSV with an `email` column (see `examples/sample-subscribers.csv`):

```bash
./scripts/newsletter send post.md --csv subscribers.csv
```

This bypasses Resend audiences and sends one email per row. Use this for one-off announcements to people not on your regular list.

### Schedule for later

```bash
./scripts/newsletter send post.md --to main --schedule "2026-05-01T09:00:00Z"
```

Resend queues the send.

### List your subscribers

```bash
./scripts/newsletter audiences list
./scripts/newsletter audiences contacts main
```

### Check for bots / review activity

```bash
./scripts/newsletter logs tail                # last 20 attempts
./scripts/newsletter logs since "-7 days"     # past week
./scripts/newsletter logs by-ip               # aggregate by IP
./scripts/newsletter logs by-email foo@bar.co # all events for one address
```

Typical bot pattern: many rows from one IP hitting `outcome=rate_limited` and `outcome=pending` for different addresses. If you see that, you can block the IP at Cloudflare's dashboard (Workers → subscribe-proxy → Security).

### Unsubscribe / block management

You don't manage these. Every newsletter email includes an unsubscribe link (injected by Resend). Every confirmation email includes a permanent block link. Both are one-click and have no second-confirmation step.

If you want to see who unsubscribed, check Resend's dashboard → Audiences → your audience → Contacts (filter by status).

## Troubleshooting

**"The subscribe form submits but I don't get a confirmation email."**

- Check `./scripts/newsletter logs tail` — did the event reach the Worker?
- If yes and outcome is `pending`, the Resend send likely failed. Check the Resend dashboard → Logs.
- Make sure your domain is still verified in Resend.

**"People report the confirmation email lands in spam."**

- Make sure your DNS still has valid SPF, DKIM, and DMARC records.
- Ask your users to add your from address to their contacts.
- Over time, as real users click "this is not spam," your sending reputation improves.

**"I need to reset everything."**

- Delete the KV namespace and D1 database in the Cloudflare dashboard.
- Re-run `./scripts/setup-cloudflare.sh`.

---

# Mode B quick reference

Everything above is Mode A (Resend audiences). This section is the extra surface for Mode B (self-hosted D1).

## Why pick Mode B

- You already have `N` Resend audiences and adding this project pushes you past your plan's cap.
- You want the subscriber list to live in *your* infrastructure, not a third party's.
- Your newsletter is **event-driven** — you send when something changes, not on a schedule — and you want a guarantee that a retry or a race condition can't double-email one person.
- You want a CSV of every subscriber with one command.

## Enabling Mode B

In `subscribe-proxy/wrangler.toml`:

```toml
[vars]
SUBSCRIBERS_TABLE = "true"
UNSUBSCRIBED_URL  = "https://YOUR-USERNAME.github.io/YOUR-REPO/unsubscribed/"
# leave AUDIENCE_ID unset
```

Set the broadcast auth key on the worker and on whatever pipeline will call `/broadcast`:

```bash
openssl rand -hex 32                        # the value you'll store in both places
npx wrangler secret put BROADCAST_AUTH_KEY  # on the worker
# Same value as a GitHub Actions secret (or wherever your pipeline runs)
```

Re-apply the schema (adds the `subscribers` + `sends` tables; idempotent if you've already applied it):

```bash
npx wrangler d1 execute subscribe-audit --remote --file=./subscribe-proxy/schema.sql
npx wrangler deploy
```

Copy `docs-template/unsubscribed.md` into your site's `docs/` alongside the other subscribe pages.

## Sending a broadcast

Mode B bypasses Resend audiences. Send by POSTing to the worker's `/broadcast` endpoint from any pipeline (GitHub Actions, a Python script, cron). The worker fans out via Resend transactional `/emails/batch` with per-recipient unsubscribe and preferences URLs, and returns aggregate counts.

```bash
curl -X POST "https://subscribe-proxy.YOUR-SUBDOMAIN.workers.dev/broadcast" \
  -H "Authorization: Bearer $BROADCAST_AUTH_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "list":    "main",
    "subject": "Weekly update",
    "html":    "<p>Hi, here is the update.<br><a href=\"{{UNSUB_URL}}\">Unsubscribe from this list</a> &middot; <a href=\"{{PREFS_URL}}\">Manage preferences</a></p>",
    "text":    "Hi, here is the update.\nUnsubscribe: {{UNSUB_URL}}\nManage preferences: {{PREFS_URL}}"
  }'
# -> {"sent":42,"skipped_dedup":0,"failed":0}
```

Running the same curl again the same UTC day returns `{"sent":0,"skipped_dedup":42,"failed":0}` — per-day dedup.

Two placeholders in the `html` and `text` fields are substituted per recipient:

- `{{UNSUB_URL}}` → `https://.../unsubscribe?token=<token>`. Instant one-click unsub from this single list. Also attached as `List-Unsubscribe` and `List-Unsubscribe-Post` headers so Gmail / Apple Mail show their native button in the inbox.
- `{{PREFS_URL}}` → `https://.../preferences?token=<token>`. Opens a worker-hosted HTML page where the subscriber can uncheck any lists they're on to stop receiving those, or re-save without changes. Useful for multi-list projects where someone wants to keep receiving one region's updates but not another's.

## Multi-list subscribe

If your project has more than one list (e.g. `en`/`fa`, or `ca`/`us`), a single submit can cover multiple lists:

```html
<form method="POST" action="https://subscribe-proxy.YOUR-SUBDOMAIN.workers.dev">
  <label><input type="checkbox" name="lists" value="en" checked> English</label>
  <label><input type="checkbox" name="lists" value="fa"> Farsi</label>
  <input type="email" name="email" required>
  <button>Subscribe</button>
</form>
```

One confirmation email covers both lists; clicking confirm subscribes to all checked ones. On a per-page site (e.g. one region per page) you can pre-check the current region so it's a one-click subscribe while still letting the visitor opt into the other.

To show friendly names in the confirmation email and preference center, set per-list label env vars in `wrangler.toml`:

```toml
[vars]
LIST_LABEL_EN = "English edition"
LIST_LABEL_FA = "نسخه فارسی"
```

## Exporting subscribers to CSV

```bash
python scripts/dump_subscribers.py
# → ~/Downloads/subscribers_all_<utc-timestamp>.csv
```

The script reads `~/.config/subscribe_dump/projects.toml` (auto-created on first run with this project pre-filled). When you build a second Mode-B project later, add another `[[projects]]` block and the same command dumps the union across all of them — one row per `(project, email, list)`, with columns for confirmation date, total sends, and last-sent date.

See `scripts/dump_subscribers.py --help` for filters (`--project`, `--list`, `--stats`).

## Privacy summary

| Party                   | Can see the subscriber list?                                                       |
|-------------------------|-----------------------------------------------------------------------------------|
| **You (via wrangler)**  | Yes — full table query, requires your Cloudflare login.                            |
| **The worker runtime**  | Reads addresses from D1 at send time; never logs them to stdout.                   |
| **Any HTTP caller**     | No. `/broadcast` returns only `{sent, skipped_dedup, failed}`. No `/list` endpoint.|
| **Resend**              | Sees each recipient's address in delivery logs at send time.                       |

---

# For developers

This section is for anyone who wants to extend the toolkit, embed it in a larger pipeline, or understand how it fits together.

## Architecture

```
┌─────────────────┐     POST /         ┌─────────────────────┐
│   Static site   │ ───────────────▶   │ subscribe-proxy     │
│  (subscribe.md) │                    │ Cloudflare Worker   │
└─────────────────┘                    │                     │
                                       │  ┌───────────────┐  │
                                       │  │ KV: tokens,   │  │
                                       │  │ rate-limit,   │  │
                                       │  │ block list    │  │
                                       │  └───────────────┘  │
                                       │  ┌───────────────┐  │
                                       │  │ D1: audit log │  │
                                       │  └───────────────┘  │
                                       └─────────┬───────────┘
                                                 │
                                                 ▼
                                    ┌────────────────────────┐
                                    │  Resend                │
                                    │  - sends confirm email │
                                    │  - stores audience     │
                                    │  - injects unsub link  │
                                    └────────────────────────┘
                                                 ▲
                                                 │ POST /broadcasts
                                                 │
┌──────────────────┐                  ┌──────────┴─────────────┐
│ your .md / .html │ ───render───▶    │  newsletter CLI        │
│ newsletter file  │                  │  (Python)              │
└──────────────────┘                  └────────────────────────┘
```

## Repo layout

```
newsletter_base/
├── newsletter/              # Python CLI package
│   ├── cli.py                send, audiences, logs, preview commands
│   ├── config.py             load newsletter.toml, resolve secrets from env
│   ├── render.py             .md/.html/.txt -> email HTML + text
│   ├── send.py               broadcast via Resend audience or CSV loop
│   ├── audiences.py          Resend audiences + contacts API
│   └── logs.py               query the subscribe-proxy D1 audit log
├── resend_broadcast/        # Thin Resend Broadcasts API wrapper (reusable standalone)
├── subscribe-proxy/         # Cloudflare Worker
│   ├── src/worker.ts         handleSubscribe, handleConfirm, handleBlock, logEvent
│   ├── wrangler.example.toml template config
│   ├── schema.sql            D1 audit_log table + indexes
│   └── README.md             Worker-specific setup notes
├── docs-template/           # Jekyll pages to copy into your site
│   ├── subscribe.md, subscribed.md, confirmation-sent.md, blocked.md
│   └── fa/ (Farsi equivalents)
├── scripts/
│   ├── newsletter            launcher wrapping `python -m newsletter`
│   ├── setup-cloudflare.sh   interactive one-time CF setup
│   └── preview.sh            render a file and open in browser
├── examples/                 sample .md, .html, .txt, and CSV
├── newsletter.example.toml
├── .env.example
├── pyproject.toml
├── requirements.txt
└── README.md                 (this file)
```

## Design choices

**Secrets live only in Cloudflare.** The Resend API key is set via `wrangler secret put`. It's never in the repo, never in `newsletter.toml`. The CLI reads it from an environment variable (typically `.env`, which is gitignored).

**The subscriber list lives only in Resend.** You do not back it up locally. If you want to export, the CLI's `audiences contacts main` dumps the list as JSON (`--json`).

**The audit log lives only in Cloudflare D1.** Private to your account. If you want to archive to a private GitHub repo, add a scheduled Worker that exports daily rows as JSONL and commits. See the issue tracker for discussion.

**Double opt-in via tokens, not via a Resend feature.** Resend's Contacts API auto-confirms, so the Worker inserts its own confirmation step: POST generates a token, sends confirmation email, confirms on click. This also lets the Worker offer a "never email me again" link in the same email.

**No backend server.** The Worker runs on Cloudflare's edge. The CLI runs on your laptop or a GitHub Action. GitHub Pages serves the static site. Nothing to maintain.

## Adding a new language

The Worker has email templates in `subscribe-proxy/src/worker.ts` under `TEMPLATES`. Add a new key (e.g. `"es"`) with `subject`, `html`, `text` fields. Placeholders are `{site_name}`, `{email}`, `{confirm_url}`, `{block_url}`.

Your subscribe form then includes `<input type="hidden" name="list" value="es">`. If you have a dedicated Spanish audience, add `AUDIENCE_ID_ES` as a Cloudflare secret.

Add corresponding `confirmation-sent`, `subscribed`, `blocked`, and `subscribe` pages for that language to your Jekyll site if you want.

## Using `newsletter_base` in an existing project

If you already have a project that produces content (a blog, a static site, a daily-brief pipeline, whatever) and you want to bolt a subscribe-and-send flow onto it rather than forking this repo, use it as a **library + copied assets**. The three components each have a different integration pattern:

| Component | How to integrate |
|---|---|
| Python package (`newsletter`, `resend_broadcast`) | **Pip-install from GitHub.** Standard dependency. |
| Cloudflare Worker (`subscribe-proxy/`) | **Vendor a copy.** Wrangler deploys from a local directory. The Worker source is stable; you rarely need to modify it. |
| Jekyll pages (`docs-template/`) | **Copy and customize.** The pages in your site will diverge in wording, nav integration, and language coverage; treat these as starting points. |

### 1. Python package

Add one line to your project's `requirements.txt`:

```
newsletter-base @ git+https://github.com/k1monfared/newsletter_base.git@main
```

Or pin to a commit / tag for stability:

```
newsletter-base @ git+https://github.com/k1monfared/newsletter_base.git@56e3b21
```

Now `pip install -r requirements.txt` gives you both importable packages:

```python
from newsletter import render, send, audiences, logs, config
from resend_broadcast import send_broadcast, BroadcastError
```

**If your project already had its own copy of `resend_broadcast/`** (because you copied this repo's code earlier), delete that directory. The installed package provides the exact same import path.

**If your project has a custom sender / mailer module**, use `newsletter.render` helpers for the generic parts and keep the project-specific parts in place. Concretely:

- Replace any inline Markdown-to-email-HTML logic with `from newsletter.render import _md_to_html, _flatten_details, _text_fallback_from_markdown`.
- Keep your custom email shell function (headers, branding, per-language labels) — `newsletter.render.wrap_email()` is intentionally minimal and most projects want something richer.
- Call `from resend_broadcast import send_broadcast` for broadcasts or `from newsletter.send import send_to_csv` for ad-hoc CSV sends.

### 2. Cloudflare Worker

Copy `subscribe-proxy/` into your project:

```bash
cp -r path/to/newsletter_base/subscribe-proxy YOUR-PROJECT/subscribe-proxy
cd YOUR-PROJECT/subscribe-proxy
cp wrangler.example.toml wrangler.toml
```

Edit `wrangler.toml` with your site's URLs and `SITE_NAME` / `FROM_ADDR`. Then run the same one-time setup as a fresh install:

```bash
npm install
npx wrangler login
npx wrangler kv namespace create SUBSCRIBE_KV         # paste id into wrangler.toml
npx wrangler d1 create subscribe-audit                # paste id into wrangler.toml
npx wrangler d1 execute subscribe-audit --remote --file=./schema.sql
npx wrangler secret put RESEND_API_KEY
npx wrangler secret put AUDIENCE_ID
npx wrangler deploy
```

**Sync when upstream updates.** Vendoring means your local `worker.ts` falls behind when newsletter_base ships fixes. To pull in the latest:

```bash
# From your project root, with newsletter_base cloned adjacent:
cp ../newsletter_base/subscribe-proxy/src/worker.ts subscribe-proxy/src/worker.ts
cp ../newsletter_base/subscribe-proxy/schema.sql subscribe-proxy/schema.sql
cd subscribe-proxy && npx wrangler deploy
```

Review the diff before committing in case you had local modifications worth keeping. Add a note at the top of your project's `subscribe-proxy/README.md` that the Worker is vendored and how to sync.

If you prefer a stricter sync strategy, add `newsletter_base` as a git submodule under your project and symlink or reference its files directly. This adds complexity; most projects are fine with a straight copy.

### 3. Jekyll pages

Copy the four (or eight, for bilingual) pages from `docs-template/` into your Jekyll site's `docs/` (or equivalent) directory:

```bash
cp path/to/newsletter_base/docs-template/{subscribe,subscribed,confirmation-sent,blocked}.md YOUR-SITE/docs/
cp -r path/to/newsletter_base/docs-template/fa YOUR-SITE/docs/fa/   # if bilingual
```

Replace placeholders (`{{SITE_NAME}}`, `{{FROM_ADDR_LOCAL}}`) with your values. Add `subscribe_proxy_url: "https://subscribe-proxy.<you>.workers.dev"` to your Jekyll `_config.yml`. Add a nav link pointing at `/subscribe/`.

### Worked example: the news_reader project

The `news_reader` repo (https://github.com/k1monfared/news_reader) was the first project built with this library and shows the integration in a real pipeline. Look at:

- `news_reader/requirements.txt` — how the pip dep is declared
- `news_reader/stages/mailer.py` — how `newsletter.render` helpers plug into a project-specific email stage, with frontmatter parsing, bilingual handling, and Shamsi dates kept in the project and generic helpers imported
- `news_reader/subscribe-proxy/` — a vendored Worker copy with a README note pointing back here
- `news_reader/docs/subscribe.md` and siblings — Jekyll pages customized from the templates

## Extending the pipeline

Common extensions:
- **Schedule sends from GitHub Actions.** Add a `.github/workflows/scheduled-send.yml` that runs on cron, sets `RESEND_API_KEY` from secrets, calls `./scripts/newsletter send path/to/today.md --to main`.
- **Generate the newsletter body programmatically.** Point `newsletter send` at a file produced by your pipeline (LLM, summarizer, aggregator, etc.). The CLI does not care how the file was created.
- **Custom email shell.** Override `wrap_email()` in `newsletter/render.py` to inject your branding, a logo image, a sidebar, etc.

## Contributing

Issues and pull requests welcome. This is an opinionated minimum — the goal is to keep it small enough that one person can read the whole thing in an hour. New features should justify their complexity.

## License

MIT. See `LICENSE`.
