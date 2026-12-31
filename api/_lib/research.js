/**
 * api/_lib/research.js
 *
 * Post-call Amazon competitor research for one brand, run by hand from the brand page's Research tab.
 * Same process used for the QualityStar and Photogenics + Co partner briefs:
 *
 *  1. Plan: group the brand's website products into product types, each one EXACT form (magnesium oxide,
 *     not "magnesium"; glass candle, not "candle"), with the Amazon title phrase and the price range to search.
 *     You check and edit these before anything runs.
 *  2. Per product type (3 Helium 10 calls: product search, keyword compare of the picks, keyword scoring):
 *     - only listings in the same exact form and the brand's price range (a quick AI pass drops other forms,
 *       packs, bundles, dupes and holiday-only items)
 *     - category leaders: the top sellers over the last 12 months, one listing per brand
 *     - current competitors: launch-level listings (under 300 reviews, or 3x the brand's own reviews if more), one per
 *       brand, leaders' brands left out, picked by the BSR closest to the brand's own listing (its ASIN, if given)
 *       or to the middle of the launch-level pack
 *     - benchmark: median monthly units of ALL launch-level listings (12-month sales / 12, so December
 *       doesn't inflate it)
 *     - keywords: Top 20 (highest search volume), Opportunity (lowest competition with 300+ searches) and
 *       Reach for the Stars (5,000+ searches and 5,000+ competing products), with other brands' names,
 *       forms, scents and claims the brand doesn't have taken out
 *  3. Sales projections per product: year 1 units = 75% of the benchmark's MONTHLY units, as the whole year;
 *     year 2 = year 1 x 1.5. Priced at the brand's website price.
 *
 * Helium 10 calls: 3 per product type, and only when you click Run. Nothing here runs on a schedule.
 */
import { callTool } from './helium10.js';
import { askClaude, parseJson } from './claude.js';

export const LAUNCH_REVIEWS = 300;      // under this = launch level (a fair comparison for a brand starting at 0 reviews)
export const Y1_SHARE = 0.75;           // year 1 units = 75% of a comparable product's monthly units, as the whole year
export const Y2_FACTOR = 1.5;           // year 2 = year 1 + 50%
export const MIN_YEAR_UNITS = 12;       // listings that sold under 1 a month aren't real competition
const SMART = () => (process.env.RESEARCH_MODEL || 'claude-sonnet-5-5').trim();

const FIELDS = ['amazon_standard_identification_number', 'brand', 'title', 'price', 'review_count', 'reviews_rating',
  'child_monthly_sales', 'child_year_sales', 'child_monthly_revenue', 'sales_rank', 'age_in_months'];
const JUNK = /\b(\d+\s?-?\s?pack|pack of|set of|\d+\s?pcs|bundle|bulk|wholesale|samples?|sampler|dupe|inspired by|refill|travel size|mini|gift set|variety)\b/i;
const brandKey = b => String(b || '').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 8);
const median = a => { const s = [...a].sort((x, y) => x - y); const m = s.length >> 1; return s.length ? (s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2) : 0; };
const productsOf = out => (typeof out === 'string' ? (() => { try { return JSON.parse(out); } catch { return {}; } })() : out)?.data?.products || [];
const keywordsOf = out => (typeof out === 'string' ? (() => { try { return JSON.parse(out); } catch { return {}; } })() : out)?.data?.keywords || [];

