// lib/inbox.js
// Keeps recent WhatsApp conversations so the team can read and answer them
// on the web inbox page (routes/inbox.js) - needed for numbers that are on
// the Cloud API only (Bobells), where there is no WhatsApp Business app to
// see chats in.
//
// Chats are keyed like webhook.js chatKey(): "<phone_number_id>:<customer>".
// lib/inboxStore.js saves them, so they survive a restart or redeploy.

const MAX_CHATS_PER_NUMBER = 500;
const MAX_MESSAGES_PER_CHAT = 100;
const KEEP_FOR_MS = 30 * 24 * 60 * 60 * 1000;

const chats = new Map();

// Told about every change, so the chats can be saved (lib/inboxStore.js).
let changeListener = () => {};
function onChange(fn) {
  changeListener = fn;
}
function touch(chat) {
  chat.updatedAt = Date.now();
  changeListener(chat.phoneId);
}

function key(phoneId, customer) {
  return `${phoneId || 'default'}:${customer}`;
}

function getOrCreate(phoneId, customer) {
  const k = key(phoneId, customer);
  let chat = chats.get(k);
  if (!chat) {
    chat = {
      key: k,
      phoneId: String(phoneId || 'default'),
      customer: String(customer),
      name: '',
      messages: [],
      needsAgent: false,
      agentReason: '',
      unread: 0,
      lastAt: 0,
      lastInboundAt: 0,
    };
    chats.set(k, chat);
    trim(chat.phoneId);
  }
  return chat;
}

function add(chat, msg) {
  chat.messages.push({ at: Date.now(), ...msg });
  if (chat.messages.length > MAX_MESSAGES_PER_CHAT) chat.messages.splice(0, chat.messages.length - MAX_MESSAGES_PER_CHAT);
  chat.lastAt = Date.now();
}

// Drop chats older than 30 days, and the oldest ones past the cap.
function trim(phoneId) {
  const now = Date.now();
  const mine = [...chats.values()].filter((c) => c.phoneId === phoneId);
  for (const c of mine) if (c.lastAt && now - c.lastAt > KEEP_FOR_MS) chats.delete(c.key);
  const left = mine.filter((c) => chats.has(c.key)).sort((a, b) => a.lastAt - b.lastAt);
  while (left.length > MAX_CHATS_PER_NUMBER) chats.delete(left.shift().key);
}

/** A message a customer sent us (any type). */
function recordIncoming(phoneId, customer, profileName, message) {
  const chat = getOrCreate(phoneId, customer);
  if (profileName) chat.name = profileName;
  const type = message.type;
  let text = '';
  let mediaId = null;
  if (type === 'text') text = message.text?.body || '';
  else if (type === 'button') text = message.button?.text || message.button?.payload || '';
  else if (type === 'interactive') {
    text = message.interactive?.button_reply?.title || message.interactive?.list_reply?.title || '[button]';
  } else {
    const part = message[type] || {};
    mediaId = part.id || null;
    text = part.caption || part.filename || '';
    if (type === 'location') text = `${part.name || ''} ${part.address || ''} (${part.latitude}, ${part.longitude})`.trim();
  }
  add(chat, { dir: 'in', type, text, mediaId, waId: message.id });
  chat.unread += 1;
  chat.lastInboundAt = Date.now();
  touch(chat);
}

/** A message we sent: by = 'bot' (auto-reply / reminders) or 'agent' (inbox). */
function recordOutgoing(phoneId, customer, text, by = 'bot', type = 'text', { waId = null, mediaId = null, link = null } = {}) {
  const chat = getOrCreate(phoneId, customer);
  const msg = { dir: 'out', type, text: String(text || ''), by, waId };
  if (mediaId) msg.mediaId = mediaId;
  if (link) msg.link = link;
  if (waId && earlyStatuses.has(waId)) {
    Object.assign(msg, earlyStatuses.get(waId));
    earlyStatuses.delete(waId);
  }
  add(chat, msg);
  touch(chat);
}

