import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  verifyStripeSignature, buildCheckoutParams, tierForPrice, limitForSubscription,
  reduceEvent, handleCheckout, handleWebhook, billingEnabled,
} from '../src/billing.js';

const ENV = {
  STRIPE_SECRET_KEY: 'sk_test_123',
  STRIPE_WEBHOOK_SECRET: 'whsec_testsecret',
  STRIPE_PRICE_STARTER: 'price_starter',
  STRIPE_PRICE_PRO: 'price_pro',
  BILLING_PRODUCT: 'accessweave',
  DB: null,
};

async function hmacHex(secret, text) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(text));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
async function sign(payload, secret, t = Math.floor(Date.now() / 1000)) {
  const v1 = await hmacHex(secret, `${t}.${payload}`);
  return `t=${t},v1=${v1}`;
}

test('signature verification: valid passes, tampered/stale/missing fail', async () => {
  const payload = JSON.stringify({ id: 'evt_1', type: 'ping' });
  const header = await sign(payload, ENV.STRIPE_WEBHOOK_SECRET);
  assert.equal(await verifyStripeSignature(payload, header, ENV.STRIPE_WEBHOOK_SECRET), true);
  assert.equal(await verifyStripeSignature(payload + 'x', header, ENV.STRIPE_WEBHOOK_SECRET), false);
  const stale = await sign(payload, ENV.STRIPE_WEBHOOK_SECRET, Math.floor(Date.now() / 1000) - 3600);
  assert.equal(await verifyStripeSignature(payload, stale, ENV.STRIPE_WEBHOOK_SECRET), false);
  assert.equal(await verifyStripeSignature(payload, '', ENV.STRIPE_WEBHOOK_SECRET), false);
  assert.equal(await verifyStripeSignature(payload, header, 'wrong-secret'), false);
});

test('checkout params carry mode, price, email, metadata', () => {
  const p = buildCheckoutParams({ email: 'a@b.co', tier: 'pro', env: ENV, origin: 'https://accessweave.org' });
  assert.equal(p.get('mode'), 'subscription');
  assert.equal(p.get('line_items[0][price]'), 'price_pro');
  assert.equal(p.get('customer_email'), 'a@b.co');
  assert.equal(p.get('metadata[product]'), 'accessweave');
  assert.equal(p.get('metadata[tier]'), 'pro');
  assert.match(p.get('success_url'), /billing-success/);
});

test('tier mapping + entitlement limits', () => {
  assert.equal(tierForPrice(ENV, 'price_pro'), 'pro');
  assert.equal(tierForPrice(ENV, 'price_starter'), 'starter');
  assert.equal(tierForPrice(ENV, 'price_other'), null);
  assert.equal(limitForSubscription({ tier: 'starter', status: 'active' }), 1);
  assert.equal(limitForSubscription({ tier: 'pro', status: 'trialing' }), 10);
  assert.equal(limitForSubscription({ tier: 'pro', status: 'past_due' }), 0);
  assert.equal(limitForSubscription({ tier: 'pro', status: 'canceled' }), 0);
  assert.equal(limitForSubscription(null), 0);
  assert.equal(billingEnabled(ENV), true);
  assert.equal(billingEnabled({}), false);
});

test('reduceEvent maps the four lifecycle events', () => {
  assert.equal(reduceEvent({ type: 'checkout.session.completed', data: { object: { customer_details: { email: 'x@y.z' }, customer: 'cus_1', subscription: 'sub_1', metadata: { tier: 'pro' } } } }).action, 'upsert_from_checkout');
  assert.equal(reduceEvent({ type: 'invoice.payment_failed', data: { object: { customer: 'cus_1' } } }).action, 'mark_past_due');
  assert.equal(reduceEvent({ type: 'customer.subscription.deleted', data: { object: { customer: 'cus_1' } } }).action, 'cancel');
  assert.equal(reduceEvent({ type: 'customer.subscription.updated', data: { object: { customer: 'cus_1', status: 'active', current_period_end: 1893456000, items: { data: [{ price: { id: 'price_pro' } }] } } } }).priceId, 'price_pro');
  assert.equal(reduceEvent({ type: 'ping' }).action, 'ignore');
});

