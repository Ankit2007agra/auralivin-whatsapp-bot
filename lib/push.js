// lib/push.js
// Phone alerts for the web inbox app (routes/inbox.js): when a customer needs
// a person, every phone that turned on alerts in the inbox app gets a
// notification, even with the app closed.
//
// Uses standard Web Push. The signing keys (VAPID) are worked out from the
// store's inbox password, so there is nothing extra to set up and they stay
// the same across restarts. Changing the password changes the keys: then
// open the app once on each phone so it signs up for alerts again.
//
// Phones that signed up are saved with the chats (lib/inboxStore.js), and the
// inbox app signs up again every time it is opened.

const crypto = require('crypto');
const webpush = require('web-push');

const subscriptions = new Map(); // store key -> Map(endpoint -> subscription)
const lastAlert = new Map(); // chat key -> time of last alert (no flood)
const ALERT_GAP_MS = 60 * 1000;

function b64url(buf) {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

const keyCache = new Map();
/** VAPID key pair for a store, derived from its inbox password. */
function keysFor(store) {
  const password = process.env[`${store.key.toUpperCase()}_INBOX_PASSWORD`] || '';
  if (!password) return null;
  const cached = keyCache.get(store.key);
  if (cached && cached.password === password) return cached.keys;
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.setPrivateKey(crypto.createHmac('sha256', password).update(`inbox-vapid:${store.key}`).digest());
  const keys = { publicKey: b64url(ecdh.getPublicKey()), privateKey: b64url(ecdh.getPrivateKey()) };
  keyCache.set(store.key, { password, keys });
  return keys;
}

function publicKey(store) {
  return keysFor(store)?.publicKey || null;
}

function subscribe(store, sub) {
  if (!sub || typeof sub.endpoint !== 'string' || !/^https:\/\//.test(sub.endpoint) || !sub.keys?.p256dh || !sub.keys?.auth) {
    throw new Error('Not a valid push subscription');
  }
  if (!subscriptions.has(store.key)) subscriptions.set(store.key, new Map());
  const list = subscriptions.get(store.key);
  const isNew = !list.has(sub.endpoint);
  list.set(sub.endpoint, { endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth } });
  if (list.size > 20) list.delete(list.keys().next().value);
  if (isNew) changeListener(store);
  return list.size;
}

// Saved across restarts by lib/inboxStore.js, so alerts keep working after a
// redeploy without opening the app again.
let changeListener = () => {};
function onChange(fn) {
  changeListener = fn;
}
function exportSubscriptions(store) {
  return [...(subscriptions.get(store.key)?.values() || [])];
}
function importSubscriptions(store, list) {
  if (!subscriptions.has(store.key)) subscriptions.set(store.key, new Map());
  const mine = subscriptions.get(store.key);
  for (const sub of list) if (sub?.endpoint && !mine.has(sub.endpoint)) mine.set(sub.endpoint, sub);
}

function count(store) {
  return subscriptions.get(store.key)?.size || 0;
}

/** Send an alert to every phone signed up for this store. */
async function notify(store, payload) {
  const keys = keysFor(store);
  const list = subscriptions.get(store.key);
  if (!keys || !list || !list.size) return 0;
  const options = {
    vapidDetails: { subject: store.publicUrl || 'https://www.bobells.com', publicKey: keys.publicKey, privateKey: keys.privateKey },
    TTL: 6 * 60 * 60,
    urgency: 'high',
  };
  let sent = 0;
  await Promise.all(
    [...list.values()].map(async (sub) => {
      try {
        await webpush.sendNotification(sub, JSON.stringify(payload), options);
        sent += 1;
      } catch (err) {
        // 404/410: the phone turned alerts off or uninstalled the app.
        if (err.statusCode === 404 || err.statusCode === 410) list.delete(sub.endpoint);
        else console.warn('[push] alert failed:', err.statusCode || '', err.body || err.message);
      }
    })
  );
  return sent;
}

/** A customer needs a person: alert the team (at most once a minute per chat). */
function alertChat(store, chat, text) {
  if (!chat || !store) return;
  const now = Date.now();
  if (now - (lastAlert.get(chat.key) || 0) < ALERT_GAP_MS) return;
  lastAlert.set(chat.key, now);
  if (lastAlert.size > 1000) lastAlert.delete(lastAlert.keys().next().value);
  const who = chat.name || `+${chat.customer}`;
  notify(store, {
    title: `${store.name}: ${who} needs an agent`,
    body: String(text || chat.agentReason || 'New message').slice(0, 180),
    tag: chat.customer,
    url: `/inbox/${store.key}?c=${chat.customer}`,
  }).catch((e) => console.warn('[push] notify failed:', e.message));
}

module.exports = { onChange, exportSubscriptions, importSubscriptions, publicKey, subscribe, count, notify, alertChat };
