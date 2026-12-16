// lib/abandonedCart.js
// WhatsApp reminders for customers who left items in their cart.
//
// Every ~10 minutes runAbandonedCartSweep() runs (from the in-server timer
// in server.js, and from GET /cron/abandoned-carts):
//   1. Asks Shopify for open, not-recovered abandoned checkouts created in
//      the last LOOKBACK_HOURS whose last activity was REMIND_AFTER_MINUTES+ ago.
//   2. Each checkout gets up to 3 messages (a "sequence"):
//        step 1  ~1 hour after the customer left   store.cartTemplates[0]
//        step 2  ~24 hours after step 1            store.cartTemplates[1]
//        step 3  ~48 hours after step 1            store.cartTemplates[2]  (discount code)
//      A store with fewer templates simply gets fewer steps.
//   3. The sequence stops as soon as the checkout is completed/recovered
//      (Shopify stops returning it), the phone places any order, or the
//      customer replies STOP.
//   4. Skips a checkout if it has no usable phone, or that phone already
//      started a sequence for another cart in the last 7 days.
//   5. Nothing is sent 9pm-9am IST - due messages wait for the morning.
//
// Stores whose checkout runs on Razorpay Magic Checkout (Lovtail) never get
// Shopify abandoned checkouts. Razorpay posts those carts to
// POST /webhook/razorpay/abandoned (routes/razorpayWebhook.js) about 30 min
// after the shopper goes quiet; addRazorpayCart() saves them and the same
// sweep sends them the same sequence, step 1 ~RZP_STEP1_DELAY_MINUTES later.
//
// Sequence progress and opt-outs are stored in a metafield on this app's
// own installation in Shopify, so a Render restart never causes a repeat.
//
// Every template: Marketing, English US, body {{1}} = first name,
// {{2}} = item summary, one URL button "https://<store domain>/{{1}}" whose
// dynamic suffix = path of the checkout's recovery link.

const whatsapp = require('./whatsapp');
const stores = require('./stores');
const { normalizePhone } = require('./cod');

const TEMPLATE_LANG = process.env.CART_TEMPLATE_LANGUAGE || 'en_US';
const REMIND_AFTER_MINUTES = Number(process.env.CART_REMIND_AFTER_MINUTES || 60);
// Hours after step 1 at which step 2 and step 3 become due.
const STEP_DELAYS_HOURS = [0, Number(process.env.CART_STEP2_HOURS || 24), Number(process.env.CART_STEP3_HOURS || 48)];
const LOOKBACK_HOURS = 96; // step 3 at 48h + up to 12h quiet-hours wait, with margin
const ORDER_LOOKBACK_DAYS = 4;
const PER_PHONE_COOLDOWN_DAYS = 7;
const MAX_SENDS_PER_SWEEP = 20;
const DATA_KEY = 'abandoned_cart';
// Razorpay already waits ~30 min before posting, so step 1 goes ~1h after the shopper left.
const RZP_STEP1_DELAY_MINUTES = Number(process.env.RZP_STEP1_DELAY_MINUTES || 30);
const MAX_RZP_CARTS = 300;

// Opt-out words a customer can reply with.
const STOP_WORDS = ['stop', 'unsubscribe', 'stop promotions', 'stop messages'];

let lastSweepAt = 0;
let sweepRunning = false;
const sentThisProcess = new Set(); // extra in-memory guard: "<checkoutId>#<step>"

function istHour(date = new Date()) {
  // IST = UTC+5:30
  const ist = new Date(date.getTime() + 330 * 60 * 1000);
  return ist.getUTCHours();
}

function itemSummary(checkout) {
  const items = checkout.lineItems?.nodes || [];
  if (!items.length) return 'some items';
  let first = String(items[0].title || 'an item').trim();
  if (first.length > 60) first = `${first.slice(0, 57)}...`;
  // lineItems(first: 3) only tells us "at least 3" - say "more" not a number.
  if (items.length === 1) return first;
  if (items.length === 2) return `${first} and 1 more item`;
  return `${first} and more items`;
}

// The template's button is "https://<domain>/{{1}}", so we pass the
// recovery link's path + query (works whatever domain Shopify reports).
function recoverySuffix(url) {
  try {
    const u = new URL(url);
    return `${u.pathname.replace(/^\//, '')}${u.search}`;
  } catch {
    return null;
  }
}

