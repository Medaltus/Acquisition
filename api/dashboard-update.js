/**
 * api/dashboard-update.js
 *
 * Dashboard writes. POST JSON:
 * { type: 'prospect', brand_id, data: { outreach_status, outreach_owner, next_step, outreach_notes } }
 * { type: 'prospect', action: 'add', data: { brand_name, website_url, contact_name?, contact_email?, how_found?, notes? } }
 *   Adds a prospect by hand and starts the prospect scan (enrich -> products -> amazon -> grade).
 * { type: 'partner', action: 'add', data: { brand_name, website_url, sign_date, ... } }
 * { type: 'partner', action: 'update', brand_name, data: { any Partner Brands column, incl. a new brand_name } }
 * { type: 'inbound', brand_id, action: 'answers', data: { hero_products, seller_text, channels, est_revenue, notes } }
 * { type: 'inbound', brand_id, action: 'rescan', from: 'enrich' | 'products' | 'amazon' | 'audit_amazon' }
 * { type: 'inbound', brand_id, action: 'case', case_id }   (case study for the follow-up email; '' clears)
 * { type: 'inbound', brand_id, action: 'website', website_url }
 * { type: 'inbound', brand_id, action: 'sent' | 'unsent', date? }
 * { type: 'flow', brand_id, action: 'save', data: { ...outbound flow choices } }
 * { type: 'flow', brand_id, action: 'outcome', outcome: 'yes' | 'notnow' | 'notint' | '' }
 * { type: 'flow', brand_id, action: 'mark', step: 'li1' | 'li2', done: true | false }   (LinkedIn steps, done by hand)
 * { type: 'note', action: 'add', brand_id, brand_name, kind: 'note' | 'call' | 'outline' | 'decision', text }
 * { type: 'note', action: 'edit', note_id, text }
 * { type: 'note', action: 'delete', note_id }
 * { type: 'dnc', action: 'add' | 'remove', values: [email or domain], brand_id?, brand_name?, reason? }
 * { type: 'inbound', brand_id, action: 'stage', stage, call_at? }   (call_at: when the call was or is booked, ISO)
 * Setting a prospect to "Signed" adds it to Partner Brands (sign_date = today) if it isn't there yet.
 */
import { pixelUrl } from './email-open.js';
import { TABS, HEADERS, OUTREACH_STAGES, OUTREACH_CLOSED, STATUS, INBOUND_DONE } from './_lib/schema.js';
import { kickPipeline } from './_lib/inbound.js';
import { readTab, appendRows, updateRows, writeHeaderCells } from './_lib/sheets.js';
import { isDashboardAuthorized, normalizeName, nowIso, parseSellerIds, normalizeDomain, slugify, appendUnique } from './_lib/util.js';

const PROSPECT_EDITABLE = ['brand_name', 'referred_by', 'outreach_status', 'outreach_owner', 'next_step', 'outreach_notes',
  'contact_name', 'contact_title', 'contact_email', 'contact_linkedin', 'amazon_seller_id', 'amazon_brand_name',
  'rev_amazon_30d', 'rev_dtc_monthly', 'starred', 'deck_url', 'deck_at'];
const PARTNER_EDITABLE = HEADERS[TABS.PARTNERS];
const clean = (data, allowed) =>
  Object.fromEntries(Object.entries(data || {}).filter(([k]) => allowed.includes(k)).map(([k, v]) => [k, String(v ?? '').trim()]));
const today = () => new Date().toISOString().slice(0, 10);
const RESCAN_FROM = ['enrich', 'products', 'amazon', 'audit_amazon', 'audit_web'];
/** Seller IDs inside anything pasted: a bare ID or a storefront link (...?seller=A2S14XZ2NR1V9Q). */
const sellerIdsIn = text => [...new Set((String(text || '').toUpperCase().match(/\bA[0-9A-Z]{11,14}\b/g) || []).filter(id => /\d/.test(id)))];