/* ───────────── 1. Plan product types from the brand's website products ───────────── */
export async function planTypes(brand, products) {
  const seen = new Map();
  for (const p of products) {
    const title = [p.product_title, p.variant_title && !/default/i.test(p.variant_title) ? p.variant_title : ''].filter(Boolean).join(' · ');
    const price = Number(p.price) || 0;
    if (!title || seen.has(title)) continue;
    seen.set(title, { title, price, type: p.product_type || '', url: p.product_url || '' });
  }
  const list = [...seen.values()].slice(0, 250);
  if (!list.length) throw new Error('No website products for this brand yet. Run the product scan first.');
  const prompt = `Brand: ${brand.brand_name} (${brand.website_url})
Their website products (index | title · variant | price | store category):
${list.map((p, i) => `${i} | ${p.title} | $${p.price} | ${p.type}`).join('\n')}

Group the products into Amazon product types for competitor research. Rules:
- One product type = one EXACT form a shopper compares directly. Supplements: the exact compound and format
  (e.g. "magnesium oxide tablets", not "magnesium"). Candles: vessel matters when price differs (glass vs concrete).
  Fragrance: concentration matters (eau de parfum vs perfume oil vs solid).
- Sizes of the same form go in ONE type (a 50 ml and a 100 ml eau de parfum are one type), and so do gift sets of that
  form. Aim for the fewest types that still keep different forms apart; small add-ons (refills, hand wash) can be their own type.
- Leave out gift cards, merch, accessories, samples and anything not sold as a product.
- "phrase": the shortest phrase nearly every comparable Amazon listing has in its title (e.g. "magnesium oxide", "reed diffuser").
- "exclude": comma-separated title words that mark OTHER forms to drop (e.g. "glycinate, citrate, gummies").
- "category": the Amazon department (e.g. "Health & Household", "Beauty & Personal Care", "Home & Kitchen").
- Every product index belongs to at most one type.

JSON only:
{"types":[{"name":"short name","form":"exact form in a few words","phrase":"","exclude":"","category":"","skus":[0,1]}],
 "skipped":[indexes]}`;
  const r = parseJson(await askClaude({ system: 'You are an Amazon marketplace analyst. Answer with JSON only.', prompt, maxTokens: 6000, model: SMART() }));
  if (!r?.types?.length) throw new Error('Could not group the products into types. Try again.');
  return r.types.map((t, n) => {
    const skus = (t.skus || []).map(i => list[i]).filter(Boolean).map(p => ({ title: p.title, price: p.price }));
    const prices = skus.map(s => s.price).filter(x => x > 0);
    return {
      id: `t${n + 1}`, name: String(t.name || `Type ${n + 1}`), form: String(t.form || ''), phrase: String(t.phrase || ''),
      exclude: String(t.exclude || ''), category: String(t.category || ''),
      lo: prices.length ? Math.floor(Math.min(...prices) * 0.75) : 0, hi: prices.length ? Math.ceil(Math.max(...prices) * 1.25) : 0, skus,
    };
  }).filter(t => t.skus.length);
}

/* ───────────── 2. Competitors, leaders, benchmark and keywords for one type ───────────── */
async function sameForm(type, rows) {
  if (!rows.length) return [];
  const prompt = `Product type: ${type.name}. Exact form: ${type.form}.
The brand sells: ${type.skus.map(s => s.title).slice(0, 15).join('; ')}

Amazon listings (index | brand | title):
${rows.map((r, i) => `${i} | ${r.brand} | ${String(r.title).slice(0, 140)}`).join('\n')}

List the listings to DROP because a shopper would NOT compare them directly with the brand's products:
a different form or product type (titles that don't name the vessel or format are fine; only drop clear mismatches),
a multi-pack, bundle, variety set or gift set (unless the brand's products are sets), a dupe or "inspired by" listing,
or a holiday-only item. Keep everything else. JSON only: {"drop":[indexes]}`;
  const r = parseJson(await askClaude({ system: 'You are an Amazon marketplace analyst. Answer with JSON only.', prompt, maxTokens: 3000, model: SMART() }));
  if (!r || !Array.isArray(r.drop)) throw new Error('The form check did not answer. Run it again.');
  const drop = new Set(r.drop.map(Number));
  return rows.filter((_, i) => !drop.has(i));
}

const slim = r => ({
  asin: r.amazon_standard_identification_number, brand: String(r.brand || '').trim(), title: String(r.title || '').slice(0, 160),
  price: Math.round(Number(r.price) || 0) / 100, reviews: Number(r.review_count) || 0, rating: Number(r.reviews_rating) || null,
  units_mo: Math.round((Number(r.child_year_sales) || 0) / 12), units_30d: Number(r.child_monthly_sales) || 0, rank: Number(r.sales_rank) || null,
});

/** Nearest BSR first (compared on a log scale, so 2,000 vs 4,000 counts the same as 20,000 vs 40,000); unranked last. */
function byCloseness(rows, target) {
  if (!target) return rows;
  const d = r => (r.rank ? Math.abs(Math.log(r.rank) - Math.log(target)) : Infinity);
  return [...rows].sort((a, b) => d(a) - d(b) || b.units_mo - a.units_mo);
}

/** Picks up to n listings, one per brand, skipping brands in `skip`. */
function distinct(rows, n, skip = new Set()) {
  const out = [], used = new Set(skip);
  for (const r of rows) {
    const k = brandKey(r.brand);
    if (!k || used.has(k)) continue;
    used.add(k); out.push(r);
    if (out.length === n) break;
  }
  return out;
}

