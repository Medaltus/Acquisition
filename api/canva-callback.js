/**
 * api/canva-callback.js
 *
 * Canva sends the browser back here after you approve the scanner (started by /api/canva-connect).
 * Exchanges the one-time code for tokens and saves them (encrypted) on the Settings tab.
 */
import { getSetting, setSetting } from './_lib/settings.js';
import { TOKEN_KEY, tokenRequest, tokenRecord } from './_lib/canva.js';

const page = (title, body) => `<!doctype html><meta charset="utf-8"><title>${title}</title>
<body style="font-family:system-ui,sans-serif;max-width:560px;margin:80px auto;padding:0 20px;color:#1a1a1a">
<h2>${title}</h2><p>${body}</p></body>`;
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

export default async function handler(req, res) {
  const send = (status, title, body) => { res.setHeader('Content-Type', 'text/html; charset=utf-8'); return res.status(status).send(page(title, body)); };
  const { code, state, error, error_description: desc } = req.query || {};
  if (error) return send(400, 'Canva was not connected', `Canva said: ${esc(desc || error)}`);
  try {
    const pending = await getSetting('canva_pending');
    if (!pending || !state || pending.state !== state || Date.now() - pending.at > 15 * 60000) {
      return send(400, 'This link has expired', 'Start again from /api/canva-connect.');
    }
    const t = await tokenRequest({ grant_type: 'authorization_code', code: String(code || ''),
      code_verifier: pending.verifier, redirect_uri: pending.redirect_uri });
    if (!t.ok) return send(502, 'Canva was not connected', `Token exchange failed: ${esc(t.data.error_description || t.data.error || t.data.message || t.status)}`);
    await setSetting(TOKEN_KEY, tokenRecord(t.data));
    await setSetting('canva_pending', {});
    return send(200, 'Canva is connected', 'The dashboard can now build discovery-call decks. You can close this tab.');
  } catch (e) {
    return send(500, 'Canva was not connected', esc(e.message));
  }
}
