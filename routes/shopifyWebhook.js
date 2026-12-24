// routes/shopifyWebhook.js
// Receives Shopify order webhooks and sends WhatsApp notifications:
//   - to the customer (order confirmation / shipping update), if they have
//     a phone number on the order and it's in a sendable format
//   - to the store owner's WhatsApp, as an internal "new order" alert
//
// Setup in Shopify Admin: Settings > Notifications > Webhooks > Create webhook
//   Event: "Order creation"   -> URL: https://YOUR_HOST/webhook/shopify/orders
//   Event: "Order fulfillment" (or "Fulfillment creation") -> URL: https://YOUR_HOST/webhook/shopify/fulfillment
//   Format: JSON
// Copy the "Signing secret" shown there into SHOPIFY_WEBHOOK_SECRET in .env
// (Lovtail's store: LOVTAIL_SHOPIFY_WEBHOOK_SECRET). Both stores post to the
// same URLs; the X-Shopify-Shop-Domain header + signature tell us which
// brand the order belongs to (see lib/stores.js).
//
// Requires approved WhatsApp templates named "order_confirmation" and
// "shipping_update" (create + submit these in WhatsApp Manager > Message
// templates). Adjust the template names/variables below to match exactly
// what you get approved. Bobells has its own shipping template with 4
// variables (shipTemplate in lib/stores.js, see shippingMessage below).

const express = require('express');
const crypto = require('crypto');
const whatsapp = require('../lib/whatsapp');
const cod = require('../lib/cod');
const stores = require('../lib/stores');

const router = express.Router();

const OWNER_NUMBERS = (process.env.STORE_OWNER_WHATSAPP_NUMBERS || '')
  .split(',')
  .map((n) => n.trim())
  .filter(Boolean);

// Shopify can deliver the same event more than once - it retries when our
// server is slow to answer (Render cold start), and a store with two
// "Order creation" webhooks registered sends every order twice. Render's
// logs showed customers getting the same order confirmation 2-3 times.
// Remember recently handled ids so each event is only acted on once.
const recentlyHandled = new Set();
function alreadyHandled(key) {
    if (recentlyHandled.has(key)) return true;
    recentlyHandled.add(key);
    if (recentlyHandled.size > 1000) {
          recentlyHandled.delete(recentlyHandled.values().next().value);
    }
    return false;
}

// Shopify sends the raw body signed with HMAC-SHA256; body-parser must give
// us the raw buffer here (see server.js, which mounts this route with
// express.raw before the JSON parser runs).
function hmacMatches(secret, req, hmacHeader) {
    if (!secret) return false;
    const digest = crypto
      .createHmac('sha256', secret)
      .update(req.body) // raw Buffer
    .digest('base64');
    try {
          return crypto.timingSafeEqual(Buffer.from(digest), Buffer.from(hmacHeader));
    } catch {
          return false; // length mismatch etc.
    }
}

// Returns the store (brand) this webhook came from, or null if the
// signature doesn't match any store's secret.
function verifiedStore(req) {
    const hmacHeader = req.get('X-Shopify-Hmac-Sha256');
    if (!hmacHeader) return null;
    const byDomain = stores.byShopDomain(req.get('X-Shopify-Shop-Domain'));
    if (byDomain) return hmacMatches(byDomain.webhookSecret, req, hmacHeader) ? byDomain : null;
    // Unknown/missing domain header: accept whichever store's secret matches.
    return stores.all().find((st) => hmacMatches(st.webhookSecret, req, hmacHeader)) || null;
}

// Normalize a Shopify phone string to WhatsApp's expected "countrycode+number"
// digits-only format. Uses the shared helper in lib/cod.js, which adds India's
// "91" to bare 10-digit numbers - without it, shipping updates were going to
// numbers like "8882601193" that WhatsApp can't deliver to.
const normalizePhone = cod.normalizePhone;

