// AccessWeave billing core (Session 25).
// Stripe subscriptions in TEST mode until the owner provides keys:
//   env.STRIPE_SECRET_KEY     (sk_test_… / sk_live_… — owner-entered secret)
//   env.STRIPE_WEBHOOK_SECRET (whsec_… — owner-entered secret)
//   env.STRIPE_PRICE_STARTER / env.STRIPE_PRICE_PRO (price IDs from dashboard)
//   env.BILLING_PRODUCT       (default "accessweave")
// When keys are absent every endpoint answers 503 BILLING_NOT_CONFIGURED and
// the UI says billing launches soon — nothing is charged, ever, by default.
// Fees reference (researched S25): card 2.9% + 30¢, Billing +0.7%.

export const TIERS = {
  starter: { monitors: 1, label: "Starter" },
  pro: { monitors: 10, label: "Pro" },
};

export function tierEnabled(env, tier) {
  if (!env?.STRIPE_SECRET_KEY) return false;
  return tier === "pro" ? Boolean(env.STRIPE_PRICE_PRO) : Boolean(env.STRIPE_PRICE_STARTER);
}
export function billingEnabled(env) {
  return tierEnabled(env, "starter");
}
export function priceIdFor(env, tier) {
  return tier === "pro" ? env.STRIPE_PRICE_PRO : env.STRIPE_PRICE_STARTER;
}
export function tierForPrice(env, priceId) {
  if (!priceId) return null;
  if (env.STRIPE_PRICE_PRO && priceId === env.STRIPE_PRICE_PRO) return "pro";
  if (env.STRIPE_PRICE_STARTER && priceId === env.STRIPE_PRICE_STARTER) return "starter";
  return null;
}
export function limitForSubscription(sub) {
  if (!sub) return 0;
  if (sub.status !== "active" && sub.status !== "trialing") return 0;
  return TIERS[sub.tier]?.monitors ?? 0;
}

export function buildCheckoutParams({ email, tier, env, origin }) {
  const params = new URLSearchParams();
  params.set("mode", "subscription");
  params.set("line_items[0][price]", priceIdFor(env, tier));
  params.set("line_items[0][quantity]", "1");
  params.set("customer_email", email);
  params.set("success_url", `${origin}/#billing-success`);
  params.set("cancel_url", `${origin}/#pricing`);
  params.set("metadata[product]", env.BILLING_PRODUCT || "accessweave");
  params.set("metadata[tier]", tier);
  params.set("subscription_data[metadata][product]", env.BILLING_PRODUCT || "accessweave");
  return params;
}

async function sha256Hex(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
async function hmacHex(secret, text) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(text));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
export async function verifyStripeSignature(payloadText, sigHeader, secret, nowSec = Math.floor(Date.now() / 1000), toleranceSec = 300) {
  if (!sigHeader || !secret) return false;
  const parts = Object.fromEntries(String(sigHeader).split(",").map((kv) => {
    const i = kv.indexOf("=");
    return [kv.slice(0, i), kv.slice(i + 1)];
  }));
  const t = Number(parts.t);
  if (!Number.isFinite(t) || !parts.v1) return false;
  if (Math.abs(nowSec - t) > toleranceSec) return false;
  const expected = await hmacHex(secret, `${parts.t}.${payloadText}`);
  return timingSafeEqual(expected, parts.v1);
}

