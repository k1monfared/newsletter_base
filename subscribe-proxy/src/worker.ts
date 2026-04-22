/**
 * subscribe-proxy: a Cloudflare Worker that fronts double-opt-in subscribe
 * for a static site. Holds the privileged RESEND_API_KEY server-side, logs
 * to D1, and supports two deployment modes:
 *
 *   (1) "resend" mode — the default. Confirmed subscribers are added to a
 *       Resend audience (AUDIENCE_ID). Resend handles unsubscribes natively
 *       via broadcast headers.
 *
 *   (2) "d1" mode — confirmed subscribers live in your Cloudflare D1
 *       database (new `subscribers` table, schema.sql). No Resend audiences
 *       used; the list is fully private to your CF account. Additional
 *       endpoints:
 *         POST /broadcast        auth-gated send to the list, per-day dedup
 *         GET/POST /unsubscribe  RFC 8058 one-click unsub from one list
 *         GET/POST /preferences  full preference center across the user's
 *                                subscriptions
 *
 * Multi-list: the subscribe form can check multiple lists in one submission
 * (e.g. <input type="checkbox" name="lists" value="en"> and ...value="fa").
 * Worker sends ONE confirmation email covering all of them. On confirm:
 *   - Mode A: each list's Resend audience is populated.
 *   - Mode B: one subscribers row per list, each with its own unsub_token.
 *
 * Legacy `list=foo` form field still works (equivalent to lists=foo).
 *
 * Env (via wrangler secret put unless otherwise noted):
 *   RESEND_API_KEY                 required
 *   FROM_ADDR                      required (vars)
 *   SITE_NAME                      required (vars)
 *   ALLOWED_ORIGINS                required (vars), comma-separated origins
 *   CONFIRMATION_SENT_URL          required (vars); per-list *_URL_<LIST> ok
 *   SUCCESS_URL                    required (vars)
 *   BLOCKED_URL                    required (vars)
 *   ERROR_URL                      optional (vars)
 *   UNSUBSCRIBED_URL               required for d1 mode (vars)
 *
 *   Mode A (Resend audiences):
 *     AUDIENCE_ID                  default audience UUID
 *     AUDIENCE_ID_<LIST>           optional per-list override (e.g. AUDIENCE_ID_FA)
 *
 *   Mode B (self-hosted D1 list):
 *     SUBSCRIBERS_TABLE = "true"   (vars)
 *     BROADCAST_AUTH_KEY           required; bearer token for /broadcast
 *
 *   Optional human-readable labels for the preferences center (Mode B):
 *     LIST_LABEL_<LIST>            e.g. LIST_LABEL_FA = "Farsi"
 *
 * KV binding: SUBSCRIBE_KV.
 * D1 binding: AUDIT_DB (subscribe_logs + subscribers + sends per schema.sql).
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

  AUDIENCE_ID?: string;
  SUBSCRIBERS_TABLE?: string;
  BROADCAST_AUTH_KEY?: string;
  UNSUBSCRIBED_URL?: string;

  SUBSCRIBE_KV: KVNamespace;
  AUDIT_DB: D1Database;

  [key: string]: string | KVNamespace | D1Database | undefined;
}

// Strict character class: rejects whitespace, HTML-active characters
// (`<`, `>`, `"`, `'`), and other punctuation that is legal per RFC 5322 but
// almost never seen in practice. The goal is defense in depth — even though
// the email is HTML-escaped before substitution into the confirmation email
// body, a tight input filter prevents weird payloads from reaching any
// downstream system that might not escape.
const EMAIL_RE = /^[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}$/;
const TOKEN_RE = /^[a-f0-9]{64}$/;
const LIST_RE = /^[a-z0-9_]{1,32}$/;
const TOKEN_TTL_SECONDS = 60 * 60 * 24;
const RATE_LIMIT_TTL_SECONDS = 60 * 60 * 24;
const BLOCK_TTL_SECONDS = 10 * 365 * 24 * 60 * 60;
const RESEND_BATCH_CHUNK = 100;

/**
 * Email copy per language. Placeholders: {email}, {confirm_url}, {block_url},
 * {site_name}, {list_labels}. Add more languages by adding keys. Worker
 * picks the template for the FIRST list in the subscribe form's selection
 * (same language across the whole email).
 */
