// lib/inbox.js
// Keeps recent WhatsApp conversations so the team can read and answer them
// on the web inbox page (routes/inbox.js) - needed for numbers that are on
// the Cloud API only (Bobells), where there is no WhatsApp Business app to
// see chats in.
//
// Chats are keyed like webhook.js chatKey(): "<phone_number_id>:<customer>".
// In memory only: a redeploy or restart of the server clears the inbox.

const MAX_CHATS_PER_NUMBER = 500;
const MAX_MESSAGES_PER_CHAT = 100;
const KEEP_FOR_MS = 7 * 24 * 60 * 60 * 1000;

const chats = new Map();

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

// Drop chats older than a week, and the oldest ones past the cap.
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
}

/** A message we sent: by = 'bot' (auto-reply / reminders) or 'agent' (inbox). */
function recordOutgoing(phoneId, customer, text, by = 'bot', type = 'text') {
  const chat = getOrCreate(phoneId, customer);
  add(chat, { dir: 'out', type, text: String(text || ''), by });
}

/** The bot handed this chat to the team (asked for agent, sent a photo, AI unsure). */
function flagAgent(chatKey, reason) {
  const chat = chats.get(chatKey);
  if (!chat) return;
  chat.needsAgent = true;
  chat.agentReason = reason || '';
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
  }
}

function markRead(chatKey) {
  const chat = chats.get(chatKey);
  if (chat) chat.unread = 0;
}

function get(chatKey) {
  return chats.get(chatKey) || null;
}

function list(phoneId) {
  return [...chats.values()].filter((c) => c.phoneId === String(phoneId)).sort((a, b) => b.lastAt - a.lastAt);
}

module.exports = { key, recordIncoming, recordOutgoing, flagAgent, attention, markDone, markRead, get, list };
