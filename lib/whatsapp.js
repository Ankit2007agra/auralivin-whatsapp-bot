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
    logOutgoing(to, text, by, 'text', { waId: data?.messages?.[0]?.id });
    return data;
}

// What WhatsApp accepts, and how big it may be.
const MB = 1024 * 1024;
const MEDIA_TYPES = {
    'image/jpeg': { type: 'image', max: 5 * MB },
    'image/png': { type: 'image', max: 5 * MB },
    'video/mp4': { type: 'video', max: 16 * MB },
    'video/3gpp': { type: 'video', max: 16 * MB },
    'application/pdf': { type: 'document', max: 16 * MB },
};

/** Why this file can't be sent, or null if it can. */
function mediaProblem(mimeType, size) {
    const kind = MEDIA_TYPES[mimeType];
    if (!kind) return 'WhatsApp can only send JPG or PNG photos, MP4 videos and PDF files.';
    if (!size) return 'This file is empty.';
    if (size > kind.max) return `This ${kind.type === 'document' ? 'file' : kind.type} is too big. The limit is ${kind.max / MB} MB.`;
    return null;
}

/** Send a photo, video or PDF (a Buffer). Same 24-hour rule as sendText. */
async function sendMedia(to, { data: file, mimeType, filename = '', caption = '' }, { by = 'bot' } = {}) {
    const problem = mediaProblem(mimeType, file?.length);
    if (problem) throw new Error(problem);
    const { type } = MEDIA_TYPES[mimeType];
    const text = isPlainText() ? stripEmojis(caption) : caption;
    const { phoneNumberId, token } = context.getStore() || DEFAULT_NUMBER;
    const form = new FormData();
    form.append('messaging_product', 'whatsapp');
    form.append('type', mimeType);
    form.append('file', new Blob([file], { type: mimeType }), filename || `file.${mimeType.split('/')[1]}`);
    const upload = await axios.post(`https://graph.facebook.com/${API_VERSION}/${phoneNumberId}/media`, form, {
          headers: { Authorization: `Bearer ${token}` },
          timeout: 120000,
          maxBodyLength: 20 * MB,
    });
    const mediaId = upload.data.id;
    const media = { id: mediaId };
    if (text) media.caption = text;
    if (type === 'document') media.filename = filename || 'document.pdf';
    const { data } = await client().post('/messages', { messaging_product: 'whatsapp', to, type, [type]: media });
    logOutgoing(to, text || (type === 'document' ? media.filename : ''), by, type, { waId: data?.messages?.[0]?.id, mediaId });
    return data;
}

/** Send a photo from a public link (JPG or PNG), e.g. a product photo. */
async function sendImageLink(to, link, caption = '', { by = 'bot' } = {}) {
    const text = isPlainText() ? stripEmojis(caption) : caption;
    const image = text ? { link, caption: text } : { link };
    const { data } = await client().post('/messages', { messaging_product: 'whatsapp', to, type: 'image', image });
    logOutgoing(to, text, by, 'image', { waId: data?.messages?.[0]?.id, link });
    return data;
}

// Every message we send is also kept in the web inbox (lib/inbox.js).
function logOutgoing(to, text, by, type, extra) {
    try {
          require('./inbox').recordOutgoing(currentPhoneNumberId() || 'default', to, text, by, type, extra);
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
    logOutgoing(to, `[Template: ${templateName}]`, 'bot', 'template', { waId: data?.messages?.[0]?.id });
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

module.exports = { sendMedia, sendImageLink, mediaProblem, sendText, sendTemplate, markAsRead, downloadMedia, withNumber, currentPhoneNumberId, isPlainText, stripEmojis, DEFAULT_NUMBER };