const TEMPLATES: Record<string, { subject: string; html: string; text: string }> = {
  en: {
    subject: "Confirm your subscription to {site_name}",
    html:
      `<p>Someone (hopefully you) used the subscribe form on <strong>{site_name}</strong> ` +
      `to sign up <strong>{email}</strong> for {list_labels}.</p>` +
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
      `Someone (hopefully you) used the subscribe form on {site_name} to sign up ` +
      `{email} for {list_labels}.\n\n` +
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
      `برای ثبت <strong>{email}</strong> در {list_labels} استفاده کرده است.</p>` +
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
      `شخصی (امیدواریم خودتان) از فرم اشتراک در {site_name} برای ثبت {email} در {list_labels} استفاده کرده است.\n\n` +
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

function cleanList(raw: string): string | null {
  const c = raw.trim().replace(/[^A-Za-z0-9_]/g, "").slice(0, 32).toLowerCase();
  return LIST_RE.test(c) ? c : null;
}

function normalizeLists(raw: string[]): string[] {
  const out: string[] = [];
  for (const r of raw) {
    const c = cleanList(r);
    if (c && !out.includes(c)) out.push(c);
  }
  return out;
}

async function parseSubscribeBody(req: Request): Promise<{ email: string; lists: string[] } | null> {
  const ct = (req.headers.get("content-type") || "").toLowerCase();
  let email = "";
  let raw: string[] = [];
  if (ct.includes("application/json")) {
    try {
      const body = (await req.json()) as Record<string, unknown>;
      email = String(body.email ?? "").trim();
      if (Array.isArray(body.lists)) raw = body.lists.map(String);
      else if (typeof body.lists === "string") raw = (body.lists as string).split(",");
      else if (typeof body.list === "string") raw = (body.list as string).split(",");
    } catch {
      return null;
    }
  } else {
    const form = await req.formData();
    email = String(form.get("email") ?? "").trim();
    const multi = [...form.getAll("lists").map(String), ...form.getAll("list").map(String)];
    raw = [];
    for (const v of multi) for (const part of v.split(",")) raw.push(part);
  }
  if (!EMAIL_RE.test(email)) return null;
  const lists = normalizeLists(raw);
  if (lists.length === 0) {
    // Accept empty list as a default single-list subscribe (use empty string,
    // which resolves to AUDIENCE_ID fallback in Mode A).
    lists.push("");
  }
  return { email: email.toLowerCase(), lists };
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

function labelFor(env: Env, list: string): string {
  if (!list) return env.SITE_NAME || "updates";
  const envLabel = env[`LIST_LABEL_${list.toUpperCase()}`];
  if (typeof envLabel === "string" && envLabel) return envLabel;
  return list;
}

function formatListLabels(env: Env, lists: string[]): string {
  const labels = lists.map((l) => labelFor(env, l));
  if (labels.length <= 1) return labels[0] || (env.SITE_NAME || "updates");
  if (labels.length === 2) return `${labels[0]} and ${labels[1]}`;
  return `${labels.slice(0, -1).join(", ")}, and ${labels[labels.length - 1]}`;
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

async function sendConfirmationEmail(
  env: Env,
  to: string,
  confirmUrl: string,
  blockUrl: string,
  lists: string[],
): Promise<boolean> {
  const tpl = templateFor(lists[0] || "");
  // Two vars sets: one raw (for subject and plain text), one with every user-
  // controllable field HTML-escaped before substitution into the HTML body.
  const varsText = {
    email: to,
    confirm_url: confirmUrl,
    block_url: blockUrl,
    site_name: env.SITE_NAME,
    list_labels: formatListLabels(env, lists),
  };
  const varsHtml = {
    ...varsText,
    email:       escapeHtml(to),
    site_name:   escapeHtml(env.SITE_NAME || ""),
    list_labels: escapeHtml(formatListLabels(env, lists)),
  };
  const payload = {
    from: env.FROM_ADDR,
    to,
    subject: fillTemplate(tpl.subject, varsText),
    html: fillTemplate(tpl.html, varsHtml),
    text: fillTemplate(tpl.text, varsText),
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
// POST /  — subscribe (one or many lists in a single submission)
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

  const primaryList = parsed.lists[0] || "";
  const confirmationSentUrl = resolveUrl(env, "CONFIRMATION_SENT_URL", primaryList);
  const errorUrl = resolveUrl(env, "ERROR_URL", primaryList) || `${confirmationSentUrl}?err=1`;

  // Figure out where confirmed subscribers will go.
  const useD1 = d1ModeEnabled(env);
  // Per-list audience resolution for Mode A: every list must map to some audience.
  const audiences: Record<string, string> = {};
  if (!useD1) {
    for (const l of parsed.lists) {
      const a = resolveAudience(env, l);
      if (!a) {
        await logEvent(env, req, "subscribe_attempt", "list_not_configured", {
          email: parsed.email, list: l,
        });
        return respondRedirect(req, errorUrl, "List not configured", false);
      }
      audiences[l] = a;
    }
  }
  if (!useD1 && Object.keys(audiences).length === 0) {
    await logEvent(env, req, "subscribe_attempt", "list_not_configured", {
      email: parsed.email, list: parsed.lists.join(","),
    });
    return respondRedirect(req, errorUrl, "List not configured", false);
  }

  const blockKey = `block:${parsed.email}`;
  if (await env.SUBSCRIBE_KV.get(blockKey)) {
    await logEvent(env, req, "subscribe_attempt", "blocked", {
      email: parsed.email, list: parsed.lists.join(","),
    });
    return respondRedirect(req, confirmationSentUrl, "Already pending", true);
  }

  const rateKey = `rl:${parsed.email}`;
  if (await env.SUBSCRIBE_KV.get(rateKey)) {
    await logEvent(env, req, "subscribe_attempt", "rate_limited", {
      email: parsed.email, list: parsed.lists.join(","),
    });
    return respondRedirect(req, confirmationSentUrl, "Already pending", true);
  }

  const token = generateToken();
  const tokenPrefix = token.slice(0, 8);
  const record = JSON.stringify({
    email: parsed.email,
    lists: parsed.lists,
    audiences,
    use_d1: useD1,
    created_at: Date.now(),
  });
  await env.SUBSCRIBE_KV.put(`token:${token}`, record, { expirationTtl: TOKEN_TTL_SECONDS });
  await env.SUBSCRIBE_KV.put(rateKey, "1", { expirationTtl: RATE_LIMIT_TTL_SECONDS });

  const workerUrl = new URL(req.url);
  const confirmUrl = `${workerUrl.origin}/confirm?token=${token}`;
  const blockUrl = `${workerUrl.origin}/block?token=${token}`;

  const sent = await sendConfirmationEmail(env, parsed.email, confirmUrl, blockUrl, parsed.lists);
  if (!sent) {
    await logEvent(env, req, "subscribe_attempt", "send_failed", {
      email: parsed.email, list: parsed.lists.join(","), tokenPrefix,
    });
    return respondRedirect(req, errorUrl, "Send failed", false);
  }

  await logEvent(env, req, "subscribe_attempt", "pending", {
    email: parsed.email, list: parsed.lists.join(","), tokenPrefix,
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
  let record: {
    email: string;
    lists?: string[]; list?: string;
    audiences?: Record<string, string>; audience?: string;
    use_d1?: boolean;
  };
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

  const lists: string[] = record.lists || (record.list ? [record.list] : [""]);
  const primaryList = lists[0] || "";
  const successUrl = resolveUrl(env, "SUCCESS_URL", primaryList);
  const errorUrl = resolveUrl(env, "ERROR_URL", primaryList) || `${successUrl}?err=1`;

  // Mode A: add to each list's Resend audience.
  if (record.audiences) {
    for (const list of lists) {
      const audienceId = record.audiences[list];
      if (!audienceId) continue;
      const resp = await addToResendAudience(record.email, audienceId, env.RESEND_API_KEY);
      if (!((resp.status >= 200 && resp.status < 300) || resp.status === 422)) {
        await logEvent(env, req, "confirm_attempt", "resend_error", {
          email: record.email, list, tokenPrefix,
        });
        return Response.redirect(errorUrl, 303);
      }
    }
  } else if (record.audience) {
    // Legacy single-audience record.
    const resp = await addToResendAudience(record.email, record.audience, env.RESEND_API_KEY);
    if (!((resp.status >= 200 && resp.status < 300) || resp.status === 422)) {
      await logEvent(env, req, "confirm_attempt", "resend_error", {
        email: record.email, list: primaryList, tokenPrefix,
      });
      return Response.redirect(errorUrl, 303);
    }
  }

  // Mode B: insert one subscribers row per list.
  if (record.use_d1) {
    try {
      const nowIso = new Date().toISOString();
      for (const list of lists) {
        const unsubToken = generateToken();
        await env.AUDIT_DB.prepare(
          `INSERT OR IGNORE INTO subscribers (email, list, confirmed_at, unsub_token)
           VALUES (?, ?, ?, ?)`,
        ).bind(record.email, list || "default", nowIso, unsubToken).run();
      }
    } catch (e) {
      console.error("confirm d1 insert failed:", e);
      await logEvent(env, req, "confirm_attempt", "db_error", {
        email: record.email, list: lists.join(","), tokenPrefix,
      });
      return Response.redirect(errorUrl, 303);
    }
  }

  await env.SUBSCRIBE_KV.delete(tokenKey);
  await env.SUBSCRIBE_KV.delete(`rl:${record.email}`);

  await logEvent(env, req, "confirm_attempt", "confirmed", {
    email: record.email, list: lists.join(","), tokenPrefix,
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
  let record: { email: string; lists?: string[]; list?: string };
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

  await env.SUBSCRIBE_KV.put(`block:${record.email}`, "1", { expirationTtl: BLOCK_TTL_SECONDS });
  await env.SUBSCRIBE_KV.delete(tokenKey);
  await env.SUBSCRIBE_KV.delete(`rl:${record.email}`);
  if (d1ModeEnabled(env)) {
    await env.AUDIT_DB.prepare(`DELETE FROM subscribers WHERE email = ?`)
      .bind(record.email).run();
  }

  const listStr = (record.lists || (record.list ? [record.list] : [])).join(",");
  await logEvent(env, req, "block_attempt", "blocked", {
    email: record.email, list: listStr, tokenPrefix,
  });
  return Response.redirect(resolveUrl(env, "BLOCKED_URL", ""), 303);
}

// ---------------------------------------------------------------------------
// GET/POST /unsubscribe?token=…   (d1 mode only)
// ---------------------------------------------------------------------------
async function handleUnsubscribe(req: Request, env: Env): Promise<Response> {
  if (!d1ModeEnabled(env)) return new Response("Not Found", { status: 404 });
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
    return okResponse();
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
  } catch (e) {
    console.error("unsubscribe failed:", e);
  }
  await logEvent(env, req, "unsubscribe_attempt", "unsubscribed", {
    email: row.email, list: row.list, tokenPrefix,
  });
  return okResponse();
}

// ---------------------------------------------------------------------------
// GET/POST /preferences?token=…   (d1 mode only)
// ---------------------------------------------------------------------------
function preferencesPage(env: Env, token: string, email: string, currentLists: string[], savedNote: string | null): string {
  const tokenEsc = escapeHtml(token);
  const emailEsc = escapeHtml(email);
  // All lists this worker could possibly show = the ones the email is
  // currently on. We intentionally don't surface lists they aren't on —
  // adding a new subscription must go through double-opt-in from the
  // subscribe form.
  const checkboxRows = currentLists.map((list) => {
    const label = labelFor(env, list);
    return `<label class="row">
      <input type="checkbox" name="keep" value="${escapeHtml(list)}" checked>
      <span>${escapeHtml(label)}</span>
    </label>`;
  }).join("\n");

  const savedBanner = savedNote
    ? `<p class="saved">${escapeHtml(savedNote)}</p>`
    : "";

  const currentNote = currentLists.length === 0
    ? `<p class="muted">You currently have no active subscriptions.</p>`
    : `<p class="muted">Uncheck any list you want to stop receiving emails for, then click Save.</p>`;

  const siteHome = env.SUCCESS_URL
    ? new URL(env.SUCCESS_URL).origin
    : "";

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Email preferences · ${escapeHtml(env.SITE_NAME || "")}</title>
  <style>
    :root { color-scheme: dark light; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: #1a1a2e; color: #e0e0e0;
      margin: 0; padding: 40px 20px; min-height: 100vh;
    }
    .box {
      background: #16213e; border: 1px solid #30363d; border-radius: 12px;
      padding: 32px; max-width: 560px; margin: 24px auto;
      box-shadow: 0 1px 4px rgba(0,0,0,.25);
    }
    h1 { margin: 0 0 6px; font-size: 1.4rem; }
    .email { font-size: 13px; color: #8b949e; margin: 0 0 20px; }
    .muted { font-size: 13px; color: #8b949e; line-height: 1.55; margin: 0 0 16px; }
    .saved {
      background: rgba(100,200,160,0.12); border: 1px solid rgba(100,200,160,0.35);
      color: #7ee5b1; padding: 10px 14px; border-radius: 6px; font-size: 14px; margin: 0 0 16px;
    }
    .row {
      display: flex; align-items: center; gap: 10px;
      padding: 12px 14px; margin: 6px 0;
      background: #1a1a2e; border: 1px solid #30363d; border-radius: 8px; cursor: pointer;
    }
    .row input { margin: 0; width: 18px; height: 18px; cursor: pointer; }
    .row span { font-size: 15px; }
    button {
      display: inline-block; padding: 10px 20px; font-size: 14px; font-weight: 500;
      background: #58a6ff; color: #0d1117; border: none; border-radius: 6px;
      cursor: pointer; margin-top: 10px;
    }
    button:hover { opacity: .9; }
    a { color: #58a6ff; text-decoration: none; }
    a:hover { text-decoration: underline; }
  </style>
</head>
<body>
  <div class="box">
    <h1>Email preferences</h1>
    <p class="email">For: ${emailEsc}</p>
    ${savedBanner}
    ${currentNote}
    <form method="POST" action="/preferences">
      <input type="hidden" name="token" value="${tokenEsc}">
      ${checkboxRows}
      <button type="submit">Save changes</button>
    </form>
    ${siteHome ? `<p class="muted" style="margin-top: 20px;"><a href="${escapeHtml(siteHome)}">&larr; Back</a></p>` : ""}
  </div>
</body>
</html>`;
}

async function lookupByToken(env: Env, token: string): Promise<{ email: string } | null> {
  if (!TOKEN_RE.test(token)) return null;
  return await env.AUDIT_DB.prepare(
    `SELECT email FROM subscribers WHERE unsub_token = ? LIMIT 1`,
  ).bind(token).first<{ email: string }>();
}

async function listsForEmail(env: Env, email: string): Promise<string[]> {
  const rows = await env.AUDIT_DB.prepare(
    `SELECT list FROM subscribers WHERE email = ?`,
  ).bind(email).all<{ list: string }>();
  return (rows.results || []).map((r) => r.list);
}

async function handleGetPreferences(req: Request, env: Env): Promise<Response> {
  if (!d1ModeEnabled(env)) return new Response("Not Found", { status: 404 });
  const url = new URL(req.url);
  const token = url.searchParams.get("token") || "";
  const tokenPrefix = token.slice(0, 8) || null;

  const owner = await lookupByToken(env, token);
  if (!owner) {
    await logEvent(env, req, "preferences_attempt", "bad_or_expired_token", { tokenPrefix });
    return Response.redirect(env.UNSUBSCRIBED_URL || env.SUCCESS_URL || "/", 303);
  }
  const lists = await listsForEmail(env, owner.email);
  await logEvent(env, req, "preferences_attempt", "viewed", {
    email: owner.email, tokenPrefix,
  });
  return new Response(preferencesPage(env, token, owner.email, lists, null), {
    status: 200,
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
}

async function handlePostPreferences(req: Request, env: Env): Promise<Response> {
  if (!d1ModeEnabled(env)) return new Response("Not Found", { status: 404 });
  const form = await req.formData();
  const token = String(form.get("token") || "");
  const tokenPrefix = token.slice(0, 8) || null;
  const keepRaw = form.getAll("keep").map(String);
  const keep = normalizeLists(keepRaw);

  const owner = await lookupByToken(env, token);
  if (!owner) {
    await logEvent(env, req, "preferences_attempt", "bad_or_expired_token", { tokenPrefix });
    return Response.redirect(env.UNSUBSCRIBED_URL || env.SUCCESS_URL || "/", 303);
  }

  const current = await listsForEmail(env, owner.email);
  const toRemove = current.filter((l) => !keep.includes(l));
  for (const list of toRemove) {
    await env.AUDIT_DB.prepare(
      `DELETE FROM subscribers WHERE email = ? AND list = ?`,
    ).bind(owner.email, list).run();
  }
  const remaining = await listsForEmail(env, owner.email);

  await logEvent(env, req, "preferences_attempt", "saved", {
    email: owner.email,
    list: `kept=${keep.join(",")},removed=${toRemove.join(",")}`,
    tokenPrefix,
  });

  if (remaining.length === 0) {
    return Response.redirect(env.UNSUBSCRIBED_URL || env.SUCCESS_URL || "/", 303);
  }

  const savedNote = toRemove.length
    ? `Saved. Removed: ${toRemove.map((l) => labelFor(env, l)).join(", ")}.`
    : `Saved. No changes.`;
  return new Response(preferencesPage(env, token, owner.email, remaining, savedNote), {
    status: 200,
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
}

// ---------------------------------------------------------------------------
// POST /broadcast   (d1 mode only)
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

  const list = cleanList(body.list || "");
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
      const prefsUrl = `${workerOrigin}/preferences?token=${row.unsub_token}`;
      return {
        from: env.FROM_ADDR,
        to: [row.email],
        subject: body.subject,
        html: body.html
          .replace(/{{UNSUB_URL}}/g, unsubUrl)
          .replace(/{{PREFS_URL}}/g, prefsUrl),
        text: body.text
          .replace(/{{UNSUB_URL}}/g, unsubUrl)
          .replace(/{{PREFS_URL}}/g, prefsUrl),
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
    if (req.method === "POST" && url.pathname === "/") return handleSubscribe(req, env);
    if (req.method === "GET"  && url.pathname === "/confirm") return handleConfirm(req, env);
    if (req.method === "GET"  && url.pathname === "/block") return handleBlock(req, env);
    if (url.pathname === "/unsubscribe" && (req.method === "GET" || req.method === "POST")) {
      return handleUnsubscribe(req, env);
    }
    if (req.method === "GET"  && url.pathname === "/preferences") return handleGetPreferences(req, env);
    if (req.method === "POST" && url.pathname === "/preferences") return handlePostPreferences(req, env);
    if (req.method === "POST" && url.pathname === "/broadcast") return handleBroadcast(req, env);
    return new Response("Not Found", { status: 404 });
  },
};
