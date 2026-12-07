/**
 * api/asin-lookup.js
 *
 * Check Amazon listings by hand: what Amazon's catalog says about up to 20 ASINs (title, brand, manufacturer,
 * barcodes, images, bullets) and who sells them right now. Used to confirm a scan finding before it goes in an email.
 *
 * Manual: /api/asin-lookup?key=<CRON_SECRET>&asins=B0XXXXXXX1,B0XXXXXXX2
 */
import { getCatalogRaw, getOffers, MARKETPLACE_ID } from './_lib/spapi.js';
import { isAuthorized } from './_lib/util.js';

const val = (attrs, key) => (attrs?.[key] || []).map(a => a.value ?? a.name ?? '').filter(v => v !== '').join(' | ');

export default async function handler(req, res) {
  if (!isAuthorized(req)) return res.status(401).json({ error: 'Unauthorized' });
  const asins = String(req.query?.asins || '').toUpperCase().split(/[\s,]+/).filter(a => /^[A-Z0-9]{10}$/.test(a)).slice(0, 20);
  if (!asins.length) return res.status(400).json({ error: 'Pass asins=ASIN1,ASIN2 (up to 20)' });
  try {
    const [items, offers] = await Promise.all([getCatalogRaw(asins), getOffers(asins)]);
    const byAsin = new Map(items.map(i => [i.asin, i]));
    const out = asins.map(asin => {
      const it = byAsin.get(asin);
      if (!it) return { asin, found: false };
      const sum = (it.summaries || []).find(x => x.marketplaceId === MARKETPLACE_ID) || it.summaries?.[0] || {};
      const a = it.attributes || {};
      const imgs = ((it.images || []).find(x => x.marketplaceId === MARKETPLACE_ID) || it.images?.[0] || {}).images || [];
      const ids = ((it.identifiers || []).find(x => x.marketplaceId === MARKETPLACE_ID) || it.identifiers?.[0] || {}).identifiers || [];
      const o = offers.get(asin) || {};
      return {
        asin, found: true, url: `https://www.amazon.com/dp/${asin}`,
        title: sum.itemName || '', brand: sum.brand || val(a, 'brand'), manufacturer: sum.manufacturer || val(a, 'manufacturer'),
        category: sum.websiteDisplayGroupName || sum.browseClassification?.displayName || '',
        barcodes: ids.map(i => `${i.identifierType} ${i.identifier}`),
        images: new Set(imgs.map(i => i.variant)).size,
        bullets: (a.bullet_point || []).length,
        sellers: o.sellerCount ?? 0, offers: o.offerCount ?? 0, buyBoxPrice: o.buyBoxPrice || '',
      };
    });
    res.status(200).json({ ok: true, asins: out });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}
