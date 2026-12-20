// lib/whatsapp.js
// Thin wrapper around the Meta WhatsApp Cloud API (Graph API).
// Docs: https://developers.facebook.com/docs/whatsapp/cloud-api/reference/messages
//
// The bot can run more than one WhatsApp number (Auralivin + Lovtail share
// one, Bobells has its own). Every send goes out from the "current" number:
// code that acts for a store wraps its work in withNumber(store.wa, fn), and
// incoming chats are handled inside withNumber(<number that received it>).
// With no current number set, the default WHATSAPP_PHONE_NUMBER_ID is used.

const axios = require('axios');
const { AsyncLocalStorage } = require('async_hooks');

const API_VERSION = process.env.WHATSAPP_API_VERSION || 'v21.0';
const DEFAULT_NUMBER = {
    phoneNumberId: process.env.WHATSAPP_PHONE_NUMBER_ID,
    token: process.env.WHATSAPP_TOKEN,
};

const context = new AsyncLocalStorage();

/**
 * Run fn with `number` ({ phoneNumberId, token }) as the number every
 * message inside it is sent from. A missing token falls back to WHATSAPP_TOKEN
 * (one System User token can cover several WhatsApp accounts).
 */
function withNumber(number, fn) {
    if (!number || !number.phoneNumberId) {
          throw new Error('withNumber: phoneNumberId is not set for this store');
    }
    return context.run(
          { phoneNumberId: String(number.phoneNumberId), token: number.token || DEFAULT_NUMBER.token, plainText: Boolean(number.plainText) },
          fn
    );
}

/** Phone number id messages are currently sent from, or null outside withNumber. */
function currentPhoneNumberId() {
    return context.getStore()?.phoneNumberId || null;
}

// Brands that don't want emojis (Bobells) set plainText on their number.
// Keycap digits like 1️⃣ become plain "1".
function stripEmojis(text) {
    return String(text)
          .replace(/[\p{Extended_Pictographic}\u{FE0F}\u{20E3}]/gu, '')
          .replace(/[ \t]{2,}/g, ' ')
          .replace(/^[ \t]+|[ \t]+$/gm, '')
          .trim();
}

/** True when the number in use sends plain text only (no emojis). */
function isPlainText() {
    return Boolean(context.getStore()?.plainText);
}

function client() {
    const { phoneNumberId, token } = context.getStore() || DEFAULT_NUMBER;
    if (!token || !phoneNumberId) {
          throw new Error(
                  'WHATSAPP_TOKEN and WHATSAPP_PHONE_NUMBER_ID must be set in your .env file'
                );
    }
    return axios.create({
          baseURL: `https://graph.facebook.com/${API_VERSION}/${phoneNumberId}`,
          headers: {
                  Authorization: `Bearer ${token}`,
                  'Content-Type': 'application/json',
          },
          timeout: 15000,
    });
}

/**
 * Send a free-form text message.
 * Only deliverable within the 24-hour customer service window
 * (i.e. as a reply to a message the customer sent you recently).
 */
async function sendText(to, body, { previewUrl = false, by = 'bot' } = {}) {
    const text = isPlainText() ? stripEmojis(body) : body;
    const { data } = await client().post('/messages', {
          messaging_product: 'whatsapp',
          to,
          type: 'text',
          text: { body: text, preview_url: previewUrl },
    });
    logOutgoing(to, text, by, 'text');
    return data;
}

// Every message we send is also kept in the web inbox (lib/inbox.js).
function logOutgoing(to, text, by, type) {
    try {
          require('./inbox').recordOutgoing(currentPhoneNumberId() || 'default', to, text, by, type);
    } catch (e) {
          console.warn('[inbox] could not record outgoing message:', e.message);
    }
}

/**
 * Send a pre-approved message template.
 * Required for any business-initiated message (broadcasts, order alerts)
 * sent outside the 24-hour window. Templates must be created and approved
 * in WhatsApp Manager > Message templates (in the WhatsApp account of the
 * number they're sent from) before use.
 *
 * @param {string} to - recipient phone number, digits only, with country code
 * @param {string} templateName - the approved template's name
 * @param {string} languageCode - e.g. "en_US", "en", "hi"
 * @param {Array}  components - template variable components, e.g.
 *   [{ type: "body", parameters: [{ type: "text", text: "John" }] }]
 */
async function sendTemplate(to, templateName, languageCode = 'en_US', components = []) {
    const { data } = await client().post('/messages', {
          messaging_product: 'whatsapp',
          to,
          type: 'template',
          template: {
                  name: templateName,
                  language: { code: languageCode },
                  components,
          },
    });
    logOutgoing(to, `[Template: ${templateName}]`, 'bot', 'template');
    return data;
}

/** Download a customer's photo / voice note / file (for the web inbox). */
async function downloadMedia(mediaId) {
    const { token } = context.getStore() || DEFAULT_NUMBER;
    const auth = { Authorization: `Bearer ${token}` };
    const meta = await axios.get(`https://graph.facebook.com/${API_VERSION}/${mediaId}`, { headers: auth, timeout: 15000 });
    const file = await axios.get(meta.data.url, { headers: auth, responseType: 'arraybuffer', timeout: 30000 });
    return { mimeType: meta.data.mime_type || file.headers['content-type'] || 'application/octet-stream', data: file.data };
}

/** Mark an incoming message as read (shows blue ticks). */
async function markAsRead(messageId) {
    const { data } = await client().post('/messages', {
          messaging_product: 'whatsapp',
          status: 'read',
          message_id: messageId,
    });
    return data;
}

module.exports = { sendText, sendTemplate, markAsRead, downloadMedia, withNumber, currentPhoneNumberId, isPlainText, stripEmojis, DEFAULT_NUMBER };
