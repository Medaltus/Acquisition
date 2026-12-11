/**
 * api/_lib/grade.js
 *
 * Prospect grade (A Ideal, B Strong, C Nurture, D Not a fit), out of 100. Pure: worked out from the
 * Brands row every time the dashboard loads, so a manual revenue entry changes the grade at once.
 *
 *   Revenue in $50K–$50M ............ 30   (outside the range = D)
 *   Based in the US ................. 15   (outside the US = 0, not a hard stop)
 *   Beauty / skincare / wellness .... 15
 *   Channel gaps, 5 each ............ 20   (Amazon, Walmart, Target+, TikTok Shop)
 *   Amazon problem we can fix ....... 10   (nobody selling, resellers, 10%+ price gap)
 *   Catalog ready ................... 10   (10+ products, half or more with UPCs)
 *
 * Revenue comes from, in order: what the brand told us (est_revenue), the manual review numbers
 * (Helium 10 Xray Amazon 30-day + website monthly, both x12), a published estimate, then the
 * traffic estimate (monthly visits x 2% conversion x median product price x 12).
 */
export const REVENUE_MIN = 50000;
export const REVENUE_MAX = 50000000;
export const CONVERSION_RATE = 0.02;
const BEAUTY = ['skincare', 'haircare', 'makeup', 'nail', 'wellness'];
const AMAZON_GAP = ['Not on Amazon', 'Listed, no active offers', 'Resellers only'];
const AMAZON_FIXABLE = ['Listed, no active offers', 'Resellers only', 'Brand + resellers', 'On Amazon: multiple sellers'];
const US = /^(us|usa|u\.s\.a?\.?|united states( of america)?)$/i;

const num = v => {
  const n = Number(String(v ?? '').replace(/[$,\s]/g, ''));
  return Number.isFinite(n) && String(v ?? '').trim() !== '' ? n : null;
};

/** Brand-shared revenue band from the inbound answers form -> a representative annual number. */
const BAND = {
  'Under $500K': [0, 500000], '$500K to $1M': [500000, 1000000], '$1M to $5M': [1000000, 5000000],
  '$5M to $20M': [5000000, 20000000], 'Over $20M': [20000000, null],
};

export function money(n) {
  if (n === null || n === undefined) return '';
  if (n >= 1e6) return '$' + (n / 1e6).toFixed(n >= 1e7 ? 0 : 1).replace(/\.0$/, '') + 'M';
  if (n >= 1e3) return '$' + Math.round(n / 1e3) + 'K';
  return '$' + Math.round(n);
}

/** Best annual revenue figure we have, with what it's based on. */
export function revenueOf(b) {
  const band = BAND[String(b.est_revenue || '').trim()];
  if (band) {
    const [lo, hi] = band;
    return { value: hi ? (lo + hi) / 2 : lo * 1.5, low: lo, high: hi, basis: `Brand said ${b.est_revenue}` };
  }
  const az = num(b.rev_amazon_30d), dtc = num(b.rev_dtc_monthly);
  if (az !== null || dtc !== null) {
    const value = ((az || 0) + (dtc || 0)) * 12;
    const parts = [az !== null && `Amazon ${money(az)}/30 days`, dtc !== null && `website ${money(dtc)}/month`].filter(Boolean);
    return { value, low: value, high: value, basis: `Manual review: ${parts.join(' + ')}` };
  }
  const pl = num(b.rev_published_low), ph = num(b.rev_published_high);
  if (pl !== null || ph !== null) {
    const lo = pl ?? ph, hi = ph ?? pl;
    return { value: (lo + hi) / 2, low: lo, high: hi, basis: `Published estimate${b.rev_published_source ? ` (${String(b.rev_published_source).replace(/\s*https?:\/\/\S+/, '')})` : ''}` };
  }
  const t = num(b.rev_traffic_annual);
  if (t !== null) return { value: t, low: t, high: t, basis: 'Website traffic estimate' };
  return null;
}

export function gradeBrand(b, stats) {
  const disqualified = b.outreach_status === 'Disqualified';
  if (!b.grade_checked_at && !b.est_revenue && !b.rev_amazon_30d && !b.rev_dtc_monthly) {
    if (disqualified) return { grade: 'D', score: null, label: 'Not a fit', reasons: [], stops: ['Marked disqualified'] };
    return { grade: '', score: null, label: 'Not graded yet', reasons: [], stops: [] };
  }
  let score = 0;
  const reasons = [], stops = [];
  const add = (pts, text) => { score += pts; reasons.push({ pts, text }); };

  // Revenue
  const rev = revenueOf(b);
  if (!rev) add(10, 'Revenue unknown');
  else if (rev.value < REVENUE_MIN) { stops.push(`Revenue about ${money(rev.value)}, under ${money(REVENUE_MIN)}`); add(0, `${money(rev.value)} a year (${rev.basis})`); }
  else if (rev.value > REVENUE_MAX) { stops.push(`Revenue about ${money(rev.value)}, over ${money(REVENUE_MAX)}`); add(0, `${money(rev.value)} a year (${rev.basis})`); }
  else add(30, `About ${money(rev.value)} a year (${rev.basis})`);

  // Location
  const country = String(b.biz_country || '').trim();
  if (!country) add(5, 'Country unknown');
  else if (US.test(country)) add(15, `Based in the US${b.biz_state ? ` (${b.biz_state})` : ''}`);
  else add(0, `Based outside the US (${country})`);   // not ideal, but not a hard stop

  // Category
  if (b.discovery_status === 'Not a Fit') stops.push('Marked not a fit');
  if (disqualified) stops.push('Marked disqualified');
  if (BEAUTY.includes(b.category)) add(15, `Category: ${b.category}`);
  else add(5, b.category ? `Category: ${b.category}` : 'Category unknown');

  // Channel gaps
  const gaps = [];
  if (AMAZON_GAP.includes(b.amazon_status) || !b.amazon_status) gaps.push('Amazon');
  if (b.walmart_presence !== 'yes') gaps.push('Walmart');
  if (b.target_presence !== 'yes') gaps.push('Target+');
  if (b.tiktok_shop_presence !== 'yes') gaps.push('TikTok Shop');
  add(gaps.length * 5, gaps.length ? `Missing: ${gaps.join(', ')}` : 'Already on all four marketplaces');

  // Amazon problem we can fix
  const gap = Math.abs(parseFloat(String(b.amazon_price_gap || '').replace('−', '-')));
  if (AMAZON_FIXABLE.includes(b.amazon_status)) add(10, `Amazon: ${b.amazon_status}`);
  else if (gap >= 10) add(10, `Amazon price ${Math.round(gap)}% off their site`);
  else add(0, 'No Amazon problem found');

  // Catalog
  const products = stats?.products ?? num(b.product_count) ?? 0;
  const upcPct = num(String(b.upc_coverage || '').replace('%', '')) ?? 0;
  if (products >= 10) add(5, `${products} products`); else add(0, `${products} products (under 10)`);
  if (upcPct >= 50) add(5, `${upcPct}% have UPCs`); else add(0, `${upcPct}% have UPCs`);

  const grade = stops.length ? 'D' : score >= 80 ? 'A' : score >= 60 ? 'B' : score >= 40 ? 'C' : 'D';
  const label = { A: 'Ideal', B: 'Strong', C: 'Nurture', D: 'Not a fit' }[grade];
  return { grade, score, label, reasons, stops, revenue: rev };
}
