const fs = require('node:fs/promises');
const path = require('node:path');
const { fileURLToPath } = require('node:url');
const { acceptsChatFile } = require('./chat-files');

const EXTENSION = {
  'image/png': '.png', 'image/x-png': '.png', 'image/jpeg': '.jpg', 'image/jpg': '.jpg',
  'image/gif': '.gif', 'image/webp': '.webp', 'image/bmp': '.bmp', 'image/x-ms-bmp': '.bmp', 'image/tiff': '.tiff',
  'application/pdf': '.pdf', 'application/x-pdf': '.pdf'
};

function extensionFor(type) {
  return typeof type === 'string' ? EXTENSION[type.split(';', 1)[0].trim().toLowerCase()] : undefined;
}

function attachment(file, itemType) {
  if (!file) return null;
  const name = typeof file.name === 'string' && path.extname(file.name)
    ? file.name
    : `clipboard${extensionFor(file.type) || extensionFor(itemType) || ''}`;
  return acceptsChatFile(name) ? {file, name} : null;
}

function fileSignature({file, name}) {
  if (!Number.isSafeInteger(file.size) || !Number.isFinite(file.lastModified)) return null;
  return JSON.stringify([name, file.size, file.lastModified, extensionFor(file.type) || file.type, file.webkitRelativePath || '']);
}

function eventAttachments(data) {
  const selected = Array.from(data.files || [], file => attachment(file)).filter(Boolean);
  const items = [];
  for (const item of Array.from(data.items || [])) {
    if (item?.kind !== 'file') continue;
    try {
      const candidate = attachment(item.getAsFile?.(), item.type);
      if (candidate) items.push(candidate);
    } catch { /* Other clipboard items may still be readable. */ }
  }
  if (!selected.length) return items;
  if (!items.length) return selected;

  // Match identical objects first. Some platforms return a second File wrapper
  // for each item, so consume each unmatched FileList entry at most once.
  const direct = new Set(selected.map(value => value.file));
  const itemFiles = new Set(items.map(value => value.file));
  const remaining = new Map();
  for (const candidate of selected) {
    if (itemFiles.has(candidate.file)) continue;
    const signature = fileSignature(candidate);
    if (signature) remaining.set(signature, (remaining.get(signature) || 0) + 1);
  }
  for (const candidate of items) {
    if (direct.has(candidate.file)) continue;
    const signature = fileSignature(candidate);
    const count = remaining.get(signature);
    if (count) remaining.set(signature, count - 1);
    else selected.push(candidate);
  }
  return selected;
}

function clipboardAttachments(data, osClipboard, platform = process.platform) {
  if (!data) return [];
  const selected = eventAttachments(data);
  if (selected.length) return selected;
  let uris;
  try { uris = data.getData?.('text/uri-list') || ''; } catch { uris = ''; }
  const paths = uris.split(/\r?\n/).filter(line => line && !line.startsWith('#')).flatMap(line => {
    try { const file = fileURLToPath(line); return acceptsChatFile(file) ? [file] : []; } catch { return []; }
  });
  if (paths.length) return paths.map(filePath => ({ filePath }));
  let formats;
  try { formats = osClipboard?.availableFormats?.() || []; } catch { return []; }
  if (platform === 'win32' && Array.isArray(formats) && formats.includes('FileNameW')) {
    try {
      const filePath = osClipboard.readBuffer('FileNameW').toString('utf16le').split('\0')[0];
      if (path.isAbsolute(filePath) && acceptsChatFile(filePath)) return [{ filePath }];
    } catch { return []; }
  }
  return [];
}

async function materializeClipboardAttachment(candidate, io = fs) {
  if (candidate.file) return { name: candidate.name, size: candidate.file.size, arrayBuffer: () => candidate.file.arrayBuffer() };
  const filePath = candidate.filePath;
  if (!path.isAbsolute(filePath) || !acceptsChatFile(filePath)) throw Error('剪贴板文件路径无效');
  const stat = await io.stat(filePath);
  if (!stat.isFile()) throw Error('剪贴板文件不存在或不是普通文件');
  return { name: path.basename(filePath), size: stat.size, arrayBuffer: () => io.readFile(filePath) };
}

module.exports = { clipboardAttachments, materializeClipboardAttachment };
