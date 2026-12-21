// routes/inbox.js
// Web inbox for a store's WhatsApp chats: read every conversation and answer
// customers (especially the ones who asked for an agent) from a browser.
//
//   GET  /inbox/bobells                          the inbox page
//   GET  /inbox/bobells/api/chats                chat list
//   GET  /inbox/bobells/api/chats/:customer      one conversation
//   POST /inbox/bobells/api/chats/:customer/reply   { text }
//   POST /inbox/bobells/api/chats/:customer/file    a photo, video or PDF (raw body)
//   POST /inbox/bobells/api/chats/:customer/bot     { on: true|false }
//   POST /inbox/bobells/api/chats/:customer/done
//   GET  /inbox/bobells/api/media/:id            customer's photo / voice note / file
//
// Protected by a password per store, set in Render > Environment:
//   BOBELLS_INBOX_PASSWORD   (store key in capitals + _INBOX_PASSWORD)
// The browser asks for it (any user name). Without it the inbox is off.

const express = require('express');
const crypto = require('crypto');
const path = require('path');
const push = require('../lib/push');
const router = express.Router();
const stores = require('../lib/stores');
const whatsapp = require('../lib/whatsapp');
const inbox = require('../lib/inbox');
const webhook = require('./webhook');
const ai = require('../lib/ai');

const WINDOW_MS = 24 * 60 * 60 * 1000;

function passwordFor(store) {
  return process.env[`${store.key.toUpperCase()}_INBOX_PASSWORD`] || '';
}

function sameText(a, b) {
  const x = crypto.createHash('sha256').update(String(a)).digest();
  const y = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(x, y);
}

// Login: the inbox app remembers you for 90 days (a cookie made from the
// password, so changing the password logs every phone out). HTTP Basic auth
// with the password also works, for scripts.
const SESSION_DAYS = 90;
function sessionToken(store, password) {
  return crypto.createHmac('sha256', password).update(`inbox-session:${store.key}`).digest('hex');
}
function cookieName(store) {
  return `inbox_${store.key}`;
}
function readCookie(req, name) {
  const part = (req.headers.cookie || '').split(';').map((c) => c.trim()).find((c) => c.startsWith(name + '='));
  return part ? decodeURIComponent(part.slice(name.length + 1)) : '';
}
function setSession(res, store, password) {
  res.set('Set-Cookie', `${cookieName(store)}=${sessionToken(store, password)}; Path=/inbox/${store.key}; Max-Age=${SESSION_DAYS * 86400}; HttpOnly; Secure; SameSite=Lax`);
}

// Files the phone needs to install the app and show alerts: no login needed
// (they hold nothing private).
const PUBLIC_DIR = path.join(__dirname, '..', 'public', 'inbox');
const ICONS = { '/icon-192.png': 'icon-192.png', '/icon-512.png': 'icon-512.png', '/icon-maskable-512.png': 'icon-maskable-512.png' };

router.use('/:store', express.urlencoded({ extended: false }), (req, res, next) => {
  const store = stores.byKey(req.params.store);
  const password = store && passwordFor(store);
  if (!store || !store.wa?.phoneNumberId || !password) return res.status(404).send('Inbox is not set up.');
  req.store = store;
  req.phoneId = String(store.wa.phoneNumberId);
  res.set('Cache-Control', 'no-store');

  if (ICONS[req.path]) {
    res.set('Cache-Control', 'public, max-age=86400');
    return res.sendFile(path.join(PUBLIC_DIR, ICONS[req.path]));
  }
  if (req.path === '/manifest.webmanifest') return res.type('application/manifest+json').send(manifest(store));
  if (req.path === '/sw.js') return res.type('application/javascript').set('Service-Worker-Allowed', `/inbox/${store.key}`).send(SERVICE_WORKER);

  // Login form posted.
  if (req.method === 'POST' && req.path === '/login') {
    if (sameText(String(req.body?.password || ''), password)) {
      setSession(res, store, password);
      return res.redirect(303, `/inbox/${store.key}`);
    }
    return res.status(401).type('html').send(loginPage(store, 'Wrong password. Try again.'));
  }
  if (req.method === 'POST' && req.path === '/logout') {
    res.set('Set-Cookie', `${cookieName(store)}=; Path=/inbox/${store.key}; Max-Age=0; HttpOnly; Secure; SameSite=Lax`);
    return res.redirect(303, `/inbox/${store.key}`);
  }

  // Already logged in (cookie), or Basic auth.
  const cookie = readCookie(req, cookieName(store));
  if (cookie && sameText(cookie, sessionToken(store, password))) return next();
  const header = req.headers.authorization || '';
  const given = header.startsWith('Basic ') ? Buffer.from(header.slice(6), 'base64').toString().split(':').slice(1).join(':') : '';
  if (given && sameText(given, password)) return next();

  if (req.path.startsWith('/api/')) return res.status(401).json({ error: 'Logged out. Reload the page and log in again.' });
  return res.status(401).type('html').send(loginPage(store, ''));
});

