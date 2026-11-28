// routes/razorpayWebhook.js
// Receives Razorpay Magic Checkout's "checkout.abandoned" webhook and hands
// the cart to the abandoned-cart sequence (lib/abandonedCart.js).
//
// Lovtail's checkout runs on Razorpay Magic Checkout, so Shopify never
// records its abandoned checkouts and the Shopify-based sweep found nothing.
//
// Setup in Razorpay Dashboard: Magic Checkout > Setup & Settings > Checkout
// Setup > "Enable the Abandoned webhook", URL:
//   https://YOUR_HOST/webhook/razorpay/abandoned/<RAZORPAY_ABANDONED_KEY>
// (Razorpay drops "?query" parameters from this URL, so the key goes in the
// path. ?key=...&store=... still works for manual tests; store defaults to lovtail.)
// Razorpay documents no signature for this webhook, so the secret key in the
// URL is what keeps others from posting fake carts. Without
// RAZORPAY_ABANDONED_KEY set on the server, every request is refused.

const express = require('express');
const crypto = require('crypto');
const stores = require('../lib/stores');
const abandonedCart = require('../lib/abandonedCart');

const router = express.Router();

function keyMatches(given) {
  const expected = process.env.RAZORPAY_ABANDONED_KEY;
  if (!expected || !given) return false;
  const a = Buffer.from(String(given));
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

router.post(['/abandoned', '/abandoned/:key'], async (req, res) => {
  if (!keyMatches(req.params.key || req.query.key)) {
    console.warn('[razorpay] Abandoned-cart webhook with a wrong or missing key - refused.');
    return res.sendStatus(401);
  }
  const store = stores.byKey(String(req.query.store || 'lovtail'));
  if (!store || !store.shopify.isConfigured()) {
    console.warn(`[razorpay] Abandoned-cart webhook for unknown store "${req.query.store}".`);
    return res.sendStatus(404);
  }
  res.sendStatus(200); // ack fast, process after

  const body = req.body || {};
  // Razorpay sends the event as "abandoned_checkout" (its docs say
  // "checkout.abandoned"), wrapped as { event, payload: {...} }. Accept any
  // event with "abandon" in its name and find the cart object wherever it is.
  if (body.event && !/abandon/i.test(String(body.event))) {
    console.log(`[razorpay] Ignoring event ${body.event}.`);
    return;
  }
  const cart = findCart(body);
  if (!cart) {
    console.warn(`[razorpay] ${store.name}: no cart found in payload. Shape: ${shape(body)}`);
    return;
  }
  try {
    const result = await abandonedCart.addRazorpayCart(store, cart);
    console.log(`[razorpay] ${store.name}: ${result} [shape: ${shape(body)}]`);
  } catch (e) {
    console.error(`[razorpay] ${store.name}: could not save abandoned cart:`, e.message);
  }
});

// Depth-first search for the object that looks like the abandoned cart.
function findCart(obj, depth = 0) {
  if (!obj || typeof obj !== 'object' || depth > 5) return null;
  if (Array.isArray(obj.line_items) || obj.cart_token || obj.abandoned_checkout_url) return obj;
  for (const v of Object.values(obj)) {
    const found = findCart(v, depth + 1);
    if (found) return found;
  }
  return null;
}

// Key names only (no values / personal data), for diagnosing new payload shapes.
function shape(obj, depth = 0) {
  if (!obj || typeof obj !== 'object' || depth > 3) return typeof obj;
  if (Array.isArray(obj)) return `[${obj.length ? shape(obj[0], depth + 1) : ''}]`;
  return `{${Object.keys(obj).slice(0, 25).map((k) => `${k}:${shape(obj[k], depth + 1)}`).join(',')}}`;
}

router.findCart = findCart;
module.exports = router;
