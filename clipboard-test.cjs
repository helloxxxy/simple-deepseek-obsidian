const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { clipboardAttachments, materializeClipboardAttachment } = require('./src/clipboard');

test('paste detects image and PDF files while leaving ordinary text alone', async () => {
  const image = { name: '', type: 'image/png', size: 4, arrayBuffer: async () => Buffer.from([1, 2, 3, 4]) };
  const pdf = { name: 'paper.pdf', type: 'application/pdf', size: 5, arrayBuffer: async () => Buffer.from('%PDF!') };
  const candidates = clipboardAttachments({ files: [image, pdf], items: [] });
  assert.deepEqual(candidates.map(item => item.name), ['clipboard.png', 'paper.pdf']);
  assert.equal((await materializeClipboardAttachment(candidates[0])).name, 'clipboard.png');
  assert.deepEqual(clipboardAttachments({ files: [], items: [], getData: () => 'ordinary text' }), []);
  assert.equal(clipboardAttachments({ files: [], items: [{ kind: 'file', getAsFile: () => image }] })[0].name, 'clipboard.png');
});

test('paste resolves file URI and Windows FileNameW only for supported local files', async () => {
  const filePath = path.join(__dirname, 'sample.pdf');
  const uri = pathToFileURL(filePath).href;
  const candidate = clipboardAttachments({ files: [], items: [], getData: type => type === 'text/uri-list' ? uri : '' })[0];
  assert.equal(candidate.filePath, filePath);
  const file = await materializeClipboardAttachment(candidate, { stat: async () => ({ isFile: () => true, size: 4 }), readFile: async () => Buffer.from('%PDF') });
  assert.equal(file.name, 'sample.pdf'); assert.equal(file.size, 4);
  assert.equal(Buffer.from(await file.arrayBuffer()).toString(), '%PDF');
  if (process.platform === 'win32') {
    const fromExplorer = clipboardAttachments({ files: [], items: [], getData: () => '' }, { availableFormats: () => ['FileNameW'], readBuffer: () => Buffer.from(filePath + '\0', 'utf16le') }, 'win32');
    assert.equal(fromExplorer[0].filePath, filePath);
  }
});

test('chat paste supports the same document formats as the picker for files and local URIs', () => {
  const names = ['paper.DOCX', 'data.xlsx', 'notes.md', 'figure.tif'];
  const direct = clipboardAttachments({ files: [...names, 'conversion-only.jp2'].map(name => ({name})) });
  assert.deepEqual(direct.map(item => item.name), names);
  const paths = names.map(name => path.join(__dirname, name));
  const uris = paths.map(file => pathToFileURL(file).href).join('\r\n');
  assert.deepEqual(clipboardAttachments({ getData: () => uris }).map(item => item.filePath), paths);
  assert.equal(clipboardAttachments({ files: [{name:'',type:'image/tiff'}] })[0].name,'clipboard.tiff');
});

function fileItem(file, type) {
  return {kind:'file', type, getAsFile:() => file};
}

test('paste merges partial file lists and items, preserving direct files first with no OS clipboard', () => {
  const screenshot = {name:'', type:'image/png', size:42};
  const paper = {name:'paper.pdf', type:'application/pdf', size:123};
  const files = {0:screenshot, length:1};
  const items = {0:fileItem(paper), 1:fileItem(screenshot), length:2};
  const result = clipboardAttachments({files, items, getData:() => assert.fail('unexpected URI fallback')}, undefined, 'win32');
  assert.deepEqual(result.map(value => value.name), ['clipboard.png', 'paper.pdf']);
  assert.equal(result[0].file, screenshot);
  assert.equal(result[1].file, paper);
});

test('paste consumes duplicates across sources only once and keeps same-name files within a batch', () => {
  const first = {name:'plot.png', type:'image/png', size:300, lastModified:500};
  const second = {...first};
  const third = {...first, lastModified:501};
  const result = clipboardAttachments({files:[first], items:[fileItem(second), fileItem(first), fileItem(third)]});
  assert.equal(result.length, 3);
  assert.equal(result[0].file, first);
  assert.equal(result[1].file, second);
  assert.equal(result[2].file, third);
  const wrappers = clipboardAttachments({files:[first, second], items:[fileItem({...first}), fileItem({...second}),fileItem({...third})]});
  assert.equal(wrappers.length, 3);
  assert.equal(wrappers[0].file, first);
  assert.equal(wrappers[1].file, second);
  assert.equal(clipboardAttachments({files:[first], items:[fileItem({...first}), fileItem({...first})]}).length, 2);
  assert.equal(clipboardAttachments({files:[{name:'report.pdf'}], items:[fileItem({name:'report.pdf'})]}).length, 2);
});

test('an unreadable item does not hide later files and a clipboard MIME hint supplies a missing extension', () => {
  const data = {files:[{name:'unsupported.exe'}], items:[
    {kind:'file',getAsFile(){throw Error('unavailable');}},
    {kind:'file'}, fileItem(null), fileItem({name:'',type:'application/octet-stream'},'APPLICATION/PDF; version=1.7'),
    fileItem({name:'unnamed',type:'IMAGE/JPG; charset=binary'}),
    fileItem({name:'unsupported.exe',type:'image/png'}),
    {kind:'string',type:'text/plain',getAsFile:() => ({name:'should-not-attach.pdf'})}
  ]};
  assert.deepEqual(clipboardAttachments(data).map(item => item.name), ['clipboard.pdf','clipboard.jpg']);
});

test('text paths never become file attachments, and an absent or incompatible Electron clipboard is harmless', () => {
  const data = {getData:type=>type === 'text/plain' ? 'C:\\private\\notes.pdf' : ''};
  for (const native of [undefined,{}, {availableFormats:() => Promise.resolve(['FileNameW'])}, {availableFormats:()=>{throw Error();}}]) {
    assert.deepEqual(clipboardAttachments(data,native,'win32'), []);
  }
  const uri = pathToFileURL(path.join(__dirname, 'notes.pdf')).href;
  const fromEvent = clipboardAttachments({items:[fileItem(null)],getData:type=>type === 'text/uri-list' ? uri : ''});
  assert.equal(fromEvent[0].filePath,path.join(__dirname,'notes.pdf'));
});
