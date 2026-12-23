// lib/shiprocket.js
// Live courier status from Shiprocket for ONE store. READ ONLY: this file
// only logs in and reads tracking. It never books, changes or cancels anything.
//
// Uses a Shiprocket "API user" (Settings > API Users), not the main login.
// Any problem returns null, and the customer still gets the Shopify status.

const axios = require('axios');

const API = 'https://apiv2.shiprocket.in/v1/external';
const TOKEN_MS = 9 * 24 * 60 * 60 * 1000; // Shiprocket tokens last 10 days
const LOGIN_RETRY_MS = 60 * 60 * 1000; // after a refused login, wait an hour (avoids a lockout)
const CACHE_MS = 5 * 60 * 1000;
const TIMEOUT_MS = 8000;

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "2026-12-24 14:05:00" -> "24 Dec 2026". Read as written: Shiprocket sends Indian time. */
function niceDate(value) {
  const m = String(value || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m && MONTHS[m[2] - 1] ? `${Number(m[3])} ${MONTHS[m[2] - 1]} ${m[1]}` : null;
}

/** Courier wording -> what a customer should read. Order matters. */
function customerStatus(raw) {
  const s = String(raw || '').toLowerCase().replace(/[_-]+/g, ' ').trim();
  if (!s) return null;
  if (/\brto\b|return(ed)? to origin/.test(s)) return 'Being returned to us';
  if (/cancel/.test(s)) return 'Shipment cancelled';
  if (/lost|damaged|destroyed|disposed/.test(s)) return 'Delivery problem';
  if (/undelivered|not delivered|delivery (failed|attempt)/.test(s)) return 'Delivery attempted, not delivered yet';
  if (/out for delivery/.test(s)) return 'Out for delivery';
  if (/partial/.test(s)) return 'Partly delivered';
  if (/^delivered/.test(s)) return 'Delivered';
  if (/delay|misroute/.test(s)) return 'On the way, delayed';
  if (/out for pickup|pickup|label|manifest|awb assigned|^new$|ready to ship/.test(s)) return 'Packed, waiting for courier pickup';
  if (/transit|shipped|picked up|reached|hub|dispatched/.test(s)) return 'On the way';
  return null; // unknown wording: keep the Shopify status
}

const NEEDS_TEAM = ['Being returned to us', 'Shipment cancelled', 'Delivery problem', 'Delivery attempted, not delivered yet'];

function parse(data) {
  const t = (data && data.tracking_data) || {};
  const shipment = (t.shipment_track || [])[0] || {};
  const status = customerStatus(shipment.current_status);
  if (!status) return null;
  const moving = ['On the way', 'Out for delivery', 'On the way, delayed'].includes(status);
  const scans = (Array.isArray(t.shipment_track_activities) ? t.shipment_track_activities : [])
    .filter((a) => a && a.date)
    .sort((a, b) => String(b.date).localeCompare(String(a.date)));
  return {
    status,
    deliveredOn: status === 'Delivered' ? niceDate(shipment.delivered_date) : null,
    expectedBy: moving ? niceDate(shipment.edd || t.etd) : null,
    lastSeen: moving && scans[0] ? { on: niceDate(scans[0].date), at: String(scans[0].location || '').trim() || null } : null,
    needsTeam: NEEDS_TEAM.includes(status),
  };
}

function createShiprocket({ name, email, password } = {}) {
  let token = null; // { value, expiresAt }
  let loginBlockedUntil = 0;
  const cache = new Map(); // awb -> { at, value }

  const isConfigured = () => Boolean(email && password);

  async function login() {
    if (token && Date.now() < token.expiresAt) return token.value;
    if (Date.now() < loginBlockedUntil) return null;
    try {
      const { data } = await axios.post(`${API}/auth/login`, { email, password }, { timeout: TIMEOUT_MS });
      if (!data || !data.token) throw new Error('no token returned');
      token = { value: data.token, expiresAt: Date.now() + TOKEN_MS };
      return token.value;
    } catch (err) {
      const code = err.response?.status;
      if (code && code < 500) loginBlockedUntil = Date.now() + LOGIN_RETRY_MS;
      // Never log the request: it holds the password.
      console.error(`[shiprocket] ${name}: login failed (${code || err.code || err.message}).`);
      return null;
    }
  }

  async function fetchTracking(awb) {
    const value = await login();
    if (!value) return null;
    const { data } = await axios.get(`${API}/courier/track/awb/${encodeURIComponent(awb)}`, {
      headers: { Authorization: `Bearer ${value}` },
      timeout: TIMEOUT_MS,
    });
    return parse(data);
  }

  /** Live status for a tracking number, or null if unknown / unavailable. */
  async function track(awb) {
    if (!isConfigured() || !awb) return null;
    const hit = cache.get(awb);
    if (hit && Date.now() - hit.at < CACHE_MS) return hit.value;
    try {
      let value;
      try {
        value = await fetchTracking(awb);
      } catch (err) {
        if (err.response?.status !== 401) throw err;
        token = null; // token was revoked: log in again, once
        value = await fetchTracking(awb);
      }
      if (cache.size > 500) cache.clear();
      if (value) cache.set(awb, { at: Date.now(), value });
      return value;
    } catch (err) {
      console.error(`[shiprocket] ${name}: tracking failed (${err.response?.status || err.code || err.message}).`);
      return null;
    }
  }

  return { isConfigured, track };
}

module.exports = { createShiprocket, customerStatus, parse, niceDate };
