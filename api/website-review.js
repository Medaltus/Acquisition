/**
 * api/website-review.js
 *
 * Saves a decision from the dashboard's Spam review page onto the lead's row in the Leads sheet.
 * POST { lead_id, decision } or { lead_ids: [...], decision }  decision: "spam" (confirmed spam), "not_spam" (a real lead), or "" (undo, back to review)
 * Needs the dashboard password (same as the rest of the dashboard).
 */
import { isDashboardAuthorized } from './_lib/util.js';
import { FILES, readFile, updateRows } from './_lib/website.js';
import { TABS } from './_lib/schema.js';
import { readTab, updateRows as updateTabRows } from './_lib/sheets.js';
import { kickPipeline } from './_lib/inbound.js';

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
    // A brand held on Inbound Leads for the same email follows the decision: not spam starts its scan, spam closes it
    if (decision) {
      const emails = new Set(found.map(r => String(r.email || '').toLowerCase()).filter(Boolean));
      const brands = await readTab(TABS.BRANDS);
      const held = brands.rows.filter(b => b.inbound_step === 'held' && emails.has(String(b.contact_email || '').toLowerCase()));
      if (held.length) {
        await updateTabRows(TABS.BRANDS, brands.headers, held.map(b => ({ row: b._row, data: decision === 'spam'
          ? { reply_stage: 'spam', reply_stage_at: reviewed_at }
          : { inbound_step: 'enrich', inbound_updated: reviewed_at, inbound_attempts: '0', inbound_note: '' } })));
        if (decision === 'not_spam') for (const b of held) await kickPipeline(req, b.brand_id);
      }
    }
    return res.status(200).json({ ok: true, updated: found.map(r => String(r.lead_id)), review: decision, reviewed_at });
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
}
