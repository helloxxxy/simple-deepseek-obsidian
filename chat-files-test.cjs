const test = require('node:test');
const assert = require('node:assert/strict');
const {createHash} = require('node:crypto');
const vm = require('node:vm');
const {prepareFile, contentWithFiles, attachmentMetadata, preflightDocuments, assertDocumentLimit, preflightImages, assertImageLimit} = require('./src/chat-files');
const {validateFiles} = require('./src/deepseek-files');
const {outputFigures,notebookFigureFiles} = require('./src/notebook-images');
const {storedImageDimensions} = require('./src/vision');

function session() { return {messages:[],entries:[],meter:{tokens:90}}; }
function file(name = 'paper.pdf', bytes = Buffer.from('%PDF-1.7 example')) {
  return {name,size:bytes.length,arrayBuffer:async () => bytes.buffer.slice(bytes.byteOffset,bytes.byteOffset+bytes.byteLength)};
}
function signal() { return new AbortController().signal; }
function metadata(id = 'file-api-original') {
  return {id,name:'paper.pdf',hash:createHash('sha256').update('%PDF-1.7 example').digest('hex'),purpose:'rich_layout_recognition',bytes:16,expiresAt:2000000000};
}
const now = () => 1900000000000;

test('preparing chat attachment uploads binary separately and stores allowlisted metadata only', async () => {
  const current = session();
  const result = await prepareFile(file(),current,'key',signal(),{now,upload:async (input,key) => {
    assert.equal(key,'key'); assert.equal(input.name,'paper.pdf');
    assert.equal(Buffer.from(await input.arrayBuffer()).toString(),'%PDF-1.7 example');
    return {...metadata(),bytes:input.size,unwantedBinary:Buffer.from('secret'),file_data:'base64'};
  }});
  assert.deepEqual(Object.keys(result).sort(),['bytes','expiresAt','hash','id','name','purpose'].sort());
  assert.deepEqual(current.files,[result]);
  assert.ok(!JSON.stringify(current).includes('base64'));
  assert.ok(!JSON.stringify(current).includes('%PDF'));
  assert.equal(current.messages.length,0);
});

test('matching content reuses a verified cloud file without uploading again', async () => {
  const current = session(), previous = metadata(); current.files = [previous];
  let checks = 0;
  const result = await prepareFile(file(),current,'key',signal(),{now,validate:async messages => {
    checks++; assert.deepEqual(messages,[{role:'user',content:[{type:'file',file_id:previous.id}]}]);
  },upload:async () => { throw new Error('unexpected upload'); }});
  assert.equal(result,previous); assert.equal(checks,1); assert.equal(current.files.length,1);
});

test('expired same-content reupload renews both active and archived message IDs and metadata', async () => {
  const current = session(), previous = {...metadata(),expiresAt:100};
  current.files = [previous];
  const message = {role:'user',content:[{type:'text',text:'Question'},{type:'file',file_id:previous.id}]};
  current.messages.push(structuredClone(message));
  current.entries.push({label:'you',raw:'Question',files:[{...previous}],modelMessages:[structuredClone(message)]});
  const result = await prepareFile(file(),current,'key',signal(),{now,upload:async () => metadata('file-api-renewed')});
  assert.equal(current.messages[0].content[1].file_id,result.id);
  assert.equal(current.entries[0].modelMessages[0].content[1].file_id,result.id);
  assert.equal(current.entries[0].files[0].expiresAt,result.expiresAt);
  assert.equal(current.entries[0].raw,'Question');
  assert.equal(current.meter,null); assert.deepEqual(current.files,[result]);
});

test('deleted cloud file is renewed while unrelated validation failures propagate unchanged', async () => {
  const current = session(); current.files = [metadata()];
  const upload = async () => metadata('file-api-renewed');
  const unavailable = Object.assign(new Error('missing'),{code:'FILE_UNAVAILABLE'});
  const result = await prepareFile(file(),current,'key',signal(),{now,validate:async () => { throw unavailable; },upload});
  assert.equal(result.id,'file-api-renewed');
  const denied = Object.assign(new Error('denied'),{httpStatus:401});
  await assert.rejects(prepareFile(file(),current,'key',signal(),{now,validate:async () => { throw denied; },upload}), error => error === denied);
});

