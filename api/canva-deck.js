/**
 * api/canva-deck.js
 *
 * Builds a discovery-call deck in Canva for one brand. POST JSON: { brand_id }
 * Fills the tagged "Discovery Call Autofill" template from the brand's scan data (confirmed facts
 * only; anything unknown becomes a plain question), saves the new design to the Discovery Calls
 * folder, and stores its link on the brand (deck_url, deck_at).
 * GET returns { connected } so the dashboard knows whether Canva is set up.
 */
import { TABS } from './_lib/schema.js';
import { readTab, updateRows, writeHeaderCells } from './_lib/sheets.js';
import { isDashboardAuthorized, nowIso } from './_lib/util.js';
import { autofillDeck, canvaReady } from './_lib/canva.js';

const num = v => Number(String(v ?? '').replace(/[^0-9.]/g, '')) || 0;
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;

function callDate(b) {
  const d = b.call_at ? new Date(b.call_at) : new Date();
  return (Number.isNaN(d.getTime()) ? new Date() : d)
    .toLocaleDateString('en-US', { timeZone: 'America/New_York', month: 'long', day: 'numeric', year: 'numeric' });
}

/** Deck text for one brand. Field names match the columns in canva-template-fields.csv. */
export function deckValues(b) {
  const name = String(b.brand_name || '').trim();
  const site = String(b.website_url || '').replace(/^https?:\/\/(www\.)?/i, '').replace(/\/.*$/, '');
  const asins = num(b.amazon_asin_count), prods = num(b.product_count);
  const platform = String(b.platform || '').trim();
  return {
    brand: `PREPARED FOR ${name.toUpperCase()}`,
    headline_1: `Growing ${name}`,
    headline_2: 'on every channel.',
    call_date: callDate(b),
    agenda_line: `Where you want to take ${name}`,
    today_title: `${name} today.`,
    q1: `How did ${name} start, and where are things today?`,
    q2: 'Which products are your best sellers?',
    q3: 'Where do your orders come from today?',
    q4: 'Who handles fulfillment today?',
    q5: `What would a great 2027 look like for ${name}?`,
    ask_amazon: asins
      ? `We found ${plural(asins, 'Amazon listing')} for ${name}. Who manages them today?`
      : 'Have you looked at selling on Amazon before?',
    ask_site: prods ? `Which of your ${prods} products would you lead with online?` : 'Which products would you lead with online?',
    ask_pricing: 'How should pricing line up as you add channels?',
    ask_delivery: 'Who packs and ships your orders today?',
    growth_title: `Where ${name} could grow next.`,
    main_channel: 'Your website',
    main_site: [site, platform].filter(Boolean).join(' · '),
    ch1: 'Amazon',
    ch1_why: asins ? 'Listings exist; build on them' : 'Where shoppers search first',
    ch2: 'TikTok Shop',
    ch2_why: 'Your audience can buy in-app',
    ch3: 'Target+',
    ch3_why: 'Curated, invite-only marketplace',
    ch4: 'Walmart',
    ch4_why: 'Everyday reach at scale',
    next_line: `Where ${name} is and where it’s going.`,
  };
}

export default async function handler(req, res) {
  if (!isDashboardAuthorized(req)) return res.status(401).json({ error: 'Unauthorized' });
  if (req.method === 'GET') return res.json({ connected: await canvaReady() });
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
    const brands = await readTab(TABS.BRANDS);
    const b = brands.rows.find(r => r.brand_id === body.brand_id);
    if (!b) return res.status(404).json({ error: 'Brand not found' });
    if (!(await canvaReady())) return res.status(409).json({ error: 'Canva is not connected yet.' });

    const deck = await autofillDeck(deckValues(b), `${b.brand_name} · Discovery Call`);
    // Canva's own edit links expire after 30 days; this one keeps working for anyone with access
    const data = { deck_url: `https://www.canva.com/design/${deck.id}/edit`, deck_at: nowIso() };
    const missing = Object.keys(data).filter(k => !brands.headers.includes(k));
    if (missing.length) { await writeHeaderCells(TABS.BRANDS, brands.headers.length, missing); brands.headers.push(...missing); }
    await updateRows(TABS.BRANDS, brands.headers, [{ row: b._row, data }]);
    return res.json({ ok: true, ...data, design_id: deck.id, unfilled: deck.unfilled });
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
}
