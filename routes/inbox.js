// routes/inbox.js
// Web inbox for a store's WhatsApp chats: read every conversation and answer
// customers (especially the ones who asked for an agent) from a browser.
//
//   GET  /inbox/bobells                          the inbox page
//   GET  /inbox/bobells/api/chats                chat list
//   GET  /inbox/bobells/api/chats/:customer      one conversation
//   POST /inbox/bobells/api/chats/:customer/reply   { text }
//   POST /inbox/bobells/api/chats/:customer/bot     { on: true|false }
//   POST /inbox/bobells/api/chats/:customer/done
//   GET  /inbox/bobells/api/media/:id            customer's photo / voice note / file
//
// Protected by a password per store, set in Render > Environment:
//   BOBELLS_INBOX_PASSWORD   (store key in capitals + _INBOX_PASSWORD)
// The browser asks for it (any user name). Without it the inbox is off.

const express = require('express');
const crypto = require('crypto');
const router = express.Router();
const stores = require('../lib/stores');
const whatsapp = require('../lib/whatsapp');
const inbox = require('../lib/inbox');
const webhook = require('./webhook');

const WINDOW_MS = 24 * 60 * 60 * 1000;

function passwordFor(store) {
  return process.env[`${store.key.toUpperCase()}_INBOX_PASSWORD`] || '';
}

function sameText(a, b) {
  const x = crypto.createHash('sha256').update(String(a)).digest();
  const y = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(x, y);
}

// Find the store and check the password (HTTP Basic auth).
router.use('/:store', (req, res, next) => {
  const store = stores.byKey(req.params.store);
  const password = store && passwordFor(store);
  if (!store || !store.wa?.phoneNumberId || !password) return res.status(404).send('Inbox is not set up.');
  const header = req.headers.authorization || '';
  const given = header.startsWith('Basic ') ? Buffer.from(header.slice(6), 'base64').toString().split(':').slice(1).join(':') : '';
  if (!given || !sameText(given, password)) {
    res.set('WWW-Authenticate', `Basic realm="${store.name} inbox", charset="UTF-8"`);
    return res.status(401).send('Password needed.');
  }
  req.store = store;
  req.phoneId = String(store.wa.phoneNumberId);
  res.set('Cache-Control', 'no-store');
  next();
});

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
  res.json({ store: req.store.name, chats: inbox.list(req.phoneId).map(summary) });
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
    const e = err.response?.data?.error;
    console.error('[inbox] reply failed:', e || err.message);
    let message = e?.error_data?.details || e?.message || err.message;
    if (e?.code === 131047) message = 'More than 24 hours since the customer last wrote. WhatsApp only allows a template message now.';
    res.status(502).json({ error: message });
  }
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

router.get('/:store', (req, res) => {
  res.type('html').send(PAGE.replace(/__STORE_NAME__/g, req.store.name).replace(/__STORE_KEY__/g, req.store.key));
});

const PAGE = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>__STORE_NAME__ inbox</title>
<style>
  * { box-sizing: border-box; }
  body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #f0f2f5; color: #111b21; height: 100vh; display: flex; flex-direction: column; }
  header { background: #075e54; color: #fff; padding: 12px 16px; display: flex; align-items: center; gap: 12px; }
  header h1 { font-size: 17px; margin: 0; flex: 1; }
  header label { font-size: 13px; display: flex; gap: 6px; align-items: center; cursor: pointer; }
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
</header>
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
    <div id="compose">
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
  const src = BASE + '/media/' + m.mediaId;
  if (m.type === 'image' || m.type === 'sticker') return '<a href="' + src + '" target="_blank"><img src="' + src + '" alt="photo"></a>';
  if (m.type === 'audio') return '<audio controls src="' + src + '"></audio>';
  if (m.type === 'video') return '<video controls src="' + src + '"></video>';
  return '<a href="' + src + '" target="_blank">Open ' + esc(m.type) + '</a>';
}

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
  document.getElementById('send').disabled = !c.canReply;
  const box = document.getElementById('msgs');
  const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 60;
  box.innerHTML = c.messages.map(m => {
    const who = m.dir === 'in' ? '' : (m.by === 'agent' ? 'You' : 'Bot');
    const body = (m.mediaId ? mediaHtml(m) : '') + (m.text ? '<div>' + esc(m.text) + '</div>' : (!m.mediaId && m.type !== 'text' ? '<div>[' + esc(m.type) + ']</div>' : ''));
    return '<div class="msg ' + m.dir + (m.by === 'bot' ? ' bot' : '') + '">' + body + '<div class="meta">' + (who ? who + ' · ' : '') + when(m.at) + '</div></div>';
  }).join('');
  if (atBottom || box.dataset.c !== c.customer) box.scrollTop = box.scrollHeight;
  box.dataset.c = c.customer;
}

async function openChat(customer) {
  current = customer;
  document.body.classList.add('open');
  try { currentData = await api('/chats/' + customer); renderChat(); } catch (e) { alert(e.message); }
  loadList();
}

async function refreshChat() {
  if (!current) return;
  try { currentData = await api('/chats/' + current); renderChat(); } catch (e) {}
}

document.getElementById('send').onclick = async () => {
  const t = document.getElementById('text');
  const text = t.value.trim();
  if (!text || !current) return;
  const btn = document.getElementById('send');
  btn.disabled = true;
  try {
    await api('/chats/' + current + '/reply', { method: 'POST', body: JSON.stringify({ text }) });
    t.value = '';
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
document.getElementById('back').onclick = () => { document.body.classList.remove('open'); current = null; renderList(); };
document.getElementById('onlyAgent').onchange = renderList;

loadList();
setInterval(() => { loadList(); refreshChat(); }, 8000);
</script>
</body>
</html>`;

module.exports = router;
