// lib/inboxStore.js
// Keeps the web inbox (lib/inbox.js) across restarts and redeploys: chats,
// which chats have the bot paused, and the phones signed up for alerts.
//
// Saved in the store's own Shopify, as private data of this bot's app
// (shopify.setAppDataMany - only this app can read it), compressed and cut
// into pieces. Nothing to set up. Photos and videos themselves stay with
// WhatsApp; only their id is saved.
//
// Only stores with an inbox (<STORE>_INBOX_PASSWORD set) are saved.

const zlib = require('zlib');
const crypto = require('crypto');
const inbox = require('./inbox');
const push = require('./push');

const CHUNK_CHARS = 100 * 1000;
const MAX_CHUNKS = 20; // Shopify takes at most 25 values in one save
const SAVE_DELAY_MS = 5000;
const RETRY_MS = 60 * 1000;
const INSTANCE = crypto.randomBytes(6).toString('hex');

const states = new Map(); // store.key -> { store, loaded, savedVersion, timer, busy, dirty }

function pack(value) {
  const text = zlib.gzipSync(JSON.stringify(value)).toString('base64');
  const chunks = [];
  for (let i = 0; i < text.length; i += CHUNK_CHARS) chunks.push(text.slice(i, i + CHUNK_CHARS));
  return chunks;
}

function unpack(chunks) {
  return JSON.parse(zlib.gunzipSync(Buffer.from(chunks.join(''), 'base64')).toString('utf8'));
}

async function load(state, meta) {
  const chunks = [];
  for (let i = 0; i < meta.chunks; i++) {
    const { value } = await state.store.shopify.getAppData(`inbox_${i}`);
    if (!value || value.v !== meta.v) throw new Error('saved chats are being updated');
    chunks.push(value.d);
  }
  const saved = unpack(chunks);
  inbox.importChats(state.phoneId, saved.chats || []);
  push.importSubscriptions(state.store, saved.phones || []);
  onLoaded(inbox.exportChats(state.phoneId));
}

// Read what is saved, if another copy of the server (e.g. the one before a
// redeploy) wrote it since we last looked, and merge it with ours.
async function sync(state) {
  const { ownerId, value: meta } = await state.store.shopify.getAppData('inbox_meta');
  state.ownerId = ownerId;
  if (meta && meta.v !== state.savedVersion) {
    await load(state, meta);
    state.savedVersion = meta.v;
  }
  state.loaded = true;
}

async function save(state) {
  if (state.busy) {
    state.dirty = true;
    return;
  }
  state.busy = true;
  state.dirty = false;
  try {
    // Never save before the earlier chats were read, or they would be lost.
    await sync(state);
    let chats = inbox.exportChats(state.phoneId);
    const phones = push.exportSubscriptions(state.store);
    let chunks = pack({ chats, phones });
    while (chunks.length > MAX_CHUNKS && chats.length > 1) {
      chats = chats.slice(0, Math.floor(chats.length * 0.8)); // newest first: drop the oldest
      chunks = pack({ chats, phones });
    }
    const v = `${INSTANCE}-${Date.now()}`;
    const values = { inbox_meta: { v, chunks: chunks.length, at: new Date().toISOString() } };
    chunks.forEach((d, i) => { values[`inbox_${i}`] = { v, d }; });
    await state.store.shopify.setAppDataMany(state.ownerId, values);
    state.savedVersion = v;
  } catch (e) {
    console.error(`[inbox] ${state.store.name}: chats not saved, will retry:`, e.message);
    schedule(state, RETRY_MS);
  } finally {
    state.busy = false;
    if (state.dirty) schedule(state);
  }
}

function schedule(state, delay = SAVE_DELAY_MS) {
  if (state.timer) return;
  state.timer = setTimeout(() => {
    state.timer = null;
    save(state);
  }, delay);
  if (state.timer.unref) state.timer.unref();
}

/** Something changed in this number's chats (or a phone signed up). */
function changed(phoneId) {
  for (const state of states.values()) {
    if (state.phoneId !== String(phoneId)) continue;
    if (state.busy) state.dirty = true;
    else schedule(state);
  }
}

/**
 * Load the saved chats at startup. Resolves even if Shopify can't be reached.
 * `loaded(chats)` is called after every load (routes/webhook.js restores
 * which chats have the bot paused).
 */
let onLoaded = () => {};
async function start(loaded) {
  if (loaded) onLoaded = loaded;
  inbox.onChange(changed);
  push.onChange((store) => changed(store.wa?.phoneNumberId));
  await Promise.all(
    require('./stores').everyStore().map(async (store) => {
      if (!process.env[`${store.key.toUpperCase()}_INBOX_PASSWORD`] || !store.wa?.phoneNumberId) return;
      if (!store.shopify.isConfigured()) {
        console.warn(`[inbox] ${store.name}: Shopify is not connected, so chats are lost at every restart.`);
        return;
      }
      const state = { store, phoneId: String(store.wa.phoneNumberId), savedVersion: null };
      states.set(store.key, state);
      try {
        await sync(state);
        console.log(`[inbox] ${store.name}: ${inbox.list(state.phoneId).length} saved chats loaded.`);
      } catch (e) {
        console.error(`[inbox] ${store.name}: could not load saved chats, will retry:`, e.message);
        schedule(state, RETRY_MS);
      }
    })
  );
}

/** Save right now (the server is shutting down). */
async function flush() {
  await Promise.all(
    [...states.values()].map((state) => {
      if (!state.timer) return null;
      clearTimeout(state.timer);
      state.timer = null;
      return save(state);
    })
  );
}

module.exports = { start, flush, pack, unpack };
