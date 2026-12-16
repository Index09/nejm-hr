const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const env = require('../config/env');
const ApiError = require('./ApiError');
const bunny = require('./bunny');

/* ------------------------------------------------------------------
 * Where uploaded images actually go.
 *
 * With BunnyCDN configured this hands everything to utils/bunny.js and
 * changes nothing. Without it, the file is written under `uploads/` and
 * served back from this server — so the app can send a photo today, and the
 * day a Bunny account exists the only thing that changes is which branch
 * runs. Either way a caller gets the same `{ key, url }` and the database
 * never holds a base64 blob.
 * ------------------------------------------------------------------ */

const ROOT = path.join(__dirname, '..', '..', 'uploads');

const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif'];
const FILE_TYPES = [...IMAGE_TYPES, 'application/pdf'];
const MAX_BYTES = 8 * 1024 * 1024;

const usingBunny = () => Boolean(env.bunny.zone && env.bunny.accessKey);

/**
 * `requests/2026/12/3f9c2a1b.jpg`
 *
 * The folder can come from the request body, so it is reduced to plain
 * name/name segments — nothing climbs out of the uploads directory.
 */
const safeFolder = (folder) =>
  String(folder || 'files')
    .split('/')
    .map((part) => part.replace(/[^A-Za-z0-9_-]/g, ''))
    .filter(Boolean)
    .slice(0, 3)
    .join('/') || 'files';

function buildKey(folder, ext = '.jpg') {
  const now = new Date();
  const yyyy = now.getUTCFullYear();
  const mm = String(now.getUTCMonth() + 1).padStart(2, '0');
  return `${safeFolder(folder)}/${yyyy}/${mm}/${crypto.randomBytes(8).toString('hex')}${ext}`;
}

const extFor = (contentType, fallback = '.jpg') => {
  const map = {
    'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp',
    'image/heic': '.heic', 'image/heif': '.heif', 'application/pdf': '.pdf',
  };
  return map[contentType] || fallback;
};

/** Writes the bytes next to the server and returns the url it is served at. */
function saveLocally(buffer, folder, contentType) {
  const key = buildKey(folder, extFor(contentType));
  const full = path.join(ROOT, key);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, buffer);
  return { key, url: `${env.publicUrl}/uploads/${key}`, size: buffer.length, contentType };
}

/** Pulls the bytes out of a `data:image/jpeg;base64,...` string. */
function readDataUrl(value) {
  const match = /^data:([a-zA-Z/+.-]+);base64,(.+)$/.exec(String(value).trim());
  if (!match) return null;
  const [, contentType, b64] = match;
  return { contentType, buffer: Buffer.from(b64, 'base64') };
}

/**
 * Stores one image the app sent.
 * Accepts a data-url, an already-stored `{ key, url }`, or a plain http url
 * that an earlier `POST /uploads` returned — the last two pass straight
 * through, so re-sending a saved attachment never uploads it twice.
 * @returns {Promise<{key:string|null, url:string}|null>}
 */
