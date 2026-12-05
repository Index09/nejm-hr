const path = require('path');
const crypto = require('crypto');
const env = require('../config/env');
const ApiError = require('./ApiError');

/**
 * BunnyCDN Storage upload (images: avatars, punch selfies, request attachments).
 * Node 18+ global fetch — no extra dependency.
 */

const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif'];
const FILE_TYPES = [...IMAGE_TYPES, 'application/pdf'];
const MAX_BYTES = 8 * 1024 * 1024; // 8 MB

const isConfigured = () => Boolean(env.bunny.zone && env.bunny.accessKey);

/** `avatars/2026/12/3f9c2a1b.jpg` */
function buildKey(folder, originalName = '') {
  const now = new Date();
  const ext = (path.extname(originalName) || '.jpg').toLowerCase();
  const name = crypto.randomBytes(8).toString('hex');
  const yyyy = now.getUTCFullYear();
  const mm = String(now.getUTCMonth() + 1).padStart(2, '0');
  return `${folder}/${yyyy}/${mm}/${name}${ext}`;
}

/** Public CDN url of a stored key. */
const publicUrl = (key) => `${env.bunny.pullZone}/${key}`;

/**
 * Uploads a buffer.
 * @returns { key, url, size, contentType }
 */
async function uploadBuffer(buffer, { folder = 'uploads', filename = 'file.jpg', contentType } = {}) {
  if (!buffer?.length) throw ApiError.badRequest('Empty file', 'EMPTY_FILE');
  if (buffer.length > MAX_BYTES) {
    throw ApiError.badRequest('File is larger than 8 MB', 'FILE_TOO_LARGE');
  }
  if (!isConfigured()) {
    throw new ApiError(503, 'File storage is not configured', 'STORAGE_NOT_CONFIGURED');
  }

  const key = buildKey(folder, filename);
  const url = `https://${env.bunny.host}/${env.bunny.zone}/${key}`;

  const res = await fetch(url, {
    method: 'PUT',
    headers: {
      AccessKey: env.bunny.accessKey,
      'Content-Type': contentType || 'application/octet-stream',
    },
    body: buffer,
  });

  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new ApiError(502, `Upload failed (${res.status}) ${detail}`.trim(), 'UPLOAD_FAILED');
  }

  return { key, url: publicUrl(key), size: buffer.length, contentType: contentType || null };
}

/** Uploads a multer memory-storage file. */
async function uploadFile(file, folder = 'uploads', allowed = FILE_TYPES) {
  if (!file) throw ApiError.badRequest('No file received', 'NO_FILE');
  if (allowed && !allowed.includes(file.mimetype)) {
    throw ApiError.badRequest(`Unsupported file type: ${file.mimetype}`, 'UNSUPPORTED_FILE_TYPE');
  }
  return uploadBuffer(file.buffer, {
    folder,
    filename: file.originalname,
    contentType: file.mimetype,
  });
}

/** Uploads a base64 data-url (what the mobile camera sends). */
async function uploadBase64(dataUrl, folder = 'uploads') {
  if (typeof dataUrl !== 'string') throw ApiError.badRequest('Invalid image payload', 'INVALID_IMAGE');
  const match = dataUrl.match(/^data:(image\/[a-zA-Z+]+);base64,(.+)$/);
  if (!match) throw ApiError.badRequest('Expected a base64 image data url', 'INVALID_IMAGE');
  const [, contentType, b64] = match;
  if (!IMAGE_TYPES.includes(contentType)) {
    throw ApiError.badRequest(`Unsupported image type: ${contentType}`, 'UNSUPPORTED_FILE_TYPE');
  }
  const ext = contentType.split('/')[1].replace('jpeg', 'jpg');
  return uploadBuffer(Buffer.from(b64, 'base64'), {
    folder,
    filename: `photo.${ext}`,
    contentType,
  });
}

/**
 * Uploads a base64 photo that an endpoint may or may not require.
 * An optional photo that fails to upload is skipped rather than failing the
 * request it came with — a punch must never be lost to a slow CDN.
 */
async function uploadPhoto(dataUrl, folder, required = false) {
  if (!dataUrl) {
    if (required) throw ApiError.badRequest('A photo is required', 'PHOTO_REQUIRED');
    return null;
  }
  try {
    const up = await uploadBase64(dataUrl, folder);
    return { key: up.key, url: up.url };
  } catch (err) {
    if (required) throw err;
    console.warn('[bunny] optional photo skipped:', err.message);
    return null;
  }
}

/** Removes a stored object. Never throws — deletion is best-effort. */
async function remove(key) {
  if (!key || !isConfigured()) return { deleted: false };
  try {
    const res = await fetch(`https://${env.bunny.host}/${env.bunny.zone}/${key}`, {
      method: 'DELETE',
      headers: { AccessKey: env.bunny.accessKey },
    });
    return { deleted: res.ok };
  } catch (err) {
    console.error('[bunny] delete failed:', err.message);
    return { deleted: false, error: err.message };
  }
}

module.exports = { uploadFile, uploadBase64, uploadPhoto, remove, IMAGE_TYPES, MAX_BYTES };
