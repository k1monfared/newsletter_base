/**
 * subscribe-proxy: a Cloudflare Worker that fronts double-opt-in subscribe
 * for a static site. Holds the privileged RESEND_API_KEY server-side, logs
 * to D1, and supports two deployment modes:
 *
 *   (1) "resend" mode — the default. Confirmed subscribers are added to a
 *       Resend audience (AUDIENCE_ID). Resend handles unsubscribes natively
 *       via broadcast headers. Simplest path, capped at whatever audience
 *       count your Resend plan allows.
 *
 *   (2) "d1" mode — confirmed subscribers live in your Cloudflare D1
 *       database (new `subscribers` table, schema.sql). No Resend audiences
 *       used; the list is fully private to your CF account. Additional
 *       endpoints: POST /broadcast (auth-gated, sends to the list with
 *       per-day dedup), GET/POST /unsubscribe (RFC 8058 one-click unsub).
 *
 * Modes are chosen per-list:
 *   - If AUDIENCE_ID (or AUDIENCE_ID_<LIST>) is configured, confirmations
 *     go to that Resend audience. "resend" mode.
 *   - If SUBSCRIBERS_TABLE = "true" is configured, confirmations *also* go
 *     into D1 subscribers. Set SUBSCRIBERS_TABLE=true without any
 *     AUDIENCE_ID to get pure "d1" mode; set both for dual-write during
 *     a migration.
 *
 * Flow:
 *   POST /                         subscriber submits email
 *     -> Worker generates a token, stores (token -> {email, list, audience})
 *        in KV with a 24h TTL, rate-limits the address, sends a confirmation
 *        email via Resend, redirects to CONFIRMATION_SENT_URL.
 *
 *   GET /confirm?token=...         subscriber clicks confirmation link
 *     -> Worker adds the email to Resend audience AND/OR inserts into D1
 *        `subscribers`, depending on what's configured. Redirects to SUCCESS_URL.
 *
 *   GET /block?token=...           confirmation-email "never email me" link
 *     -> Permanent block:<email> KV entry so future signups are dropped.
 *
 *   GET/POST /unsubscribe?token=...  (d1 mode) one-click unsub from broadcast
 *     -> Deletes subscriber row, writes permanent block. POST is for RFC 8058.
 *
 *   POST /broadcast                (d1 mode) fan-out to all confirmed subscribers
 *     -> Auth: `Authorization: Bearer ${BROADCAST_AUTH_KEY}`.
 *     -> Body: {list, subject, html, text}. `{{UNSUB_URL}}` placeholder is
 *        substituted per recipient with a unique unsubscribe URL. Per-day
 *        dedup via the `sends` table. Sends in chunks of 100 via Resend's
 *        /emails/batch. Returns aggregate counts only — never subscriber data.
 *
 * Required env vars (via `wrangler secret put` unless otherwise noted):
 *   RESEND_API_KEY                 required, transactional sends
 *   FROM_ADDR                      required (vars), e.g. "Daily <d@x.com>"
 *   SITE_NAME                      required (vars), used in confirmation email
 *   ALLOWED_ORIGINS                required (vars), comma-separated
 *   CONFIRMATION_SENT_URL          required (vars)
 *   SUCCESS_URL                    required (vars); per-list SUCCESS_URL_<LIST> ok
 *   BLOCKED_URL                    required (vars)
 *   ERROR_URL                      optional (vars)
 *   UNSUBSCRIBED_URL               required for d1 mode (vars)
 *
 * One of these two must be set for each list:
 *   AUDIENCE_ID                    Resend audience UUID (enables "resend" mode)
 *   AUDIENCE_ID_<LIST>             per-list override
 *   SUBSCRIBERS_TABLE = "true"     (vars) enables "d1" mode for every list
 *
 * D1 mode only:
 *   BROADCAST_AUTH_KEY             required, bearer token for POST /broadcast
 *
 * KV binding (wrangler.toml):
 *   SUBSCRIBE_KV                   pending tokens, rate-limits, blocks
 *
 * D1 binding (wrangler.toml):
 *   AUDIT_DB                       subscribe_logs, subscribers, sends
 */

export interface Env {
  RESEND_API_KEY: string;
  FROM_ADDR: string;
  SITE_NAME: string;
  ALLOWED_ORIGINS: string;
  SUCCESS_URL: string;
  CONFIRMATION_SENT_URL: string;
  BLOCKED_URL: string;
  ERROR_URL?: string;