// Pure mapping from a Stripe event to the DB action it implies.
// Returns { action: "upsert"|"fail"|"cancel"|"ignore", ... } — side effects
// (API fetches for subscription detail) happen in the handler, not here.
export function reduceEvent(event) {
  const obj = event?.data?.object || {};
  switch (event?.type) {
    case "checkout.session.completed":
      return {
        action: "upsert_from_checkout",
        email: obj.customer_details?.email || obj.customer_email || null,
        customerId: obj.customer || null,
        subscriptionId: obj.subscription || null,
        tier: obj.metadata?.tier || null,
        product: obj.metadata?.product || null,
      };
    case "invoice.payment_failed":
      return { action: "mark_past_due", customerId: obj.customer || null, subscriptionId: obj.subscription || null };
    case "customer.subscription.updated":
      return {
        action: "upsert_from_subscription",
        customerId: obj.customer || null,
        subscriptionId: obj.id || null,
        status: obj.status || null,
        priceId: obj.items?.data?.[0]?.price?.id || null,
        periodEnd: obj.current_period_end ? new Date(obj.current_period_end * 1000).toISOString() : null,
      };
    case "customer.subscription.deleted":
      return { action: "cancel", customerId: obj.customer || null, subscriptionId: obj.id || null };
    case "invoice.payment_succeeded":
      return { action: "mark_active", customerId: obj.customer || null, subscriptionId: obj.subscription || null };
    case "charge.refunded": {
      // S30 correctness: only a FULL refund cancels entitlements. A partial
      // refund (e.g. goodwill adjustment) must not nuke an otherwise paid
      // subscription — Stripe's own subscription state remains authoritative.
      const refunded = Number(obj.amount_refunded || 0);
      const charged = Number(obj.amount || 0);
      const full = charged > 0 && refunded >= charged;
      return { action: full ? "cancel" : "partial_refund", customerId: obj.customer || null, subscriptionId: obj.subscription || null, refund: true, full };
    }
    default:
      return { action: "ignore" };
  }
}

