/**
 * api/website-review.js
 *
 * Saves a decision from the dashboard's Spam review page onto the lead's row in the Leads sheet.
 * POST { lead_id, decision } or { lead_ids: [...], decision }  decision: "spam" (confirmed spam), "not_spam" (a real lead), or "" (undo, back to review)
 * Needs the dashboard password (same as the rest of the dashboard).
 */
import { isDashboardAuthorized } from './_lib/util.js';
import { FILES, readFile, updateRows } from './_lib/website.js';

export default async function handler(req, res) {
  if (!isDashboardAuthorized(req)) return res.status(401).json({ error: 'Wrong or missing dashboard password' });
  if (req.method !== 'POST') return res.status(405).json({ error: 'Use POST' });
  let b = req.body;
  try { if (typeof b === 'string') b = JSON.parse(b || '{}'); } catch { return res.status(400).json({ error: 'Bad request' }); }
  const ids = (Array.isArray(b?.lead_ids) ? b.lead_ids : [b?.lead_id]).map(x => String(x || '')).filter(Boolean);
  const decision = String(b?.decision ?? '');
  if (!ids.length || ids.length > 500 || !['spam', 'not_spam', ''].includes(decision)) return res.status(400).json({ error: 'lead_id(s) and a valid decision are required' });
  try {
    const { headers, rows } = await readFile(FILES.LEADS);
    const found = rows.filter(r => ids.includes(String(r.lead_id)));
    if (!found.length) return res.status(404).json({ error: 'Lead not found' });
    const reviewed_at = decision ? new Date().toISOString() : '';
    await updateRows(FILES.LEADS, headers, found.map(r => ({ row: r._row, data: { review: decision, reviewed_at } })));
    return res.status(200).json({ ok: true, updated: found.map(r => String(r.lead_id)), review: decision, reviewed_at });
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
}
