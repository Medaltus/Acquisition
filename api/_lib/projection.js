/**
 * api/_lib/projection.js
 *
 * Amazon sales projection for a brand, built to under-promise.
 *
 * Two cases:
 *  - Their products already sell on Amazon (through anyone): Helium 10's 30-day sales for those listings
 *    are real, current demand. No forecast is needed for that part.
 *  - A hero product isn't on Amazon: compare it to TRUE PEERS, never category leaders:
 *      same product type (Amazon search phrase in the title), price within ±30%,
 *      20–3,000 reviews, overall rank 2,000 or worse, never top 20 in a subcategory,
 *      no household-name brands, no kits / minis / travel sizes unless theirs is one,
 *      one listing per brand (the one closest in price), and preferably listings under 3 years old
 *      (brands that got there in the time we're projecting).
 *    At least MIN_PEERS peers or that product gets no number.
 *    Steady state per product = 25th percentile of peers (conservative) to median (likely). Never the average.
 *
 * Their listings start with 0 reviews and ranks in the thousands, so the number is a TWO-YEAR ON-RAMP:
 * month 1 starts at 5% of the steady state and reaches 100% by month 24. Only hero products are counted.
 *
 * Helium 10 calls: 1 for their own listings (if any) + 1 per hero product without one. Max 1 + MAX_HEROES.
 */
import { callTool } from './helium10.js';
import { askClaude, parseJson } from './claude.js';
import { brandMatcher } from './cerebro.js';
import { fetchText } from './util.js';
import { isNonBeauty } from './audit.js';

export const MAX_HEROES = 4;
export const MIN_PEERS = 5;
export const PRICE_BAND = 0.30;
export const REVIEWS_MIN = 20;
export const REVIEWS_MAX = 3000;
export const OVERALL_RANK_FLOOR = 2000;     // better than this = category leader
export const SUBCATEGORY_TOP = 20;          // top 20 in any subcategory = category leader
export const RECENT_MONTHS = 36;
const MODEL = (process.env.PROJECTION_MODEL || 'claude-haiku-5-5').trim();

// Month 1..24 as a share of the steady state. Year 1 sums to ~4 months of steady sales, year 2 to ~10.
export const RAMP = [0.05, 0.08, 0.12, 0.18, 0.24, 0.30, 0.36, 0.42, 0.48, 0.54, 0.60, 0.66,
  0.70, 0.73, 0.76, 0.79, 0.82, 0.85, 0.88, 0.91, 0.94, 0.96, 0.98, 1.00];
const Y1 = RAMP.slice(0, 12).reduce((a, b) => a + b, 0);
const Y2 = RAMP.slice(12).reduce((a, b) => a + b, 0);