test('same bytes with a different parsing purpose get an independent cloud record', async () => {
  const current = session(); current.files = [metadata()];
  const result = await prepareFile(file('paper.txt'),current,'key',signal(),{now,upload:async () => ({...metadata('file-api-text'),purpose:'user_data',name:'paper.txt'})});
  assert.equal(current.files.length,2); assert.equal(result.id,'file-api-text');
});

test('size limits are checked before a local file is read and changed files are rejected', async () => {
  let reads = 0;
  const huge = {name:'paper.pdf',size:101*1024*1024,arrayBuffer:async () => { reads++; }};
  await assert.rejects(prepareFile(huge,session(),'key',signal()),/100 MiB/);
  assert.equal(reads,0);
  await assert.rejects(prepareFile({...file(),size:999},session(),'key',signal()),/changed while being read/);
});

test('aborting local read promptly returns and never mutates cloud references', async () => {
  const current = session(), controller = new AbortController();
  let finishRead, uploaded = false;
  const input = {name:'paper.pdf',size:2,arrayBuffer:() => new Promise(resolve => { finishRead = resolve; })};
  const pending = prepareFile(input,current,'key',controller.signal,{upload:async () => { uploaded = true; }});
  controller.abort();
  await assert.rejects(pending,{name:'AbortError'});
  finishRead(new Uint8Array([1,2]).buffer);
  await Promise.resolve();
  assert.equal(uploaded,false); assert.equal(current.files,undefined);
});

test('a late upload response after abort leaves earlier history intact', async () => {
  const current = session(), controller = new AbortController(), previous = {...metadata(),expiresAt:1};
  current.files = [previous];
  let finishUpload;
  const pending = prepareFile(file(),current,'key',controller.signal,{upload:() => new Promise(resolve => { finishUpload = resolve; })});
  while (!finishUpload) await new Promise(resolve => setImmediate(resolve));
  controller.abort(); finishUpload(metadata('file-api-late'));
  await assert.rejects(pending,{name:'AbortError'});
  assert.deepEqual(current.files,[previous]); assert.deepEqual(current.meter,{tokens:90});
});

test('browser-realm ArrayBuffers and offset views hash exactly the file bytes', async () => {
  const current = session();
  const source = vm.runInNewContext('new Uint8Array([1,2,3]).buffer');
  const result = await prepareFile({name:'data.txt',size:3,arrayBuffer:async () => source},current,'key',signal(),{upload:async () => ({...metadata(),purpose:'user_data'})});
  assert.equal(result.hash,createHash('sha256').update(Buffer.from([1,2,3])).digest('hex'));
  const view = new Uint8Array([9,1,2,3,8]).subarray(1,4);
  const other = await prepareFile({name:'data.txt',size:3,arrayBuffer:async () => view},session(),'key',signal(),{upload:async () => ({...metadata(),purpose:'user_data'})});
  assert.equal(other.hash,result.hash);
});

test('native request includes new files once and reuses existing full-history references', () => {
  const old = metadata('file-api-old'), fresh = metadata('file-api-new');
  const history = [{role:'user',content:[{type:'text',text:'Earlier'},{type:'file',file_id:old.id}]}];
  assert.deepEqual(contentWithFiles('Next',[old,fresh,fresh],history),[{type:'text',text:'Next'},{type:'file',file_id:fresh.id}]);
  assert.equal(contentWithFiles('Next',[old],history),'Next');
  assert.deepEqual(contentWithFiles('Again',[old],[]),[{type:'text',text:'Again'},{type:'file',file_id:old.id}]);
});

test('attachment metadata excludes local paths, buffers and inline image payloads', () => {
  const record = metadata();
  assert.deepEqual(attachmentMetadata({...record,path:'C:/private/paper.pdf',file_data:'data:image/png;base64,AAAA',buffer:Buffer.from('x')}),record);
});

