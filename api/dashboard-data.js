/**
 * api/dashboard-data.js
 *
 * Dashboard: all data for Current Brands, Retired Brands, and Future Prospects in one call.
 * Auth: x-dashboard-key header must equal DASHBOARD_PASSWORD.
 */
import { TABS, STATUS, OUTREACH_STAGES, OUTREACH_CLOSED, EMAIL_LOG_SHEET_ID } from './_lib/schema.js';

// Attachment names that count as the proposal ("2026-12 Medaltus + QualityStar Partnership Opportunity.pdf")
// Our team's addresses: anyone at medaltus.com, plus teammates who write from another company's address
const OUR_FROM = /@medaltus\.com\b|jcarter@ozleebrands\.com/i;
const CONTRACT_FILE = /contract|agreement/i;
const PROPOSAL_FILE = /partner(ship)?\s+opportunity|proposal|partner\s+brief|growth\s+plan/i;
import { pixelUrl } from './email-open.js';
import { readTab } from './_lib/sheets.js';
import { isDashboardAuthorized } from './_lib/util.js';
import { gradeBrand } from './_lib/grade.js';

const PROSPECT_FIELDS = [
  'brand_id', 'brand_name', 'website_url', 'category', 'amazon_brand_name', 'instagram_handle',
  'tiktok_handle', 'lead_source', 'first_seen', 'sources', 'source_count', 'signals', 'platform',
  'product_count', 'upc_coverage', 'discovery_status', 'logo_url', 'amazon_status',
  'amazon_asin_count', 'amazon_upc_matches', 'amazon_max_sellers', 'amazon_price_gap',
  'amazon_checked_at', 'amazon_notes', 'amazon_seller_id', 'amazon_brand_buybox', 'amazon_store', 'amazon_other_listings', 'hubspot_company_id', 'hubspot_url', 'hubspot_owner', 'hubspot_stage', 'hubspot_synced_at', 'outreach_status', 'outreach_owner', 'outreach_updated',
  'next_step', 'outreach_notes', 'contact_name', 'contact_title', 'contact_email', 'contact_linkedin',
  'scan_status', 'scan_completed_at', 'audit_status', 'role_emails', 'warm_intros', 'contacts_checked_at', 'hubspot_company_id',
  // Inbound (website form)
  'form_message', 'referred_by', 'hero_products', 'est_revenue', 'inbound_at', 'inbound_step', 'inbound_updated', 'inbound_note',
  'inbound_answers', 'audit_sent_at', 'audit_due', 'followup_case', 'reply_stage', 'reply_stage_at', 'call_at', 'nurture_at', 'starred', 'deck_url', 'deck_at', 'amazon_velocity', 'amazon_velocity_at',
  // Prospect grade inputs
  'biz_street', 'biz_city', 'biz_state', 'biz_postal', 'biz_country', 'address_source',
  'rev_published_low', 'rev_published_high', 'rev_published_source', 'monthly_visits', 'visits_source',
  'avg_price', 'rev_traffic_annual', 'walmart_presence', 'target_presence', 'tiktok_shop_presence',
  'grade_checked_at', 'grade_notes', 'rev_amazon_30d', 'rev_dtc_monthly',
  'ships_to', 'us_trademark', 'us_trademark_detail',
];
const INBOUND_UNMATCHED_DAYS = 30;
const HIDDEN = [STATUS.DUPLICATE];

const isRetired = p => /^retired$/i.test(String(p.status || '').trim()) || Boolean(String(p.end_date || '').trim());
const pick = (row, fields) => Object.fromEntries(fields.map(f => [f, row[f] ?? '']));

/**
 * Outreach progress for one brand, from the email log (sending is manual, from Gmail):
 * emails we sent before they replied fill Email 1-4 in order; replies, bounces and later emails are listed too.
 * Hand-marked steps (LinkedIn) are kept from the flow's saved events.
 */