  // Optional, enables Resend-audience mode:
  AUDIENCE_ID?: string;

  // Optional, enables D1 mode:
  SUBSCRIBERS_TABLE?: string;   // "true" to enable
  BROADCAST_AUTH_KEY?: string;  // required if SUBSCRIBERS_TABLE=true and you want /broadcast
  UNSUBSCRIBED_URL?: string;    // required if SUBSCRIBERS_TABLE=true

  SUBSCRIBE_KV: KVNamespace;
  AUDIT_DB: D1Database;

  [key: string]: string | KVNamespace | D1Database | undefined;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const TOKEN_RE = /^[a-f0-9]{64}$/;
const TOKEN_TTL_SECONDS = 60 * 60 * 24;        // 24h
const RATE_LIMIT_TTL_SECONDS = 60 * 60 * 24;   // 24h
const BLOCK_TTL_SECONDS = 10 * 365 * 24 * 60 * 60;  // ~10y, effectively permanent
const RESEND_BATCH_CHUNK = 100;                // Resend batch-endpoint limit

/**
 * Email copy per language. Placeholders: {email}, {confirm_url}, {block_url},
 * {site_name}. Add more languages by adding keys. Worker picks by `list`
 * form field (e.g. list=fa -> TEMPLATES.fa). Unknown/missing lists fall
 * back to English.
 */
const TEMPLATES: Record<string, { subject: string; html: string; text: string }> = {
  en: {
    subject: "Confirm your subscription to {site_name}",
    html:
      `<p>Someone (hopefully you) used the subscribe form on <strong>{site_name}</strong> ` +
      `to sign up <strong>{email}</strong>.</p>` +
      `<p><a href="{confirm_url}" style="display:inline-block;padding:10px 16px;` +
      `background:#0b5394;color:#ffffff;text-decoration:none;border-radius:6px;">` +
      `Confirm subscription</a></p>` +
      `<p style="font-size:13px;color:#666;">Or paste this link into your browser: ` +
      `<br><a href="{confirm_url}">{confirm_url}</a></p>` +
      `<p>The confirm link is valid for 24 hours. If you don't click it, nothing happens.</p>` +
      `<hr style="margin:24px 0;border:none;border-top:1px solid #ddd;">` +
      `<p style="font-size:13px;color:#666;">Did not request this? ` +
      `<a href="{block_url}">Block this address permanently</a> and we will never ` +
      `contact you again, even if someone tries to subscribe you later.</p>`,
    text:
      `Someone (hopefully you) used the subscribe form on {site_name} to sign up {email}.\n\n` +
      `Confirm your subscription:\n{confirm_url}\n\n` +
      `The confirm link is valid for 24 hours. If you don't click it, nothing happens.\n\n` +
      `Did not request this? Block this address permanently, and we will never\n` +
      `contact you again even if someone tries to subscribe you later:\n{block_url}\n`,
  },
  fa: {
    subject: "تأیید اشتراک در {site_name}",
    html:
      `<div dir="rtl">` +
      `<p>شخصی (امیدواریم خودتان) از فرم اشتراک در <strong>{site_name}</strong> ` +
      `برای ثبت <strong>{email}</strong> استفاده کرده است.</p>` +
      `<p><a href="{confirm_url}" style="display:inline-block;padding:10px 16px;` +
      `background:#0b5394;color:#ffffff;text-decoration:none;border-radius:6px;">` +
      `تأیید اشتراک</a></p>` +
      `<p style="font-size:13px;color:#666;">یا این لینک را در مرورگر باز کنید: ` +
      `<br><a href="{confirm_url}">{confirm_url}</a></p>` +
      `<p>لینک تأیید تا ۲۴ ساعت معتبر است. اگر کلیک نکنید، هیچ اتفاقی نمی‌افتد.</p>` +
      `<hr style="margin:24px 0;border:none;border-top:1px solid #ddd;">` +
      `<p style="font-size:13px;color:#666;">شما این درخواست را نکرده‌اید؟ ` +
      `<a href="{block_url}">این آدرس را برای همیشه مسدود کنید</a> تا دیگر هرگز ` +
      `با شما تماس گرفته نشود، حتی اگر شخص دیگری بعداً تلاش به ثبت‌نام شما کند.</p>` +
      `</div>`,
    text:
      `شخصی (امیدواریم خودتان) از فرم اشتراک در {site_name} برای ثبت {email} استفاده کرده است.\n\n` +
      `تأیید اشتراک:\n{confirm_url}\n\n` +
      `لینک تأیید تا ۲۴ ساعت معتبر است.\n\n` +
      `شما این درخواست را نکرده‌اید؟ این آدرس را برای همیشه مسدود کنید\n` +
      `تا دیگر هرگز با شما تماس گرفته نشود:\n{block_url}\n`,
  },
};

// ---------------------------------------------------------------------------
// Utilities
// ---------------------------------------------------------------------------
function wantsJson(req: Request): boolean {
  return (req.headers.get("accept") || "").toLowerCase().includes("application/json");
}

function originAllowed(req: Request, env: Env): boolean {
  const allowed = (env.ALLOWED_ORIGINS || "")
    .split(",").map((s) => s.trim()).filter(Boolean);
  if (allowed.length === 0) return false;
  const origin = req.headers.get("origin") || "";
  const referer = req.headers.get("referer") || "";
  for (const a of allowed) {
    if (origin === a) return true;
    if (referer.startsWith(a)) return true;
  }
  return false;
}

async function parseSubscribeBody(req: Request): Promise<{ email: string; list: string } | null> {
  const ct = (req.headers.get("content-type") || "").toLowerCase();
  let email = "";
  let list = "";
  if (ct.includes("application/json")) {
    try {
      const body = (await req.json()) as Record<string, unknown>;
      email = String(body.email ?? "").trim();
      list = String(body.list ?? "").trim();
    } catch {
      return null;
    }
  } else {
    const form = await req.formData();
    email = String(form.get("email") ?? "").trim();
    list = String(form.get("list") ?? "").trim();
  }
  if (!EMAIL_RE.test(email)) return null;
  return {
    email: email.toLowerCase(),
    list: list.replace(/[^A-Za-z0-9_]/g, "").slice(0, 32).toLowerCase(),
  };
}

function resolveAudience(env: Env, list: string): string | null {
  if (list) {
    const key = `AUDIENCE_ID_${list.toUpperCase()}`;
    const specific = env[key];
    if (typeof specific === "string" && specific) return specific;
  }
  return env.AUDIENCE_ID || null;
}

function resolveUrl(env: Env, base: string, list: string): string {
  if (list) {
    const key = `${base}_${list.toUpperCase()}`;
    const specific = env[key];
    if (typeof specific === "string" && specific) return specific;
  }
  const fallback = env[base];
  return typeof fallback === "string" ? fallback : "";
}

function templateFor(list: string): { subject: string; html: string; text: string } {
  return TEMPLATES[list] || TEMPLATES.en;
}

function generateToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return Array.from(bytes).map((b) => b.toString(16).padStart(2, "0")).join("");
}