router.post('/orders', async (req, res) => {
    const store = verifiedStore(req);
    if (!store) {
          console.warn('[shopify] Invalid HMAC signature on /orders webhook.');
          return res.sendStatus(401);
    }
    res.sendStatus(200); // ack fast, process after
    return store.send(async () => {

              let order;
    try {
          order = JSON.parse(req.body.toString('utf8'));
    } catch (e) {
          console.error('[shopify] Failed to parse order payload:', e.message);
          return;
    }
    if (alreadyHandled(`${store.key}:order:${order.id}`)) {
          console.log(`[shopify] Duplicate order webhook for ${order.name} - ignoring.`);
          return;
    }

              const orderNumber = order.name || `#${order.order_number}`;
    const total = order.total_price ? `${order.currency} ${order.total_price}` : 'N/A';
    const customerName = order.customer?.first_name || 'there';
    const customerPhone = normalizePhone(order.phone || order.customer?.phone || order.shipping_address?.phone);

              // 1) Notify the customer. COD orders get a "please confirm your
              //    order" message with Confirm / Cancel buttons instead of the
              //    normal confirmation - see lib/cod.js.
              if (cod.isCodOrder(order)) {
                    try {
                            await cod.sendCodConfirmation(store, order);
                    } catch (err) {
                            console.error(
                                      `[shopify] Failed to send COD confirmation for ${orderNumber}:`,
                                      err.response?.data?.error?.message || err.message
                                    );
                            // Safety net: e.g. the cod_order_confirmation template isn't
                            // approved yet - send the normal order confirmation instead
                            // so the customer still hears from us.
                            if (customerPhone && store.orderConfirmTemplate) {
                                    await whatsapp
                                              .sendTemplate(customerPhone, store.orderConfirmTemplate, 'en_US', [
                                                {
                                                          type: 'body',
                                                          parameters: [
                                                            { type: 'text', text: customerName },
                                                            { type: 'text', text: orderNumber },
                                                            { type: 'text', text: total },
                                                                    ],
                                                },
                                                      ])
                                              .then(() => console.log(`[shopify] Sent normal order confirmation to ${customerPhone} for ${orderNumber} instead`))
                                              .catch((e) => console.error('[shopify] Fallback confirmation failed too:', e.response?.data?.error?.message || e.message));
                            }
                    }
              } else if (customerPhone && !store.orderConfirmTemplate) {
                    console.log(`[shopify] ${store.name}: prepaid order ${orderNumber} - no WhatsApp confirmation for this store.`);
              } else if (customerPhone) {
                    try {
                            await whatsapp.sendTemplate(customerPhone, store.orderConfirmTemplate, 'en_US', [
                              {
                                          type: 'body',
                                          parameters: [
                                            { type: 'text', text: customerName },
                                            { type: 'text', text: orderNumber },
                                            { type: 'text', text: total },
                                                      ],
                              },
                                    ]);
                            console.log(`[shopify] ${store.name}: order confirmation sent to customer ${customerPhone} for ${orderNumber}`);
                    } catch (err) {
                            console.error(
                                      `[shopify] Failed to message customer for ${orderNumber}:`,
                                      err.response?.data?.error?.message || err.message
                                    );
                    }
              } else {
                    console.log(`[shopify] No usable phone on order ${orderNumber} - skipping customer notification.`);
              }

              // 2) Internal alert to the store owner(s) - plain text is fine here since
              //    it's a reply-less internal notice; still needs a template if this
              //    number hasn't messaged the bot in the last 24h, so we default to one.
              // Owner alerts always go out from the main (Auralivin/Lovtail) number,
              // which has the order_confirmation template - also for Bobells orders.
              for (const ownerNumber of OWNER_NUMBERS) {
                    try {
                            await whatsapp.withNumber(whatsapp.DEFAULT_NUMBER, () => whatsapp.sendTemplate(ownerNumber, 'order_confirmation', 'en_US', [
                              {
                                          type: 'body',
                                          parameters: [
                                            { type: 'text', text: `${store.name} Team` },
                                            { type: 'text', text: `NEW ${store.name.toUpperCase()} ORDER ${orderNumber}` },
                                            { type: 'text', text: total },
                                                      ],
                              },
                                    ]));
                    } catch (err) {
                            console.error(
                                      `[shopify] Failed to alert owner ${ownerNumber}:`,
                                      err.response?.data?.error?.message || err.message
                                    );
                    }
              }
    });
});

