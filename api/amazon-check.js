/**
 * api/amazon-check.js
 *
 * Every 2 hours. For brands whose products have been scanned: looks up their UPCs on Amazon,
 * falls back to a brand-name catalog search, pulls offers/Buy Box, and classifies the brand.
 * Re-checks "Not on Amazon" brands every RECHECK_DAYS to catch a first listing appearing.
 * Manual: /api/amazon-check?key=<CRON_SECRET>&brand_id=<id>
 */
import { TABS, STATUS, AMAZON_STATUS } from './_lib/schema.js';
import { readTab, updateRows, logRun } from './_lib/sheets.js';
import { isAuthorized, nowIso, appendUnique, parseSellerIds, fetchText } from './_lib/util.js';
import { writeHeaderCells } from './_lib/sheets.js';
import { gradeBrand } from './_lib/grade.js';
import { lookupCodes, searchBrand, searchTitle, filterBrandHits, getOffers, sameBrand, titleWords } from './_lib/spapi.js';

const BRANDS_PER_RUN = 5;
const MAX_UPCS_PER_BRAND = 100;
const MAX_ASINS_FOR_OFFERS = 60;
const RECHECK_DAYS = 30;
const PRICE_FLAG = 0.10;               // note a Buy Box 10%+ above or below the brand's own site price
const TIME_BUDGET_MS = 250000;

const READY = [STATUS.PRODUCTS_SCANNED, STATUS.PRODUCTS_PARTIAL, STATUS.NO_PRODUCTS];
// Brand-name search learned shorter Amazon brand names on this date ("Innersense Organic Beauty" -> "INNERSENSE").
// "Not on Amazon" results from before it are re-checked first.
const NAME_SEARCH_FIXED = Date.parse('2026-12-03T00:00:00Z');
// Before this date a retailer's or another company's name could be saved as the brand's Amazon name (Exponent Beauty -> "Credo").
// Those brands are re-checked, which clears the wrong name.
const BRAND_NAME_FIXED = Date.parse('2026-12-11T18:00:00Z');
const wrongName = b => !!b.amazon_brand_name && !sameBrand(b.amazon_brand_name, b.brand_name) && !(Date.parse(b.amazon_checked_at) >= BRAND_NAME_FIXED);

const STORES_PER_RUN = 10;   // brands per run that only need their Amazon store looked up

/**
 * The brand's Amazon store, from the "Visit the … Store" link on one of its listings.
 * A store usually means the brand has Brand Registry, which shows intent on Amazon.
 * Returns the store URL, 'No store', 'Other brand' (the listing links to someone else's store), or "Couldn't read".
 */
