/**
 * api/grade-brands.js
 *
 * Twice an hour, 25 brands a run. Gathers what the prospect grade needs, for brands that have finished the Amazon check
 * (inbound leads first, then brands found at the most retailers):
 *   1. Location: the brand's own footer, contact and policy pages; for Shopify stores, the city, state and
 *      country set in the store's settings (and which countries it ships to) fill any gaps.
 *   2. Revenue: a published revenue estimate if one exists, and monthly website visits, which become
 *      a traffic estimate (visits x 2% x median product price x 12).
 *   3. Whether they already sell on Walmart, Target and TikTok Shop.
 *   4. US trademark status for the brand name (needed for Amazon Brand Registry and Walmart's Brand Portal).
 * The grade itself is worked out in api/_lib/grade.js whenever the dashboard loads.
 *
 * Manual: /api/grade-brands?key=<CRON_SECRET>&brand_id=<id>   (re-checks that brand even if done)
 */
import { TABS, STATUS } from './_lib/schema.js';
import { readTab, updateRows, logRun } from './_lib/sheets.js';
import { searchNames } from './_lib/spapi.js';
import { askClaude, parseJson } from './_lib/claude.js';
import { CONVERSION_RATE } from './_lib/grade.js';
import { isAuthorized, fetchText, htmlToText, nowIso, mapLimit, normalizeName, normalizeDomain } from './_lib/util.js';

const BATCH_SIZE = 25;
const TIME_BUDGET_MS = 240000;
const MODEL = (process.env.GRADE_MODEL || 'claude-haiku-5-5').trim();
const READY = [STATUS.PRODUCTS_SCANNED, STATUS.PRODUCTS_PARTIAL, STATUS.NO_PRODUCTS];
const ADDRESS_HINT = /(address|located at|mail(?:ing)? to|headquarter|\bsuite\b|\bste\.?\s|\bstreet\b|\bst\.\s|\bavenue\b|\bave\b|\bblvd\b|\broad\b|\bp\.?o\.? box\b|\b\d{5}(?:-\d{4})?\b)/gi;

/** Short windows of page text around anything that looks like part of an address. */
function addressSnippets(text) {
  const out = [];
  let last = -1000;
  for (const m of text.matchAll(ADDRESS_HINT)) {
    if (m.index - last < 400) continue;
    last = m.index;
    out.push(text.slice(Math.max(0, m.index - 250), m.index + 250));
    if (out.length >= 5) break;
  }
  return out;
}