function fillTemplate(tpl: string, vars: Record<string, string>): string {
  return tpl.replace(/{(\w+)}/g, (_, k) => vars[k] ?? `{${k}}`);
}

function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let mismatch = 0;
  for (let i = 0; i < a.length; i++) mismatch |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return mismatch === 0;
}

function utcDateStr(d: Date = new Date()): string {
  return d.toISOString().slice(0, 10);
}

function d1ModeEnabled(env: Env): boolean {
  return (env.SUBSCRIBERS_TABLE || "").toLowerCase() === "true";
}

async function sendConfirmationEmail(
  env: Env,
  to: string,
  confirmUrl: string,
  blockUrl: string,
  list: string,
): Promise<boolean> {
  const tpl = templateFor(list);
  const vars = {
    email: to,
    confirm_url: confirmUrl,
    block_url: blockUrl,
    site_name: env.SITE_NAME,
  };
  const payload = {
    from: env.FROM_ADDR,
    to,
    subject: fillTemplate(tpl.subject, vars),
    html: fillTemplate(tpl.html, vars),
    text: fillTemplate(tpl.text, vars),
  };
  const resp = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${env.RESEND_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
  });
  return resp.status >= 200 && resp.status < 300;
}

async function addToResendAudience(email: string, audienceId: string, apiKey: string): Promise<Response> {
  return fetch(`https://api.resend.com/audiences/${audienceId}/contacts`, {
    method: "POST",
    headers: { "Authorization": `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({ email, unsubscribed: false }),
  });
}

async function logEvent(
  env: Env,
  req: Request,
  event: string,
  outcome: string,
  fields: { email?: string | null; list?: string | null; tokenPrefix?: string | null } = {},
): Promise<void> {
  const cf = ((req as unknown) as { cf?: { country?: string } }).cf || {};
  try {
    await env.AUDIT_DB.prepare(
      `INSERT INTO subscribe_logs
         (ts, event, outcome, email, list, ip, country, user_agent, referer, token_prefix)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      new Date().toISOString(),
      event,
      outcome,
      fields.email ?? null,
      fields.list ?? null,
      req.headers.get("cf-connecting-ip") ?? null,
      cf.country ?? null,
      req.headers.get("user-agent") ?? null,
      req.headers.get("referer") ?? null,
      fields.tokenPrefix ?? null,
    ).run();
  } catch (e) {
    console.error("audit log failed:", e);
  }
}

function respondRedirect(req: Request, url: string, message: string, ok: boolean): Response {
  if (wantsJson(req)) {
    return new Response(JSON.stringify({ ok, message, redirect: url }), {
      status: ok ? 200 : 400,
      headers: { "Content-Type": "application/json" },
    });
  }
  return Response.redirect(url, 303);
}

// ---------------------------------------------------------------------------
// POST /  — subscribe
// ---------------------------------------------------------------------------
async function handleSubscribe(req: Request, env: Env): Promise<Response> {
  if (!originAllowed(req, env)) {
    await logEvent(env, req, "subscribe_attempt", "bad_origin", {});
    return new Response("Forbidden", { status: 403 });
  }

  const parsed = await parseSubscribeBody(req);
  if (!parsed) {
    await logEvent(env, req, "subscribe_attempt", "invalid_email", {});
    const errorUrl = resolveUrl(env, "ERROR_URL", "")
      || `${resolveUrl(env, "CONFIRMATION_SENT_URL", "")}?err=1`;
    return respondRedirect(req, errorUrl, "Invalid email", false);
  }

  const list = parsed.list;
  const confirmationSentUrl = resolveUrl(env, "CONFIRMATION_SENT_URL", list);
  const errorUrl = resolveUrl(env, "ERROR_URL", list) || `${confirmationSentUrl}?err=1`;

  // Figure out where the confirmed subscriber will eventually be stored.
  const audience = resolveAudience(env, list);
  const useD1 = d1ModeEnabled(env);
  if (!audience && !useD1) {
    await logEvent(env, req, "subscribe_attempt", "list_not_configured", {
      email: parsed.email, list,
    });
    return respondRedirect(req, errorUrl, "List not configured", false);
  }

  const blockKey = `block:${parsed.email}`;
  if (await env.SUBSCRIBE_KV.get(blockKey)) {
    await logEvent(env, req, "subscribe_attempt", "blocked", {
      email: parsed.email, list,
    });
    return respondRedirect(req, confirmationSentUrl, "Already pending", true);
  }

  const rateKey = `rl:${parsed.email}`;
  if (await env.SUBSCRIBE_KV.get(rateKey)) {
    await logEvent(env, req, "subscribe_attempt", "rate_limited", {
      email: parsed.email, list,
    });
    return respondRedirect(req, confirmationSentUrl, "Already pending", true);
  }

  const token = generateToken();
  const tokenPrefix = token.slice(0, 8);
  const record = JSON.stringify({
    email: parsed.email,
    audience: audience || null,
    use_d1: useD1,
    list: parsed.list || "en",
    created_at: Date.now(),
  });
  await env.SUBSCRIBE_KV.put(`token:${token}`, record, { expirationTtl: TOKEN_TTL_SECONDS });
  await env.SUBSCRIBE_KV.put(rateKey, "1", { expirationTtl: RATE_LIMIT_TTL_SECONDS });

  const workerUrl = new URL(req.url);
  const confirmUrl = `${workerUrl.origin}/confirm?token=${token}`;
  const blockUrl = `${workerUrl.origin}/block?token=${token}`;

  const sent = await sendConfirmationEmail(env, parsed.email, confirmUrl, blockUrl, parsed.list || "en");
  if (!sent) {
    await logEvent(env, req, "subscribe_attempt", "send_failed", {
      email: parsed.email, list, tokenPrefix,
    });
    return respondRedirect(req, errorUrl, "Send failed", false);
  }

  await logEvent(env, req, "subscribe_attempt", "pending", {
    email: parsed.email, list, tokenPrefix,
  });
  return respondRedirect(req, confirmationSentUrl, "Confirmation sent", true);
}

// ---------------------------------------------------------------------------
// GET /confirm?token=…
// ---------------------------------------------------------------------------
async function handleConfirm(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url);
  const token = url.searchParams.get("token") || "";
  const tokenPrefix = token.slice(0, 8) || null;
  if (!TOKEN_RE.test(token)) {
    await logEvent(env, req, "confirm_attempt", "bad_token", { tokenPrefix });
    return Response.redirect(
      resolveUrl(env, "ERROR_URL", "") || `${resolveUrl(env, "SUCCESS_URL", "")}?err=bad_token`,
      303,
    );
  }
  const tokenKey = `token:${token}`;
  const raw = await env.SUBSCRIBE_KV.get(tokenKey);
  if (!raw) {
    await logEvent(env, req, "confirm_attempt", "expired_token", { tokenPrefix });
    return Response.redirect(
      resolveUrl(env, "ERROR_URL", "") || `${resolveUrl(env, "SUCCESS_URL", "")}?err=expired`,
      303,
    );
  }
  let record: { email: string; audience?: string | null; use_d1?: boolean; list?: string };
  try {
    record = JSON.parse(raw);
  } catch {
    await env.SUBSCRIBE_KV.delete(tokenKey);
    await logEvent(env, req, "confirm_attempt", "bad_token", { tokenPrefix });
    return Response.redirect(
      resolveUrl(env, "ERROR_URL", "") || `${resolveUrl(env, "SUCCESS_URL", "")}?err=bad_token`,
      303,
    );
  }

  const list = record.list || "";
  const successUrl = resolveUrl(env, "SUCCESS_URL", list);
  const errorUrl = resolveUrl(env, "ERROR_URL", list) || `${successUrl}?err=1`;

  // Branch 1: write to Resend audience if one was resolved at subscribe time.
  if (record.audience) {
    const resp = await addToResendAudience(record.email, record.audience, env.RESEND_API_KEY);
    if (!((resp.status >= 200 && resp.status < 300) || resp.status === 422)) {
      await logEvent(env, req, "confirm_attempt", "resend_error", {
        email: record.email, list, tokenPrefix,
      });
      return Response.redirect(errorUrl, 303);
    }
  }

  // Branch 2: write to D1 subscribers if that mode was enabled.
  if (record.use_d1) {
    const unsubToken = generateToken();
    try {
      await env.AUDIT_DB.prepare(
        `INSERT OR IGNORE INTO subscribers (email, list, confirmed_at, unsub_token)
         VALUES (?, ?, ?, ?)`,
      ).bind(record.email, list || "en", new Date().toISOString(), unsubToken).run();
    } catch (e) {
      console.error("confirm d1 insert failed:", e);
      await logEvent(env, req, "confirm_attempt", "db_error", {
        email: record.email, list, tokenPrefix,
      });
      return Response.redirect(errorUrl, 303);
    }
  }

  await env.SUBSCRIBE_KV.delete(tokenKey);
  await env.SUBSCRIBE_KV.delete(`rl:${record.email}`);

  await logEvent(env, req, "confirm_attempt", "confirmed", {
    email: record.email, list, tokenPrefix,
  });
  return Response.redirect(successUrl, 303);
}