async function relevantKeywords(type, brand, rows, otherBrands) {
  const own = brandKey(brand.brand_name);
  const brandWords = [...otherBrands].filter(b => b.length >= 4);
  // the phrase has to name the product (e.g. "candle" for candles), which drops holidays, misspellings and gift-guide noise
  const GENERIC = new Set(['with', 'from', 'that', 'this', 'pre', 'moistened', 'daily', 'women', 'face', 'skin', 'care', 'formula', 'product', 'products']);
  const core = [...new Set(`${type.phrase || ''} ${type.form || ''}`.toLowerCase().split(/[^a-z0-9]+/)
    .filter(w => w.length >= 4 && !GENERIC.has(w)).map(w => w.replace(/(es|s)$/, '')))];
  let pool = rows.filter(k => (Number(k.search_volume) || 0) >= 150)
    .filter(k => !core.length || core.some(w => String(k.phrase || '').toLowerCase().includes(w)))
    .filter(k => { const p = String(k.phrase || '').toLowerCase(); const flat = p.replace(/[^a-z0-9]/g, ''); return !brandWords.some(b => flat.includes(b)) && !(own && flat.includes(own)); })
    .sort((a, b) => b.search_volume - a.search_volume).slice(0, 250);
  if (!pool.length) return [];
  const prompt = `Product type: ${type.name}. Exact form: ${type.form}.
The brand's products: ${type.skus.map(s => s.title).slice(0, 25).join('; ')}

Amazon search phrases (index | phrase):
${pool.map((k, i) => `${i} | ${k.phrase}`).join('\n')}

List the phrases to DROP: other brand or product names, other forms or product types, scents, flavors, sizes or
ingredients the brand clearly doesn't carry, packs, sets, samplers or minis unless the brand sells those, misspellings and typos ("rye patches", "under ege"), claims that need proof (clinically proven, organic, vegan, non-toxic unless
shown in their titles), and medical or disease claims. Keep general category, gift and occasion phrases that fit.
JSON only: {"drop":[indexes]}`;
  const r = parseJson(await askClaude({ system: 'You are an Amazon keyword analyst. Answer with JSON only.', prompt, maxTokens: 3000, model: SMART() }));
  if (!r || !Array.isArray(r.drop)) throw new Error('The keyword check did not answer. Run it again.');
  const drop = new Set(r.drop.map(Number));
  return pool.filter((_, i) => !drop.has(i));
}

export function tierKeywords(rows) {
  const k = rows.map(r => ({ p: String(r.phrase), sv: Number(r.search_volume) || 0, cp: Number(r.competing_products) || 0 }));
  const reach = k.filter(x => x.sv >= 5000 && x.cp >= 5000).sort((a, b) => b.sv - a.sv).slice(0, 20);
  const used = new Set(reach.map(x => x.p));
  const opp = k.filter(x => !used.has(x.p) && x.sv >= 300).sort((a, b) => a.cp - b.cp || b.sv - a.sv).slice(0, 20);
  opp.forEach(x => used.add(x.p));
  const top = k.filter(x => !used.has(x.p)).sort((a, b) => b.sv - a.sv).slice(0, 20);
  return { top, opp, reach };
}