function flowEvents(flow, row, saved, mails, opens = []) {
  const day = s => String(s || '').slice(0, 10);
  const startMs = Math.min(...[Date.parse(flow.start || ''), Date.parse(row.saved_at || '')].filter(n => !isNaN(n)));
  const from = isFinite(startMs) ? startMs - 86400000 : 0;
  const steps = ['e1', 'e2', 'e3', 'e4'], out = saved.filter(e => e.manual);
  let replied = false, n = 0;
  for (const m of mails) {
    if (Date.parse(m.sent_at) < from) continue;
    const at = day(m.sent_at);
    if (m.direction === 'Sent') {
      if (!replied && n < steps.length) out.push({ t: 'sent', step: steps[n++], at, ts: Date.parse(m.sent_at), subject: m.subject || '', gmail_url: m.gmail_url || '' });
      else out.push({ t: 'sent', at, label: 'Follow-up', subject: m.subject || '', gmail_url: m.gmail_url || '' });
    } else if (/mailer-daemon|postmaster/i.test(String(m.from || ''))) out.push({ t: 'bounce', at });
    else { replied = true; out.push({ t: 'reply', at, subject: m.subject || '', gmail_url: m.gmail_url || '' }); }
  }
  // Opens of the tracking pixel: only after that email was sent, and not in its first minute (your own Sent view)
  for (const o of opens) {
    const sent = out.find(e => e.t === 'sent' && e.step === o.step);
    const t = Date.parse(o.opened_at);
    if (sent && t > sent.ts + 60000) out.push({ t: 'open', step: o.step, at: day(o.opened_at), ts: t });
  }
  return out.sort((a, b) => String(a.at).localeCompare(String(b.at)) || (a.ts || 0) - (b.ts || 0));
}

