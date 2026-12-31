/**
 * api/amazon-velocity.js
 *
 * The brand's current Amazon sales velocity, for the Products tab on the brand page. POST JSON: { brand_id }
 * One Helium 10 product search for listings under the brand's name (its Amazon brand name too, when set);
 * if none, listings with the brand's name in the title. Saves the listings with their estimated units and
 * revenue on the brand (amazon_velocity, amazon_velocity_at). Runs only when someone clicks Refresh.
 */
import { TABS } from './_lib/schema.js';
import { readTab, updateRows, writeHeaderCells } from './_lib/sheets.js';
import { isDashboardAuthorized, nowIso } from './_lib/util.js';
import { callTool, helium10Ready } from './_lib/helium10.js';

const FIELDS = ['amazon_standard_identification_number', 'brand', 'title', 'price', 'review_count', 'reviews_rating',
  'child_monthly_sales', 'child_year_sales', 'child_monthly_revenue', 'buy_box_seller', 'number_of_sellers', 'sales_rank'];
const productsOf = out => (typeof out === 'string' ? (() => { try { return JSON.parse(out); } catch { return {}; } })() : out)?.data?.products || [];
const quote = n => /,/.test(n) ? `"${n.replace(/"/g, '')}"` : n;

export default async function handler(req, res) {
  if (!isDashboardAuthorized(req)) return res.status(401).json({ error: 'Unauthorized' });
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
    const brands = await readTab(TABS.BRANDS);
    const b = brands.rows.find(r => r.brand_id === String(body.brand_id || ''));
    if (!b) return res.status(404).json({ error: 'Brand not found' });
    if (!await helium10Ready()) return res.status(409).json({ error: 'Helium 10 is not connected. Open /api/h10-connect to connect it.' });

    const names = [...new Set([b.brand_name, b.amazon_brand_name].map(s => String(s || '').trim()).filter(Boolean))];
    const search = filters => callTool('search_products', { marketplace: 'US', limit: 100, fields: FIELDS, sort_by: '-child_monthly_sales', filters });
    let rows = productsOf(await search({ brand_include: names.map(quote).join(', ') })), how = 'brand';
    if (!rows.length) {
      // Listed under another brand name: look for their name in the title (could include resellers' listings)
      rows = productsOf(await search({ title_include_keyword: names[0] }));
      how = 'title';
    }
    const listings = rows.map(r => ({
      asin: r.amazon_standard_identification_number, brand: String(r.brand || ''), title: String(r.title || '').slice(0, 160),
      price: Math.round(Number(r.price) || 0) / 100, reviews: Number(r.review_count) || 0, rating: Number(r.reviews_rating) || null,
      units_30d: Number(r.child_monthly_sales) || 0, units_12m: Number(r.child_year_sales) || 0,
      revenue_30d: Math.round((Number(r.child_monthly_revenue) || 0) / 100), seller: String(r.buy_box_seller || ''),
      sellers: Number(r.number_of_sellers) || 0, rank: Number(r.sales_rank) || null,
    })).slice(0, 60);
    const data = { amazon_velocity: JSON.stringify({ how, listings }), amazon_velocity_at: nowIso() };
    const missing = Object.keys(data).filter(k => !brands.headers.includes(k));
    if (missing.length) { await writeHeaderCells(TABS.BRANDS, brands.headers.length, missing); brands.headers.push(...missing); }
    await updateRows(TABS.BRANDS, brands.headers, [{ row: b._row, data }]);
    return res.status(200).json({ ok: true, how, listings, at: data.amazon_velocity_at });
  } catch (err) {
    console.error('amazon-velocity error:', err);
    return res.status(500).json({ error: err.message });
  }
}