function manifest(store) {
  return JSON.stringify({
    name: `${store.name} Inbox`,
    short_name: `${store.name} Inbox`,
    description: `Answer ${store.name} WhatsApp customers`,
    id: `/inbox/${store.key}`,
    start_url: `/inbox/${store.key}`,
    scope: `/inbox/${store.key}`,
    display: 'standalone',
    orientation: 'portrait',
    background_color: '#ffffff',
    theme_color: '#075e54',
    icons: [
      { src: `/inbox/${store.key}/icon-192.png`, sizes: '192x192', type: 'image/png', purpose: 'any' },
      { src: `/inbox/${store.key}/icon-512.png`, sizes: '512x512', type: 'image/png', purpose: 'any' },
      { src: `/inbox/${store.key}/icon-maskable-512.png`, sizes: '512x512', type: 'image/png', purpose: 'maskable' },
    ],
  });
}

function loginPage(store, error) {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex">
<meta name="theme-color" content="#075e54">
<link rel="manifest" href="/inbox/${store.key}/manifest.webmanifest">
<link rel="icon" href="/inbox/${store.key}/icon-192.png">
<title>${store.name} inbox</title>
<style>body{margin:0;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;background:#f0f2f5;display:flex;align-items:center;justify-content:center;min-height:100vh}
form{background:#fff;padding:28px 24px;border-radius:12px;box-shadow:0 1px 4px rgba(0,0,0,.12);width:min(340px,90vw);text-align:center}
img{width:72px;height:72px}h1{font-size:19px;margin:10px 0 18px}input{width:100%;box-sizing:border-box;font-size:16px;padding:12px;border:1px solid #ccc;border-radius:8px}
button{width:100%;margin-top:12px;font-size:16px;padding:12px;border:0;border-radius:8px;background:#008069;color:#fff}p{color:#b3261e;font-size:14px}</style></head>
<body><form method="post" action="/inbox/${store.key}/login">
<img src="/inbox/${store.key}/icon-192.png" alt=""><h1>${store.name} inbox</h1>
${error ? `<p>${error}</p>` : ''}
<input type="password" name="password" placeholder="Password" autocomplete="current-password" autofocus required>
<button type="submit">Log in</button></form></body></html>`;
}

function chatKey(req) {
  return inbox.key(req.phoneId, String(req.params.customer).replace(/\D/g, ''));
}

function summary(chat) {
  const last = chat.messages[chat.messages.length - 1] || {};
  return {
    customer: chat.customer,
    name: chat.name,
    last: last.text || (last.type && last.type !== 'text' ? `[${last.type}]` : ''),
    lastDir: last.dir,
    lastAt: chat.lastAt,
    unread: chat.unread,
    needsAgent: chat.needsAgent,
    agentReason: chat.agentReason,
    botPaused: webhook.chatState.isPaused(chat.key),
    canReply: Boolean(chat.lastInboundAt) && Date.now() - chat.lastInboundAt < WINDOW_MS,
  };
}

router.get('/:store/api/chats', (req, res) => {
  res.json({ store: req.store.name, chats: inbox.list(req.phoneId).map(summary), aiProblem: ai.problem() });
});

router.get('/:store/api/chats/:customer', (req, res) => {
  const chat = inbox.get(chatKey(req));
  if (!chat) return res.status(404).json({ error: 'No such chat' });
  inbox.markRead(chat.key);
  res.json({ ...summary(chat), messages: chat.messages });
});

router.post('/:store/api/chats/:customer/reply', async (req, res) => {
  const key = chatKey(req);
  const chat = inbox.get(key);
  const text = String(req.body?.text || '').trim();
  if (!chat) return res.status(404).json({ error: 'No such chat' });
  if (!text) return res.status(400).json({ error: 'Type a message first' });
  try {
    await req.store.send(() => whatsapp.sendText(chat.customer, text, { by: 'agent' }));
    webhook.chatState.teamReplied(key, text);
    inbox.markDone(key);
    res.json({ ok: true });
  } catch (err) {
    res.status(502).json({ error: sendError(err) });
  }
});

function sendError(err) {
  const e = err.response?.data?.error;
  console.error('[inbox] reply failed:', e || err.message);
  if (e?.code === 131047) return 'More than 24 hours since the customer last wrote. WhatsApp only allows a template message now.';
  return e?.error_data?.details || e?.message || err.message;
}

function headerText(req, name) {
  try {
    return decodeURIComponent(req.get(name) || '').trim();
  } catch {
    return '';
  }
}

// A photo, video or PDF for the customer. The file is the request body; its
// name and caption come in the X-File-Name / X-Caption headers.
router.post('/:store/api/chats/:customer/file', express.raw({ type: () => true, limit: '17mb' }), async (req, res) => {
  const key = chatKey(req);
  const chat = inbox.get(key);
  if (!chat) return res.status(404).json({ error: 'No such chat' });
  const mimeType = String(req.get('content-type') || '').split(';')[0].trim().toLowerCase();
  const file = Buffer.isBuffer(req.body) ? req.body : null;
  const problem = whatsapp.mediaProblem(mimeType, file?.length);
  if (problem) return res.status(400).json({ error: problem });
  const caption = headerText(req, 'x-caption').slice(0, 1024);
  const filename = headerText(req, 'x-file-name').replace(/[\\/\r\n"]/g, '_').slice(-100);
  try {
    await req.store.send(() => whatsapp.sendMedia(chat.customer, { data: file, mimeType, filename, caption }, { by: 'agent' }));
    webhook.chatState.teamReplied(key, `[sent a ${mimeType.split('/')[0] === 'application' ? 'PDF' : mimeType.split('/')[0]}${caption ? `: ${caption}` : ''}]`);
    inbox.markDone(key);
    res.json({ ok: true });
  } catch (err) {
    res.status(502).json({ error: sendError(err) });
  }
});
// Too big for the limit above.
router.use((err, _req, res, next) => {
  if (err?.type === 'entity.too.large') return res.status(413).json({ error: 'This file is too big. WhatsApp allows photos up to 5 MB and videos up to 16 MB.' });
  return next(err);
});

router.post('/:store/api/chats/:customer/bot', (req, res) => {
  const key = chatKey(req);
  if (!inbox.get(key)) return res.status(404).json({ error: 'No such chat' });
  if (req.body?.on) webhook.chatState.resume(key);
  else webhook.chatState.pause(key);
  res.json({ ok: true, botPaused: webhook.chatState.isPaused(key) });
});

router.post('/:store/api/chats/:customer/done', (req, res) => {
  inbox.markDone(chatKey(req));
  res.json({ ok: true });
});

router.get('/:store/api/media/:id', async (req, res) => {
  const id = String(req.params.id).replace(/\D/g, '');
  const known = inbox.list(req.phoneId).some((c) => c.messages.some((m) => m.mediaId === id));
  if (!known) return res.status(404).send('Not found');
  try {
    const file = await req.store.send(() => whatsapp.downloadMedia(id));
    res.set('Content-Type', file.mimeType);
    res.send(Buffer.from(file.data));
  } catch (err) {
    console.error('[inbox] media download failed:', err.response?.data || err.message);
    res.status(502).send('Could not load this file from WhatsApp.');
  }
});

router.get('/:store/api/push-key', (req, res) => {
  res.json({ publicKey: push.publicKey(req.store), phones: push.count(req.store) });
});

router.post('/:store/api/push-subscribe', express.json(), (req, res) => {
  try {
    const phones = push.subscribe(req.store, req.body);
    res.json({ ok: true, phones });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.post('/:store/api/push-test', async (req, res) => {
  const sent = await push.notify(req.store, {
    title: `${req.store.name} inbox: test alert`,
    body: 'Alerts are working. You will get one like this when a customer needs an agent.',
    tag: 'test',
    url: `/inbox/${req.store.key}`,
  });
  res.json({ ok: true, sent });
});

router.get('/:store', (req, res) => {
  res.type('html').send(PAGE.replace(/__STORE_NAME__/g, req.store.name).replace(/__STORE_KEY__/g, req.store.key));
});

// Service worker: shows the alerts and opens the chat when one is tapped.
const SERVICE_WORKER = `
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', () => {});
self.addEventListener('push', (event) => {
  let d = {};
  try { d = event.data ? event.data.json() : {}; } catch (e) { d = { title: 'Inbox', body: event.data && event.data.text() }; }
  const base = self.registration.scope.replace(/\\/?$/, '/');
  event.waitUntil(self.registration.showNotification(d.title || 'New message', {
    body: d.body || '',
    tag: d.tag || 'inbox',
    renotify: true,
    icon: base + 'icon-192.png',
    badge: base + 'icon-192.png',
    data: { url: d.url || base },
    vibrate: [200, 100, 200],
  }));
});
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = new URL(event.notification.data && event.notification.data.url || self.registration.scope, self.location.origin).href;
  event.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const w of wins) {
      if (w.url.startsWith(self.registration.scope.replace(/\\/$/, ''))) { await w.focus(); w.postMessage({ open: url }); return; }
    }
    await self.clients.openWindow(url);
  })());
});
`;

const PAGE = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>__STORE_NAME__ inbox</title>
<meta name="theme-color" content="#075e54">
<link rel="manifest" href="/inbox/__STORE_KEY__/manifest.webmanifest">
<link rel="icon" href="/inbox/__STORE_KEY__/icon-192.png">
<link rel="apple-touch-icon" href="/inbox/__STORE_KEY__/icon-192.png">
<style>
  * { box-sizing: border-box; }
  body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #f0f2f5; color: #111b21; height: 100vh; display: flex; flex-direction: column; }
  header { background: #075e54; color: #fff; padding: 12px 16px; display: flex; align-items: center; gap: 12px; }
  header h1 { font-size: 17px; margin: 0; flex: 1; }
  header label { font-size: 13px; display: flex; gap: 6px; align-items: center; cursor: pointer; }
  header .hbtn { background: transparent; color: #fff; border: 1px solid rgba(255,255,255,.6); padding: 5px 10px; font-size: 12px; }
  #alertBar { display: none; background: #fff3cd; color: #5c4400; padding: 10px 14px; font-size: 14px; align-items: center; gap: 10px; flex-wrap: wrap; }
  #aiBar { display: none; background: #fde2e1; color: #8c1d18; padding: 10px 14px; font-size: 14px; }
  #alertBar span { flex: 1; min-width: 180px; }
  main { flex: 1; display: flex; min-height: 0; }
  #list { width: 340px; background: #fff; border-right: 1px solid #ddd; overflow-y: auto; }
  .item { padding: 12px 14px; border-bottom: 1px solid #f0f0f0; cursor: pointer; }
  .item:hover, .item.active { background: #f5f6f6; }
  .row { display: flex; justify-content: space-between; gap: 8px; align-items: baseline; }
  .name { font-weight: 600; font-size: 15px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .time { font-size: 12px; color: #667781; white-space: nowrap; }
  .last { font-size: 13px; color: #667781; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; margin-top: 3px; }
  .tag { display: inline-block; font-size: 11px; font-weight: 600; padding: 2px 7px; border-radius: 9px; margin-top: 5px; margin-right: 4px; }
  .tag.agent { background: #fde2e1; color: #b3261e; }
  .tag.paused { background: #fff3cd; color: #7a5b00; }
  .badge { background: #25d366; color: #fff; border-radius: 10px; font-size: 11px; padding: 1px 7px; font-weight: 700; }
  #chat { flex: 1; display: flex; flex-direction: column; min-width: 0; }
  #chathead { background: #fff; padding: 10px 16px; border-bottom: 1px solid #ddd; display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
  #chathead .who { flex: 1; min-width: 150px; }
  #chathead .who b { display: block; }
  #chathead .who small { color: #667781; }
  button { font: inherit; font-size: 13px; padding: 7px 12px; border-radius: 6px; border: 1px solid #c5ccd0; background: #fff; cursor: pointer; }
  button.primary { background: #008069; border-color: #008069; color: #fff; }
  button:disabled { opacity: .5; cursor: default; }
  #back { display: none; }
  #msgs { flex: 1; overflow-y: auto; padding: 16px; background: #efeae2; }
  .msg { max-width: 75%; padding: 7px 10px 5px; border-radius: 8px; margin-bottom: 8px; font-size: 14px; line-height: 1.4; white-space: pre-wrap; word-wrap: break-word; box-shadow: 0 1px .5px rgba(0,0,0,.13); }
  .msg.in { background: #fff; }
  .msg.out { background: #d9fdd3; margin-left: auto; }
  .msg.out.bot { background: #eef3f7; }
  .meta { font-size: 11px; color: #667781; text-align: right; margin-top: 3px; }
  .msg img { max-width: 100%; border-radius: 6px; display: block; }
  .msg audio, .msg video { max-width: 100%; }
  #compose { display: flex; gap: 8px; padding: 10px; background: #f0f2f5; border-top: 1px solid #ddd; }
  #compose textarea { flex: 1; resize: none; height: 46px; padding: 10px; border-radius: 8px; border: 1px solid #ccc; font: inherit; font-size: 14px; }
  #compose #attach { padding: 0; width: 46px; height: 46px; display: flex; align-items: center; justify-content: center; flex: none; }
  #preview { display: none; align-items: center; gap: 10px; padding: 10px 12px; background: #fff; border-top: 1px solid #ddd; font-size: 13px; }
  #preview img, #preview video { width: 64px; height: 64px; object-fit: cover; border-radius: 6px; background: #eee; }
  #preview span { flex: 1; min-width: 0; overflow-wrap: anywhere; }
  .failed { color: #b3261e; font-size: 12px; margin-top: 3px; }
  #note { padding: 6px 12px; font-size: 13px; color: #b3261e; background: #fff; display: none; }
  .empty { color: #667781; text-align: center; margin-top: 40px; font-size: 14px; padding: 0 20px; }
  @media (max-width: 760px) {
    #list { width: 100%; }
    #chat { display: none; }
    body.open #list { display: none; }
    body.open #chat { display: flex; }
    #back { display: inline-block; }
  }
</style>
</head>
<body>
<header>
  <h1>__STORE_NAME__ WhatsApp inbox</h1>
  <label><input type="checkbox" id="onlyAgent"> Needs agent only</label>
  <button class="hbtn" id="installBtn" style="display:none">Install app</button>
  <button class="hbtn" id="testBtn" style="display:none">Test alert</button>
  <form method="post" action="/inbox/__STORE_KEY__/logout" style="margin:0"><button class="hbtn" type="submit">Log out</button></form>
</header>
<div id="aiBar"></div>
<div id="alertBar"><span id="alertText">Get a phone alert when a customer needs an agent.</span><button class="primary" id="alertBtn">Turn on alerts</button></div>
<main>
  <div id="list"><div class="empty">Loading...</div></div>
  <div id="chat">
    <div id="chathead">
      <button id="back">Back</button>
      <div class="who"><b id="who">Pick a chat</b><small id="whoSub"></small></div>
      <button id="botBtn" disabled></button>
      <button id="doneBtn" disabled>Mark done</button>
    </div>
    <div id="msgs"><div class="empty">Chats appear here when customers message __STORE_NAME__. Chats that need a person are marked "Needs agent".</div></div>
    <div id="note"></div>
    <div id="preview"></div>
    <div id="compose">
      <input type="file" id="file" accept="image/*,video/mp4,video/3gpp,application/pdf" hidden>
      <button id="attach" aria-label="Attach a photo, video or PDF" title="Photo, video or PDF" disabled><svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21.4 11.1l-9.2 9.2a6 6 0 0 1-8.5-8.5l9.2-9.2a4 4 0 0 1 5.7 5.7l-9.2 9.2a2 2 0 0 1-2.8-2.8l8.5-8.5"/></svg></button>
      <textarea id="text" placeholder="Type a reply (no emojis are sent for __STORE_NAME__)" disabled></textarea>
      <button class="primary" id="send" disabled>Send</button>
    </div>
  </div>
</main>
<script>
const BASE = location.origin + '/inbox/__STORE_KEY__/api';
let chats = [];
let current = null;
let currentData = null;

function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }
function when(t) {
  if (!t) return '';
  const d = new Date(t), now = new Date();
  const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  return d.toDateString() === now.toDateString() ? time : d.toLocaleDateString([], { day: 'numeric', month: 'short' }) + ' ' + time;
}
function label(c) { return c.name ? c.name + ' (+' + c.customer + ')' : '+' + c.customer; }

async function api(path, opts) {
  const r = await fetch(BASE + path, Object.assign({ headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin' }, opts || {}));
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || ('Error ' + r.status));
  return data;
}

async function loadList() {
  try {
    const data = await api('/chats');
    chats = data.chats;
    const aiBar = document.getElementById('aiBar');
    aiBar.style.display = data.aiProblem ? 'block' : 'none';
    aiBar.textContent = data.aiProblem ? 'The bot cannot answer normal questions right now. ' + data.aiProblem : '';
    renderList();
  } catch (e) { document.getElementById('list').innerHTML = '<div class="empty">' + esc(e.message) + '</div>'; }
}

function renderList() {
  const only = document.getElementById('onlyAgent').checked;
  const shown = chats.filter(c => !only || c.needsAgent);
  const waiting = chats.filter(c => c.needsAgent).length;
  document.title = (waiting ? '(' + waiting + ') ' : '') + '__STORE_NAME__ inbox';
  const el = document.getElementById('list');
  if (!shown.length) { el.innerHTML = '<div class="empty">' + (only ? 'Nobody is waiting for an agent.' : 'No chats yet.') + '</div>'; return; }
  el.innerHTML = shown.map(c =>
    '<div class="item' + (c.customer === current ? ' active' : '') + '" data-c="' + esc(c.customer) + '">' +
      '<div class="row"><span class="name">' + esc(label(c)) + '</span><span class="time">' + when(c.lastAt) + '</span></div>' +
      '<div class="row"><span class="last">' + (c.lastDir === 'out' ? 'You: ' : '') + esc(c.last) + '</span>' + (c.unread ? '<span class="badge">' + c.unread + '</span>' : '') + '</div>' +
      (c.needsAgent ? '<span class="tag agent">Needs agent' + (c.agentReason ? ': ' + esc(c.agentReason) : '') + '</span>' : '') +
      (c.botPaused ? '<span class="tag paused">Bot paused</span>' : '') +
    '</div>').join('');
  el.querySelectorAll('.item').forEach(i => i.onclick = () => openChat(i.dataset.c));
}

function mediaHtml(m) {
  const src = m.link ? esc(m.link) : BASE + '/media/' + m.mediaId;
  if (m.type === 'image' || m.type === 'sticker') return '<a href="' + src + '" target="_blank"><img src="' + src + '" alt="Photo (no longer available if it does not show)"></a>';
  if (m.type === 'audio') return '<audio controls src="' + src + '"></audio>';
  if (m.type === 'video') return '<video controls src="' + src + '"></video>';
  return '<a href="' + src + '" target="_blank">Open ' + esc(m.type) + '</a>';
}

const STATUS = { sent: 'Sent', delivered: 'Delivered', read: 'Read' };
let sending = false;
let stick = false; // scroll down after our own message

function renderChat() {
  const c = currentData;
  document.getElementById('who').textContent = label(c);
  document.getElementById('whoSub').textContent = c.needsAgent ? 'Needs agent' + (c.agentReason ? ': ' + c.agentReason : '') : '';
  const botBtn = document.getElementById('botBtn');
  botBtn.disabled = false;
  botBtn.textContent = c.botPaused ? 'Turn bot back on' : 'Pause bot';
  document.getElementById('doneBtn').disabled = !c.needsAgent;
  const note = document.getElementById('note');
  note.style.display = c.canReply ? 'none' : 'block';
  note.textContent = 'More than 24 hours since this customer last wrote, so WhatsApp will not deliver a normal reply. Wait for them to message again.';
  document.getElementById('text').disabled = !c.canReply;
  document.getElementById('send').disabled = !c.canReply || sending;
  document.getElementById('attach').disabled = !c.canReply || sending;
  const box = document.getElementById('msgs');
  // Redraw only when something changed, so a playing video is not cut off.
  const look = c.customer + JSON.stringify(c.messages);
  if (box.dataset.look === look) return;
  box.dataset.look = look;
  const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 60;
  box.innerHTML = c.messages.map(m => {
    const who = m.dir === 'in' ? '' : (m.by === 'agent' ? 'You' : 'Bot');
    const body = (m.mediaId || m.link ? mediaHtml(m) : '') + (m.text ? '<div>' + esc(m.text) + '</div>' : (!m.mediaId && !m.link && m.type !== 'text' ? '<div>[' + esc(m.type) + ']</div>' : ''));
    return '<div class="msg ' + m.dir + (m.by === 'bot' ? ' bot' : '') + '">' + body + '<div class="meta">' + (who ? who + ' · ' : '') + when(m.at) + (STATUS[m.status] ? ' · ' + STATUS[m.status] : '') + '</div>' + (m.status === 'failed' ? '<div class="failed">Not delivered' + (m.error ? ': ' + esc(m.error) : '') + '</div>' : '') + '</div>';
  }).join('');
  if (atBottom || stick || box.dataset.c !== c.customer) {
    const down = () => { box.scrollTop = box.scrollHeight; };
    down();
    // Photos get their height only once loaded.
    box.querySelectorAll('img').forEach(i => { if (!i.complete) i.addEventListener('load', down, { once: true }); });
  }
  stick = false;
  box.dataset.c = c.customer;
}

async function openChat(customer) {
  if (customer !== current) clearFile();
  current = customer;
  document.body.classList.add('open');
  try { currentData = await api('/chats/' + customer); renderChat(); } catch (e) { alert(e.message); }
  loadList();
}

async function refreshChat() {
  if (!current) return;
  try { currentData = await api('/chats/' + current); renderChat(); } catch (e) {}
}

// ---- Photo, video or PDF to send ----
const MB = 1024 * 1024;
let picked = null; // { blob, name, url }
function clearFile() {
  if (picked) URL.revokeObjectURL(picked.url);
  picked = null;
  const p = document.getElementById('preview');
  p.style.display = 'none'; p.innerHTML = '';
  document.getElementById('file').value = '';
  document.getElementById('text').placeholder = document.getElementById('text').dataset.hint;
}
// Phone photos are often too big (or HEIC): send a normal-size JPG.
async function toJpeg(file) {
  const bmp = await createImageBitmap(file);
  const scale = Math.min(1, 1600 / Math.max(bmp.width, bmp.height));
  const cv = document.createElement('canvas');
  cv.width = Math.round(bmp.width * scale); cv.height = Math.round(bmp.height * scale);
  const g = cv.getContext('2d');
  g.fillStyle = '#fff'; g.fillRect(0, 0, cv.width, cv.height);
  g.drawImage(bmp, 0, 0, cv.width, cv.height);
  return new Promise((ok, no) => cv.toBlob(b => b ? ok(b) : no(new Error('empty')), 'image/jpeg', 0.85));
}
function showPreview(html) {
  const p = document.getElementById('preview');
  p.style.display = 'flex'; p.innerHTML = html;
  const x = document.getElementById('removeFile');
  if (x) x.onclick = clearFile;
}
document.getElementById('text').dataset.hint = document.getElementById('text').placeholder;
document.getElementById('attach').onclick = () => document.getElementById('file').click();
document.getElementById('file').onchange = async (e) => {
  const f = e.target.files[0];
  if (!f) return;
  const chat = current;
  clearFile();
  let blob = f, name = f.name;
  if (f.type.startsWith('image/')) {
    try { blob = await toJpeg(f); name = name.replace(/\\.[^.]*$/, '') + '.jpg'; }
    catch (err) { alert('This photo could not be opened. Try a JPG or PNG photo.'); return; }
  } else if (!['video/mp4', 'video/3gpp', 'application/pdf'].includes(f.type)) {
    alert('Only photos, MP4 videos and PDF files can be sent.'); return;
  }
  if (blob.size > 16 * MB) { alert('This file is ' + Math.round(blob.size / MB) + ' MB. WhatsApp allows up to 16 MB. For a video, trim it or lower its quality first.'); return; }
  if (chat !== current) return;
  picked = { blob, name, url: URL.createObjectURL(blob) };
  const thumb = blob.type.startsWith('image/') ? '<img src="' + picked.url + '" alt="">' : blob.type.startsWith('video/') ? '<video src="' + picked.url + '" muted></video>' : '';
  showPreview(thumb + '<span>' + esc(name) + ' (' + (blob.size < MB ? Math.ceil(blob.size / 1024) + ' KB' : (blob.size / MB).toFixed(1) + ' MB') + ')</span><button id="removeFile">Remove</button>');
  document.getElementById('text').placeholder = 'Add a caption (optional)';
};
async function sendFile() {
  const t = document.getElementById('text'), chat = current, file = picked;
  sending = true;
  document.getElementById('send').disabled = document.getElementById('attach').disabled = true;
  document.getElementById('send').textContent = 'Sending...';
  try {
    await api('/chats/' + chat + '/file', { method: 'POST', body: file.blob, headers: {
      'Content-Type': file.blob.type, 'X-File-Name': encodeURIComponent(file.name), 'X-Caption': encodeURIComponent(t.value.trim()) } });
    if (picked === file) { t.value = ''; clearFile(); }
  } catch (e) { alert('Not sent: ' + e.message); }
  sending = false;
  document.getElementById('send').textContent = 'Send';
  stick = true;
  await refreshChat();
  loadList();
}

document.getElementById('send').onclick = async () => {
  if (sending) return;
  if (picked) return sendFile();
  const t = document.getElementById('text');
  const text = t.value.trim();
  if (!text || !current) return;
  const btn = document.getElementById('send');
  btn.disabled = true;
  try {
    await api('/chats/' + current + '/reply', { method: 'POST', body: JSON.stringify({ text }) });
    t.value = '';
    stick = true;
    await refreshChat();
    loadList();
  } catch (e) { alert('Not sent: ' + e.message); }
  btn.disabled = false;
};
document.getElementById('text').addEventListener('keydown', e => {
  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); document.getElementById('send').click(); }
});
document.getElementById('botBtn').onclick = async () => {
  if (!currentData) return;
  await api('/chats/' + current + '/bot', { method: 'POST', body: JSON.stringify({ on: currentData.botPaused }) }).catch(e => alert(e.message));
  refreshChat(); loadList();
};
document.getElementById('doneBtn').onclick = async () => {
  await api('/chats/' + current + '/done', { method: 'POST' }).catch(e => alert(e.message));
  refreshChat(); loadList();
};
document.getElementById('back').onclick = () => { clearFile(); document.body.classList.remove('open'); current = null; renderList(); };
document.getElementById('onlyAgent').onchange = renderList;

// ---- App install + phone alerts ----
const SCOPE = '/inbox/__STORE_KEY__';
let swReg = null;
function b64ToBytes(b64) {
  const s = atob(b64.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - b64.length % 4) % 4));
  return Uint8Array.from(s, c => c.charCodeAt(0));
}
async function sendSubscription(sub) {
  await api('/push-subscribe', { method: 'POST', body: JSON.stringify(sub.toJSON()) });
  document.getElementById('testBtn').style.display = '';
}
async function setupAlerts(ask) {
  const bar = document.getElementById('alertBar'), txt = document.getElementById('alertText'), btn = document.getElementById('alertBtn');
  if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) {
    bar.style.display = 'flex'; txt.textContent = 'This browser cannot show alerts. On Android, open this page in Chrome.'; btn.style.display = 'none'; return;
  }
  if (Notification.permission === 'denied') {
    bar.style.display = 'flex'; txt.textContent = 'Alerts are blocked. Allow notifications for this app in your phone settings, then reopen it.'; btn.style.display = 'none'; return;
  }
  if (Notification.permission !== 'granted' && !ask) { bar.style.display = 'flex'; return; }
  try {
    if (Notification.permission !== 'granted' && (await Notification.requestPermission()) !== 'granted') { bar.style.display = 'flex'; return; }
    const { publicKey } = await api('/push-key');
    let sub = await swReg.pushManager.getSubscription();
    if (sub && sub.options && sub.options.applicationServerKey) {
      const have = btoa(String.fromCharCode(...new Uint8Array(sub.options.applicationServerKey))).replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/, '');
      if (have !== publicKey) { await sub.unsubscribe(); sub = null; }
    }
    if (!sub) sub = await swReg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToBytes(publicKey) });
    await sendSubscription(sub);
    bar.style.display = 'none';
  } catch (e) {
    bar.style.display = 'flex'; txt.textContent = 'Could not turn on alerts: ' + e.message;
  }
}
document.getElementById('alertBtn').onclick = () => setupAlerts(true);
document.getElementById('testBtn').onclick = async () => {
  try { const r = await api('/push-test', { method: 'POST' }); if (!r.sent) alert('No phone is signed up for alerts yet.'); } catch (e) { alert(e.message); }
};
let installEvent = null;
window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); installEvent = e; document.getElementById('installBtn').style.display = ''; });
document.getElementById('installBtn').onclick = async () => {
  if (!installEvent) return;
  installEvent.prompt(); await installEvent.userChoice; installEvent = null;
  document.getElementById('installBtn').style.display = 'none';
};
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register(SCOPE + '/sw.js', { scope: SCOPE }).then(async (reg) => {
    await navigator.serviceWorker.ready;
    swReg = reg;
    setupAlerts(false);
  }).catch(e => {
    console.warn('service worker', e);
    const bar = document.getElementById('alertBar');
    bar.style.display = 'flex';
    document.getElementById('alertText').textContent = 'Alerts could not start in this browser. On Android, open this page in Chrome.';
    document.getElementById('alertBtn').style.display = 'none';
  });
  navigator.serviceWorker.addEventListener('message', (e) => {
    const c = e.data && e.data.open && new URL(e.data.open).searchParams.get('c');
    if (c) openChat(c);
  });
} else { setupAlerts(false); }

loadList();
const startChat = new URLSearchParams(location.search).get('c');
if (startChat) openChat(startChat.replace(/\\D/g, ''));
setInterval(() => { loadList(); refreshChat(); }, 8000);
</script>
</body>
</html>`;

module.exports = router;