export default async function handler(req, res) {
  if (!isDashboardAuthorized(req)) return res.status(401).json({ error: 'Wrong or missing dashboard password' });
  try {
    const [partners, brands, products, contacts, inbound, cases, flows, sentMail, replyMail, notesTab, dncTab, callsTab, opensTab] = await Promise.all([
      readTab(TABS.PARTNERS).catch(() => ({ rows: [] })),
      readTab(TABS.BRANDS),
      readTab(TABS.PRODUCTS),
      readTab(TABS.CONTACTS).catch(() => ({ rows: [] })),
      readTab(TABS.INBOUND).catch(() => ({ rows: [] })),
      readTab(TABS.CASES).catch(() => ({ rows: [] })),
      readTab(TABS.FLOWS).catch(() => ({ rows: [] })),
      readTab(TABS.EMAILS_SENT, { sheet: EMAIL_LOG_SHEET_ID }).catch(() => ({ rows: [] })),
      readTab(TABS.EMAILS_REPLIES, { sheet: EMAIL_LOG_SHEET_ID }).catch(() => ({ rows: [] })),
      readTab(TABS.NOTES).catch(() => ({ rows: [] })),
      readTab(TABS.DNC).catch(() => ({ rows: [] })),
      readTab(TABS.CALLS, { sheet: EMAIL_LOG_SHEET_ID }).catch(() => ({ rows: [] })),
      readTab(TABS.OPENS).catch(() => ({ rows: [] })),
    ]);
    const opensBy = {};
    for (const o of opensTab.rows) if (o.brand_id && o.step) (opensBy[o.brand_id] ||= []).push(o);
    const base = `https://${req.headers['x-forwarded-host'] || req.headers.host}`;
    // Calls with each lead from Google Calendar (start times, oldest first)
    const callsBy = {};
    for (const c of callsTab.rows) if (c.brand_id && c.start) (callsBy[c.brand_id] ||= []).push({ start: c.start, title: c.title || '' });
    Object.values(callsBy).forEach(a => a.sort((x, y) => String(x.start).localeCompare(String(y.start))));
    const notesBy = {};
    for (const n of notesTab.rows) if (n.brand_id && n.text && n.kind !== 'deleted') (notesBy[n.brand_id] ||= []).push({ id: n.note_id, kind: n.kind, text: n.text, at: n.created_at });
    // Emails with each brand (from the Gmail script): counts, last sent, last reply, and the latest few
    const emailsBy = {};
    const emails = [
      ...sentMail.rows.map(e => ({ ...e, direction: 'Sent' })),
      // A teammate writing from another company's address was logged as a reply by older versions of the email log: count it as ours
      ...replyMail.rows.map(e => ({ ...e, direction: OUR_FROM.test(String(e.from || '')) ? 'Sent' : 'Received', sent_at: e.received_at })),
    ];
    // A send that was resent within a day with the same subject to a different address (a mistyped address that bounced)
    // is dropped, so only the email that arrived shows and counts.
    const subj = s => String(s || '').replace(/^(re|fwd?):\s*/i, '').trim().toLowerCase();
    const resent = e => e.direction === 'Sent' && sentMail.rows.some(o => o !== e && o.brand_id === e.brand_id && subj(o.subject) === subj(e.subject)
      && String(o.to).toLowerCase() !== String(e.to).toLowerCase() && Date.parse(o.sent_at) > Date.parse(e.sent_at) && Date.parse(o.sent_at) - Date.parse(e.sent_at) < 86400000);
    // Bounce notices (logged with the brand they bounced from) count only toward outreach, never as a reply
    const isBounce = e => e.direction !== 'Sent' && /mailer-daemon|postmaster/i.test(String(e.from || ''));
    const mailsBy = {};   // every logged email per brand, oldest first, for outreach progress
    for (const e of emails.sort((a, b) => String(a.sent_at).localeCompare(String(b.sent_at)))) {
      if (!e.brand_id || resent(e)) continue;
      (mailsBy[e.brand_id] ||= []).push(e);
      if (isBounce(e)) continue;
      const x = (emailsBy[e.brand_id] ||= { sent: 0, received: 0, last_sent_at: '', last_reply_at: '', last_direction: '', recent: [] });
      if (e.direction === 'Sent') { x.sent++; x.last_sent_at = e.sent_at; } else { x.received++; x.last_reply_at = e.sent_at; }
      x.last_direction = e.direction;
      // A partner opportunity / proposal attached to an email we sent: the dashboard marks the lead "Proposal sent" from it
      if (e.direction === 'Sent' && PROPOSAL_FILE.test(String(e.attachments || ''))) {
        x.proposal_at = e.sent_at;
        x.proposal_file = String(e.attachments).split(' | ').find(f => PROPOSAL_FILE.test(f)) || '';
        x.proposal_url = e.gmail_url || '';
      }
      if (e.direction === 'Sent' && CONTRACT_FILE.test(String(e.attachments || ''))) {
        x.contract_at = e.sent_at;
        x.contract_file = String(e.attachments).split(' | ').find(f => CONTRACT_FILE.test(f)) || '';
      }
      x.recent.push({ direction: e.direction, sent_at: e.sent_at, from: e.from, to: e.to, subject: e.subject,
        preview: String(e.preview || '').slice(0, 300), hours_to_reply: e.hours_to_reply || '', gmail_url: e.gmail_url, attachments: e.attachments || '' });
      if (x.recent.length > 8) x.recent.shift();
    }
    // Form submissions the scanner couldn't turn into a brand (personal email, no brand name), last 30 days.
    // Partner submissions and duplicates are logged too but aren't listed here.
    const since = Date.now() - INBOUND_UNMATCHED_DAYS * 86400000;
    // Our own test submissions (anyone at medaltus.com, or test- rows) never show anywhere
    const ourTest = (id, email) => String(id || '').startsWith('test-') || /@medaltus\.com$/i.test(String(email || '').trim());
    const inboundUnmatched = inbound.rows
      .filter(r => !r.brand_id && /No brand/.test(r.outcome) && Date.parse(r.received_at) > since && !ourTest('', r.email))
      .map(r => pick(r, ['received_at', 'form_name', 'page', 'name', 'email', 'brand_text', 'requests', 'outcome']))
      .reverse();
    const contactsBy = {};
    for (const c of contacts.rows) (contactsBy[c.brand_id] ||= []).push({
      name: c.name, title: c.title, rank: Number(c.rank) || 9, email: c.email, email_source: c.email_source,
      linkedin_url: c.linkedin_url, source: c.source, source_url: c.source_url, evidence: c.evidence,
      email_status: c.email_status, email_checked_at: c.email_checked_at });

    // Per-brand product rollups
    const stats = {};
    for (const p of products.rows) {
      const s = (stats[p.brand_id] ||= { variants: 0, titles: new Set(), withUpc: 0, onAmazon: 0, notOnAmazon: 0 });
      s.variants++;
      if (p.product_title) s.titles.add(p.product_title);
      if (p.upc) s.withUpc++;
      if (p.asin) s.onAmazon++;
      else if (String(p.match_method).startsWith('upc: not found')) s.notOnAmazon++;
    }

    const prospects = brands.rows
      .filter(b => !HIDDEN.includes(b.discovery_status) && !ourTest(b.brand_id, b.contact_email))
      .map(b => {
        const s = stats[b.brand_id];
        const g = gradeBrand(b, s ? { products: s.titles.size } : null);
        return {
          ...pick(b, PROSPECT_FIELDS),
          _row: b._row,
          contacts: (contactsBy[b.brand_id] || []).sort((x, y) => x.rank - y.rank),
          email: emailsBy[b.brand_id] || null,
          calls: callsBy[b.brand_id] || [],
          notes: (notesBy[b.brand_id] || []).sort((x, y) => String(y.at).localeCompare(String(x.at))),
          grade: { grade: g.grade, score: g.score, label: g.label, reasons: g.reasons, stops: g.stops,
            revenue: g.revenue ? { value: g.revenue.value, basis: g.revenue.basis } : null },
          stats: s ? { variants: s.variants, products: s.titles.size, withUpc: s.withUpc,
            onAmazon: s.onAmazon, notOnAmazon: s.notOnAmazon } : null,
        };
      });

    const partnerRows = partners.rows.map(p => ({ ...p }));
    const sheetId = (process.env.BRAND_SCANNER_SHEET_ID || '').trim();

    res.setHeader('Cache-Control', 'no-store');
    res.status(200).json({
      dnc: dncTab.rows.filter(r => r.value && !r.removed_at).map(r => ({ value: String(r.value).toLowerCase(), brand_id: r.brand_id, reason: r.reason, added_at: r.added_at })),
      ok: true,
      generatedAt: new Date().toISOString(),
      sheetUrl: sheetId ? `https://docs.google.com/spreadsheets/d/${sheetId}/edit` : '',
      stages: OUTREACH_STAGES,
      closedStages: OUTREACH_CLOSED,
      current: partnerRows.filter(p => !isRetired(p)),
      retired: partnerRows.filter(p => isRetired(p)),
      prospects,
      inboundUnmatched,
      caseStudies: cases.rows.filter(c => c.case_id).map(({ _row, ...c }) => c),
      flows: flows.rows.filter(f => f.brand_id).map(f => {
        const parse = (v, d) => { try { return JSON.parse(v || '') ?? d; } catch { return d; } };
        const flow = parse(f.flow, {});
        return { ...flow, brand_id: f.brand_id, brand_name: f.brand_name, outcome: f.outcome || '',
          events: flowEvents(flow, f, parse(f.events, []), mailsBy[f.brand_id] || [], opensBy[f.brand_id] || []), saved_at: f.saved_at, sample: false,
          pixels: Object.fromEntries(['e1', 'e2', 'e3', 'e4'].map(s => [s, pixelUrl(base, f.brand_id, s)])) };
      }),
    });
  } catch (err) {
    console.error('dashboard-data error:', err);
    res.status(500).json({ error: err.message });
  }
}
