/**
 * api/_lib/drive.js
 *
 * Google Drive client for brand files, using the scanner's service account (no new keys).
 * Files live in a folder named "Medaltus Brand Files" in the Medaltus shared drive. That folder must be
 * shared with the service account (GOOGLE_CLIENT_EMAIL) as Content manager. Each brand gets its own
 * subfolder, tagged with the brand_id so renaming a brand never loses its files. Each file is tagged
 * source=brand (sent to us by the brand) or source=medaltus (made by Medaltus: briefs, workbooks, decks).
 * Env: GOOGLE_CLIENT_EMAIL, GOOGLE_PRIVATE_KEY
 */
import crypto from 'node:crypto';

export const ROOT_FOLDER_NAME = 'Medaltus Brand Files';
/** The folder Jaclyn made in the Medaltus shared drive (Dec 29, 2026). Search by name is the fallback. */
const ROOT_FOLDER_ID = '1fqN_xHAdrcLoHBPSGtQBs7yh3bKQb-DP';
const FOLDER = 'application/vnd.google-apps.folder';
const API = 'https://www.googleapis.com/drive/v3';
const ALL = 'supportsAllDrives=true&includeItemsFromAllDrives=true';

let tokenCache = { token: null, exp: 0 };
const b64url = s => Buffer.from(s).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');

export const serviceEmail = () => (process.env.GOOGLE_CLIENT_EMAIL || '').trim();

async function driveToken() {
  const now = Math.floor(Date.now() / 1000);
  if (tokenCache.token && now < tokenCache.exp - 60) return tokenCache.token;
  const email = serviceEmail();
  const key = (process.env.GOOGLE_PRIVATE_KEY || '').replace(/\\n/g, '\n').trim();
  if (!email || !key) throw new Error('Missing GOOGLE_CLIENT_EMAIL or GOOGLE_PRIVATE_KEY env var');
  const head = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claim = b64url(JSON.stringify({ iss: email, scope: 'https://www.googleapis.com/auth/drive', aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 }));
  const sig = crypto.createSign('RSA-SHA256').update(`${head}.${claim}`).sign(key);
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${head}.${claim}.${b64url(sig)}` }),
  });
  if (!res.ok) throw new Error(`Google auth failed ${res.status}: ${await res.text()}`);
  const data = await res.json();
  tokenCache = { token: data.access_token, exp: now + (data.expires_in || 3600) };
  return tokenCache.token;
}

async function dcall(url, options = {}) {
  const token = await driveToken();
  for (let attempt = 1; attempt <= 3; attempt++) {
    const res = await fetch(url, { ...options, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...(options.headers || {}) } });
    if (res.ok) return res;
    if ((res.status === 429 || res.status >= 500) && attempt < 3) { await new Promise(r => setTimeout(r, 1200 * attempt)); continue; }
    throw new Error(`Drive ${res.status}: ${(await res.text()).slice(0, 300)}`);
  }
}

const q = s => String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'");

async function list(query, fields) {
  const url = `${API}/files?${ALL}&corpora=allDrives&pageSize=200&q=${encodeURIComponent(query)}&fields=${encodeURIComponent(`files(${fields})`)}`;
  return (await (await dcall(url)).json()).files || [];
}

/** The shared "Medaltus Brand Files" folder, or null until it's shared with the service account. */
export async function rootFolder() {
  try {
    const f = await (await dcall(`${API}/files/${ROOT_FOLDER_ID}?supportsAllDrives=true&fields=id,name,driveId,trashed,capabilities(canAddChildren)`)).json();
    if (!f.trashed && f.capabilities?.canAddChildren) return f;
  } catch (err) { if (/has not been used|disabled/.test(err.message)) throw err; /* not shared yet: fall back to a name search */ }
  const found = await list(`name = '${q(ROOT_FOLDER_NAME)}' and mimeType = '${FOLDER}' and trashed = false`, 'id,name,driveId,capabilities(canAddChildren)');
  return found.find(f => f.capabilities?.canAddChildren) || null;
}

/** The brand's subfolder. With create, makes it when missing. */
export async function brandFolder(rootId, brandId, brandName, create = false) {
  const found = await list(`'${q(rootId)}' in parents and mimeType = '${FOLDER}' and trashed = false and appProperties has { key='brand_id' and value='${q(brandId)}' }`, 'id,name');
  if (found[0]) return found[0];
  if (!create) return null;
  const res = await dcall(`${API}/files?supportsAllDrives=true&fields=id,name`, {
    method: 'POST',
    body: JSON.stringify({ name: brandName || brandId, mimeType: FOLDER, parents: [rootId], appProperties: { brand_id: brandId } }),
  });
  return res.json();
}

/** Files in a brand folder, newest first. */
export async function folderFiles(folderId) {
  const files = await list(`'${q(folderId)}' in parents and trashed = false`, 'id,name,mimeType,size,createdTime,modifiedTime,webViewLink,webContentLink,appProperties');
  return files.sort((a, b) => String(b.createdTime).localeCompare(String(a.createdTime)));
}

/** Starts a resumable upload the browser finishes directly (no size limit from the function). Returns the upload URL. */
export async function startUpload(folderId, name, mime, size, origin, source = 'brand') {
  const res = await dcall(`${API.replace('/drive/v3', '/upload/drive/v3')}/files?uploadType=resumable&supportsAllDrives=true&fields=id,name`, {
    method: 'POST',
    headers: { 'X-Upload-Content-Type': mime || 'application/octet-stream', ...(size ? { 'X-Upload-Content-Length': String(size) } : {}), ...(origin ? { Origin: origin } : {}) },
    body: JSON.stringify({ name, parents: [folderId], appProperties: { source: source === 'medaltus' ? 'medaltus' : 'brand' } }),
  });
  const url = res.headers.get('location');
  if (!url) throw new Error('Drive did not return an upload link');
  return url;
}

/** Moves a file to the shared drive's trash (recoverable for 30 days). Only files inside the given folder. */
export async function trashFile(folderId, fileId) {
  const meta = await (await dcall(`${API}/files/${encodeURIComponent(fileId)}?supportsAllDrives=true&fields=id,parents`)).json();
  if (!(meta.parents || []).includes(folderId)) throw new Error('That file is not in this brand\'s folder');
  await dcall(`${API}/files/${encodeURIComponent(fileId)}?supportsAllDrives=true`, { method: 'PATCH', body: JSON.stringify({ trashed: true }) });
}
