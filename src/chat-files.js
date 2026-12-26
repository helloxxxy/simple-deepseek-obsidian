const {createHash} = require('node:crypto');
const {uploadFile, validateFiles, fileOptions, rememberUpload, turnChecks} = require('./deepseek-files');
const {check, abortableTask} = require('./core');
const {storedImageDimensions, MAX_VISION_DIMENSION} = require('./vision');

const ACCEPT = '.pdf,.doc,.docx,.ppt,.pptx,.xls,.xlsx,.epub,.mobi,.txt,.md,.csv,.json,.tex,.py,.js,.ts,.html,.css,.png,.jpg,.jpeg,.gif,.webp,.bmp,.tif,.tiff';
const allowedExtensions = new Set(ACCEPT.split(','));
const MAX_DOCUMENTS = 20;
const MAX_FILE_IMAGES = 600;
const MAX_FILE_IMAGE_BYTES = 200 * 1024 * 1024;
const MAX_GROUP_DIMENSION = 4096;
function acceptsChatFile(name) {
  const extension = /\.[^.\\/]+$/.exec(name);
  return !!extension && allowedExtensions.has(extension[0].toLowerCase());
}

function fileRecords(session) {
  return session.files ||= [];
}

function renewReference(session, oldId, newId, record) {
  const messages = [...session.messages, ...session.entries.flatMap(entry => entry.modelMessages || [])];
  for (const message of messages) {
    if (!Array.isArray(message.content)) continue;
    message.content = message.content.map(block => block.type === 'file' && block.file_id === oldId ? {...block,file_id:newId} : block);
  }
  for (const entry of session.entries) {
    if (entry.files) entry.files = entry.files.map(file => file.id === oldId ? {...file,...record,id:newId} : file);
  }
  session.meter = null;
}

function attachmentMetadata(value) {
  const metadata = Object.fromEntries(['id','name','hash','purpose','bytes','expiresAt'].filter(field => value[field] !== undefined).map(field => [field,value[field]]));
  if (Number.isSafeInteger(value.width) && value.width > 0 && Number.isSafeInteger(value.height) && value.height > 0) {
    metadata.width = value.width;
    metadata.height = value.height;
  }
  if (value.notebookFigure === true) metadata.notebookFigure = true;
  if (typeof value.libraryReference === 'boolean') metadata.libraryReference = value.libraryReference;
  return metadata;
}

function nativeImage(record) {
  return !parsedDocument(record) && /\.(?:png|jpe?g|gif|webp)$/i.test(record.name);
}

function imageLimit(message) {
  return Object.assign(new Error(message), {code:'IMAGE_LIMIT'});
}

function checkAttachmentSize(file,format) {
  if (Number.isSafeInteger(file.size) && file.size > 0 && file.size <= format.maxBytes) return;
  const message = `File must be between 1 byte and ${format.maxBytes / 1024 / 1024} MiB.`;
  throw nativeImage(file) ? imageLimit(message) : new Error(message);
}

async function readAttachment(file, signal) {
  check(signal);
  const format = fileOptions(file.name);
  checkAttachmentSize(file,format);
  // Keep binary data outside conversation records and send it only to /files.
  const source = await abortableTask(file.arrayBuffer(), signal);
  check(signal);
  const bytes = ArrayBuffer.isView(source) ? new Uint8Array(source.buffer,source.byteOffset,source.byteLength) : new Uint8Array(source);
  if (bytes.byteLength !== file.size) throw new Error('The file changed while being read. Attach it again.');
  const hash = createHash('sha256').update(bytes).digest('hex');
  return {source,bytes,hash,format};
}

function parsedDocument(file) {
  const purpose = file?.purpose || fileOptions(file?.name).purpose;
  return purpose === 'rich_layout_recognition' || purpose === 'text_recognition';
}

function requestAttachments(session,files,ignoreIds) {
  const records = new Map((session.files || []).map(record => [record.id,record]));
  const ids = new Set(), hashes = new Set();
  const result = [];
  const add = (record, historical) => {
    if (!record || ignoreIds?.has(record.id)) return;
    const hash = record.hash && (record.purpose || fileOptions(record.name).purpose) + ':' + record.hash;
    if (!historical && (record.id ? ids.has(record.id) : hash && hashes.has(hash))) return;
    if (record.id) ids.add(record.id);
    if (hash) hashes.add(hash);
    result.push(record);
  };
  // Repeated blocks already in the history count separately at the provider.
  for (const message of session.messages) {
    if (!Array.isArray(message.content)) continue;
    for (const part of message.content) if (part.type === 'file') add(records.get(part.file_id),true);
  }
  for (const file of files) if (file.id) add(file,false);
  for (const file of files) if (!file.id) add(file,false);
  return result;
}

function documentCount(session,files,ignoreIds) {
  return requestAttachments(session,files,ignoreIds).filter(parsedDocument).length;
}

function assertImageDimensions({width,height}) {
  if (width > MAX_VISION_DIMENSION || height > MAX_VISION_DIMENSION) {
    throw imageLimit(`图片尺寸 ${width} × ${height} px 超过 DeepSeek 官方的单边 8192 px 上限；请先缩小或裁剪图片`);
  }
}

// Older records can lack dimensions. Only the provider can count figures
// extracted from rich-layout documents, so enforce the known inputs here.
function imageBudget(images) {
  let count = 0, total = 0, large = false;
  const hashes = new Set();
  const add = (image,local) => {
    assertImageDimensions(image);
    large ||= image.width > MAX_GROUP_DIMENSION || image.height > MAX_GROUP_DIMENSION;
    if (!local || !hashes.has(image.hash)) {
      if (image.hash) hashes.add(image.hash);
      count++;
      if (Number.isSafeInteger(image.bytes) && image.bytes > 0) total += image.bytes;
    }
    if (count > MAX_FILE_IMAGES || total > MAX_FILE_IMAGE_BYTES) {
      throw imageLimit('单次请求最多包含 600 张图片，总大小不能超过 200 MiB。请减少图片或压缩已有上下文。');
    }
    if (count >= 15 && large) {
      throw imageLimit('同时发送至少 15 张图片时，DeepSeek 官方要求每张图片的单边不超过 4096 px；请减少图片或缩小尺寸');
    }
  };
  for (const image of images) add(image,false);
  return add;
}