async function inboundAction(req, body, brands, b) {
  const stamp = nowIso();
  const early = !b.hubspot_company_id && ['', 'Not Contacted', 'Researching', 'Audit Ready'].includes(b.outreach_status || '');

  if (body.action === 'answers') {
    const d = body.data || {};
    let answers = {};
    try { answers = JSON.parse(b.inbound_answers || '{}'); } catch { /* start fresh */ }
    answers = { ...answers, channels: String(d.channels || '').trim(), seller_text: String(d.seller_text || '').trim(),
      notes: String(d.notes || '').trim(), saved_at: stamp };
    const data = { inbound_answers: JSON.stringify(answers), hero_products: String(d.hero_products || '').trim(),
      est_revenue: String(d.est_revenue || '').trim() };
    const found = sellerIdsIn(d.seller_text);
    const ids = [...new Set([...parseSellerIds(b.amazon_seller_id), ...found])].join(', ');
    const sellerChanged = ids !== (b.amazon_seller_id || '');
    if (sellerChanged) { data.amazon_seller_id = ids; data.amazon_checked_at = ''; }
    await updateRows(TABS.BRANDS, brands.headers, [{ row: b._row, data }]);
    return { ok: true, sellerChanged, sellerIds: ids, sellerFound: found.length > 0, scanned: Boolean(b.audit_status) };
  }

  if (body.action === 'stage') {
    const STAGES = ['', 'call_booked', 'no_show', 'call_held', 'proposal_sent', 'reviewing', 'contract_sent', 'won', 'not_now', 'not_fit', 'lost', 'spam'];
    const stage = String(body.stage || '');
    if (!STAGES.includes(stage)) return { status: 400, error: 'Unknown stage' };
    const data = { reply_stage: stage, reply_stage_at: stage ? stamp : '' };
    if (body.call_at !== undefined) {
      const raw = String(body.call_at || '').trim();
      const d = raw ? new Date(raw) : null;
      if (raw && isNaN(d)) return { status: 400, error: 'Call date not understood' };
      data.call_at = d ? d.toISOString() : '';
      // Older sheets: add the column the first time a call date is saved
      if (!brands.headers.includes('call_at')) { await writeHeaderCells(TABS.BRANDS, brands.headers.length, ['call_at']); brands.headers.push('call_at'); }
    }
    // "Not now" carries the date to check back in; any other stage clears it
    if (body.nurture_at !== undefined || (stage !== 'not_now' && b.nurture_at)) {
      const raw = stage === 'not_now' ? String(body.nurture_at || '').trim() : '';
      const d = raw ? new Date(raw) : null;
      if (raw && isNaN(d)) return { status: 400, error: 'Follow-up date not understood' };
      data.nurture_at = d ? d.toISOString() : '';
      if (!brands.headers.includes('nurture_at')) { await writeHeaderCells(TABS.BRANDS, brands.headers.length, ['nurture_at']); brands.headers.push('nurture_at'); }
    }
    await updateRows(TABS.BRANDS, brands.headers, [{ row: b._row, data }]);
    return { ok: true, reply_stage: stage, reply_stage_at: data.reply_stage_at, nurture_at: data.nurture_at ?? (stage === 'not_now' ? b.nurture_at || '' : ''),
      ...(data.call_at !== undefined ? { call_at: data.call_at } : {}) };
  }

  if (body.action === 'rescan') {
    const from = RESCAN_FROM.includes(body.from) ? body.from : 'audit_amazon';
    await updateRows(TABS.BRANDS, brands.headers, [{ row: b._row, data: {
      inbound_step: from, inbound_updated: stamp, inbound_attempts: '0', inbound_note: '', inbound_at: b.inbound_at || stamp,
    } }]);
    await kickPipeline(req, b.brand_id);
    return { ok: true, step: from };
  }

  if (body.action === 'website') {
    const domain = normalizeDomain(body.website_url);
    if (!domain) return { status: 400, error: 'That doesn\'t look like a website address' };
    await updateRows(TABS.BRANDS, brands.headers, [{ row: b._row, data: {
      website_url: `https://${domain}`, discovery_status: STATUS.NEW,
      inbound_step: 'enrich', inbound_updated: stamp, inbound_attempts: '0', inbound_note: '',
    } }]);
    await kickPipeline(req, b.brand_id);
    return { ok: true, step: 'enrich', website_url: `https://${domain}` };
  }

  if (body.action === 'sent') {
    const sentAt = /^\d{4}-\d{2}-\d{2}$/.test(body.date || '') ? body.date : today();
    const data = { audit_sent_at: sentAt, inbound_step: INBOUND_DONE.SENT, inbound_updated: stamp };
    if (early) { data.outreach_status = 'Contacted'; data.outreach_updated = stamp; }
    await updateRows(TABS.BRANDS, brands.headers, [{ row: b._row, data }]);
    return { ok: true, audit_sent_at: sentAt, outreach_status: data.outreach_status };
  }

  if (body.action === 'case') {
    // The case study the follow-up email will use ('' = let the dashboard suggest one)
    await updateRows(TABS.BRANDS, brands.headers, [{ row: b._row, data: { followup_case: String(body.case_id || '').trim() } }]);
    return { ok: true };
  }
  if (body.action === 'unsent') {
    await updateRows(TABS.BRANDS, brands.headers, [{ row: b._row, data: { audit_sent_at: '', inbound_step: INBOUND_DONE.REVIEW, inbound_updated: stamp } }]);
    return { ok: true };
  }
  return { status: 400, error: 'Unknown inbound action' };
}