export async function researchType(brand, type, depth = 3) {
  const n = Number(depth) === 10 ? 10 : 3;
  const notes = [];
  const filters = { title_include_keyword: type.phrase, child_year_sales_from: MIN_YEAR_UNITS };
  if (type.lo) filters.price_from = Math.round(type.lo * 100);
  if (type.hi) filters.price_to = Math.round(type.hi * 100);
  if (type.exclude) filters.title_exclude_keyword = type.exclude;
  if (type.category) filters.category = [type.category];
  const prodOut = await callTool('search_products', { marketplace: 'US', limit: 300, fields: FIELDS, sort_by: '-child_year_sales', filters });
  const own = brandKey(brand.brand_name), ownAmz = brandKey(brand.amazon_brand_name);
  const all = productsOf(prodOut);
  const raw = all.filter(r => { const k = brandKey(r.brand); return k && k !== own && k !== ownAmz && !JUNK.test(r.title || ''); });
  const matched = (await sameForm(type, raw.slice(0, 150))).map(slim).sort((a, b) => b.units_mo - a.units_mo);
  if (!all.length) notes.push(`Helium 10 found no listings for “${type.phrase}” in this price range${type.category ? ` in ${type.category}` : ''}. Try a shorter phrase, a wider price range or no department.${typeof prodOut === 'string' ? ` (Reply: ${prodOut.slice(0, 160)})` : ''}`);
  else if (!matched.length) notes.push(`None of the ${raw.length} listings found matched this exact form. Check the form and phrase.`);

  const leaders = distinct(matched, n);
  const leaderBrands = new Set(leaders.map(r => brandKey(r.brand)));
  // Their own listing, when they gave its ASIN: its BSR is the target, and its reviews if they didn't type them in
  let ourRank = null, ourReviews = Number(type.reviews) || 0;
  if (type.asin) {
    const mine = productsOf(await callTool('search_products', { marketplace: 'US', limit: 5, fields: FIELDS, filters: { identifiers: [type.asin] } }))[0];
    if (mine) { ourRank = Number(mine.sales_rank) || null; if (type.reviews === '' || type.reviews == null) ourReviews = Number(mine.review_count) || 0; }
    else notes.push(`Helium 10 has no data for ${type.asin}, so the target BSR comes from the launch-level listings.`);
  }
  // Launch level = a fair comparison for where they are today: under 300 reviews, or up to 3x their own reviews
  const band = Math.max(LAUNCH_REVIEWS, ourReviews * 3);
  const launch = matched.filter(r => r.reviews < band && !leaderBrands.has(brandKey(r.brand)));
  // Current competitors: the launch-level listings whose BSR is closest to theirs (or, with no listing, to the
  // middle of the launch-level pack), one per brand
  const target = ourRank || Math.round(median(launch.map(r => r.rank).filter(Boolean))) || null;
  const comps = distinct(byCloseness(launch, target), n);
  const bench = Math.round(median(launch.map(r => r.units_mo)));
  if (launch.length < 3) notes.push(`Only ${launch.length} launch-level listing${launch.length === 1 ? '' : 's'} found, so the benchmark is thin. Consider setting it by hand.`);

  const otherBrands = new Set(matched.map(r => brandKey(r.brand)).filter(Boolean));
  // Keywords: what the chosen leaders and competitors actually rank for (Cerebro compare), then competing products for the keepers
  const asins = [...comps, ...leaders].map(r => r.asin).slice(0, 11);
  let kwRows = [];
  if (asins.length >= 2) kwRows = keywordsOf(await callTool('compare_asin_keywords', { marketplace: 'US', main_asin: asins[0], competitor_asins: asins.slice(1), limit: 1000 }));
  const kept = await relevantKeywords(type, brand, kwRows, otherBrands);
  if (kept.length) {
    const cp = new Map(keywordsOf(await callTool('analyze_keywords', { marketplace: 'US', keywords: kept.slice(0, 200).map(k => k.phrase) }))
      .map(k => [String(k.phrase).toLowerCase(), Number(k.competing_products) || 0]));
    kept.forEach(k => { k.competing_products = cp.get(String(k.phrase).toLowerCase()) ?? 0; });
  }
  const kw = tierKeywords(kept);
  notes.push(`Checked ${all.length} listings (${matched.length} same form) and ${kwRows.length} keywords.`);
  return {
    picks: { depth: n, leaders, comps, bench, bench_auto: bench, launch_n: launch.length, pool_n: matched.length,
      target_rank: target, target_from: ourRank ? 'theirs' : 'median', our_reviews: ourReviews, band,
      pool: matched.slice(0, 60), ran_at: new Date().toISOString(), notes },
    keywords: kw,
  };
}

/** Replace one competitor or leader with the next listing in line (no Helium 10 call). */
export function dropPick(picks, list, asin) {
  const n = picks.depth || 3;
  const removed = new Set([...(picks.removed || []), asin]);
  const pool = (picks.pool || []).filter(r => !removed.has(r.asin));
  const out = { ...picks, removed: [...removed] };
  if (list === 'leaders') {
    out.leaders = distinct(pool, n, new Set());
    const lb = new Set(out.leaders.map(r => brandKey(r.brand)));
    out.comps = distinct(byCloseness(pool.filter(r => r.reviews < (picks.band || LAUNCH_REVIEWS)), picks.target_rank), n, lb);
  } else {
    const keep = (picks.comps || []).filter(r => r.asin !== asin);
    const skip = new Set([...(picks.leaders || []), ...keep].map(r => brandKey(r.brand)));
    out.comps = [...keep, ...distinct(byCloseness(pool.filter(r => r.reviews < (picks.band || LAUNCH_REVIEWS)), picks.target_rank), n - keep.length, skip)];
  }
  return out;
}

/* ───────────── 3. Sales projections ───────────── */
export function projectType(type, picks) {
  const bench = Number(picks?.bench) || 0;
  return (type.skus || []).map(s => {
    const y1u = Math.round(bench * Y1_SHARE), y2u = Math.round(y1u * Y2_FACTOR);
    return { title: s.title, price: s.price, y1u, y1s: Math.round(y1u * s.price), y2u, y2s: Math.round(y2u * s.price) };
  });
}