function assertImageLimit(session,files = []) {
  imageBudget(requestAttachments(session,files).filter(nativeImage));
}

async function preflightImages(pendingFiles,session,signal) {
  check(signal);
  const images = pendingFiles.map(file => file.remote || file).filter(nativeImage);
  const active = requestAttachments(session,images.filter(file => file.id)).filter(nativeImage);
  const add = imageBudget(active);
  const local = images.filter(file => !file.id);
  const maxBytes = active.reduce((sum,image) => sum + (image.bytes || 0),0)
    + local.reduce((sum,file) => sum + file.size,0);
  const needHashes = active.length + local.length >= 15 || maxBytes > MAX_FILE_IMAGE_BYTES;
  // Keep only the digest and dimensions between reads, including large batches.
  for (const file of local) {
    check(signal);
    checkAttachmentSize(file,fileOptions(file.name));
    if (file.hash && file.width && file.height) {
      add({hash:file.hash,width:file.width,height:file.height,bytes:file.size},true);
      continue;
    }
    // In the common case even counting every file as distinct is safe. Most
    // headers fit within 4 KiB. prepareFile verifies the full bytes at upload.
    if (!needHashes && typeof file.slice === 'function') {
      const header = await abortableTask(file.slice(0,4096).arrayBuffer(),signal);
      check(signal);
      const dimensions = storedImageDimensions(new Uint8Array(header));
      if (dimensions) {
        assertImageDimensions(dimensions);
        continue;
      }
    }
    const {bytes,hash} = await readAttachment(file,signal);
    add({hash,bytes:bytes.length,...storedImageDimensions(bytes)},true);
  }
}

function assertDocumentLimit(session,files,ignoreIds) {
  if (documentCount(session,files,ignoreIds) > MAX_DOCUMENTS) {
    throw Object.assign(new Error('单次请求最多可引用 20 份解析文档，请减少附件或压缩已有上下文。'),{code:'DOCUMENT_LIMIT'});
  }
}

async function preflightDocuments(pendingFiles,session,signal,ignoreIds) {
  check(signal);
  const docs = pendingFiles.map(file => file.remote || file).filter(parsedDocument);
  if (documentCount(session,docs,ignoreIds) <= MAX_DOCUMENTS) return;
  // Read one file at a time only when the batch could exceed the limit.
  // A repeat of an existing or pending file does not need another content block.
  const identified = docs.filter(file => file.id || file.hash);
  assertDocumentLimit(session,identified,ignoreIds);
  for (const file of docs) {
    if (file.id || file.hash) continue;
    const {hash,format} = await readAttachment(file,signal);
    identified.push({hash,purpose:format.purpose});
    assertDocumentLimit(session,identified,ignoreIds);
  }
}

async function prepareFile(file, session, key, signal, options = {}) {
  const {source,bytes,hash,format} = await readAttachment(file,signal);
  check(signal);
  const previous = session.files?.find(item => item.hash === hash && item.purpose === format.purpose);
  if (options.restoreIds && (!previous || !options.restoreIds.has(previous.id))) return null;
  const dimensions = nativeImage(file) ? storedImageDimensions(bytes) : null;
  if (dimensions) {
    assertImageDimensions(dimensions);
    if (previous) Object.assign(previous,dimensions);
  }
  const checks = turnChecks(options.fileChecks,key);
  const validate = options.validate || validateFiles, upload = options.upload || uploadFile;
  if (previous && !options.restoreIds && checks.get(previous.id)) return previous;
  if (previous && !options.restoreIds && !checks.has(previous.id) && previous.expiresAt > (options.now || Date.now)()/1000 + 60) {
    try {
      await validate([{role:'user',content:[{type:'file',file_id:previous.id}]}],key,signal,{fileChecks:options.fileChecks});
      check(signal);
      if (!checks.has(previous.id)) rememberUpload(options.fileChecks,key,previous);
      return previous;
    } catch (error) { if (error.code !== 'FILE_UNAVAILABLE') throw error; }
  }
  const uploaded = await upload({name:file.name,size:bytes.byteLength,arrayBuffer:async () => source},key,signal);
  check(signal);
  const record = attachmentMetadata({...uploaded,hash,...dimensions});
  rememberUpload(options.fileChecks,key,record);
  const records = fileRecords(session);
  if (previous) {
    renewReference(session,previous.id,record.id,record);
    records.splice(records.indexOf(previous),1,record);
  } else records.push(record);
  return record;
}

function contentWithFiles(text, files, history) {
  const existing = new Set(history.flatMap(message => Array.isArray(message.content) ? message.content.filter(block => block.type === 'file').map(block => block.file_id) : []));
  const blocks = [];
  for (const file of files) {
    if (existing.has(file.id)) continue;
    existing.add(file.id);
    if (file.notebookFigure) blocks.push({type:'text',text:'Notebook output figure SHA-256: '+file.hash});
    blocks.push({type:'file',file_id:file.id});
  }
  return blocks.length ? [{type:'text',text},...blocks] : text;
}

module.exports = {ACCEPT, acceptsChatFile, prepareFile, contentWithFiles, renewReference, attachmentMetadata, preflightDocuments, assertDocumentLimit, preflightImages, assertImageLimit};