// ---------------------------------------------------------------------------
// GET /block?token=…
// ---------------------------------------------------------------------------
async function handleBlock(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url);
  const token = url.searchParams.get("token") || "";
  const tokenPrefix = token.slice(0, 8) || null;
  if (!TOKEN_RE.test(token)) {
    await logEvent(env, req, "block_attempt", "bad_token", { tokenPrefix });
    return Response.redirect(
      resolveUrl(env, "ERROR_URL", "") || `${resolveUrl(env, "BLOCKED_URL", "")}?err=bad_token`,
      303,
    );
  }
  const tokenKey = `token:${token}`;
  const raw = await env.SUBSCRIBE_KV.get(tokenKey);
  if (!raw) {
    await logEvent(env, req, "block_attempt", "expired_token", { tokenPrefix });
    return Response.redirect(resolveUrl(env, "BLOCKED_URL", ""), 303);
  }
  let record: { email: string; list?: string };
  try {
    record = JSON.parse(raw);
  } catch {
    await env.SUBSCRIBE_KV.delete(tokenKey);
    await logEvent(env, req, "block_attempt", "bad_token", { tokenPrefix });
    return Response.redirect(
      resolveUrl(env, "ERROR_URL", "") || `${resolveUrl(env, "BLOCKED_URL", "")}?err=bad_token`,
      303,
    );
  }

  const list = record.list || "";
  await env.SUBSCRIBE_KV.put(`block:${record.email}`, "1", { expirationTtl: BLOCK_TTL_SECONDS });
  await env.SUBSCRIBE_KV.delete(tokenKey);
  await env.SUBSCRIBE_KV.delete(`rl:${record.email}`);
  // If the address is in D1 (possible if they re-signed up and we already had
  // them), clean it out too. Safe no-op if they were only in a Resend audience.
  if (d1ModeEnabled(env)) {
    await env.AUDIT_DB.prepare(`DELETE FROM subscribers WHERE email = ?`)
      .bind(record.email).run();
  }

  await logEvent(env, req, "block_attempt", "blocked", {
    email: record.email, list, tokenPrefix,
  });
  return Response.redirect(resolveUrl(env, "BLOCKED_URL", list), 303);
}