test('a new upload and repeated identical attachments require no validation in the same turn', async () => {
  const current=session(),fileChecks=new Map();
  const validate=async()=>assert.fail('fresh ID should be ready');
  const first=await prepareFile(file(),current,'key',signal(),{now,fileChecks,upload:async()=>metadata()});
  const second=await prepareFile(file(),current,'key',signal(),{now,fileChecks,validate});
  assert.equal(first,second);
  const messages=[{role:'user',content:contentWithFiles('Question',[first,second],[])}];
  await validateFiles(messages,'key',signal(),{fileChecks,request:validate});
  let lookups=0;
  const nextSend={now,fileChecks:new Map(),validate:async()=>{lookups++;}};
  await prepareFile(file(),current,'key',signal(),nextSend);
  await prepareFile(file(),current,'key',signal(),nextSend);
  await validateFiles(messages,'key',signal(),{fileChecks:nextSend.fileChecks,request:validate});
  assert.equal(lookups,1);
});

test('restore-only preflight uploads only matching expired IDs and repairs previous messages', async () => {
  const current=session(),old=metadata();
  current.files=[old];
  current.messages.push({role:'user',content:contentWithFiles('Old',[old],[])});
  let uploads=0;
  const options={now,fileChecks:new Map(),restoreIds:new Set([old.id]),upload:async()=>{uploads++;return metadata('file-fixed');}};
  assert.equal(await prepareFile(file('other.pdf',Buffer.from('other')),current,'key',signal(),options),null);
  assert.equal(await prepareFile(file(),current,'key',signal(),{...options,restoreIds:new Set(['other'])}),null);
  assert.equal(uploads,0);
  const replacement=await prepareFile(file(),current,'key',signal(),options);
  assert.equal(replacement.id,'file-fixed');
  assert.equal(current.messages[0].content[1].file_id,'file-fixed');
  assert.equal(await prepareFile(file(),current,'key',signal(),options),null);
  assert.equal(uploads,1);
});

function documentSession(count) {
  const current=session();
  current.files=Array.from({length:count},(_,i)=>({
    ...metadata('file-'+i),hash:createHash('sha256').update('pdf-'+i).digest('hex')
  }));
  current.messages.push({role:'user',content:contentWithFiles('Attached',current.files,[])});
  return current;
}

test('document preflight rejects 21 unique PDFs but accepts renamed repeats and native images', async () => {
  const files=Array.from({length:21},(_,i)=>file(i+'.pdf',Buffer.from('pdf-'+i)));
  const current=session();
  await assert.rejects(preflightDocuments(files,current,signal()),{code:'DOCUMENT_LIMIT'});
  const repeats=[...files.slice(0,20),file('same.pdf',Buffer.from('pdf-18')),file('plot.png')];
  await preflightDocuments(repeats,current,signal());
  assert.equal(current.files,undefined);
  assert.deepEqual(current.messages,[]);
});

test('only active parsed documents count, and historical duplicate blocks count individually', async () => {
  const current=documentSession(20);
  const next=file('new.pdf',Buffer.from('new'));
  await assert.rejects(preflightDocuments([next],current,signal()),{code:'DOCUMENT_LIMIT'});
  await preflightDocuments([next],current,signal(),new Set(['file-1']));
  await preflightDocuments([file('duplicate.pdf',Buffer.from('pdf-3')),{remote:current.files[5]}],current,signal());
  assert.throws(()=>assertDocumentLimit(current,[{name:'book.pdf',hash:'fresh'}]),{code:'DOCUMENT_LIMIT'});
  assertDocumentLimit(current,[{name:'a.png'},{name:'x.txt'},current.files[2]]);
  current.messages[0].content.push({type:'file',file_id:current.files[0].id});
  assert.throws(()=>assertDocumentLimit(current,[]),{code:'DOCUMENT_LIMIT'});
  current.messages.length=0;
  await preflightDocuments([next],current,signal());
});