function pruneData(data) {
  const now = Date.now();
  const sent = {};
  for (const [phone, at] of Object.entries(data.sent || {})) {
    if (now - at < PER_PHONE_COOLDOWN_DAYS * 24 * 3600 * 1000) sent[phone] = at;
  }
  // seq: { [checkoutId]: { phone, step, firstAt, lastAt } }
  const seq = {};
  for (const [id, s] of Object.entries(data.seq || {})) {
    if (s && now - s.firstAt < (LOOKBACK_HOURS + 24) * 3600 * 1000) seq[id] = s;
  }
  // Checkouts reminded by the old single-message version: never message again.
  const checkouts = (data.checkouts || []).slice(-300);
  // rzp: { [token]: { phone, name, items, suffix, at } } - carts posted by Razorpay.
  const rzp = {};
  const recent = Object.entries(data.rzp || {})
    .filter(([, c]) => c && now - c.at < LOOKBACK_HOURS * 3600 * 1000)
    .sort((a, b) => a[1].at - b[1].at)
    .slice(-MAX_RZP_CARTS);
  for (const [token, c] of recent) rzp[token] = c;
  return { sent, seq, checkouts, optOut: data.optOut || [], rzp };
}

async function loadData(shopify) {
  const { ownerId, value } = await shopify.getAppData(DATA_KEY);
  return { ownerId, data: pruneData(value || {}) };
}

// The webhook and the sweep both rewrite the same metafield; run them one
// at a time per store so neither overwrites the other's changes.
const locks = new Map();
function withStoreLock(key, fn) {
  const prev = locks.get(key) || Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  locks.set(key, next.catch(() => {}));
  return next;
}

/**
 * @param {object} [opts]
 * @param {boolean} [opts.dryRun] - work out who WOULD get a message, send nothing.
 */
async function runAbandonedCartSweep({ dryRun = false } = {}) {
  const connected = stores.connected();
  if (!connected.length) return { skipped: 'shopify-not-configured' };
  if (!dryRun && (sweepRunning || Date.now() - lastSweepAt < 60 * 1000)) return { skipped: 'cooldown' };

  const hour = istHour();
  const quietHours = hour < 9 || hour >= 21;
  if (quietHours && !dryRun) return { skipped: 'quiet-hours (9pm-9am IST)' };

  if (!dryRun) {
    lastSweepAt = Date.now();
    sweepRunning = true;
  }
  try {
    const result = {};
    for (const store of connected) {
      result[store.key] = await withStoreLock(store.key, () => store.send(() => sweepStore(store, dryRun))).catch((e) => {
        console.error(`[cart] ${store.name} sweep failed:`, e.message);
        return { error: e.message };
      });
    }
    return result;
  } finally {
    if (!dryRun) sweepRunning = false;
  }
}