// ---------------------------------------------------------------------------
// GET/POST /unsubscribe?token=…   (d1 mode only)
// ---------------------------------------------------------------------------
async function handleUnsubscribe(req: Request, env: Env): Promise<Response> {
  if (!d1ModeEnabled(env)) {
    // Not applicable in pure Resend mode — Resend handles unsubscribes itself.
    return new Response("Not Found", { status: 404 });
  }
  const url = new URL(req.url);
  const token = url.searchParams.get("token") || "";
  const tokenPrefix = token.slice(0, 8) || null;
  const unsubbedUrl = env.UNSUBSCRIBED_URL || env.SUCCESS_URL || "";
  const okResponse = () =>
    req.method === "POST"
      ? new Response("ok", { status: 200 })
      : Response.redirect(unsubbedUrl, 303);

  if (!TOKEN_RE.test(token)) {
    await logEvent(env, req, "unsubscribe_attempt", "bad_token", { tokenPrefix });
    return okResponse();  // RFC 8058: POST must succeed to avoid retry
  }
  const row = await env.AUDIT_DB.prepare(
    `SELECT email, list FROM subscribers WHERE unsub_token = ? LIMIT 1`,
  ).bind(token).first<{ email: string; list: string }>();
  if (!row) {
    await logEvent(env, req, "unsubscribe_attempt", "not_found", { tokenPrefix });
    return okResponse();
  }

  try {
    await env.AUDIT_DB.prepare(`DELETE FROM subscribers WHERE unsub_token = ?`)
      .bind(token).run();
    await env.SUBSCRIBE_KV.put(`block:${row.email}`, "1",
      { expirationTtl: BLOCK_TTL_SECONDS });
  } catch (e) {
    console.error("unsubscribe failed:", e);
  }

  await logEvent(env, req, "unsubscribe_attempt", "unsubscribed", {
    email: row.email, list: row.list, tokenPrefix,
  });
  return okResponse();
}