async function stripeApi(env, method, path, params) {
  const r = await fetch(`https://api.stripe.com/v1${path}`, {
    method,
    headers: {
      authorization: `Bearer ${env.STRIPE_SECRET_KEY}`,
      "content-type": "application/x-www-form-urlencoded",
    },
    body: params ? params.toString() : undefined,
    signal: AbortSignal.timeout(10000),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) {
    const err = new Error(data?.error?.message || "Stripe API error");
    err.stripeStatus = r.status;
    throw err;
  }
  return data;
}

export async function getSubscriptionRow(db, email) {
  if (!db || !email) return null;
  return db.prepare("SELECT email, customer_id, subscription_id, price_id, tier, status, current_period_end FROM subscriptions WHERE email = ?")
    .bind(email.toLowerCase()).first();
}
async function upsertSubscription(db, row) {
  const now = new Date().toISOString();
  await db.prepare(
    `INSERT INTO subscriptions (email, customer_id, subscription_id, price_id, tier, status, current_period_end, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(email) DO UPDATE SET
       customer_id = COALESCE(excluded.customer_id, subscriptions.customer_id),
       subscription_id = COALESCE(excluded.subscription_id, subscriptions.subscription_id),
       price_id = COALESCE(excluded.price_id, subscriptions.price_id),
       tier = COALESCE(excluded.tier, subscriptions.tier),
       status = excluded.status,
       current_period_end = COALESCE(excluded.current_period_end, subscriptions.current_period_end),
       updated_at = excluded.updated_at`
  ).bind(row.email, row.customerId || null, row.subscriptionId || null, row.priceId || null, row.tier || null, row.status, row.periodEnd || null, now).run();
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
}
function failResp(status, message, code) {
  return jsonResponse({ error: message, code }, status);
}

export async function handleCheckout(request, env) {
  if (!billingEnabled(env)) {
    return failResp(503, "Billing isn't switched on yet — join the monitoring list and we'll email you at launch.", "BILLING_NOT_CONFIGURED");
  }
  let body;
  try { body = await request.json(); } catch { return failResp(400, "Invalid JSON body.", "INVALID_JSON"); }
  const email = String(body.email || "").trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return failResp(400, "Enter a valid email address.", "INVALID_EMAIL");
  const tier = body.tier === "pro" ? "pro" : "starter";
  if (!tierEnabled(env, tier)) return failResp(503, `The ${tier} plan isn't configured yet.`, "PLAN_NOT_CONFIGURED");
  const fp = await fingerprintFor(request, "checkout");
  if (!(await rateLimitHit(env.DB, `checkout:${fp}`, 10, 3600 * 1000))) {
    return failResp(429, "Too many checkout attempts — try again in a bit.", "RATE_LIMITED");
  }
  const origin = new URL(request.url).origin;
  try {
    const session = await stripeApi(env, "POST", "/checkout/sessions", buildCheckoutParams({ email, tier, env, origin }));
    return jsonResponse({ ok: true, url: session.url, id: session.id });
  } catch (e) {
    return failResp(502, "Could not start checkout. Try again in a moment.", "STRIPE_ERROR");
  }
}

/** Per-IP-ish rate limiting for abuse-prone unauthenticated writes.
 *  Key = sha256(bucket|fingerprint-ish string). Fail-open on DB errors
 *  (availability), matching the existing limiter philosophy elsewhere. */
export async function rateLimitHit(db, key, limit, windowMs) {
  if (!db) return true;
  try {
    const now = Date.now();
    const nowIso = new Date(now).toISOString();
    const resetIso = new Date(now + windowMs).toISOString();
    await db.prepare(
      `INSERT INTO rate_limits (key, count, reset_at) VALUES (?, 1, ?)
       ON CONFLICT(key) DO UPDATE SET
         count = CASE WHEN rate_limits.reset_at <= ? THEN 1 ELSE rate_limits.count + 1 END,
         reset_at = CASE WHEN rate_limits.reset_at <= ? THEN ? ELSE rate_limits.reset_at END`
    ).bind(key, resetIso, nowIso, nowIso, resetIso).run();
    const row = await db.prepare("SELECT count FROM rate_limits WHERE key = ?").bind(key).first();
    return !row || row.count <= limit;
  } catch {
    return true;
  }
}
export async function fingerprintFor(request, bucket) {
  const ip = request.headers.get("cf-connecting-ip") || request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown";
  const ua = request.headers.get("user-agent") || "";
  const day = new Date().toISOString().slice(0, 10);
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`aw:${day}:${bucket}:${ip}|${ua}`));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function handlePortal(request, env) {
  if (!billingEnabled(env)) return failResp(503, "Billing isn't switched on yet.", "BILLING_NOT_CONFIGURED");
  // Authorization (S29 review): the Customer Portal can change payment
  // methods and cancel — email-only identification is NOT sufficient.
  // Require the monitor manage token (sent only to the verified inbox):
  // Bearer <token> → sha256 → monitors.token_hash → email → customer.
  const auth = request.headers.get("authorization") || "";
  const token = auth.replace(/^Bearer\s+/i, "").trim();
  if (!token) return failResp(401, "Send your manage token (Authorization: Bearer …) — it was emailed when you confirmed monitoring.", "UNAUTHORIZED");
  const tokenHash = await sha256Hex(token);
  const me = await env.DB.prepare("SELECT email FROM monitors WHERE token_hash = ? LIMIT 1").bind(tokenHash).first().catch(() => null);
  if (!me) return failResp(401, "Unknown manage token.", "UNAUTHORIZED");
  const sub = await getSubscriptionRow(env.DB, me.email);
  if (!sub?.customer_id) return failResp(404, "No billing account for that email yet — subscribe first.", "NO_CUSTOMER");
  try {
    const params = new URLSearchParams();
    params.set("customer", sub.customer_id);
    params.set("return_url", `${new URL(request.url).origin}/#pricing`);
    const session = await stripeApi(env, "POST", "/billing_portal/sessions", params);
    return jsonResponse({ ok: true, url: session.url });
  } catch {
    return failResp(502, "Could not open the billing portal. Try again in a moment.", "STRIPE_ERROR");
  }
}

