// lib/stores.js
// The Shopify stores (brands) this bot serves. Auralivin and Lovtail share ONE
// WhatsApp number (Bobells has its own - see its entry below), so incoming chats aren't tied to a brand - order lookups
// and AI answers check every store. Outgoing messages (order confirmations,
// COD, cart reminders) come from a specific store's webhook/sweep and use
// that brand's name and templates.
//
// Each store is configured with env vars (Render > Environment):
//
//   Auralivin (no prefix, as before):
//     SHOPIFY_STORE_DOMAIN       yiu5wf-1t.myshopify.com
//     SHOPIFY_ADMIN_API_TOKEN    shpat_...         (or the two below)
//     SHOPIFY_CLIENT_ID / SHOPIFY_CLIENT_SECRET     (Dev Dashboard app)
//     SHOPIFY_WEBHOOK_SECRET     signing secret of the store's webhooks
//
//   Lovtail (LOVTAIL_ prefix):
//     LOVTAIL_SHOPIFY_STORE_DOMAIN     b51150-ff.myshopify.com
//     LOVTAIL_SHOPIFY_ADMIN_API_TOKEN  (or LOVTAIL_SHOPIFY_CLIENT_ID +
//                                       LOVTAIL_SHOPIFY_CLIENT_SECRET)
//     LOVTAIL_SHOPIFY_WEBHOOK_SECRET
//
// With a Dev Dashboard app, give its Client ID + Client secret instead of a
// token: the bot then gets (and renews every 24h) its own access token using
// Shopify's client-credentials grant. That only works when the app and the
// store are in the same Shopify organization.

const { createShopify } = require('./shopify');
const whatsapp = require('./whatsapp');

const env = process.env;

function strip(url) {
  return String(url || '').replace(/\/$/, '');
}

const DEFINITIONS = [
  {
    key: 'auralivin',
    name: 'Auralivin',
    domain: env.SHOPIFY_STORE_DOMAIN,
    token: env.SHOPIFY_ADMIN_API_TOKEN,
    clientId: env.SHOPIFY_CLIENT_ID,
    clientSecret: env.SHOPIFY_CLIENT_SECRET,
    webhookSecret: env.SHOPIFY_WEBHOOK_SECRET,
    publicUrl: strip(env.STORE_PUBLIC_URL || 'https://auralivin.com'),
    knowledgeFile: 'knowledge.md',
    about: 'home décor, marble serveware, furniture (tables, desks, seating, storage, mirrors) and pet products',
    codTemplate: env.COD_TEMPLATE_NAME || 'cod_order_confirmation',
    // Abandoned-cart sequence (lib/abandonedCart.js): one template per step.
    cartTemplates: [env.CART_TEMPLATE_NAME || 'abandoned_cart_reminder'],
    orderConfirmTemplate: 'order_confirmation',
    wa: whatsapp.DEFAULT_NUMBER,
  },
  {
    key: 'lovtail',
    name: 'Lovtail',
    domain: env.LOVTAIL_SHOPIFY_STORE_DOMAIN,
    token: env.LOVTAIL_SHOPIFY_ADMIN_API_TOKEN,
    clientId: env.LOVTAIL_SHOPIFY_CLIENT_ID,
    clientSecret: env.LOVTAIL_SHOPIFY_CLIENT_SECRET,
    webhookSecret: env.LOVTAIL_SHOPIFY_WEBHOOK_SECRET,
    publicUrl: strip(env.LOVTAIL_STORE_PUBLIC_URL || 'https://www.lovtail.com'),
    knowledgeFile: 'knowledge-lovtail.md',
    about: 'pet products: pet beds, sofas, tents, mats, feeders, accessories and pet food',
    codTemplate: env.LOVTAIL_COD_TEMPLATE_NAME || 'cod_order_confirmation_lovtail',
    // Abandoned-cart sequence: ~1h, ~24h later, ~48h later (with LOVTAIL20).
    cartTemplates: [
      env.LOVTAIL_CART_TEMPLATE_NAME || 'abandoned_cart_reminder_lovtail',
      env.LOVTAIL_CART_TEMPLATE_2 || 'abandoned_cart_followup_lovtail',
      env.LOVTAIL_CART_TEMPLATE_3 || 'abandoned_cart_offer_lovtail',
    ],
    orderConfirmTemplate: 'order_confirmation',
    wa: whatsapp.DEFAULT_NUMBER,
    razorpayKey: env.RAZORPAY_ABANDONED_KEY,
  },
  {
    // Bobells has its OWN WhatsApp number (its own WhatsApp account in Meta),
    // so its chats, menu and AI answers are only about Bobells.
    //   BOBELLS_WHATSAPP_PHONE_NUMBER_ID  phone number id of +91 91932 21469
    //   BOBELLS_WHATSAPP_TOKEN            optional, defaults to WHATSAPP_TOKEN
    //   BOBELLS_SHOPIFY_STORE_DOMAIN      kfbnyg-pn.myshopify.com
    //   BOBELLS_SHOPIFY_CLIENT_ID / BOBELLS_SHOPIFY_CLIENT_SECRET (or _ADMIN_API_TOKEN)
    //   BOBELLS_SHOPIFY_WEBHOOK_SECRET    only if Bobells order webhooks are added
    //   BOBELLS_SHIPROCKET_EMAIL / _PASSWORD  optional: live tracking in order replies
    //   BOBELLS_RAZORPAY_ABANDONED_KEY    secret in Bobells' Razorpay webhook URL
    key: 'bobells',
    name: 'Bobells',
    domain: env.BOBELLS_SHOPIFY_STORE_DOMAIN,
    token: env.BOBELLS_SHOPIFY_ADMIN_API_TOKEN,
    clientId: env.BOBELLS_SHOPIFY_CLIENT_ID,
    clientSecret: env.BOBELLS_SHOPIFY_CLIENT_SECRET,
    webhookSecret: env.BOBELLS_SHOPIFY_WEBHOOK_SECRET,
    // Shiprocket API user (Settings > API Users) for live courier status.
    shiprocket: { email: env.BOBELLS_SHIPROCKET_EMAIL, password: env.BOBELLS_SHIPROCKET_PASSWORD },
    publicUrl: strip(env.BOBELLS_STORE_PUBLIC_URL || 'https://www.bobells.com'),
    knowledgeFile: 'knowledge-bobells.md',
    about: 'kids furniture and decor: kids sofas and chairs, table and chair sets, teepee tents, baby nests, blankets and bed protectors',
    codTemplate: env.BOBELLS_COD_TEMPLATE_NAME || 'cod_order_confirmation_bobells',
    cartTemplates: [
      env.BOBELLS_CART_TEMPLATE_NAME || 'abandoned_cart_reminder_bobells',
      env.BOBELLS_CART_TEMPLATE_2 || 'abandoned_cart_followup_bobells',
      env.BOBELLS_CART_TEMPLATE_3 || 'abandoned_cart_offer_bobells',
    ],
    // plainText: Bobells messages never contain emojis (user's rule, 16 Dec 2026).
    wa: { phoneNumberId: env.BOBELLS_WHATSAPP_PHONE_NUMBER_ID, token: env.BOBELLS_WHATSAPP_TOKEN, plainText: true },
    razorpayKey: env.BOBELLS_RAZORPAY_ABANDONED_KEY,
    // Bobells only messages COD orders (to confirm them). Prepaid orders get
    // no WhatsApp confirmation unless this template is created and set.
    orderConfirmTemplate: env.BOBELLS_ORDER_CONFIRM_TEMPLATE || null,
    // Sent when Shopify marks the order shipped (routes/shopifyWebhook.js).
    shipTemplate: env.BOBELLS_SHIP_TEMPLATE || 'shipping_update_bobells',
    rulesFile: 'autoReplyRules-bobells',
    liveOffers: true, // the AI knows the automatic discounts running now
    aiPhotos: true, // the AI may send a product's photo with its answer
    aiRules: `- BABY SAFETY: hand off (handoff = true) every question about whether something is safe for a baby or child, about sleeping in a baby nest (overnight, unsupervised, co-sleeping), about a baby's health, allergy, injury or medical condition, and any report that a child was hurt. Never say that a product is safe for sleep, prevents anything, or is medically recommended, even if the product text suggests it.
- Sizes, ages, weight limits, washing and assembly: answer only when that exact product's details say so. Different products differ.
- Warranty: Bobells has given you no warranty terms, so hand off warranty questions.
- Offers: mention only offers listed under OFFERS RUNNING NOW, with their end date if there is one. Never work out a final price after offers; say the cart shows it. Never give out coupon codes.`,
  },
];