// ---------------------------------------------------------------------------
// POST /broadcast   (d1 mode only, auth-gated)
// ---------------------------------------------------------------------------
interface BroadcastRequest {
  list: string;
  subject: string;
  html: string;
  text: string;
}

async function handleBroadcast(req: Request, env: Env): Promise<Response> {
  if (!d1ModeEnabled(env)) {
    return new Response(JSON.stringify({ error: "d1_mode_disabled" }), {
      status: 404, headers: { "Content-Type": "application/json" },
    });
  }
  const auth = req.headers.get("authorization") || "";
  const expected = `Bearer ${env.BROADCAST_AUTH_KEY || ""}`;
  if (!env.BROADCAST_AUTH_KEY || !safeEqual(auth, expected)) {
    await logEvent(env, req, "broadcast_attempt", "bad_auth");
    return new Response(JSON.stringify({ error: "forbidden" }), {
      status: 403, headers: { "Content-Type": "application/json" },
    });
  }

  let body: BroadcastRequest;
  try {
    body = await req.json() as BroadcastRequest;
  } catch {
    await logEvent(env, req, "broadcast_attempt", "bad_body");
    return new Response(JSON.stringify({ error: "bad_body" }), {
      status: 400, headers: { "Content-Type": "application/json" },
    });
  }

  const list = (body.list || "").replace(/[^A-Za-z0-9_]/g, "").slice(0, 32).toLowerCase();
  if (!list) {
    await logEvent(env, req, "broadcast_attempt", "bad_list");
    return new Response(JSON.stringify({ error: "bad_list" }), {
      status: 400, headers: { "Content-Type": "application/json" },
    });
  }
  if (!body.subject || !body.html || !body.text) {
    await logEvent(env, req, "broadcast_attempt", "missing_content", { list });
    return new Response(JSON.stringify({ error: "missing_content" }), {
      status: 400, headers: { "Content-Type": "application/json" },
    });
  }

  const workerOrigin = new URL(req.url).origin;
  const today = utcDateStr();

  const rows = await env.AUDIT_DB.prepare(
    `SELECT email, unsub_token FROM subscribers WHERE list = ?`,
  ).bind(list).all<{ email: string; unsub_token: string }>();
  const candidates = rows.results || [];

  let sent = 0, skippedDedup = 0, failed = 0;

  const accepted: { email: string; unsub_token: string }[] = [];
  for (const row of candidates) {
    const result = await env.AUDIT_DB.prepare(
      `INSERT OR IGNORE INTO sends (email, list, date_sent) VALUES (?, ?, ?)`,
    ).bind(row.email, list, today).run();
    const changes = (result.meta && (result.meta.changes ?? 0)) || 0;
    if (changes > 0) accepted.push(row);
    else skippedDedup++;
  }

  if (accepted.length === 0) {
    await logEvent(env, req, "broadcast_attempt", "nothing_to_send", { list });
    return new Response(
      JSON.stringify({ sent: 0, skipped_dedup: skippedDedup, failed: 0 }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  }

  for (let i = 0; i < accepted.length; i += RESEND_BATCH_CHUNK) {
    const chunk = accepted.slice(i, i + RESEND_BATCH_CHUNK);
    const envelopes = chunk.map((row) => {
      const unsubUrl = `${workerOrigin}/unsubscribe?token=${row.unsub_token}`;
      return {
        from: env.FROM_ADDR,
        to: [row.email],
        subject: body.subject,
        html: body.html.replace(/{{UNSUB_URL}}/g, unsubUrl),
        text: body.text.replace(/{{UNSUB_URL}}/g, unsubUrl),
        headers: {
          "List-Unsubscribe": `<${unsubUrl}>`,
          "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
        },
      };
    });

    try {
      const resp = await fetch("https://api.resend.com/emails/batch", {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${env.RESEND_API_KEY}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(envelopes),
      });
      if (resp.status >= 200 && resp.status < 300) {
        sent += chunk.length;
        await logEvent(env, req, "broadcast_attempt", "sent_chunk", { list });
      } else {
        failed += chunk.length;
        for (const row of chunk) {
          await env.AUDIT_DB.prepare(
            `DELETE FROM sends WHERE email = ? AND list = ? AND date_sent = ?`,
          ).bind(row.email, list, today).run();
        }
        await logEvent(env, req, "broadcast_attempt", "resend_error", { list });
      }
    } catch (e) {
      console.error("resend batch failed:", e);
      failed += chunk.length;
      for (const row of chunk) {
        await env.AUDIT_DB.prepare(
          `DELETE FROM sends WHERE email = ? AND list = ? AND date_sent = ?`,
        ).bind(row.email, list, today).run();
      }
      await logEvent(env, req, "broadcast_attempt", "fetch_error", { list });
    }
  }

  return new Response(
    JSON.stringify({ sent, skipped_dedup: skippedDedup, failed }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------
export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    if (req.method === "POST" && url.pathname === "/") {
      return handleSubscribe(req, env);
    }
    if (req.method === "GET" && url.pathname === "/confirm") {
      return handleConfirm(req, env);
    }
    if (req.method === "GET" && url.pathname === "/block") {
      return handleBlock(req, env);
    }
    if (url.pathname === "/unsubscribe"
        && (req.method === "GET" || req.method === "POST")) {
      return handleUnsubscribe(req, env);
    }
    if (req.method === "POST" && url.pathname === "/broadcast") {
      return handleBroadcast(req, env);
    }
    return new Response("Not Found", { status: 404 });
  },
};