// Delivery reports from WhatsApp for messages we sent.
const STATUS_RANK = { sent: 1, delivered: 2, read: 3, failed: 4 };
const earlyStatuses = new Map(); // reports that came before the message was recorded
function recordStatus(phoneId, customer, waId, status, error) {
  if (!waId || !STATUS_RANK[status]) return;
  const update = error ? { status, error } : { status };
  const chat = chats.get(key(phoneId, customer));
  const msg = chat && chat.messages.find((m) => m.waId === waId);
  if (!msg) {
    if ((STATUS_RANK[earlyStatuses.get(waId)?.status] || 0) < STATUS_RANK[status]) earlyStatuses.set(waId, update);
    if (earlyStatuses.size > 300) earlyStatuses.delete(earlyStatuses.keys().next().value);
    return;
  }
  if ((STATUS_RANK[msg.status] || 0) >= STATUS_RANK[status]) return;
  Object.assign(msg, update);
  touch(chat);
}

/** Bot paused (time) or running (0) in this chat - saved with the chat. */
function setPaused(chatKey, at) {
  const chat = chats.get(chatKey);
  if (!chat || (chat.pausedAt || 0) === (at || 0)) return;
  chat.pausedAt = at || 0;
  touch(chat);
}

/** All chats of a number, newest first, for saving. */
function exportChats(phoneId) {
  return list(phoneId);
}

/** Merge saved chats into the ones in memory. */
function importChats(phoneId, saved) {
  const same = (m) => m.waId || `${m.at}|${m.dir}|${m.text}`;
  for (const old of saved) {
    if (!old?.customer || Date.now() - (old.lastAt || 0) > KEEP_FOR_MS) continue;
    const k = key(phoneId, old.customer);
    const mine = chats.get(k);
    if (!mine) {
      chats.set(k, { ...old, key: k, phoneId: String(phoneId) });
      continue;
    }
    const [newer, older] = (mine.updatedAt || 0) >= (old.updatedAt || 0) ? [mine, old] : [old, mine];
    const messages = new Map(older.messages.map((m) => [same(m), m]));
    for (const m of newer.messages) messages.set(same(m), m);
    Object.assign(mine, older, newer, {
      key: k,
      phoneId: String(phoneId),
      name: newer.name || older.name,
      lastAt: Math.max(mine.lastAt || 0, old.lastAt || 0),
      lastInboundAt: Math.max(mine.lastInboundAt || 0, old.lastInboundAt || 0),
      messages: [...messages.values()].sort((a, b) => a.at - b.at).slice(-MAX_MESSAGES_PER_CHAT),
    });
  }
  trim(String(phoneId));
}

/** The bot handed this chat to the team (asked for agent, sent a photo, AI unsure). */
function flagAgent(chatKey, reason) {
  const chat = chats.get(chatKey);
  if (!chat) return;
  chat.needsAgent = true;
  chat.agentReason = reason || '';
  touch(chat);
  attention(chatKey);
}

/** Alert the team's phones about this chat (lib/push.js, at most once a minute). */
function attention(chatKey) {
  const chat = chats.get(chatKey);
  if (!chat) return;
  try {
    const store = require('./stores').everyStore().find((s) => String(s.wa?.phoneNumberId || '') === chat.phoneId);
    const last = [...chat.messages].reverse().find((m) => m.dir === 'in');
    const text = last ? last.text || `[${{ image: 'photo', audio: 'voice note', document: 'file' }[last.type] || last.type}]` : '';
    require('./push').alertChat(store, chat, text);
  } catch (e) {
    console.warn('[inbox] alert failed:', e.message);
  }
}

function markDone(chatKey) {
  const chat = chats.get(chatKey);
  if (chat) {
    chat.needsAgent = false;
    chat.agentReason = '';
    touch(chat);
  }
}

function markRead(chatKey) {
  const chat = chats.get(chatKey);
  if (chat && chat.unread) {
    chat.unread = 0;
    touch(chat);
  }
}

function get(chatKey) {
  return chats.get(chatKey) || null;
}

function list(phoneId) {
  return [...chats.values()].filter((c) => c.phoneId === String(phoneId)).sort((a, b) => b.lastAt - a.lastAt);
}

module.exports = { onChange, recordStatus, setPaused, exportChats, importChats, key, recordIncoming, recordOutgoing, flagAgent, attention, markDone, markRead, get, list };