test('checkout refuses cleanly when billing is not configured', async () => {
  const res = await handleCheckout(new Request('https://accessweave.org/api/billing/checkout', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'a@b.co', tier: 'starter' }) }), {});
  assert.equal(res.status, 503);
  assert.equal((await res.json()).code, 'BILLING_NOT_CONFIGURED');
});

function fakeDb() {
  const subs = new Map();
  return {
    subs,
    prepare(sql) {
      let args = [];
      const stmt = {
        bind(...a) { args = a; return stmt; },
        async first() {
          if (sql.includes('FROM subscriptions WHERE email')) { const r = subs.get(args[0]); return r ? { ...r } : null; }
          if (sql.includes('SELECT email FROM subscriptions WHERE customer_id')) {
            const r = [...subs.values()].find((s) => s.customer_id === args[0]);
            return r ? { email: r.email } : null;
          }
          return null;
        },
        async run() {
          if (sql.includes('INSERT INTO subscriptions')) {
            const [email, customer_id, subscription_id, price_id, tier, status, current_period_end] = args;
            const prev = subs.get(email) || {};
            subs.set(email, {
              email,
              customer_id: customer_id ?? prev.customer_id ?? null,
              subscription_id: subscription_id ?? prev.subscription_id ?? null,
              price_id: price_id ?? prev.price_id ?? null,
              tier: tier ?? prev.tier ?? null,
              status,
              current_period_end: current_period_end ?? prev.current_period_end ?? null,
            });
          } else if (sql.includes("UPDATE subscriptions SET status = 'past_due'")) {
            for (const s of subs.values()) if (s.customer_id === args[1]) s.status = 'past_due';
          } else if (sql.includes("UPDATE subscriptions SET status = 'canceled'")) {
            for (const s of subs.values()) if (s.customer_id === args[1]) s.status = 'canceled';
          }
          return { success: true };
        }
      };
      return stmt;
    }
  };
}

test('webhook: valid signature activates subscription; bad signature rejected', async () => {
  const db = fakeDb();
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).includes('/v1/subscriptions/sub_1')) {
      return Response.json({ id: 'sub_1', customer: 'cus_9', status: 'active', current_period_end: 1893456000, items: { data: [{ price: { id: 'price_pro' } }] } });
    }
    throw new Error('unexpected fetch ' + url);
  };
  try {
    const env = { ...ENV, DB: db };
    const event = { id: 'evt_1', type: 'checkout.session.completed', data: { object: { customer_details: { email: 'buyer@example.com' }, customer: 'cus_9', subscription: 'sub_1', metadata: { tier: 'pro', product: 'accessweave' } } } };
    const payload = JSON.stringify(event);
    const bad = await handleWebhook(new Request('https://accessweave.org/api/billing/webhook', { method: 'POST', headers: { 'stripe-signature': 't=1,v1=deadbeef' }, body: payload }), env);
    assert.equal(bad.status, 400);
    const good = await handleWebhook(new Request('https://accessweave.org/api/billing/webhook', { method: 'POST', headers: { 'stripe-signature': await sign(payload, ENV.STRIPE_WEBHOOK_SECRET) }, body: payload }), env);
    assert.equal(good.status, 200);
    const row = db.subs.get('buyer@example.com');
    assert.equal(row.tier, 'pro');
    assert.equal(row.status, 'active');
    assert.equal(row.customer_id, 'cus_9');
    assert.equal(limitForSubscription(row), 10);
  } finally { globalThis.fetch = realFetch; }
});

test('webhook: payment_failed marks past_due (entitlement drops to 0)', async () => {
  const db = fakeDb();
  db.subs.set('buyer@example.com', { email: 'buyer@example.com', customer_id: 'cus_9', subscription_id: 'sub_1', price_id: 'price_pro', tier: 'pro', status: 'active', current_period_end: null });
  const env = { ...ENV, DB: db };
  const payload = JSON.stringify({ id: 'evt_2', type: 'invoice.payment_failed', data: { object: { customer: 'cus_9', subscription: 'sub_1' } } });
  const res = await handleWebhook(new Request('https://accessweave.org/api/billing/webhook', { method: 'POST', headers: { 'stripe-signature': await sign(payload, ENV.STRIPE_WEBHOOK_SECRET) }, body: payload }), env);
  assert.equal(res.status, 200);
  assert.equal(db.subs.get('buyer@example.com').status, 'past_due');
  assert.equal(limitForSubscription(db.subs.get('buyer@example.com')), 0);
});