// Household names that would make any projection look rosier than a new brand could match
const MEGA = /^(olaplex|cerave|cetaphil|neutrogena|la roche-posay|the ordinary|aveda|bumble and bumble\.?|redken|kerastase|k[ée]rastase|nexxus|pantene|dove|loreal|l'or[ée]al( paris)?|garnier|olay|sol de janeiro|medicube|cosrx|drunk elephant|tatcha|kiehl'?s|clinique|estee lauder|est[ée]e lauder|paula'?s choice|first aid beauty|briogeo|ouai|living proof|moroccanoil|amika|function of beauty|maybelline|e\.l\.f\.?|elf|nyx|revlon|burt'?s bees|aveeno|eucerin|vanicream|nivea|shea moisture|sheamoisture|cantu|palmer'?s|mielle|not your mother'?s|dior|chanel|lanc[oô]me|sk-ii|la mer|shiseido|clarins|guerlain|yves saint laurent|ysl|tom ford|charlotte tilbury|fenty( beauty)?|rare beauty|glow recipe|summer fridays|laneige|peter thomas roth|murad|dermalogica|skinceuticals|obagi( medical)?|skinmedica)$/i;
const PACK = /\b(kit|set|bundle|duo|trio|pack of|\d+[- ]?pack|mini|travel|sample|trial|gift)\b/i;
const SIDE = /\b(beard|kids?|baby|dog|pet|men'?s|for men)\b/i;

const pct = (sorted, p) => {
  if (!sorted.length) return 0;
  const k = (sorted.length - 1) * p, f = Math.floor(k), c = Math.min(f + 1, sorted.length - 1);
  return sorted[f] + (sorted[c] - sorted[f]) * (k - f);
};
const productsOf = out => (typeof out === 'string' ? (() => { try { return JSON.parse(out); } catch { return {}; } })() : out)?.data?.products || [];
const FIELDS = ['amazon_standard_identification_number', 'brand', 'title', 'price', 'child_monthly_revenue', 'child_monthly_sales',
  'review_count', 'sales_rank', 'subcategories_best_sellers_rank', 'age_in_months', 'number_of_sellers'];

/** Up to MAX_HEROES hero products: their store's best-sellers first (Shopify), else the first products scanned. */
export async function pickHeroes(brand, products) {
  const beauty = products.filter(p => !isNonBeauty(p) && Number(p.price) > 0);
  const byTitle = new Map();
  for (const p of beauty) if (!byTitle.has(p.product_title)) byTitle.set(p.product_title, p);
  let order = [];
  if (brand.platform === 'Shopify' && brand.website_url) {
    try {
      const origin = new URL(/^https?:/i.test(brand.website_url) ? brand.website_url : `https://${brand.website_url}`).origin;
      const r = await fetchText(`${origin}/collections/all?sort_by=best-selling`, { timeout: 12000, retries: 1 });
      if (r.ok) order = [...new Set([...r.text.matchAll(/\/products\/([a-z0-9][a-z0-9-]*)/gi)].map(m => m[1].toLowerCase()))];
    } catch { /* fall back to scan order */ }
  }
  const handle = p => (String(p.product_url || '').match(/\/products\/([^/?#]+)/i) || [])[1]?.toLowerCase() || '';
  const list = [...byTitle.values()];
  const ranked = order.length
    ? list.filter(p => order.includes(handle(p))).sort((a, b) => order.indexOf(handle(a)) - order.indexOf(handle(b)))
    : list;
  const fill = list.filter(p => !ranked.includes(p));
  const heroes = [...ranked, ...fill].filter(p => !PACK.test(p.product_title)).slice(0, MAX_HEROES);
  return { heroes, bestSellerOrder: order.length > 0 };
}

/** One Claude call: the Amazon search phrase for each hero's product type, and its size. */
async function describeHeroes(brand, heroes) {
  const reply = await askClaude({
    model: MODEL, maxTokens: 1200,
    system: `You turn beauty and wellness product names into the phrase a shopper types into Amazon to find that TYPE of product.
Respond with ONLY JSON: {"products":[{"i": number, "phrase": string, "size_oz": number|null, "category": "Beauty & Personal Care"|"Health & Household"}]}
phrase: 1-3 lowercase words that appear in most competing product titles, the product type only, no brand, no claims, no scent
(e.g. "leave-in conditioner", "vitamin c serum", "lip balm", "magnesium spray", "eye cream"). size_oz: fluid or weight ounces if shown, else null.`,
    prompt: `Brand: ${brand.brand_name}\n` + heroes.map((p, i) => `${i}. ${p.product_title}${p.variant_title && p.variant_title !== 'Default Title' ? ` (${p.variant_title})` : ''}${p.product_type ? ` [type: ${p.product_type}]` : ''} $${p.price}`).join('\n'),
  });
  return (parseJson(reply)?.products || []).filter(x => Number.isInteger(x.i) && x.phrase);
}

/** Keep only candidates that are the same kind of product (a cleansing gel, not a body wash or a cleansing brush). */
async function sameTypeOnly(hero, phrase, rows) {
  const kept = [];
  for (let start = 0; start < rows.length; start += 50) {           // small batches: long lists get cut off
    const chunk = rows.slice(start, start + 50);
    let keep = null;
    for (let attempt = 0; attempt < 2 && !keep; attempt++) {
      const reply = await askClaude({
        model: MODEL, maxTokens: 2000,
        system: `You compare Amazon listings to one beauty or wellness product and keep only DIRECT substitutes: the same kind of product,
used the same way on the same body area (a face cleanser is not a body wash; a serum is not a device; a face cream is not an eye cream or a body lotion).
Respond with ONLY JSON, no prose: {"keep": [the index numbers to keep]}`,
        prompt: `Product: ${hero.product_title} (${phrase}), $${hero.price}\n\nListings:\n` + chunk.map((r, i) => `${i}. ${r.title}`).join('\n'),
      });
      const j = parseJson(reply);
      if (j && Array.isArray(j.keep)) keep = new Set(j.keep.map(Number).filter(Number.isInteger));
    }
    if (keep) chunk.forEach((r, i) => { if (keep.has(i)) kept.push(r); });
  }
  return kept;
}

/** True peers for one hero product, and their 30-day sales. */
async function peersFor(hero, desc, isOwnBrand) {
  const price = Number(hero.price);
  const out = await callTool('search_products', {
    marketplace: 'US', limit: 300, fields: FIELDS,   // default order and a deep page, so the pool isn't skewed to the top sellers
    filters: {
      title_include_keyword: desc.phrase, category: [desc.category || 'Beauty & Personal Care'],
      price_from: Math.round(price * (1 - PRICE_BAND) * 100), price_to: Math.round(price * (1 + PRICE_BAND) * 100),
      review_count_from: REVIEWS_MIN, review_count_to: REVIEWS_MAX, sales_rank_from: OVERALL_RANK_FLOOR,
    },
  });
  const heroPack = PACK.test(hero.product_title), heroSide = SIDE.test(hero.product_title);
  const dropped = { leader: 0, mega: 0, pack: 0, own: 0, notSameType: 0 };
  const byBrand = new Map();
  const candidates = [];
  for (const r of productsOf(out)) {
    const brand = String(r.brand || '').trim();
    const subTop = Math.min(...(r.subcategories_best_sellers_rank || []).map(s => Number(s.best_sellers_rank) || Infinity), Infinity);
    if (subTop <= SUBCATEGORY_TOP) { dropped.leader++; continue; }
    if (MEGA.test(brand)) { dropped.mega++; continue; }
    if ((!heroPack && PACK.test(r.title)) || (!heroSide && SIDE.test(r.title))) { dropped.pack++; continue; }
    if (isOwnBrand(brand) || isOwnBrand(r.title)) { dropped.own++; continue; }
    const rev = (Number(r.child_monthly_revenue) || 0) / 100;
    if (rev <= 0) continue;
    candidates.push({ r, brand, rev, title: String(r.title || '') });
  }
  const same = await sameTypeOnly(hero, desc.phrase, candidates.slice(0, 150));
  dropped.notSameType = Math.min(candidates.length, 150) - same.length;
  for (const { r, brand, rev } of same) {
    const peer = { asin: r.amazon_standard_identification_number, brand, title: String(r.title || '').slice(0, 120),
      price: (Number(r.price) || 0) / 100, monthly: Math.round(rev), reviews: Number(r.review_count) || 0,
      rank: Number(r.sales_rank) || null, ageMonths: Number(r.age_in_months) || null };
    const key = brand.toLowerCase();
    const cur = byBrand.get(key);
    if (!cur || Math.abs(peer.price - price) < Math.abs(cur.price - price)) byBrand.set(key, peer);
  }
  let peers = [...byBrand.values()];
  const recent = peers.filter(p => p.ageMonths && p.ageMonths <= RECENT_MONTHS);
  const usedRecent = recent.length >= MIN_PEERS;
  if (usedRecent) peers = recent;
  const vals = peers.map(p => p.monthly).sort((a, b) => a - b);
  return {
    product: hero.product_title, price, phrase: desc.phrase, peers: peers.sort((a, b) => a.monthly - b.monthly),
    peerCount: peers.length, recentOnly: usedRecent, dropped,
    low: peers.length >= MIN_PEERS ? Math.round(pct(vals, 0.25)) : null,
    likely: peers.length >= MIN_PEERS ? Math.round(pct(vals, 0.5)) : null,
  };
}

/** Their own listings' current 30-day sales (all sellers), by ASIN. */
async function ownSales(asins) {
  if (!asins.length) return [];
  const out = await callTool('search_products', { marketplace: 'US', limit: 100, fields: FIELDS, filters: { identifiers: asins.slice(0, 100) } });
  return productsOf(out).map(r => ({
    asin: r.amazon_standard_identification_number, title: String(r.title || '').slice(0, 120),
    monthly: Math.round((Number(r.child_monthly_revenue) || 0) / 100), units: Number(r.child_monthly_sales) || 0,
    sellers: Number(r.number_of_sellers) || 0, rank: Number(r.sales_rank) || null,
  }));
}

/**
 * Full projection for one brand. products = their Products rows.
 * Returns { calls, own, ownMonthly, perProduct, steady: {low, likely}, y1, y2, month24, notes }.
 */
export async function projectAmazon(brand, products, { estAnnualRevenue = null } = {}) {
  const notes = [];
  let calls = 0;
  const isOwnBrand = brandMatcher(brand.amazon_brand_name, brand.brand_name);

  // 1. What already sells on Amazon (their listings, matched by UPC in the Amazon check)
  const asins = [...new Set(products.map(p => p.asin).filter(a => /^[A-Z0-9]{10}$/.test(a || '')))];
  let own = [];
  if (asins.length) { own = await ownSales(asins); calls++; }
  const ownMonthly = own.reduce((a, r) => a + r.monthly, 0);
  // A hero only counts as "already on Amazon" when its listing actually sold something in the last 30 days;
  // listed-but-nobody-selling products get the same peer projection as products that aren't listed at all.
  const selling = new Set(own.filter(o => o.monthly > 0).map(o => o.asin));
  const onAmazonTitles = new Set(products.filter(p => selling.has(p.asin)).map(p => p.product_title));

  // 2. Hero products that aren't on Amazon yet: true-peer projection
  const { heroes, bestSellerOrder } = await pickHeroes(brand, products);
  const missing = heroes.filter(h => !onAmazonTitles.has(h.product_title));
  if (!bestSellerOrder) notes.push('Hero products picked from the scan order (their store has no best-sellers list).');
  const perProduct = [];
  if (missing.length) {
    const descs = await describeHeroes(brand, missing);
    for (const d of descs) {
      const hero = missing[d.i];
      if (!hero) continue;
      try { perProduct.push(await peersFor(hero, d, isOwnBrand)); calls++; }
      catch (e) { notes.push(`${hero.product_title}: ${e.message}`); }
    }
  }
  const usable = perProduct.filter(p => p.low !== null);
  for (const p of perProduct.filter(x => x.low === null)) notes.push(`${p.product}: only ${p.peerCount} true peers on Amazon, so no number for it`);

  const steady = { low: usable.reduce((a, p) => a + p.low, 0), likely: usable.reduce((a, p) => a + p.likely, 0) };
  const r = v => Math.round(v / 100) * 100;
  const result = {
    calls, own, ownMonthly, perProduct, notes,
    steady,
    month24: { low: r(steady.low), likely: r(steady.likely) },
    y1: { low: r(steady.low * Y1), likely: r(steady.likely * Y1) },
    y2: { low: r(steady.low * Y2), likely: r(steady.likely * Y2) },
    peerCount: usable.reduce((a, p) => a + p.peerCount, 0),
    heroesModeled: usable.length,
  };
  // Sanity cap: a second-year Amazon number far above what the whole brand earns today needs a person to look
  if (estAnnualRevenue && result.y2.likely > estAnnualRevenue * 2) {
    result.needsCheck = `Year-two likely (${result.y2.likely}) is more than twice their estimated annual revenue (${Math.round(estAnnualRevenue)})`;
    notes.push(result.needsCheck);
  }
  return result;
}