// Accepts BOTH Shopify payload shapes:
//   - "Fulfillment creation" (fulfillments/create): body is a fulfillment,
//     phone in destination.phone
//   - "Order fulfillment" (orders/fulfilled): body is the whole ORDER, with
//     tracking in order.fulfillments[] and phone on the order/shipping address.
// The stores are registered with "Order fulfillment", and the old code only
// read fulfillment.destination.phone - which an order doesn't have - so every
// shipping update (Shadowfax, manual, Shiprocket...) was skipped.
function shipmentFromPayload(body) {
    const isOrder = Array.isArray(body.fulfillments) || body.line_items && body.order_number;
    if (!isOrder) {
          return {
                  key: `fulfillment:${body.id}`,
                  orderNumber: body.name || `Order ${body.order_id}`,
                  trackingNumber: body.tracking_number || (body.tracking_numbers || [])[0],
                  trackingUrl: body.tracking_url || (body.tracking_urls || [])[0],
                  company: body.tracking_company,
                  phone: body.destination?.phone,
          };
    }
    // Latest fulfillment that has tracking, else the latest one.
    const fs = (body.fulfillments || []).filter((f) => f.status !== 'cancelled');
    const f = [...fs].reverse().find((x) => x.tracking_number || (x.tracking_numbers || []).length) || fs[fs.length - 1] || {};
    return {
          key: f.id ? `fulfillment:${f.id}` : `order-fulfilled:${body.id}`,
          orderNumber: body.name || `#${body.order_number}`,
          trackingNumber: f.tracking_number || (f.tracking_numbers || [])[0],
          trackingUrl: f.tracking_url || (f.tracking_urls || [])[0],
          company: f.tracking_company,
          phone: body.shipping_address?.phone || body.phone || body.customer?.phone || body.billing_address?.phone,
    };
}

// "Delhivery Surface 20kg" -> "Delhivery": customers don't need the service name.
function courierName(company) {
    const name = String(company || '')
      .replace(/[_]+/g, ' ')
      .replace(/\s+(surface|air|heavy|express)?\s*\d+(\.\d+)?\s*kgs?\b.*$/i, '')
      .replace(/\s+(surface|air)$/i, '')
      .trim();
    return name && !/^other$/i.test(name) ? name : 'our courier partner';
}

// Which template to send for this brand, and its variables. Returns null when
// there is nothing useful to tell the customer yet.
function shippingMessage(store, ship) {
    if (!store.shipTemplate) {
          return { template: 'shipping_update', values: [ship.orderNumber, ship.trackingNumber || 'N/A', ship.trackingUrl || 'N/A'] };
    }
    // Own template: {{1}} order, {{2}} courier, {{3}} tracking number, {{4}} link.
    // Only sent with real tracking, never "N/A".
    if (!ship.trackingNumber || !/^https?:\/\//i.test(ship.trackingUrl || '')) return null;
    return { template: store.shipTemplate, values: [ship.orderNumber, courierName(ship.company), ship.trackingNumber, ship.trackingUrl] };
}

router.post('/fulfillment', async (req, res) => {
    const store = verifiedStore(req);
    if (!store) {
          console.warn('[shopify] Invalid HMAC signature on /fulfillment webhook.');
          return res.sendStatus(401);
    }
    res.sendStatus(200);
    return store.send(async () => {

    let body;
    try {
          body = JSON.parse(req.body.toString('utf8'));
    } catch (e) {
          console.error('[shopify] Failed to parse fulfillment payload:', e.message);
          return;
    }
    const ship = shipmentFromPayload(body);
    const message = shippingMessage(store, ship);
    if (!message) {
          // Not marked as handled: a later event with tracking can still send it.
          console.log(`[shopify] ${store.name}: ${ship.orderNumber} shipped without tracking - no message sent.`);
          return;
    }
    if (alreadyHandled(`${store.key}:${ship.key}`)) {
          console.log(`[shopify] Duplicate fulfillment webhook for ${ship.orderNumber} - ignoring.`);
          return;
    }

    const trackingNumber = ship.trackingNumber || 'N/A';
    const customerPhone = normalizePhone(ship.phone);
    console.log(`[shopify] ${store.name}: fulfillment for ${ship.orderNumber} via ${ship.company || 'unknown carrier'} (AWB ${trackingNumber})`);

    if (!customerPhone) {
          console.log(`[shopify] No usable phone on fulfillment for ${ship.orderNumber} - skipping.`);
          return;
    }

    try {
          await whatsapp.sendTemplate(customerPhone, message.template, 'en_US', [
            {
                      type: 'body',
                      parameters: message.values.map((text) => ({ type: 'text', text: String(text) })),
            },
          ]);
          console.log(`[shopify] ${store.name}: shipping update sent to ${customerPhone} for ${ship.orderNumber}`);
    } catch (err) {
          console.error(
                  `[shopify] Failed to send shipping update for ${ship.orderNumber}:`,
                  err.response?.data?.error?.message || err.message
          );
    }
    });
});

router.shipmentFromPayload = shipmentFromPayload;
router.courierName = courierName;

module.exports = router;
