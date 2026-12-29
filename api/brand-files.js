/**
 * api/brand-files.js
 *
 * Files a brand sends us (sales data, price lists, decks), kept in the brand's own folder in the
 * "Medaltus Brand Files" folder on the Medaltus shared drive and shown on the brand page's Notes tab.
 *
 * GET  ?brand_id=…                         -> { ready, files } (or { ready:false, service_email, folder_name } until the folder is shared)
 * POST { action:'start', brand_id, brand_name, name, mime, size, source:'brand'|'medaltus' } -> { upload_url } (the browser sends the file straight to Drive)
 * POST { action:'delete', brand_id, file_id } -> { ok } (moves it to the shared drive's trash)
 */
import { isDashboardAuthorized } from './_lib/util.js';
import { ROOT_FOLDER_NAME, serviceEmail, rootFolder, brandFolder, folderFiles, startUpload, trashFile } from './_lib/drive.js';

const notReady = () => ({ ready: false, service_email: serviceEmail(), folder_name: ROOT_FOLDER_NAME });

function originOf(req) {
  if (req.headers.origin) return req.headers.origin;
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  return host ? `https://${host}` : '';
}

export default async function handler(req, res) {
  if (!isDashboardAuthorized(req)) return res.status(401).json({ error: 'Unauthorized' });
  try {
    if (req.method === 'GET') {
      const id = String(req.query.brand_id || '').trim();
      if (!id) return res.status(400).json({ error: 'brand_id is required' });
      const root = await rootFolder();
      if (!root) return res.status(200).json(notReady());
      const folder = await brandFolder(root.id, id);
      const files = folder ? await folderFiles(folder.id) : [];
      return res.status(200).json({
        ready: true,
        files: files.map(f => ({ id: f.id, name: f.name, mime: f.mimeType, size: Number(f.size) || 0, at: f.createdTime, source: f.appProperties?.source === 'medaltus' ? 'medaltus' : 'brand', view: f.webViewLink, download: f.webContentLink || '' })),
      });
    }
    if (req.method !== 'POST') return res.status(405).json({ error: 'Use GET or POST' });

    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
    const id = String(body.brand_id || '').trim();
    if (!id) return res.status(400).json({ error: 'brand_id is required' });
    const root = await rootFolder();
    if (!root) return res.status(409).json({ error: `Share the "${ROOT_FOLDER_NAME}" folder with ${serviceEmail()} as Content manager first.`, ...notReady() });

    if (body.action === 'start') {
      const name = String(body.name || '').trim().slice(0, 200);
      if (!name) return res.status(400).json({ error: 'File name is required' });
      const folder = await brandFolder(root.id, id, String(body.brand_name || '').trim(), true);
      const upload_url = await startUpload(folder.id, name, String(body.mime || ''), Number(body.size) || 0, originOf(req), body.source);
      return res.status(200).json({ upload_url });
    }
    if (body.action === 'delete') {
      const folder = await brandFolder(root.id, id);
      if (!folder) return res.status(404).json({ error: 'This brand has no files yet' });
      await trashFile(folder.id, String(body.file_id || ''));
      return res.status(200).json({ ok: true });
    }
    return res.status(400).json({ error: 'Unknown action' });
  } catch (err) {
    const off = String(err.message).match(/Drive API has not been used in project (\d+)|drive\.googleapis\.com[^"]*project=(\d+)/);
    if (off) return res.status(req.method === 'GET' ? 200 : 409).json({ ...notReady(), api_off: true,
      enable_url: `https://console.cloud.google.com/apis/library/drive.googleapis.com?project=${off[1] || off[2]}`,
      error: 'Turn on the Google Drive API for the dashboard\'s Google Cloud project first.' });
    return res.status(500).json({ error: err.message });
  }
}