test('under-limit preflight avoids reading files a second time and an over-limit check honours cancellation', async () => {
  let reads=0;
  const candidate={name:'paper.pdf',size:1,arrayBuffer:()=>{reads++;return new Promise(()=>{});}};
  await preflightDocuments([candidate],documentSession(19),signal());
  assert.equal(reads,0);
  const controller=new AbortController();
  const pending=preflightDocuments([candidate],documentSession(20),controller.signal);
  controller.abort();
  await assert.rejects(pending,{name:'AbortError'});
  assert.equal(reads,1);
});

function gif(width,height,suffix = 0) {
  const data = Buffer.alloc(11);
  data.write('GIF89a'); data.writeUInt16LE(width,6); data.writeUInt16LE(height,8); data[10]=suffix;
  return data;
}
function imageRecord(index,overrides = {}) {
  return {
    id:'file-image-'+index, name:'image-'+index+'.png', hash:'image-hash-'+index,
    purpose:'user_data',bytes:1024,width:640,height:480, ...overrides
  };
}
function imageSession(count) {
  const current = session();
  current.files = Array.from({length:count},(_,index)=>imageRecord(index));
  current.messages.push({role:'user',content:contentWithFiles('Pictures',current.files,[])});
  return current;
}

test('native image metadata reads PNG, GIF, WebP and progressive JPEG headers without decoding pixels',()=>{
  const png = Buffer.alloc(24);
  png.set([137,80,78,71,13,10,26,10]); png.write('IHDR',12);
  png.writeUInt32BE(6600,16); png.writeUInt32BE(3400,20);
  const jpeg = Buffer.from([0xff,0xd8,0xff,0xe1,0,5,1,2,3,0xff,0xc2,0,8,8,0x0d,0x48,0x19,0xc8,0]);
  const webp = Buffer.alloc(30);
  webp.write('RIFF'); webp.write('WEBPVP8X',8); webp.writeUIntLE(6599,24,3); webp.writeUIntLE(3399,27,3);
  const lossless = Buffer.from(webp);
  lossless.write('VP8L',12); lossless[20]=0x2f; lossless.writeUInt32LE((3399 << 14) + 6599,21);
  const lossy = Buffer.from(webp);
  lossy.write('VP8 ',12); lossy.set([0x9d,1,0x2a],23); lossy.writeUInt16LE(6600,26); lossy.writeUInt16LE(3400,28);
  for (const input of [gif(6600,3400),png,jpeg,webp,lossless,lossy]) {
    assert.deepEqual(storedImageDimensions(input),{width:6600,height:3400});
    assert.equal(storedImageDimensions(input.subarray(0,9)),null);
  }
  assert.equal(storedImageDimensions(Buffer.from([0xff,0xd8,0xff,0xe3,0,0])),null);
});

test('native uploads keep dimensions on reload and reject one oversized side before transferring bytes',async()=>{
  const current = session();
  let uploads = 0;
  const upload = async (image) => {uploads++;return imageRecord(1,{name:image.name,width:undefined,height:undefined,bytes:image.size});};
  const record = await prepareFile(file('limit.gif',gif(8192,1)),current,'key',signal(),{upload});
  assert.equal(record.width,8192);assert.equal(attachmentMetadata(record).height,1);
  await assert.rejects(prepareFile(file('excess.gif',gif(1,8193)),current,'key',signal(),{upload}),{code:'IMAGE_LIMIT'});
  await assert.rejects(preflightImages([{name:'large.jpg',size:64*1024*1024+1,arrayBuffer:()=>assert.fail()}],current,signal()),{code:'IMAGE_LIMIT'});
  assert.equal(uploads,1);
});

