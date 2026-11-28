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
  // Docs show the cart fields at the top level; accept a wrapped
  // { event, payload: {...} } shape too, in case that's what arrives.
  const cart = body.line_items ? body : body.payload?.checkout || body.payload || body;
  if (body.event && body.event !== 'checkout.abandoned') {
    console.log(`[razorpay] Ignoring event ${body.event}.`);
    return;
  }
  try {
    const result = await abandonedCart.addRazorpayCart(store, cart);
    console.log(`[razorpay] ${store.name}: ${result} [fields: ${Object.keys(body).join(',')}]`);
  } catch (e) {
    console.error(`[razorpay] ${store.name}: could not save abandoned cart:`, e.message);
  }
});

module.exports = router;
