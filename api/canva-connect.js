/**
 * api/canva-connect.js
 *
 * Connects the scanner to Canva (OAuth, one time). Open in a browser:
 *   /api/canva-connect?key=<CRON_SECRET, URL-encoded>
 * Sends you to Canva to approve; Canva returns to /api/canva-callback, which saves the tokens
 * (encrypted) on the Settings tab. Needs CANVA_CLIENT_ID and CANVA_CLIENT_SECRET in Vercel, and
 * <site>/api/canva-callback added as a redirect URL in the Canva Developer Portal.
 */
import crypto from 'node:crypto';
import { isAuthorized } from './_lib/util.js';
import { baseUrl } from './_lib/inbound.js';
import { setSetting } from './_lib/settings.js';
import { AUTHORIZE_URL, SCOPES, clientCreds } from './_lib/canva.js';

const b64url = buf => buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

export default async function handler(req, res) {
  if (!isAuthorized(req)) return res.status(401).send('Unauthorized');
  try {
    const { id } = clientCreds();
    const redirectUri = `${baseUrl(req)}/api/canva-callback`;
    const verifier = b64url(crypto.randomBytes(48));
    const state = b64url(crypto.randomBytes(16));
    await setSetting('canva_pending', { state, verifier, redirect_uri: redirectUri, at: Date.now() });
    const url = `${AUTHORIZE_URL}?${new URLSearchParams({
      response_type: 'code', client_id: id, redirect_uri: redirectUri, scope: SCOPES, state,
      code_challenge: b64url(crypto.createHash('sha256').update(verifier).digest()), code_challenge_method: 's256',
    })}`;
    res.writeHead(302, { Location: url });
    return res.end();
  } catch (e) {
    return res.status(500).send(`Could not start the Canva connection: ${e.message}`);
  }
}