test('15 or more images restrict both sides of all active pictures; unknown dimensions and parsed docs defer to the provider',async()=>{
  const current = imageSession(14);
  current.files[0].width = 4097;
  assertImageLimit(current,[current.files[1],metadata()]);
  await assert.rejects(preflightImages([file('fifteenth.gif',gif(1,1))],current,signal()),{code:'IMAGE_LIMIT'});
  current.files[0].width = 4096;
  await preflightImages([file('fifteenth.gif',gif(4096,4096))],current,signal());
  await assert.rejects(preflightImages([file('fifteenth.gif',gif(100,4097))],current,signal()),{code:'IMAGE_LIMIT'});
  delete current.files[0].width;delete current.files[0].height;
  assertImageLimit(current,[imageRecord(15),{...metadata(),bytes:100*1024*1024}]);
  current.messages.length=0;
  await preflightImages([file('only.gif',gif(8192,8192))],current,signal());
});

test('Notebook figures and ordinary attachments share one image allowance, including renamed and historical copies',async()=>{
  const data = gif(4200,21);
  const outputs = [0,1].map(()=>({output_type:'display_data',data:{'image/gif':data.toString('base64')}}));
  const delta = {changed:[{index:0,figures:outputFigures(outputs)}]};
  const figures = notebookFigureFiles({cells:[{outputs}]},delta);
  assert.equal(figures.length,1);
  assert.equal(figures[0].width,4200);
  const current = imageSession(13);
  const batch = [...figures,file('same.gif',data),{remote:current.files[0]}];
  await preflightImages(batch,current,signal());
  await assert.rejects(preflightImages([...batch,file('different.gif',gif(1,1))],current,signal()),{code:'IMAGE_LIMIT'});
  current.files.push(imageRecord(20,{width:4200,hash:figures[0].hash}));
  current.messages.push({role:'user',content:[{type:'file',file_id:'file-image-20'}]});
  await preflightImages(batch,current,signal());
  await assert.rejects(preflightImages([imageRecord(21)],current,signal()),{code:'IMAGE_LIMIT'});
});

test('Files API accepts 600 blocks or 200 MiB, counts older duplicate blocks, and excludes unrelated files',()=>{
  const current = imageSession(600);
  assertImageLimit(current,[current.files[2],metadata()]);
  assert.throws(()=>assertImageLimit(current,[imageRecord(601)]),{code:'IMAGE_LIMIT'});
  current.messages[0].content.push({type:'file',file_id:current.files[1].id});
  assert.throws(()=>assertImageLimit(current),{code:'IMAGE_LIMIT'});
  const group = imageSession(4);
  for (const image of group.files) image.bytes=50*1024*1024;
  assertImageLimit(group,[{...metadata(),name:'table.csv',purpose:'user_data',bytes:32*1024*1024}]);
  assert.throws(()=>assertImageLimit(group,[imageRecord(5,{bytes:1})]),{code:'IMAGE_LIMIT'});
});

test('small batches inspect bounded File headers, support other realms and cancel during reads',async()=>{
  const input = new File([gif(1024,512),Buffer.alloc(5000)],'single.gif');
  input.arrayBuffer = () => assert.fail('A single native file should need only one header read before upload');
  await preflightImages([input],session(),signal());
  const other = vm.runInNewContext('new Uint8Array([71,73,70,56,57,97,1,0,1,32]).buffer');
  const huge = {name:'large.gif',size:12000,slice(start,end) {
    assert.deepEqual([start,end],[0,4096]);return {arrayBuffer:async()=>other};
  }};
  await assert.rejects(preflightImages([huge],session(),signal()),{code:'IMAGE_LIMIT'});
  const controller = new AbortController();
  const never = {...huge,slice:()=>({arrayBuffer:()=>new Promise(()=>{})})};
  const pending = preflightImages([never],session(),controller.signal);
  controller.abort();
  await assert.rejects(pending,{name:'AbortError'});
});

test('Notebook preflight uses known digests and headers without re-decoding the whole batch',async()=>{
  const outputs = Array.from({length:32},(_,i)=>({output_type:'display_data',data:{'image/gif':gif(4096,32,i).toString('base64')}}));
  const files = notebookFigureFiles({cells:[{outputs}]},{changed:[{index:0,figures:outputFigures(outputs)}]});
  for (const file of files) file.arrayBuffer = () => assert.fail('Notebook metadata suffices');
  await preflightImages(files,session(),signal());
});