// A store without its own WhatsApp number set up yet (Bobells before
// BOBELLS_WHATSAPP_PHONE_NUMBER_ID is in Render) is left out completely, so
// nothing is ever sent for it from another brand's number.
const ALL = DEFINITIONS.filter((d) => d.wa === whatsapp.DEFAULT_NUMBER || (d.wa && d.wa.phoneNumberId)).map((d) => ({
  ...d,
  shopify: createShopify(d),
  /** Run fn with this store's WhatsApp number as the sender. */
  send: (fn) => whatsapp.withNumber(d.wa, fn),
}));

/**
 * Brands on the WhatsApp number currently in use (inside a chat on the
 * Bobells number: only Bobells). Outside any number (sweeps, startup): all.
 */
function all() {
  const current = whatsapp.currentPhoneNumberId();
  if (!current) return ALL;
  return ALL.filter((s) => String(s.wa.phoneNumberId || '') === current);
}

/** Stores the bot can call the Shopify Admin API for (same number rule as all()). */
function connected() {
  return all().filter((s) => s.shopify.isConfigured());
}

/** Every brand, whatever number is in use. */
function everyStore() {
  return ALL;
}

/** Store whose Razorpay abandoned-cart key this is, or null. */
function byRazorpayKey(given) {
  return ALL.find((s) => s.razorpayKey && keysMatch(given, s.razorpayKey)) || null;
}

function keysMatch(given, expected) {
  if (!given || !expected) return false;
  const a = Buffer.from(String(given));
  const b = Buffer.from(String(expected));
  return a.length === b.length && require('crypto').timingSafeEqual(a, b);
}

/** Auto-reply menu for the number in use (config/autoReplyRules*.js). */
function rules() {
  const file = all()[0]?.rulesFile || 'autoReplyRules';
  return require(`../config/${file}`);
}

function byKey(key) {
  return ALL.find((s) => s.key === key) || null;
}

/** Store for an incoming Shopify webhook (X-Shopify-Shop-Domain header). */
function byShopDomain(domain) {
  const d = String(domain || '').toLowerCase();
  return ALL.find((s) => s.domain && s.domain.toLowerCase() === d) || null;
}

function primary() {
  return all()[0] || ALL[0];
}

/** "Auralivin & Lovtail" (or "Bobells") - brands on the number in use. */
function brandNames() {
  return all().map((s) => s.name).join(' & ');
}

module.exports = { all, connected, everyStore, byKey, byShopDomain, byRazorpayKey, primary, brandNames, rules };