export default async function handler(req, res) {
  if (!isDashboardAuthorized(req)) return res.status(401).json({ error: 'Wrong or missing dashboard password' });
  if (req.method !== 'POST') return res.status(405).json({ error: 'Use POST' });
  const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});

  try {
    if (body.type === 'prospect' && body.action === 'add') {
      const d = clean(body.data, ['brand_name', 'website_url', 'contact_name', 'contact_email', 'how_found', 'notes', 'referred_by']);
      const domain = normalizeDomain(d.website_url);
      if (!d.brand_name) return res.status(400).json({ error: 'Add the brand name' });
      if (!domain || !domain.includes('.')) return res.status(400).json({ error: 'Add the brand\'s website' });
      const [brands, partners] = await Promise.all([readTab(TABS.BRANDS), readTab(TABS.PARTNERS).catch(() => ({ rows: [] }))]);
      const nName = normalizeName(d.brand_name);
      const partner = partners.rows.find(p => normalizeDomain(p.website_url) === domain || normalizeName(p.brand_name) === nName);
      if (partner) return res.status(409).json({ error: `${partner.brand_name} is already a current brand` });
      const existing = brands.rows.find(b => String(b.brand_id).startsWith('test-') === Boolean(body.test) && (normalizeDomain(b.website_url) === domain || normalizeName(b.brand_name) === nName));
      if (existing) return res.status(409).json({ error: `${existing.brand_name} is already a prospect`, brand_id: existing.brand_id });
      const ids = new Set(brands.rows.map(b => b.brand_id));
      const baseId = (body.test ? 'test-' : '') + slugify(d.brand_name);   // test: true makes a row /api/inbound-test-cleanup removes
      let id = baseId, i = 2;
      while (ids.has(id)) id = `${baseId}-${i++}`;
      const stamp = nowIso();
      const row = {
        brand_id: id, brand_name: d.brand_name, website_url: `https://${domain}`, lead_source: 'manual',
        first_seen: stamp, sources: 'Added by hand', source_count: 1,
        signals: appendUnique('', `Added by hand${d.how_found ? `: ${d.how_found}` : ''}`),
        discovery_status: STATUS.NEW, contact_name: d.contact_name, contact_email: d.contact_email,
        outreach_notes: d.notes, outreach_status: 'Not Contacted', outreach_updated: stamp,
        inbound_step: 'enrich', inbound_updated: stamp, inbound_attempts: '0',
      };
      // inbound: true lists the brand on Inbound Leads (e.g. a referral that didn't come through the website form)
      if (body.inbound) Object.assign(row, { lead_source: 'inbound', inbound_at: stamp, outreach_status: 'Researching',
        sources: d.referred_by ? `Referral · ${d.referred_by}` : d.how_found || 'Referral',
        form_message: d.referred_by ? `Referral from ${d.referred_by}` : d.how_found || 'Referral', referred_by: d.referred_by || '' });
      if (row.referred_by && !brands.headers.includes('referred_by')) { await writeHeaderCells(TABS.BRANDS, brands.headers.length, ['referred_by']); brands.headers.push('referred_by'); }
      await appendRows(TABS.BRANDS, brands.headers, [row]);
      if (d.contact_email) {
        const contacts = await readTab(TABS.CONTACTS);
        await appendRows(TABS.CONTACTS, contacts.headers, [{ brand_id: id, brand_name: d.brand_name, name: d.contact_name, title: '', rank: 9,
          email: d.contact_email, email_source: 'Added by hand', source: 'Added by hand', source_url: '', evidence: d.how_found || 'Added on the dashboard', found_at: stamp }]);
      }
      const started = await kickPipeline(req, id);
      return res.status(200).json({ ok: true, brand_id: id, started, row: { ...row, inbound_step: 'enrich' } });
    }

    if (body.type === 'prospect') {
      const brands = await readTab(TABS.BRANDS);
      const b = brands.rows.find(r => r.brand_id === body.brand_id);
      if (!b) return res.status(404).json({ error: `Brand ${body.brand_id} not found` });
      const data = clean(body.data, PROSPECT_EDITABLE);
      if (data.outreach_status && ![...OUTREACH_STAGES, ...OUTREACH_CLOSED].includes(data.outreach_status)) {
        return res.status(400).json({ error: `Unknown outreach status "${data.outreach_status}"` });
      }
      // Outreach and contact fields on HubSpot-linked brands are managed in HubSpot (one-way sync)
      const hsManaged = Object.keys(data).filter(k => (k.startsWith('outreach') && k !== 'outreach_notes') || k.startsWith('contact') || k === 'next_step');
      if (b.hubspot_company_id && hsManaged.length) {
        return res.status(409).json({ error: `${b.brand_name} is synced from HubSpot. Update ${hsManaged.includes('outreach_status') ? 'its stage' : 'these fields'} in HubSpot.` });
      }
      for (const k of ['rev_amazon_30d', 'rev_dtc_monthly']) {
        if (!(k in data)) continue;
        const n = data[k].replace(/[$,\s]/g, '');
        if (n && !/^\d+(\.\d+)?$/.test(n)) return res.status(400).json({ error: `"${data[k]}" isn't a dollar amount` });
        data[k] = n ? String(Math.round(Number(n))) : '';
      }
      if ('starred' in data) {
        data.starred = data.starred === 'yes' ? 'yes' : '';
        // Older sheets: add the column the first time a brand is starred
        if (!brands.headers.includes('starred')) { await writeHeaderCells(TABS.BRANDS, brands.headers.length, ['starred']); brands.headers.push('starred'); }
      }
      if ('brand_name' in data && !data.brand_name) delete data.brand_name;
      for (const col of ['deck_url', 'deck_at']) if (col in data && !brands.headers.includes(col)) { await writeHeaderCells(TABS.BRANDS, brands.headers.length, [col]); brands.headers.push(col); }
      if (data.referred_by && !brands.headers.includes('referred_by')) { await writeHeaderCells(TABS.BRANDS, brands.headers.length, ['referred_by']); brands.headers.push('referred_by'); }
      let recheck = false;
      if ('amazon_seller_id' in data) {
        const raw = data.amazon_seller_id;
        const ids = parseSellerIds(raw);
        if (raw && !ids.length) return res.status(400).json({ error: `"${raw}" doesn't look like an Amazon seller ID (it starts with A, e.g. A2S14XZ2NR1V9Q)` });
        data.amazon_seller_id = ids.join(', ');
        // Changed seller ID: clear the last check so the next amazon-check run re-classifies this brand
        if (data.amazon_seller_id !== (b.amazon_seller_id || '')) { data.amazon_checked_at = ''; recheck = true; }
      }
      if (Object.keys(data).some(k => k.startsWith('outreach') || k.startsWith('contact') || k === 'next_step')) data.outreach_updated = nowIso();
      await updateRows(TABS.BRANDS, brands.headers, [{ row: b._row, data }]);

      let addedPartner = false;
      if (data.outreach_status === 'Signed') {
        const partners = await readTab(TABS.PARTNERS);
        const exists = partners.rows.some(p => normalizeName(p.brand_name) === normalizeName(b.brand_name));
        if (!exists) {
          await appendRows(TABS.PARTNERS, partners.headers, [{
            brand_name: b.brand_name, website_url: b.website_url, sign_date: today(), status: 'Current',
            category: b.category, primary_contact: b.contact_name, contact_email: b.contact_email,
            notes: 'Signed from prospect pipeline',
          }]);
          addedPartner = true;
        }
      }
      return res.status(200).json({ ok: true, outreach_updated: data.outreach_updated, amazon_seller_id: data.amazon_seller_id, recheck, addedPartner });
    }

    if (body.type === 'flow') {
      const flows = await readTab(TABS.FLOWS);
      const row = flows.rows.find(r => r.brand_id === body.brand_id);
      const stamp = nowIso();
      if (body.action === 'save') {
        const d = { ...(body.data || {}) };
        delete d.events; delete d.outcome; delete d.sample;
        const flow = JSON.stringify(d);
        if (flow.length > 45000) return res.status(400).json({ error: 'Flow is too large to save' });
        if (row) await updateRows(TABS.FLOWS, flows.headers, [{ row: row._row, data: { brand_name: d.brand_name || row.brand_name, flow, updated_at: stamp } }]);
        else await appendRows(TABS.FLOWS, flows.headers, [{ brand_id: body.brand_id, brand_name: d.brand_name || '', flow, outcome: '', events: '[]', saved_at: stamp, updated_at: stamp }]);
        const base = `https://${req.headers['x-forwarded-host'] || req.headers.host}`;
        return res.status(200).json({ ok: true, saved_at: row?.saved_at || stamp,
          pixels: Object.fromEntries(['e1', 'e2', 'e3', 'e4'].map(s => [s, pixelUrl(base, body.brand_id, s)])) });
      }
      if (body.action === 'outcome') {
        if (!row) return res.status(404).json({ error: 'No outbound flow saved for this brand' });
        const outcome = ['yes', 'notnow', 'notint'].includes(body.outcome) ? body.outcome : '';
        await updateRows(TABS.FLOWS, flows.headers, [{ row: row._row, data: { outcome, updated_at: stamp } }]);
        return res.status(200).json({ ok: true });
      }
      if (body.action === 'mark') {
        if (!row) return res.status(404).json({ error: 'No outbound flow saved for this brand' });
        const step = String(body.step || '');
        if (!['li1', 'li2'].includes(step)) return res.status(400).json({ error: 'Only LinkedIn steps are marked by hand' });
        let ev = []; try { ev = JSON.parse(row.events || '[]') || []; } catch { ev = []; }
        ev = ev.filter(e => !(e.manual && e.step === step));
        if (body.done !== false) ev.push({ t: 'li', step, at: stamp.slice(0, 10), manual: true });
        await updateRows(TABS.FLOWS, flows.headers, [{ row: row._row, data: { events: JSON.stringify(ev), updated_at: stamp } }]);
        return res.status(200).json({ ok: true, events: ev });
      }
      return res.status(400).json({ error: 'Unknown flow action' });
    }

    if (body.type === 'inbound') {
      const brands = await readTab(TABS.BRANDS);
      const b = brands.rows.find(r => r.brand_id === body.brand_id);
      if (!b) return res.status(404).json({ error: `Brand ${body.brand_id} not found` });
      const out = await inboundAction(req, body, brands, b);
      return res.status(out.status || 200).json(out);
    }

    if (body.type === 'dnc') {
      const list = await readTab(TABS.DNC);
      const values = [...new Set((Array.isArray(body.values) ? body.values : [body.value]).map(v => String(v || '').trim().toLowerCase().replace(/^@/, '')).filter(Boolean))];
      if (!values.length) return res.status(400).json({ error: 'Nothing to add' });
      if (body.action === 'add') {
        const have = new Set(list.rows.filter(r => !r.removed_at).map(r => String(r.value).toLowerCase()));
        const at = nowIso();
        const rows = values.filter(v => !have.has(v)).map(v => ({ value: v, brand_id: String(body.brand_id || ''), brand_name: String(body.brand_name || ''),
          reason: String(body.reason || '').slice(0, 300), added_at: at, removed_at: '' }));
        if (rows.length) await appendRows(TABS.DNC, list.headers, rows);
        return res.status(200).json({ ok: true, added: rows.length, added_at: at });
      }
      if (body.action === 'remove') {
        const hits = list.rows.filter(r => !r.removed_at && values.includes(String(r.value).toLowerCase()));
        if (hits.length) await updateRows(TABS.DNC, list.headers, hits.map(r => ({ row: r._row, data: { removed_at: nowIso() } })));
        return res.status(200).json({ ok: true, removed: hits.length });
      }
      return res.status(400).json({ error: 'Unknown do-not-contact action' });
    }

    if (body.type === 'note') {
      const notes = await readTab(TABS.NOTES);
      if (body.action === 'add') {
        const text = String(body.text || '').trim().slice(0, 20000);
        if (!text) return res.status(400).json({ error: 'The note is empty' });
        const kind = ['note', 'call', 'outline', 'decision'].includes(body.kind) ? body.kind : 'note';
        const note = { note_id: `N${Date.now().toString(36)}`, brand_id: String(body.brand_id || ''), brand_name: String(body.brand_name || ''),
          kind, text, created_at: nowIso() };
        await appendRows(TABS.NOTES, notes.headers, [note]);
        return res.status(200).json({ ok: true, note });
      }
      if (body.action === 'edit') {
        const n = notes.rows.find(r => r.note_id === body.note_id && r.kind !== 'deleted');
        if (!n) return res.status(404).json({ error: 'Note not found' });
        const text = String(body.text || '').trim().slice(0, 20000);
        if (!text) return res.status(400).json({ error: 'The note is empty' });
        await updateRows(TABS.NOTES, notes.headers, [{ row: n._row, data: { text } }]);
        return res.status(200).json({ ok: true, note: { note_id: n.note_id, text } });
      }
      if (body.action === 'delete') {
        const n = notes.rows.find(r => r.note_id === body.note_id);
        if (!n) return res.status(404).json({ error: 'Note not found' });
        await updateRows(TABS.NOTES, notes.headers, [{ row: n._row, data: { text: '', kind: 'deleted' } }]);
        return res.status(200).json({ ok: true });
      }
      return res.status(400).json({ error: 'Unknown note action' });
    }

    if (body.type === 'partner') {
      const partners = await readTab(TABS.PARTNERS);
      const data = clean(body.data, PARTNER_EDITABLE);

      if (body.action === 'add') {
        if (!data.brand_name) return res.status(400).json({ error: 'brand_name is required' });
        if (partners.rows.some(p => normalizeName(p.brand_name) === normalizeName(data.brand_name))) {
          return res.status(409).json({ error: `${data.brand_name} is already in Partner Brands` });
        }
        await appendRows(TABS.PARTNERS, partners.headers, [{ status: 'Current', ...data }]);
        return res.status(200).json({ ok: true });
      }

      if (body.action === 'update') {
        const p = partners.rows.find(r => normalizeName(r.brand_name) === normalizeName(body.brand_name));
        if (!p) return res.status(404).json({ error: `${body.brand_name} not found in Partner Brands` });
        // Renaming: allowed as long as no other partner already has the new name
        if ('brand_name' in data) {
          const newName = data.brand_name;
          if (!newName) delete data.brand_name;
          else if (normalizeName(newName) !== normalizeName(p.brand_name)
            && partners.rows.some(r => r !== p && normalizeName(r.brand_name) === normalizeName(newName))) {
            return res.status(409).json({ error: `${newName} is already in Partner Brands` });
          }
        }
        // A filled end date always means Retired. Reinstating sends status: 'Current' explicitly.
        if (data.end_date) data.status = 'Retired';
        await updateRows(TABS.PARTNERS, partners.headers, [{ row: p._row, data }]);
        return res.status(200).json({ ok: true });
      }
    }

    res.status(400).json({ error: 'Unknown request type' });
  } catch (err) {
    console.error('dashboard-update error:', err);
    res.status(500).json({ error: err.message });
  }
}
