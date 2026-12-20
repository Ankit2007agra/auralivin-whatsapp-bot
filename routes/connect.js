// routes/connect.js
// GET  /connect/bobells  - page that opens Meta's WhatsApp sign-up window
//                          ("Embedded Signup") so the Bobells number, which
//                          lives in the WhatsApp Business app on the phone,
//                          can be linked to this bot as well (coexistence).
// POST /connect/result   - the page posts what Meta returned here. The bot
//                          swaps the one-time code for a token (needs the app
//                          secret), subscribes this app to the WhatsApp
//                          account so messages reach /webhook, and logs the
//                          new phone number id to put in Render.
//
// Render env vars:
//   BOBELLS_META_APP_ID        Bobells Chat Bot app id (default below)
//   BOBELLS_SIGNUP_CONFIG_ID   Facebook Login for Business configuration id
//                              (login variation "WhatsApp Embedded Signup")
//   BOBELLS_META_APP_SECRET    optional; without it the existing
//                              BOBELLS_WHATSAPP_TOKEN is used to subscribe

const express = require('express');
const axios = require('axios');

const router = express.Router();
const API_VERSION = process.env.WHATSAPP_API_VERSION || 'v21.0';
const APP_ID = process.env.BOBELLS_META_APP_ID || '1827521728461136';

router.get('/bobells', (_req, res) => {
  const configId = process.env.BOBELLS_SIGNUP_CONFIG_ID;
  if (!configId) return res.status(503).send('BOBELLS_SIGNUP_CONFIG_ID is not set in Render yet.');
  res.type('html').send(`<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Connect Bobells WhatsApp</title>
<style>body{font-family:system-ui,sans-serif;max-width:560px;margin:48px auto;padding:0 20px;line-height:1.5;color:#222}
button{background:#1877f2;color:#fff;border:0;border-radius:6px;padding:12px 22px;font-size:16px;cursor:pointer}
pre{background:#f4f4f4;padding:12px;border-radius:6px;white-space:pre-wrap;word-break:break-all}</style></head>
<body>
<h1>Connect Bobells WhatsApp</h1>
<p>Click the button, sign in with the Facebook account that manages Bobells, choose the <b>Bobells</b> business,
then enter your <b>existing WhatsApp Business app</b> number (+91 91932 21469). The WhatsApp Business app on your phone
gets a message from Facebook Business: tap <b>Connect</b>, then <b>Confirm</b> to share chat history, and paste the code
it shows back into the Facebook window. Keep this tab open until the box below shows a result.</p>
<p><button id="go" disabled>Loading...</button></p>
<pre id="out">Waiting.</pre>
<script>
var info = {}, code = null;
function show(t){ document.getElementById('out').textContent = t; }
function send(){
  if (!code) return;
  fetch('/connect/result', {method:'POST', headers:{'Content-Type':'application/json'},
    body: JSON.stringify({code: code, info: info})})
    .then(function(r){ return r.json(); })
    .then(function(r){ show(JSON.stringify(r, null, 2)); })
    .catch(function(e){ show('Could not reach the bot: ' + e); });
}
window.addEventListener('message', function(ev){
  if (!/facebook\\.com$/.test(new URL(ev.origin).hostname)) return;
  try {
    var d = typeof ev.data === 'string' ? JSON.parse(ev.data) : ev.data;
    if (d && d.type === 'WA_EMBEDDED_SIGNUP') { info = d; show('Meta says: ' + JSON.stringify(d, null, 2)); send(); }
  } catch (e) {}
});
window.fbAsyncInit = function(){
  FB.init({appId: '${APP_ID}', autoLogAppEvents: true, xfbml: false, version: '${API_VERSION}'});
  var b = document.getElementById('go'); b.disabled = false; b.textContent = 'Connect WhatsApp';
  b.onclick = function(){
    FB.login(function(resp){
      if (resp.authResponse && resp.authResponse.code) { code = resp.authResponse.code; send(); }
      else show('Sign-up window closed without finishing.');
    }, {config_id: '${configId}', response_type: 'code', override_default_response_type: true,
        extras: {version: 'v5', setup: {}, featureType: 'whatsapp_business_app_onboarding'}});
    // v5: WhatsApp Business app (coexistence) onboarding is on by default; v2/v3 retired 15 Oct 2026.
  };
};
</script>
<script async defer crossorigin="anonymous" src="https://connect.facebook.net/en_US/sdk.js"></script>
</body></html>`);
});

router.post('/result', async (req, res) => {
  const info = req.body?.info || {};
  const data = info.data || {};
  const wabaId = data.waba_id;
  const phoneNumberId = data.phone_number_id;
  console.log(`[connect] Embedded Signup event=${info.event || '-'} waba_id=${wabaId || '-'} phone_number_id=${phoneNumberId || '-'}`);

  const result = { event: info.event || null, waba_id: wabaId || null, phone_number_id: phoneNumberId || null };
  if (!wabaId) return res.json(result);

  try {
    // Prefer the token from the sign-up itself (needs the app secret);
    // otherwise use the Bobells system-user token the bot already has.
    let token = process.env.BOBELLS_WHATSAPP_TOKEN;
    const secret = process.env.BOBELLS_META_APP_SECRET;
    if (secret && req.body?.code) {
      const tok = await axios.get(`https://graph.facebook.com/${API_VERSION}/oauth/access_token`, {
        params: { client_id: APP_ID, client_secret: secret, code: req.body.code },
      });
      token = tok.data.access_token;
    }
    if (!token) return res.json({ ...result, subscribed: false, note: 'No token available - subscribe the app to this WhatsApp account by hand.' });
    await axios.post(`https://graph.facebook.com/${API_VERSION}/${wabaId}/subscribed_apps`, null, {
      headers: { Authorization: `Bearer ${token}` },
    });
    console.log(`[connect] App subscribed to WhatsApp account ${wabaId}. Set BOBELLS_WHATSAPP_PHONE_NUMBER_ID=${phoneNumberId} in Render.`);
    res.json({ ...result, subscribed: true });
  } catch (err) {
    const msg = err.response?.data?.error?.message || err.message;
    console.error('[connect] Finishing sign-up failed:', msg);
    res.json({ ...result, subscribed: false, error: msg });
  }
});

module.exports = router;