async function sweepStore(store, dryRun) {
  const shopify = store.shopify;
  const templates = (store.cartTemplates || []).filter(Boolean);

  const now = Date.now();
  const since = new Date(now - LOOKBACK_HOURS * 3600 * 1000).toISOString();
  const quietBefore = new Date(now - REMIND_AFTER_MINUTES * 60 * 1000).toISOString();
  const checkouts = await shopify.findAbandonedCheckouts(
    `status:open AND recovery_state:not_recovered AND created_at:>='${since}' AND updated_at:<='${quietBefore}'`
  );
  const { ownerId, data } = await loadData(shopify);

  // One list for both sources: Shopify's abandoned checkouts and carts Razorpay posted.
  const carts = [];
  for (const c of [...checkouts].reverse()) {
    carts.push({
      id: c.id,
      source: 'shopify',
      done: Boolean(c.completedAt),
      phone: normalizePhone(c.shippingAddress?.phone || c.billingAddress?.phone),
      name: c.shippingAddress?.firstName || c.billingAddress?.firstName,
      items: itemSummary(c),
      suffix: recoverySuffix(c.abandonedCheckoutUrl),
      ready: true, // the query already only returns carts quiet for REMIND_AFTER_MINUTES
    });
  }
  for (const [token, c] of Object.entries(data.rzp).sort((a, b) => a[1].at - b[1].at)) {
    carts.push({
      id: `rzp:${token}`,
      source: 'razorpay',
      done: false,
      phone: c.phone,
      name: c.name,
      items: c.items,
      suffix: c.suffix,
      ready: now - c.at >= RZP_STEP1_DELAY_MINUTES * 60 * 1000,
    });
  }

  const stats = {
    found: checkouts.length,
    fromRazorpay: Object.keys(data.rzp).length,
    steps: templates.length,
    noPhone: 0,
    alreadyOrdered: 0,
    optedOut: 0,
    otherCartRecently: 0,
    finished: 0,
    notDueYet: 0,
    due: { step1: 0, step2: 0, step3: 0 },
    sent: { step1: 0, step2: 0, step3: 0 },
    failed: 0,
    dryRun,
  };
  if (!carts.length || !templates.length) return stats;

  const orderSince = new Date(now - ORDER_LOOKBACK_DAYS * 24 * 3600 * 1000).toISOString();
  const orderedPhones = new Set(
    (await shopify.orderPhones(`created_at:>='${orderSince}'`)).map(normalizePhone).filter(Boolean)
  );

  const legacyDone = new Set(data.checkouts);
  const optOut = new Set(data.optOut);
  const phonesThisSweep = new Set();
  let sentCount = 0;
  let changed = false;

  // Oldest first, so follow-ups go out before brand-new carts if we hit the cap.
  for (const c of carts) {
    if (c.done || legacyDone.has(c.id)) {
      stats.finished += 1;
      continue;
    }
    const state = data.seq[c.id];
    const phone = state?.phone || c.phone;
    if (!phone) {
      stats.noPhone += 1;
      continue;
    }
    if (optOut.has(phone)) {
      stats.optedOut += 1;
      continue;
    }
    if (orderedPhones.has(phone)) {
      stats.alreadyOrdered += 1;
      continue;
    }

    const step = state ? state.step + 1 : 1; // 1-based step to send next
    if (step > templates.length) {
      stats.finished += 1;
      continue;
    }
    if (state) {
      const dueAt = state.firstAt + STEP_DELAYS_HOURS[step - 1] * 3600 * 1000;
      if (now < dueAt) {
        stats.notDueYet += 1;
        continue;
      }
    } else {
      if (!c.ready) {
        stats.notDueYet += 1;
        continue;
      }
      if ((data.sent[phone] && now - data.sent[phone] < PER_PHONE_COOLDOWN_DAYS * 864e5) ||
        Object.values(data.seq).some((s) => s.phone === phone)) {
        // This phone already started a sequence for a different cart.
        stats.otherCartRecently += 1;
        continue;
      }
    }
    if (phonesThisSweep.has(phone) || sentThisProcess.has(`${c.id}#${step}`)) {
      stats.otherCartRecently += 1;
      continue;
    }
    if (!c.suffix) {
      stats.failed += 1;
      continue;
    }

    stats.due[`step${step}`] += 1;
    phonesThisSweep.add(phone);
    if (dryRun || sentCount >= MAX_SENDS_PER_SWEEP) continue;

    const template = templates[step - 1];
    try {
      await whatsapp.sendTemplate(phone, template, TEMPLATE_LANG, [
        {
          type: 'body',
          parameters: [
            { type: 'text', text: c.name || 'there' },
            { type: 'text', text: c.items || 'some items' },
          ],
        },
        {
          type: 'button',
          sub_type: 'url',
          index: '0',
          parameters: [{ type: 'text', text: c.suffix }],
        },
      ]);
      sentCount += 1;
      stats.sent[`step${step}`] += 1;
      sentThisProcess.add(`${c.id}#${step}`);
      const at = Date.now();
      data.seq[c.id] = { phone, step, firstAt: state?.firstAt || at, lastAt: at };
      if (step === 1) data.sent[phone] = at;
      changed = true;
      console.log(`[cart] ${store.name}: step ${step} (${template}) sent to ${phone} for ${c.id}`);
    } catch (e) {
      stats.failed += 1;
      console.error(
        `[cart] ${store.name}: step ${step} (${template}) failed for ${phone}:`,
        e.response?.data?.error?.message || e.message
      );
    }
  }

  if (changed) {
    await shopify.setAppData(ownerId, DATA_KEY, pruneData(data)).catch((e) =>
      console.error('[cart] Could not save cart-reminder progress:', e.message)
    );
  }
  return stats;
}

// --- Razorpay Magic Checkout abandoned carts -------------------------------

function rzpItemSummary(lineItems) {
  const items = (lineItems || []).filter(Boolean);
  if (!items.length) return 'some items';
  let first = String(items[0].name || items[0].title || 'an item').trim();
  if (first.length > 60) first = `${first.slice(0, 57)}...`;
  if (items.length === 1) return first;
  if (items.length === 2) return `${first} and 1 more item`;
  return `${first} and ${items.length - 1} more items`;
}

