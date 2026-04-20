#!/usr/bin/env bash
# setup-cloudflare.sh: walks you through the one-time Cloudflare setup for
# the subscribe-proxy Worker. Creates a KV namespace, a D1 database,
# applies the schema, and prints the ids you need to paste into
# subscribe-proxy/wrangler.toml.
#
# Prereqs:
#   - Node + npx on PATH
#   - A Cloudflare account (free)
#   - `npx wrangler login` already completed (if not, the first command
#     below will open a browser to authorize)
#
# Safe to re-run: existing resources won't be wiped. Wrangler errors if
# a resource already exists; read its messages and skip or fix.

set -euo pipefail

HERE="$(cd "$(dirname "$0")/.." && pwd)"
cd "$HERE/subscribe-proxy"

if [ ! -f wrangler.toml ]; then
  echo "Copying wrangler.example.toml -> wrangler.toml"
  cp wrangler.example.toml wrangler.toml
  echo ""
  echo "Open subscribe-proxy/wrangler.toml in your editor and set:"
  echo "  SITE_NAME"
  echo "  FROM_ADDR"
  echo "  ALLOWED_ORIGINS"
  echo "  SUCCESS_URL, CONFIRMATION_SENT_URL, BLOCKED_URL, ERROR_URL"
  echo ""
  read -r -p "Press Enter when you've done that..." _
fi

echo ""
echo "=== Step 1 of 4: install Node deps ==="
npm install

echo ""
echo "=== Step 2 of 4: create KV namespace (tokens + rate-limit + block list) ==="
echo "    If this errors with 'already exists', that's fine — wrangler will print the existing id."
npx wrangler kv namespace create SUBSCRIBE_KV || true
echo ""
echo "Copy the 'id = \"...\"' value from the output above and paste it into"
echo "wrangler.toml under [[kv_namespaces]] (replace PASTE_KV_NAMESPACE_ID_HERE)."
read -r -p "Press Enter when you've done that..." _

echo ""
echo "=== Step 3 of 4: create D1 database (audit log) ==="
npx wrangler d1 create subscribe-audit || true
echo ""
echo "Copy the 'database_id = \"...\"' value from the output above and paste it"
echo "into wrangler.toml under [[d1_databases]] (replace PASTE_D1_DATABASE_ID_HERE)."
read -r -p "Press Enter when you've done that..." _

echo ""
echo "=== Step 4 of 4: apply the schema ==="
npx wrangler d1 execute subscribe-audit --remote --file=./schema.sql

echo ""
echo "=== Set secrets ==="
echo "You will be prompted to paste each value. The input is hidden."
echo ""
npx wrangler secret put RESEND_API_KEY
npx wrangler secret put AUDIENCE_ID
echo ""
read -r -p "Do you also have a Farsi (or other-language) audience? [y/N] " has_fa
if [[ "$has_fa" =~ ^[Yy]$ ]]; then
  npx wrangler secret put AUDIENCE_ID_FA
fi

echo ""
echo "=== Deploy ==="
npx wrangler deploy

echo ""
echo "Done. Copy the Worker URL printed above into your Jekyll site's _config.yml:"
echo ""
echo "  subscribe_proxy_url: \"https://subscribe-proxy.<YOUR-SUBDOMAIN>.workers.dev\""
echo ""
echo "Then run: ./scripts/newsletter audiences list  to confirm Resend is wired up."