export async function handleWebhook(request, env, deps = {}) {
  const webhookSecret = env.STRIPE_WEBHOOK_SECRET;
  if (!webhookSecret) return failResp(503, "Webhook not configured.", "WEBHOOK_NOT_CONFIGURED");
  const payload = await request.text();
  const ok = await verifyStripeSignature(payload, request.headers.get("stripe-signature"), webhookSecret);
  if (!ok) return failResp(400, "Bad signature.", "BAD_SIGNATURE");
  let event;
  try { event = JSON.parse(payload); } catch { return failResp(400, "Invalid JSON.", "INVALID_JSON"); }
  const reduced = reduceEvent(event);
  try {
    if (reduced.action === "upsert_from_checkout") {
      if (reduced.subscriptionId) {
        const sub = await stripeApi(env, "GET", `/subscriptions/${encodeURIComponent(reduced.subscriptionId)}`);
        const priceId = sub.items?.data?.[0]?.price?.id || null;
        await upsertSubscription(env.DB, {
          email: reduced.email,
          customerId: sub.customer || reduced.customerId,
          subscriptionId: sub.id,
          priceId,
          tier: tierForPrice(env, priceId) || reduced.tier,
          status: sub.status || "active",
          periodEnd: sub.current_period_end ? new Date(sub.current_period_end * 1000).toISOString() : null,
        });
      } else if (reduced.email) {
        await upsertSubscription(env.DB, {
          email: reduced.email, customerId: reduced.customerId, subscriptionId: null,
          priceId: priceIdFor(env, reduced.tier || "starter"), tier: reduced.tier || "starter",
          status: "active", periodEnd: null,
        });
      }
    } else if (reduced.action === "upsert_from_subscription" || reduced.action === "mark_active") {
      // Find the email by customer id, then sync status/period.
      const row = await env.DB.prepare("SELECT email FROM subscriptions WHERE customer_id = ?").bind(reduced.customerId).first();
      if (row) {
        const status = reduced.action === "mark_active" ? "active" : (reduced.status || "active");
        await upsertSubscription(env.DB, {
          email: row.email, customerId: reduced.customerId, subscriptionId: reduced.subscriptionId,
          priceId: reduced.priceId || null, tier: reduced.priceId ? tierForPrice(env, reduced.priceId) : null,
          status, periodEnd: reduced.periodEnd || null,
        });
      }
    } else if (reduced.action === "mark_past_due") {
      await env.DB.prepare("UPDATE subscriptions SET status = 'past_due', updated_at = ? WHERE customer_id = ?")
        .bind(new Date().toISOString(), reduced.customerId).run();
      const row = await env.DB.prepare("SELECT email FROM subscriptions WHERE customer_id = ?").bind(reduced.customerId).first();
      if (row && deps.sendMail) {
        await deps.sendMail(env, { to: row.email, subject: "AccessWeave payment problem", text: `Your AccessWeave subscription payment failed and the subscription is now past due. Update your payment method to keep monitoring uninterrupted: ${new URL(request.url).origin}/#pricing` }).catch(() => {});
      }
      // Pause monitors while past due? Keep scanning but stop claiming active
      // status: entitlement (limitForSubscription) already treats past_due as 0.
    } else if (reduced.action === "partial_refund") {
      // Intentional no-op for entitlements: partial refunds don't change
      // subscription state. (Recorded here so the behavior is explicit,
      // not an oversight — a later full refund/cancel event still unwinds.)
    } else if (reduced.action === "cancel") {
      await env.DB.prepare("UPDATE subscriptions SET status = 'canceled', updated_at = ? WHERE customer_id = ?")
        .bind(new Date().toISOString(), reduced.customerId).run();
      const row = await env.DB.prepare("SELECT email FROM subscriptions WHERE customer_id = ?").bind(reduced.customerId).first();
      if (row) {
        await env.DB.prepare("UPDATE monitors SET status = 'paused' WHERE email = ? AND status = 'active'").bind(row.email).run();
      }
    }
  } catch (e) {
    // Acknowledge with 500 so Stripe retries (idempotent handlers above).
    return failResp(500, "Webhook processing failed; retrying is safe.", "WEBHOOK_PROCESSING_FAILED");
  }
  return jsonResponse({ ok: true, received: true, action: reduced.action });
}
