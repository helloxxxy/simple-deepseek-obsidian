const { createHash, randomBytes } = require('node:crypto');
const { request, check, abortableTask } = require('./core');
const { isAuthenticationFailure } = require('./service-errors');

const FILE_LIFETIME_SECONDS = 30 * 24 * 60 * 60;
const VALIDATION_CONCURRENCY = 4;
const VALIDATION_TTL_MS = 60_000;
const verifiedAt = new WeakMap();
const API = 'https://api.deepseek.com/files';
const DOCUMENT = /\.(?:pdf|docx?|pptx?|bmp|tiff?)$/i;
const IMAGE = /\.(?:jpe?g|png|gif|webp)$/i;

function fileOptions(name) {
  if (DOCUMENT.test(name)) return { purpose: 'rich_layout_recognition', maxBytes: 100 * 1024 * 1024 };
  return { purpose: 'user_data', maxBytes: (IMAGE.test(name) ? 64 : 32) * 1024 * 1024 };
}

async function fileRequest(url, key, signal, options = {}) {
  if (!key) throw new Error('Enter a DeepSeek API key.');
  const { request: http = request, ...requestOptions } = options;
  try {
    const body = await http(url, { ...requestOptions, signal, headers: { Authorization: 'Bearer ' + key, ...requestOptions.headers }, maxBytes: 1024 * 1024 });
    check(signal);
    const data = JSON.parse(body.toString('utf8'));
    if (data.error) throw Object.assign(new Error(data.error.message || 'DeepSeek file request failed.'), { code: data.error.code });
    return data;
  } catch (error) {
    if (isAuthenticationFailure(error)) Object.assign(error, { authExpired: true, authService: 'deepseek' });
    throw error;
  }
}

async function uploadFile(file, key, signal, options = {}) {
  check(signal);
  const name = String(file.name || 'attachment');
  const format = fileOptions(name);
  if (!Number.isSafeInteger(file.size) || file.size <= 0 || file.size > format.maxBytes) throw new Error(`File must be between 1 byte and ${format.maxBytes / 1024 / 1024} MiB.`);
  const raw = Buffer.from(await file.arrayBuffer());
  check(signal);
  if (raw.length !== file.size) throw new Error('The file changed while being read. Attach it again.');
  const hash = createHash('sha256').update(raw).digest('hex');
  const boundary = '----SimpleDeepSeek' + randomBytes(18).toString('hex');
  const filename = name.replace(/[\r\n"\\]/g, '_');
  const field = (key, value) => `--${boundary}\r\nContent-Disposition: form-data; name="${key}"\r\n\r\n${value}\r\n`;
  // The service requires purpose before file and waits for document parsing before responding.
  const prefix = field('purpose', format.purpose) + field('expires_after[anchor]', 'created_at') + field('expires_after[seconds]', FILE_LIFETIME_SECONDS)
    + `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: application/octet-stream\r\n\r\n`;
  const body = Buffer.concat([Buffer.from(prefix), raw, Buffer.from(`\r\n--${boundary}--\r\n`)]);
  const data = await fileRequest(API, key, signal, { request: options.request, method: 'POST', body,
    headers: { 'Content-Type': 'multipart/form-data; boundary=' + boundary }, timeoutMs: 11 * 60 * 1000, idleTimeoutMs: 5 * 60 * 1000 });
  if (typeof data.id !== 'string' || !/^file-[A-Za-z0-9_-]+$/.test(data.id)) throw new Error('DeepSeek returned an invalid file ID.');
  const record = { id: data.id, name, hash, purpose: format.purpose, bytes: raw.length, expiresAt: Number(data.expires_at) || Math.floor(Date.now() / 1000) + FILE_LIFETIME_SECONDS };
  rememberUpload(options.fileChecks,key,record);
  return record;
}

function fileIds(messages) {
  const ids = new Set();
  for (const message of messages || []) {
    if (!Array.isArray(message.content)) continue;
    for (const block of message.content) if (block?.type === 'file' && typeof block.file_id === 'string') ids.add(block.file_id);
  }
  return [...ids];
}

// Each operation gets its own cache. Reuse recent positive results only for
// the same key, without extending the lifetime on a cache hit.
function nextFileChecks(previous, key, now = Date.now()) {
  const checks = new Map();
  if (!previous) return checks;
  const next = turnChecks(checks,key);
  for (const [id,data] of turnChecks(previous,key)) {
    const age = now - verifiedAt.get(data);
    if (data && age >= 0 && age < VALIDATION_TTL_MS && data.expires_at * 1000 > now + VALIDATION_TTL_MS) next.set(id,data);
  }
  return checks;
}

function turnChecks(fileChecks, key) {
  if (!fileChecks) return new Map();
  const scope = createHash('sha256').update(key || '').digest('hex');
  if (!fileChecks.has(scope)) fileChecks.set(scope,new Map());
  return fileChecks.get(scope);
}

function rememberUpload(fileChecks, key, record) {
  if (!fileChecks) return;
  const data = {
    id:record.id,filename:record.name,purpose:record.purpose,bytes:record.bytes,expires_at:record.expiresAt
  };
  verifiedAt.set(data,Date.now());
  turnChecks(fileChecks,key).set(record.id,data);
}

async function retrieveFile(id, key, signal, request) {
  try {
    const data = await fileRequest(API + '/' + encodeURIComponent(id), key, signal, {request});
    if (data.id !== id || data.deleted || (data.expires_at && data.expires_at <= Date.now() / 1000)) return null;
    return data;
  } catch (error) {
    if ([404,410].includes(error.httpStatus || error.status || error.statusCode) || /HTTP (?:404|410)\b/.test(error.message)) return null;
    throw error;
  }
}

async function validateFiles(messages, key, signal, options = {}) {
  check(signal);
  const ids = fileIds(messages);
  if (!ids.length) return [];
  const cache = turnChecks(options.fileChecks,key);
  const pending = ids.filter(id => !cache.has(id));
  let next = 0;
  const controller = new AbortController();
  const abort = () => controller.abort();
  const worker = async () => {
    while (next < pending.length) {
      check(controller.signal);
      const id = pending[next++];
      const data = await abortableTask(retrieveFile(id,key,controller.signal,options.request),controller.signal);
      check(controller.signal);
      if (data) verifiedAt.set(data,Date.now());
      cache.set(id,data);
    }
  };
  signal?.addEventListener('abort',abort,{once:true});
  try {
    await Promise.all(Array.from({length:Math.min(VALIDATION_CONCURRENCY,pending.length)},worker));
  } catch (error) {
    controller.abort();
    throw error;
  } finally {
    signal?.removeEventListener('abort',abort);
  }
  check(signal);
  const unavailable = ids.filter(id => !cache.get(id));
  if (unavailable.length) {
    throw Object.assign(new Error('A DeepSeek attachment has expired or is unavailable. Attach the original file again to continue.'), {
      code:'FILE_UNAVAILABLE',fileId:unavailable[0],fileIds:unavailable
    });
  }
  return ids.map(id => cache.get(id));
}

module.exports = { FILE_LIFETIME_SECONDS, fileOptions, uploadFile, fileIds, validateFiles, rememberUpload, turnChecks, nextFileChecks };