async function findAddress(b) {
  const origin = new URL(/^https?:\/\//i.test(b.website_url) ? b.website_url : `https://${b.website_url}`).origin;
  const paths = b.platform === 'Shopify'
    ? ['/', '/policies/terms-of-service', '/policies/refund-policy', '/policies/privacy-policy', '/pages/contact', '/pages/contact-us']
    : ['/', '/contact', '/contact-us', '/terms', '/terms-of-service', '/privacy-policy'];
  const pages = [];
  for (const path of paths) {
    const r = await fetchText(origin + path, { timeout: 12000, retries: 1 });
    if (!r.ok) continue;
    const text = htmlToText(r.text, 60000);
    // Homepage: the footer sits at the end
    const snippets = addressSnippets(path === '/' ? text.slice(-6000) : text);
    if (snippets.length) pages.push({ url: r.finalUrl, snippets });
    await new Promise(res => setTimeout(res, 300));
  }
  if (!pages.length) return null;
  const reply = await askClaude({
    model: MODEL,
    maxTokens: 500,
    system: `You read text from a brand's own website and find the brand's business mailing address. Respond with ONLY JSON:
{"street": string, "city": string, "state": string, "postal": string, "country": string, "source_url": string}
Use "" for any part not shown. Only use an address the text says belongs to the brand or its company (not a carrier, a returns warehouse marked as such, a retailer, or an example). country is the full English name, e.g. "United States". If no address is shown, return all "".`,
    prompt: `Brand: ${b.brand_name}\n\n` + pages.map(p => `PAGE ${p.url}\n${p.snippets.map(s => `… ${s} …`).join('\n')}`).join('\n\n'),
  });
  const a = parseJson(reply);
  return a && (a.street || a.city || a.country) ? a : null;
}

/** Shopify stores publish their own location and shipping countries at /meta.json. */
async function shopifyMeta(b) {
  const origin = new URL(/^https?:\/\//i.test(b.website_url) ? b.website_url : `https://${b.website_url}`).origin;
  const r = await fetchText(origin + '/meta.json', { timeout: 10000, retries: 1 });
  if (!r.ok) return null;
  try {
    const m = JSON.parse(r.text);
    return m && (m.country || m.city) ? m : null;
  } catch { return null; }
}
const COUNTRY = { US: 'United States', CA: 'Canada', GB: 'United Kingdom', SE: 'Sweden', AU: 'Australia', FR: 'France', DE: 'Germany', KR: 'South Korea' };
const titleCase = t => String(t || '').replace(/\b\w/g, c => c.toUpperCase());

async function research(b) {
  const reply = await askClaude({
    model: MODEL,
    useSearch: true,
    maxSearches: 5,
    maxTokens: 1800,
    system: `You research a consumer beauty or wellness brand for a sales team. Respond with ONLY JSON:
{"published_revenue_low": number|null, "published_revenue_high": number|null, "revenue_source": string, "revenue_url": string,
 "monthly_visits": number|null, "visits_source": string, "visits_url": string,
 "walmart": "yes"|"no"|"unknown", "target": "yes"|"no"|"unknown", "tiktok_shop": "yes"|"no"|"unknown",
 "hq_country": string,
 "us_trademark": "registered"|"pending"|"none found"|"unknown", "us_trademark_detail": string}
published_revenue_* = annual revenue in US dollars as published by a company-data or ecommerce-data site (e.g. Growjo, ZoomInfo, RocketReach, ECDB, Store Leads) or reported in the press. Low and high are equal for a single figure. null if none found; never guess.
monthly_visits = monthly visits to the brand's own website from a traffic site (e.g. Similarweb, Semrush). null if none found.
walmart / target / tiktok_shop = whether the brand's own products are sold on walmart.com, target.com, or a TikTok Shop. "unknown" if you didn't find out.
hq_country = the country the company is based in, "" if not found.
us_trademark = the brand name's status at the US Patent and Trademark Office (USPTO): "registered", "pending" (filed, not yet registered), "none found" (you searched and found no US filing for this brand), or "unknown". Only count a filing for this brand's own name in its own category, not a similar name owned by someone else.
us_trademark_detail = serial or registration number, owner and filing date when found; for "none found", a lookalike mark owned by someone else if you saw one; "" otherwise.`,
    prompt: `Brand: ${b.brand_name}\n${searchNames(b).length > 1 ? `Also search under: ${searchNames(b).filter(n => n !== b.brand_name).join(', ')}\n` : ''}Website: ${b.website_url}${b.category ? `\nCategory: ${b.category}` : ''}`,
  });
  return parseJson(reply) || {};
}

const median = arr => {
  const s = arr.filter(n => n > 0).sort((a, b) => a - b);
  return s.length ? s[Math.floor(s.length / 2)] : null;
};
const yn = v => (['yes', 'no'].includes(v) ? v : '');
const toNum = v => (Number.isFinite(Number(v)) && v !== null && v !== '' ? Math.round(Number(v)) : '');

export default async function handler(req, res) {
  if (!isAuthorized(req)) return res.status(401).json({ error: 'Unauthorized' });
  const deadline = Date.now() + TIME_BUDGET_MS;
  const errors = [];
  try {
    const [brands, products, partners] = await Promise.all([readTab(TABS.BRANDS), readTab(TABS.PRODUCTS), readTab(TABS.PARTNERS).catch(() => ({ rows: [] }))]);
    // Brands Medaltus already works with (current or retired) aren't prospects: don't spend research on them
    const partnerNames = new Set(partners.rows.map(p => normalizeName(p.brand_name)).filter(Boolean));
    const partnerSites = new Set(partners.rows.map(p => normalizeDomain(p.website_url)).filter(Boolean));
    const isPartner = b => partnerNames.has(normalizeName(b.brand_name)) || partnerSites.has(normalizeDomain(b.website_url));
    const prices = {};
    for (const p of products.rows) {
      const n = Number(String(p.price || '').replace(/[$,]/g, ''));
      if (n > 0 && p.available !== 'N') (prices[p.brand_id] ||= []).push(n);
    }

    const queue = req.query?.brand_id
      ? brands.rows.filter(b => b.brand_id === req.query.brand_id)
      : brands.rows
        .filter(b => b.website_url && !b.grade_checked_at && READY.includes(b.discovery_status) && b.amazon_checked_at && !isPartner(b))
        .sort((x, y) => (y.inbound_at ? 1 : 0) - (x.inbound_at ? 1 : 0) || (Number(y.source_count) || 0) - (Number(x.source_count) || 0))
        .slice(0, BATCH_SIZE);

    const { results } = await mapLimit(queue, 5, async b => {
      const data = { grade_checked_at: nowIso() };
      const notes = [];
      try {
        const addr = await findAddress(b);
        if (addr) Object.assign(data, { biz_street: addr.street || '', biz_city: addr.city || '', biz_state: addr.state || '',
          biz_postal: addr.postal || '', biz_country: addr.country || '', address_source: addr.source_url || '' });
        else notes.push('No address on their site');
      } catch (e) { notes.push(`Address lookup failed: ${e.message}`); }

      if (b.platform === 'Shopify') {
        try {
          const m = await shopifyMeta(b);
          if (m) {
            if (Array.isArray(m.ships_to_countries)) data.ships_to = m.ships_to_countries.join(', ');
            if (!data.biz_country) {
              Object.assign(data, { biz_city: titleCase(m.city), biz_state: m.province || '', biz_country: COUNTRY[m.country] || m.country || '',
                address_source: 'Shopify store settings (city only)' });
            }
          }
        } catch (e) { notes.push(`Store settings lookup failed: ${e.message}`); }
      }

      try {
        const r = await research(b);
        Object.assign(data, {
          rev_published_low: toNum(r.published_revenue_low), rev_published_high: toNum(r.published_revenue_high),
          rev_published_source: [r.revenue_source, r.revenue_url].filter(Boolean).join(' '),
          monthly_visits: toNum(r.monthly_visits), visits_source: [r.visits_source, r.visits_url].filter(Boolean).join(' '),
          walmart_presence: /links to walmart/i.test(b.signals) ? 'yes' : yn(r.walmart),
          target_presence: /links to target/i.test(b.signals) ? 'yes' : yn(r.target),
          tiktok_shop_presence: yn(r.tiktok_shop),
          us_trademark: ['registered', 'pending', 'none found'].includes(r.us_trademark) ? r.us_trademark : '',
          us_trademark_detail: String(r.us_trademark_detail || '').slice(0, 300),
        });
        if (!data.biz_country && r.hq_country) { data.biz_country = r.hq_country; data.address_source = 'Web research (country only)'; }
        const price = median(prices[b.brand_id] || []);
        if (price) data.avg_price = price.toFixed(2);
        if (data.monthly_visits && price) data.rev_traffic_annual = Math.round(data.monthly_visits * CONVERSION_RATE * price * 12);
        if (!data.rev_published_low && !data.rev_traffic_annual) notes.push('No revenue or traffic estimate found');
      } catch (e) {
        notes.push(`Research failed: ${e.message}`);
        delete data.grade_checked_at;          // try again next run
      }
      data.grade_notes = notes.join(' | ');
      return { row: b._row, data, name: b.brand_name };
    }, deadline);

    const updates = results.filter(Boolean);
    for (const u of updates) if (/failed/.test(u.data.grade_notes)) errors.push(`${u.name}: ${u.data.grade_notes}`);
    await updateRows(TABS.BRANDS, brands.headers, updates.map(({ row, data }) => ({ row, data })));
    await logRun({ job: 'grade-brands', processed: queue.length, updated: updates.length, errors: errors.join(' || ') });
    res.status(200).json({ ok: true, processed: queue.length, updated: updates.length,
      brands: updates.map(u => ({ brand: u.name, ...u.data })), errors });
  } catch (err) {
    console.error('grade-brands error:', err);
    await logRun({ job: 'grade-brands', errors: err.message });
    res.status(500).json({ error: err.message });
  }
}