async function saveImage(value, folder = 'uploads') {
  if (!value) return null;

  if (typeof value === 'object') {
    if (value.url) return { key: value.key || null, url: value.url, name: value.name };
    return null;
  }

  const raw = String(value).trim();
  if (!raw) return null;
  if (/^https?:\/\//i.test(raw)) return { key: null, url: raw };

  const parsed = readDataUrl(raw);
  if (!parsed) throw ApiError.badRequest('Expected a base64 data url or an http url', 'INVALID_IMAGE');
  if (!FILE_TYPES.includes(parsed.contentType)) {
    throw ApiError.badRequest(`Unsupported file type: ${parsed.contentType}`, 'UNSUPPORTED_FILE_TYPE');
  }
  if (parsed.buffer.length > MAX_BYTES) {
    throw ApiError.badRequest('File is larger than 8 MB', 'FILE_TOO_LARGE');
  }

  if (usingBunny()) {
    const up = await bunny.uploadBase64(raw, folder);
    return { key: up.key, url: up.url };
  }
  const up = saveLocally(parsed.buffer, folder, parsed.contentType);
  return { key: up.key, url: up.url };
}

/**
 * The URL to serve a stored photo from, worked out NOW rather than taken
 * from the row.
 *
 * `url` is written once, at upload time, out of PUBLIC_URL — so a selfie
 * taken while the server still thought it was http://localhost:7000 keeps
 * saying that forever, and no browser anywhere else can load it. Every
 * punch photo taken before the domain was set is in that state. The key
 * never goes stale, so wherever there is one we rebuild the URL against
 * today's PUBLIC_URL, and the old rows come back to life on their own.
 *
 * Bunny is left alone: its URLs sit on a CDN host of its own, which is
 * what the endsWith test below is there to spot.
 */
function photoUrl(photo) {
  if (!photo) return null;
  if (typeof photo === 'string') return photo.trim() || null;

  const stored = photo.url || null;
  if (photo.key) {
    const here = `${env.publicUrl}/uploads/${photo.key}`;
    /* no url yet, or one of ours that is merely out of date */
    if (!stored || stored.endsWith(`/uploads/${photo.key}`)) return here;
  }
  return stored;
}

/** `{ key, url, name }` with a URL that works today, or null. */
function presentPhoto(photo) {
  const url = photoUrl(photo);
  if (!url) return null;
  return { key: photo?.key || null, url, name: photo?.name || null };
}


/**
 * The same for the list the app sends as `attachments`.
 * One bad entry fails the whole call rather than being dropped quietly: a
 * medical report that vanished is worse than a request that was refused.
 */
async function saveImages(list, folder = 'uploads') {
  const values = Array.isArray(list) ? list : [list];
  const out = [];
  for (const value of values.filter(Boolean)) {
    // eslint-disable-next-line no-await-in-loop
    const saved = await saveImage(value, folder);
    if (saved) out.push(saved);
  }
  return out;
}

/** A multer memory-storage file, from `POST /uploads`. */
async function saveUpload(file, folder = 'uploads') {
  if (!file) throw ApiError.badRequest('No file received', 'NO_FILE');
  if (!FILE_TYPES.includes(file.mimetype)) {
    throw ApiError.badRequest(`Unsupported file type: ${file.mimetype}`, 'UNSUPPORTED_FILE_TYPE');
  }
  if (file.size > MAX_BYTES) throw ApiError.badRequest('File is larger than 8 MB', 'FILE_TOO_LARGE');

  if (usingBunny()) return bunny.uploadFile(file, folder);
  return saveLocally(file.buffer, folder, file.mimetype);
}

/**
 * Deletes a stored file, wherever it lives. Never throws: a replaced avatar
 * whose old file has already gone is not a reason to fail the upload that
 * replaced it.
 */
function remove(key) {
  if (!key) return;
  try {
    if (usingBunny()) { bunny.remove(key); return; }
    const full = path.join(ROOT, key);
    if (full.startsWith(ROOT) && fs.existsSync(full)) fs.unlinkSync(full);
  } catch (err) {
    console.error('[storage] could not remove', key, err.message);
  }
}

/**
 * Everything the app may have sent for one request, in one call.
 * `attachments` is what the app sends now; `attachment` and `photo` are the
 * older singular names, kept so nothing that already works breaks.
 */
async function collectAttachments(body = {}, folder = 'uploads') {
  const list = [
    ...(Array.isArray(body.attachments) ? body.attachments : [body.attachments]),
    body.attachment,
    body.photo,
  ].filter(Boolean);
  return saveImages(list, folder);
}

module.exports = {
  saveImage,
  photoUrl,
  presentPhoto,
  saveImages,
  saveUpload,
  collectAttachments,
  remove,
  usingBunny,
  ROOT,
  IMAGE_TYPES,
  FILE_TYPES,
  MAX_BYTES,
};