// Button suffix for a Razorpay cart. Use the recovery link Razorpay gives when
// it points at the store's own site (the template button is
// "https://<store domain>/{{1}}"); otherwise rebuild the cart with a Shopify
// cart permalink, "cart/<variant>:<qty>,...?storefront=true". storefront=true
// opens the cart page (so Razorpay Magic Checkout is used) instead of
// jumping straight to Shopify's own checkout.
function rzpSuffix(store, payload) {
  const url = payload.abandoned_checkout_url;
  try {
    const host = new URL(url).hostname.toLowerCase().replace(/^www\./, '');
    const own = [store.publicUrl, store.domain && `https://${store.domain}`]
      .filter(Boolean)
      .map((u) => new URL(u).hostname.toLowerCase().replace(/^www\./, ''));
    if (own.includes(host)) return recoverySuffix(url);
  } catch {
    /* fall through */
  }
  const parts = (payload.line_items || [])
    .filter((i) => i && i.variant_id)
    .map((i) => `${String(i.variant_id).replace(/\D/g, '')}:${Math.max(1, Number(i.quantity) || 1)}`)
    .filter((p) => !p.startsWith(':'));
  return parts.length ? `cart/${parts.join(',')}?storefront=true` : null;
}

function rzpPhone(payload) {
  const ship = payload.customer?.Shipping_address || payload.customer?.shipping_address || {};
  return normalizePhone(payload.phone || ship.Phone || ship.phone);
}

/**
 * Saves a cart posted by Razorpay's checkout.abandoned webhook so the sweep
 * can remind it. Returns a short description for the log (no personal data).
 */
async function addRazorpayCart(store, payload) {
  const token = String(payload.cart_token || payload.token || '').trim();
  if (!token) return 'ignored: no cart token';
  const phone = rzpPhone(payload);
  if (!phone) return 'ignored: no usable phone';
  const ship = payload.customer?.Shipping_address || payload.customer?.shipping_address || {};
  const cart = {
    phone,
    name: String(payload.customer?.first_name || ship.First_name || ship.first_name || '').trim().split(/\s+/)[0] || null,
    items: rzpItemSummary(payload.line_items),
    suffix: rzpSuffix(store, payload),
    at: Date.now(),
  };
  return withStoreLock(store.key, async () => {
    const { ownerId, data } = await loadData(store.shopify);
    const existing = data.rzp[token];
    // Same cart posted again (shopper came back and left again): refresh it,
    // but keep its original time once a reminder went out.
    if (existing && data.seq[`rzp:${token}`]) cart.at = existing.at;
    data.rzp[token] = cart;
    await store.shopify.setAppData(ownerId, DATA_KEY, pruneData(data));
    let linkHost = 'none';
    try {
      linkHost = new URL(payload.abandoned_checkout_url).hostname;
    } catch {
      /* no link */
    }
    return `${existing ? 'updated' : 'saved'} cart ${token.slice(0, 8)}… (${(payload.line_items || []).length} items, link host ${linkHost}, button ${cart.suffix ? cart.suffix.split('?')[0].slice(0, 40) : 'NONE'})`;
  });
}

/**
 * Called from the WhatsApp webhook for every text message. If it's an
 * opt-out ("STOP"), records it and returns a confirmation to send;
 * otherwise returns null and the message is handled normally.
 */
async function handleOptOut(from, text) {
  if (!STOP_WORDS.includes(String(text || '').trim().toLowerCase())) return null;
  // One WhatsApp number for every brand - opt out of all of them.
  for (const store of stores.connected()) {
    try {
      const { ownerId, data } = await loadData(store.shopify);
      if (!data.optOut.includes(from)) {
        data.optOut.push(from);
        await store.shopify.setAppData(ownerId, DATA_KEY, data);
      }
    } catch (e) {
      console.error(`[cart] Could not save opt-out in ${store.name}:`, e.message);
    }
  }
  console.log(`[cart] ${from} opted out of cart reminders.`);
  return `Done - you won't get cart reminders or offers from ${stores.brandNames()} on WhatsApp anymore. You can still message us here any time.`;
}

module.exports = { runAbandonedCartSweep, handleOptOut, addRazorpayCart, itemSummary, recoverySuffix, rzpSuffix, istHour };