async function findBrandStore(asins, brandName) {
  let blocked = false, other = false;
  for (const asin of asins.slice(0, 2)) {
    const r = await fetchText(`https://www.amazon.com/dp/${asin}`, { timeout: 12000, retries: 0 });
    if (!r.ok || !r.text || /validateCaptcha|Robot Check|Type the characters you see/i.test(r.text)) { blocked = true; continue; }
    const m = r.text.match(/href="(\/stores\/([^"?#\/]*)\/page\/[0-9A-Fa-f-]{36})/);
    if (m) {
      let slug = m[2]; try { slug = decodeURIComponent(slug); } catch (e) {}
      if (sameBrand(slug, brandName)) return 'https://www.amazon.com' + m[1];
      other = true; continue;   // another brand's store: not theirs, try the next listing
    }
    if (/id="bylineInfo"/.test(r.text)) return 'No store';
    blocked = true;
  }
  return other ? 'Other brand' : blocked ? "Couldn't read" : 'No store';
}

function median(nums) {
  const a = nums.filter(n => Number.isFinite(n)).sort((x, y) => x - y);
  if (!a.length) return null;
  const m = Math.floor(a.length / 2);
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
}
const pct = n => (n === null ? '' : `${n > 0 ? '+' : ''}${Math.round(n * 100)}%`);

export default async function handler(req, res) {
  if (!isAuthorized(req)) return res.status(401).json({ error: 'Unauthorized' });
  const deadline = Date.now() + TIME_BUDGET_MS;
  const errors = [], summary = [];

  try {
    const [brands, products] = await Promise.all([readTab(TABS.BRANDS), readTab(TABS.PRODUCTS)]);
    const recheckBefore = Date.now() - RECHECK_DAYS * 86400000;

    // Brands with a wrong saved Amazon name go first, best grade first (A, then B, C, D, ungraded), then everything else as before
    const titlesBy = {};
    for (const r of products.rows) (titlesBy[r.brand_id] ||= new Set()).add(r.product_title);
    const GRADE_ORDER = { A: 0, B: 1, C: 2, D: 3 };
    const recheckGrade = b => GRADE_ORDER[gradeBrand(b, { products: titlesBy[b.brand_id]?.size || 0 }).grade] ?? 4;
    const recheckRank = b => wrongName(b) ? recheckGrade(b) : 5;
    const queue = req.query?.brand_id
      ? brands.rows.filter(b => b.brand_id === req.query.brand_id)
      : brands.rows.filter(b => READY.includes(b.discovery_status) && (
          !b.amazon_checked_at || wrongName(b) ||
          (b.amazon_status === AMAZON_STATUS.NOT_ON_AMAZON && Date.parse(b.amazon_checked_at) < Math.max(recheckBefore, NAME_SEARCH_FIXED))
        )).sort((x, y) => recheckRank(x) - recheckRank(y)
          || (x.amazon_checked_at ? 1 : 0) - (y.amazon_checked_at ? 1 : 0)
          || (y.amazon_status === AMAZON_STATUS.NOT_ON_AMAZON) - (x.amazon_status === AMAZON_STATUS.NOT_ON_AMAZON))
        .slice(0, BRANDS_PER_RUN);

    const addCols = ['amazon_store', 'amazon_other_listings'].filter(h => !brands.headers.includes(h));
    if (addCols.length) { await writeHeaderCells(TABS.BRANDS, brands.headers.length, addCols); brands.headers.push(...addCols); }

    for (const b of queue) {
      if (Date.now() > deadline - 40000) break;
      try {
        const stamp = nowIso();
        const rows = products.rows.filter(p => p.brand_id === b.brand_id);
        const notes = [];

        // 1) UPC lookups (override hero_upcs first, then scraped UPCs)
        const heroUpcs = String(b.hero_upcs || '').split(/[\s,|]+/).filter(Boolean);
        const codes = [...new Set([...heroUpcs, ...rows.map(r => r.upc)].map(c => String(c || '').replace(/\D/g, '')).filter(c => c.length === 12 || c.length === 13))]
          .slice(0, MAX_UPCS_PER_BRAND);
        const byCode = codes.length ? await lookupCodes(codes) : new Map();
        // A barcode that lands on another brand's unrelated product (reused or wrong UPC) is not their listing.
        // Same product under another name (a retailer such as Credo created the listing) is kept and noted.
        const siteTitle = new Map(rows.map(r => [String(r.upc || '').replace(/\D/g, ''), `${r.product_title || ''} ${r.variant_title || ''}`]));
        const wrongCodes = new Map();
        for (const [code, hit] of byCode) {
          if (sameBrand(hit.brand, b.brand_name)) continue;
          const sw = new Set(titleWords(siteTitle.get(code)));
          if (sw.size && !titleWords(hit.title).some(w => sw.has(w))) wrongCodes.set(code, hit);
        }
        for (const code of wrongCodes.keys()) byCode.delete(code);
        if (wrongCodes.size) notes.push(`${wrongCodes.size} barcode${wrongCodes.size === 1 ? '' : 's'} from their site match unrelated products on Amazon; left out`);

        // 2) Brand-name catalog search (catches listings without UPC matches and name differences)
        // Only trust a saved Amazon name that is the same brand written differently
        const searchName = sameBrand(b.amazon_brand_name, b.brand_name) ? b.amazon_brand_name : b.brand_name;
        let brandHits = [];
        try {
          const f = filterBrandHits(await searchBrand(searchName), {
            siteTitles: [...new Set(rows.map(r => r.product_title).filter(Boolean))],
            confirmedSpellings: [...byCode.values()].map(s => s.brand).filter(x => sameBrand(x, b.brand_name)),
            brandName: searchName,
          });
          brandHits = f.kept;
          if (f.dropped.length) notes.push(`Left out ${f.dropped.length} same-name listing${f.dropped.length === 1 ? '' : 's'} from another company`);
        } catch (e) { notes.push(`Brand search failed: ${e.message}`); }
        if (!codes.length) notes.push('No UPCs on their site; matched by brand name only');
        const searchedAs = brandHits[0]?.searchedAs;
        if (searchedAs && searchedAs !== searchName) notes.push(`Found on Amazon under "${brandHits[0].brand}"`);

        // 3) Offers / Buy Box for everything found
        // Listings under another brand (often "Generic") whose titles start with their name: usually resellers
        let titleHits = [];
        try { titleHits = await searchTitle(b.brand_name); } catch (e) { notes.push(`Title search failed: ${e.message}`); }
        const items = new Map();
        for (const s of byCode.values()) items.set(s.asin, s);
        for (const s of brandHits) if (!items.has(s.asin)) items.set(s.asin, s);
        titleHits = titleHits.filter(s => !items.has(s.asin));
        for (const s of titleHits) items.set(s.asin, s);
        const titleOnly = new Set(titleHits.map(s => s.asin));
        const heroAsins = String(b.hero_asins || '').split(/[\s,|]+/).filter(a => /^[A-Z0-9]{10}$/.test(a));
        // Read offers on their own listings first, then other-name listings, then retailer-created ones
        const rankOf = a => { const s = items.get(a); return heroAsins.includes(a) ? 0 : titleOnly.has(a) ? 2 : sameBrand(s?.brand, b.brand_name) ? 1 : 3; };
        const asins = [...new Set([...heroAsins, ...items.keys()])].sort((x, y) => rankOf(x) - rankOf(y)).slice(0, MAX_ASINS_FOR_OFFERS);
        const offers = asins.length ? await getOffers(asins) : new Map();

        // 4) Write product-level matches
        const brandIds = parseSellerIds(b.amazon_seller_id);
        const medaltusId = (process.env.SP_SELLER_ID || '').trim();
        const whoIs = id => !id ? '' : brandIds.includes(id) ? 'Brand' : id === medaltusId ? 'Medaltus' : id;
        const productUpdates = [], gaps = [];
        for (const r of rows) {
          const code = String(r.upc || '').replace(/\D/g, '');
          if (!code) continue;
          const hit = byCode.get(code);
          if (!hit && wrongCodes.has(code)) {
            const w = wrongCodes.get(code);
            productUpdates.push({ row: r._row, data: { asin: '', match_method: 'upc: unrelated product on Amazon', amazon_title: w.title, amazon_brand: w.brand,
              buy_box_price: '', offer_count: '', seller_count: '', price_gap: '', buy_box_seller: '', last_amazon_check: stamp } });
            continue;
          }
          if (!hit) {
            productUpdates.push({ row: r._row, data: { match_method: 'upc: not found', last_amazon_check: stamp } });
            continue;
          }
          const o = offers.get(hit.asin) || {};
          const sitePrice = parseFloat(r.price);
          const bbPrice = parseFloat(o.buyBoxPrice);
          const gap = sitePrice > 0 && bbPrice > 0 ? (bbPrice - sitePrice) / sitePrice : null;
          if (gap !== null) gaps.push(gap);
          productUpdates.push({ row: r._row, data: {
            asin: hit.asin, match_method: 'upc', amazon_title: hit.title, amazon_brand: hit.brand,
            sales_rank: hit.salesRank, buy_box_price: o.buyBoxPrice ?? '', buy_box_fba: o.buyBoxFba ?? '',
            offer_count: o.offerCount ?? '', seller_count: o.sellerCount ?? '', price_gap: pct(gap),
            buy_box_seller: whoIs(o.buyBoxSellerId),
            last_amazon_check: stamp,
          } });
        }
        await updateRows(TABS.PRODUCTS, products.headers, productUpdates);

        // 5) Classify the brand
        const offerList = asins.map(a => offers.get(a)).filter(Boolean);
        const withOffers = offerList.filter(o => o.offerCount > 0);
        const maxSellers = offerList.reduce((m, o) => Math.max(m, o.sellerCount || 0), 0);
        const medianGap = median(gaps);
        let status;
        if (!asins.length) status = AMAZON_STATUS.NOT_ON_AMAZON;
        else if (!withOffers.length) status = AMAZON_STATUS.NO_OFFERS;
        else if (brandIds.length) {
          // Seller ID known: who sells is certain. Price is reported separately (amazon_price_gap).
          const brandSells = withOffers.some(o => o.sellerIds.some(id => brandIds.includes(id)));
          const others = withOffers.some(o => o.sellerIds.some(id => !brandIds.includes(id) && id !== medaltusId));
          status = brandSells ? (others ? AMAZON_STATUS.BRAND_RESELLERS : AMAZON_STATUS.BRAND_ONLY) : AMAZON_STATUS.RESELLERS_ONLY;
        }
        else status = maxSellers >= 2 ? AMAZON_STATUS.MULTIPLE : AMAZON_STATUS.ONE;
        // Listings that only carry their name (another brand, no barcode match) are not theirs
        const sold = a => (offers.get(a)?.offerCount || 0) > 0;
        const titleListed = asins.filter(a => titleOnly.has(a)), titleSold = titleListed.filter(sold);
        const ownListed = asins.filter(a => !titleOnly.has(a));
        if (titleListed.length) {
          const names = [...new Set(titleListed.map(a => items.get(a)?.brand).filter(Boolean))].slice(0, 3).join(', ') || 'another brand';
          notes.push(`${titleListed.length} listing${titleListed.length === 1 ? '' : 's'} under ${names} use their product names${titleSold.length ? `; ${titleSold.length} ${titleSold.length === 1 ? 'has' : 'have'} sellers, likely resellers: ${titleSold.slice(0, 6).join(', ')}` : ', none with sellers'}`);
        }
        // Each such listing next to the closest product on their site, so a markup or undercut is visible
        const siteRows = rows.filter(r => parseFloat(r.price) > 0);
        const closest = title => {
          const tw = new Set(titleWords(title)); let best = null, bestN = 0;
          for (const r of siteRows) {
            const n = titleWords(`${r.product_title} ${r.variant_title || ''}`).filter(w => tw.has(w)).length;
            if (n > bestN) { best = r; bestN = n; }
          }
          return bestN >= 2 || (best && bestN >= 1 && titleWords(best.product_title).length <= 2) ? best : null;
        };
        const otherListings = titleListed.slice(0, 25).map(a => {
          const s = items.get(a) || {}, o = offers.get(a) || {}, r = closest(s.title);
          const price = parseFloat(o.buyBoxPrice), site = r ? parseFloat(r.price) : NaN;
          return { asin: a, title: String(s.title || '').slice(0, 110), brand: s.brand || '', price: Number.isFinite(price) ? price : '',
            sellers: o.sellerCount || 0, fba: o.buyBoxFba || '', seller: o.buyBoxSellerId || '',
            site_product: r ? String(`${r.product_title}${r.variant_title && r.variant_title !== 'Default Title' ? ' · ' + r.variant_title : ''}`).slice(0, 90) : '',
            site_price: Number.isFinite(site) ? site : '', gap: Number.isFinite(price) && site > 0 ? pct((price - site) / site) : '' };
        });
        if (!brandIds.length && titleSold.length && !ownListed.some(sold)) status = AMAZON_STATUS.RESELLERS_ONLY;
        else if (!ownListed.length && !titleSold.length) status = AMAZON_STATUS.NOT_ON_AMAZON;

        if (status === AMAZON_STATUS.NO_OFFERS) notes.push('No sellers in Amazon’s offer data. Items sold through Whole Foods Market on Amazon don’t show up there, so open a listing to confirm before saying no one sells it');
        if (!codes.length && !asins.length) notes.push('No UPCs on their site and nothing found under their name. Check Amazon by hand before calling them not on Amazon');
        if (asins.length && !byCode.size) notes.push('Found by brand search only; verify listings belong to this brand');
        if (medianGap !== null && Math.abs(medianGap) >= PRICE_FLAG) notes.push(`Amazon priced ${pct(medianGap)} vs site`);
        if (offerList.some(o => o.medaltusSells)) notes.push('A Medaltus account already sells this brand');
        let brandBuyBox = '';
        if (brandIds.length && withOffers.length) {
          const brandWins = withOffers.filter(o => brandIds.includes(o.buyBoxSellerId)).length;
          const brandOn = withOffers.filter(o => o.sellerIds.some(id => brandIds.includes(id))).length;
          const resellers = new Set(withOffers.flatMap(o => o.sellerIds).filter(id => !brandIds.includes(id) && id !== medaltusId));
          brandBuyBox = `${brandWins} of ${withOffers.length}`;
          notes.push(`Brand holds the Buy Box on ${brandWins} of ${withOffers.length} active listings and sells on ${brandOn}`);
          if (resellers.size) notes.push(`${resellers.size} other seller${resellers.size === 1 ? '' : 's'} on the brand's listings`);
        } else if (!brandIds.length && withOffers.length) {
          notes.push("Brand's seller ID not set; reseller status is estimated from seller counts");
        }
        const fbmCount = offerList.filter(o => o.buyBoxFba === 'FBM').length;
        if (fbmCount) notes.push(`${fbmCount} listing(s) with a merchant-fulfilled (FBM) Buy Box`);

        // Their Amazon store, from a listing that is plainly theirs
        const ownAsins = [...byCode.values()].filter(s => sameBrand(s.brand, b.brand_name)).map(s => s.asin);
        const storeAsins = [...new Set([...ownAsins, ...heroAsins, ...brandHits.map(s => s.asin)])];
        const store = storeAsins.length ? await findBrandStore(storeAsins, b.brand_name) : '';

        const amazonBrands = [...new Set([...items.values()].map(s => s.brand).filter(Boolean))];
        const otherNames = amazonBrands.filter(x => x.toLowerCase() !== String(b.brand_name).toLowerCase());
        const listedAs = otherNames.find(x => sameBrand(x, b.brand_name));
        const foreign = otherNames.filter(x => !sameBrand(x, b.brand_name));
        if (foreign.length) notes.push(`Some of their products are listed under another name on Amazon (${foreign.slice(0, 3).join(', ')}), often a retailer that created the listing. Check by hand`);

        const data = {
          amazon_status: status,
          amazon_asin_count: asins.length,
          amazon_upc_matches: codes.length ? `${byCode.size} of ${codes.length}` : '0 of 0',
          amazon_max_sellers: maxSellers,
          amazon_price_gap: pct(medianGap),
          amazon_checked_at: stamp,
          amazon_notes: notes.join('; '),
          amazon_brand_buybox: brandBuyBox,
          amazon_store: store,
          amazon_other_listings: otherListings.length ? JSON.stringify(otherListings) : '',
        };
        if (listedAs && !sameBrand(b.amazon_brand_name, b.brand_name)) data.amazon_brand_name = listedAs;
        else if (b.amazon_brand_name && !sameBrand(b.amazon_brand_name, b.brand_name)) data.amazon_brand_name = '';
        if (b.amazon_status === AMAZON_STATUS.NOT_ON_AMAZON && status !== AMAZON_STATUS.NOT_ON_AMAZON) {
          data.signals = appendUnique(b.signals, `First Amazon listing detected ${stamp.slice(0, 10)}`);
        }
        await updateRows(TABS.BRANDS, brands.headers, [{ row: b._row, data }]);
        summary.push(`${b.brand_name}: ${status} (${asins.length} ASINs, UPC matches ${data.amazon_upc_matches}, max sellers ${maxSellers}${medianGap !== null ? `, price gap ${pct(medianGap)}` : ''})`);
      } catch (e) {
        errors.push(`${b.brand_name}: ${e.message}`);
      }
    }

    // Store-only pass: brands already checked that have listings but no store lookup yet, best grade first
    const done = new Set(queue.map(b => b.brand_id));
    const storeQueue = req.query?.brand_id ? [] : brands.rows
      .filter(b => !done.has(b.brand_id) && !b.amazon_store && +b.amazon_asin_count > 0 && !wrongName(b))
      .sort((x, y) => recheckGrade(x) - recheckGrade(y)).slice(0, STORES_PER_RUN);
    const storeUpdates = [];
    for (const b of storeQueue) {
      if (Date.now() > deadline - 20000) break;
      const asins = [...new Set([...String(b.hero_asins || '').split(/[\s,|]+/),
        ...products.rows.filter(p => p.brand_id === b.brand_id && p.match_method === 'upc').map(p => p.asin)])].filter(a => /^[A-Z0-9]{10}$/.test(a));
      if (!asins.length) continue;
      const store = await findBrandStore(asins, b.brand_name);
      storeUpdates.push({ row: b._row, data: { amazon_store: store } });
      summary.push(`${b.brand_name}: store ${store}`);
    }
    if (storeUpdates.length) await updateRows(TABS.BRANDS, brands.headers, storeUpdates);

    await logRun({ job: 'amazon-check', processed: queue.length, updated: summary.length,
      errors: errors.join(' || '), notes: summary.join(' || ') });
    res.status(200).json({ ok: true, summary, errors });
  } catch (err) {
    console.error('amazon-check error:', err);
    await logRun({ job: 'amazon-check', errors: err.message });
    res.status(500).json({ error: err.message });
  }
}
