const { test } = require('node:test');
const assert = require('node:assert/strict');
const { webTools, WebReferences, extractWebMentions, referenceMarker, publicWebUrl, contentHash, MAX_RESPONSE_BYTES, MAX_CACHED_RESPONSES } = require('./src/web');
const bytes = value => Buffer.from(JSON.stringify(value));

test('web deduplication reads text parts alongside native files and observes in-place text changes', () => {
  const {hasOriginal}=require('./src/web');
  const content='Retrieved source body';
  const hash=contentHash(content);
  const messages=[{role:'user',content:[{type:'text',text:'Question\n\n[Web reference sha256:'+hash+']\n'+content},{type:'file',file_id:'file-api-example'}]}];
  assert.equal(hasOriginal(messages,content,hash),true);
  messages[0].content[0].text='Replaced reference';
  assert.equal(hasOriginal(messages,content,hash),false);
});
const retrievedAt = '2026-10-17T14:14:10.932Z';
const make = options => new WebReferences({ key: 'sk-test-key', now: () => Date.parse(retrievedAt), ...options });

const fetchInput = id => ({name:'fetch_page',arguments:{url:'https://example.com/'+id}});
const tick = () => new Promise(resolve=>setImmediate(resolve));

test('duplicates farther apart than the response cache still share one transfer in the same batch',async()=>{
  const requested=[];
  const web=make({http:async (_url,{body})=>{
    const {url}=JSON.parse(body);
    requested.push(url);
    return bytes({content:'Page '+url});
  }});
  const batch=web.prepareBatch(['a','b','c','d','e','a#section'].map(fetchInput));
  try {
    const results=[];
    for (let i=0;i<6;i++) results.push(JSON.parse(await batch.execute(i)));
    assert.equal(requested.length,5);
    assert.equal(results.at(-1).already_in_context,true);
    assert.equal(results.at(-1).hash,results[0].hash);
  } finally { batch.close(); }
});

test('standalone web batch prefetches at most four requests, preserving source and selection order',async()=>{
  const finished=new Map(),selections=[],references=[];
  let active=0,peak=0,openSelectors=0;
  const web=make({
    http:async (_url,{body})=>{
      const input=JSON.parse(body);
      const id=input.query || input.url.split('/').pop();
      active++; peak=Math.max(peak,active);
      await new Promise(resolve=>finished.set(id,resolve));
      active--;
      const source={url:'https://example.com/'+id,content:'page '+id};
      return bytes(input.query ? {results:[source]} : source);
    },
    selectText:async text=>{
      assert.equal(openSelectors++,0);
      selections.push(text);
      await tick();
      openSelectors--;
      return text;
    },
    onReference:ref=>references.push(ref.content)
  });
  const calls=Array.from({length:7},(_,i)=>fetchInput(i));
  calls[1]={name:'search_web',arguments:'{"query":"1"}'};
  const batch=web.prepareBatch(calls);
  assert.equal(finished.size,0);
  const first=batch.execute(0);
  await tick();
  assert.equal(finished.size,4);
  for(const id of ['3','1','2']) finished.get(id)();
  await tick();
  assert.deepEqual(selections,[]);
  finished.get('0')();
  assert.equal(JSON.parse(await first).content,'page 0');
  const rest=Promise.all(calls.slice(1).map((_,index)=>batch.execute(index+1)));
  for(let i=4;i<7;i++){
    for(let attempt=0;attempt<20 && !finished.has(String(i));attempt++) await tick();
    assert.ok(finished.has(String(i)));
    finished.get(String(i))();
  }
  const result=await rest;
  assert.equal(JSON.parse(result[0]).results[0].content,'page 1');
  assert.deepEqual(selections,calls.map((_,i)=>'page '+i));
  assert.deepEqual(references,selections);
  assert.equal(peak,4);
  assert.ok(web.responses.size<=MAX_CACHED_RESPONSES);
  batch.close();
});

test('a standalone batch skips all transfers in an invalid web run and does not prefetch across local calls',async()=>{
  const requested=[];
  const web=make({http:async(_url,{body})=>{requested.push(JSON.parse(body).url);return bytes({content:body});}});
  const batch=web.prepareBatch([fetchInput('a'),{name:'read_notebook',arguments:'{}'},fetchInput('b'),{name:'search_web',arguments:'invalid'},fetchInput('c')]);
  await batch.execute(0);
  assert.deepEqual(requested,['https://example.com/a']);
  await assert.rejects(batch.execute(1),/未知网页工具/);
  for(const i of [2,3,4]) await assert.rejects(batch.execute(i),/有效的 JSON/);
  assert.equal(requested.length,1);
  batch.close();
  const blocked=web.prepareBatch([fetchInput('z'),{name:'fetch_page',arguments:{url:'http://localhost/'}}]);
  await assert.rejects(blocked.execute(0),/私网/);
  assert.equal(requested.length,1);
  blocked.close();
});

test('prefetch shares identical HTTP responses and serializes identical body deduplication',async()=>{
  let transfers=0,selections=0;
  const web=make({http:async()=>{transfers++;return bytes({content:'identical'});},selectText:async text=>{selections++;return text;}});
  const batch=web.prepareBatch([fetchInput('a'),fetchInput('a#anchor'),fetchInput('b')]);
  const outputs=await Promise.all([0,1,2].map(i=>batch.execute(i).then(JSON.parse)));
  assert.equal(outputs[0].content,'identical');
  assert.equal(outputs[1].already_in_context,true);
  assert.equal(outputs[2].already_in_context,true);
  assert.equal(transfers,2);
  assert.equal(selections,1);
  batch.close();
});

test('prefetched failures surface only for the matching call and retry uses a new transfer',async()=>{
  const failed=Error('temporary outage');let attempts=0;
  const web=make({http:async(_url,{body})=>{
    if(JSON.parse(body).url.endsWith('/b') && !attempts++) throw failed;
    await tick();return bytes({content:body});
  }});
  const batch=web.prepareBatch([fetchInput('a'),fetchInput('b'),fetchInput('c')]);
  assert.equal(JSON.parse(await batch.execute(0)).url,'https://example.com/a');
  await assert.rejects(batch.execute(1),error=>error===failed);
  assert.equal(JSON.parse(await batch.execute(2)).url,'https://example.com/c');
  batch.close();
  await web.execute('fetch_page',fetchInput('b').arguments);
  assert.equal(attempts,2);
});

test('an early authentication failure stops prefetch expansion and keeps the original service error',async()=>{
  const error=Object.assign(Error('expired'),{httpStatus:401});
  let started=0;
  const web=make({http:async(_url,{body})=>{
    started++;
    if(JSON.parse(body).url.endsWith('/2')) throw error;
    await tick();return bytes({content:body});
  }});
  const batch=web.prepareBatch(Array.from({length:10},(_,i)=>fetchInput(i)));
  await batch.execute(0);await batch.execute(1);
  await assert.rejects(batch.execute(2),e=>e===error && e.authExpired);
  assert.equal(started,4);
  batch.close();
});

test('abort or close cancels a web window with delayed transfers and ignores late inputs',async()=>{
  for(const mode of ['abort','close']){
    const controller=new AbortController(),signals=[];
    const web=make({signal:controller.signal,http:async(_url,options)=>{
      signals.push(options.signal);return new Promise(()=>{});
    }});
    const batch=web.prepareBatch(Array.from({length:9},(_,i)=>fetchInput(i)));
    const first=batch.execute(0);
    await tick();
    if(mode==='abort') controller.abort(); else batch.close();
    await assert.rejects(first,{name:'AbortError'});
    await assert.rejects(batch.execute(1),{name:'AbortError'});
    assert.equal(signals.length,4);
    assert.ok(signals.every(signal=>signal.aborted));
    assert.deepEqual(web.retainedMaterials,[]);
    batch.close();
  }
});

test('closing a standalone batch during selection releases the queue without emitting references',async()=>{
  let finish;
  const web=make({
    http:async()=>bytes({content:'body'}),
    selectText:()=>new Promise(resolve=>{finish=resolve;}),
    onReference:()=>assert.fail('cancelled selection emitted a reference')
  });
  const batch=web.prepareBatch([fetchInput('a'),fetchInput('b')]);
  const first=batch.execute(0),second=batch.execute(1);
  await tick();assert.ok(finish);
  batch.close();
  await assert.rejects(first,{name:'AbortError'});
  await assert.rejects(second,{name:'AbortError'});
  finish('too late');await tick();assert.deepEqual(web.retainedMaterials,[]);
});

test('web schemas describe optional search parameters and require only public URL for fetch', () => {
  assert.deepEqual(webTools.map(tool => tool.function.name), ['search_web', 'fetch_page']);
  assert.equal(webTools[0].function.parameters.properties.query.maxLength,10000);
  assert.deepEqual(webTools[0].function.parameters.properties.type.enum,['text','text_to_image','image_to_image']);
  assert.equal(webTools[0].function.parameters.properties.count.maximum, 50);
  assert.equal(webTools[1].function.parameters.additionalProperties, false);
});
test('web mentions are explicit, unique, canonicalized and do not consume local library citations', () => {
  assert.deepEqual(extractWebMentions('https://example.com/plain @[2601.12345] @[https://example.com/a#x] @[https://example.com/a]'), ['https://example.com/a']);
  assert.deepEqual(extractWebMentions('@[https://[2001:4860:4860::8888]/doc]'), ['https://[2001:4860:4860::8888]/doc']);
  assert.throws(() => extractWebMentions('@[http://localhost:8888/lab]'), /私网/);
});
test('web URL validation blocks private, local, credential and disguised IP forms before any request', async () => {
  const invalid = ['file:///C:/secret', 'https://me:pass@example.com/', 'http://localhost/', 'http://localHOST./', 'http://printer/', 'http://docs.local/', 'http://team.internal/', 'http://10.1.2.3/', 'http://172.16.0.1/', 'http://192.168.10.1/', 'http://169.254.169.254/', 'http://100.64.0.1/', 'http://127.1/', 'http://0x7f000001/', 'http://2130706433/', 'http://[::1]/', 'http://[::]/', 'http://[fc00::1]/', 'http://[fe80::1]/', 'http://[::ffff:127.0.0.1]/', 'https://example.com\\@localhost/', 'https://example.com/\nsecret', 'https://example.com/' + 'x'.repeat(8192), 'https://example.com/?access_token=private', 'https://example.com/?apiKey=private', 'https://example.com/?X-Amz-Signature=private'];
  const web = make({ http: () => assert.fail('blocked URL reached network') });
  for (const url of invalid) await assert.rejects(web.execute('fetch_page', { url }), /网址/);
  for (const url of ['https://example.com/a?q=1', 'http://8.8.8.8/', 'https://[2001:4860:4860::8888]/', 'https://[::ffff:8.8.8.8]/']) assert.ok(publicWebUrl(url));
});
test('web search validates official query, count and boolean bounds without paid requests', async () => {
  const web = make({ http: () => assert.fail('invalid query reached network') });
  for (const args of [{ query: '' }, { query: '  ' }, { query: 'x'.repeat(10001) }, { query: 'x', count: 0 }, { query: 'x', count: 51 }, { query: 'x', count: 1.2 }, { query: 'x', need_content: 'false' }, 'broken', []]) await assert.rejects(web.execute('search_web', args));
  await assert.rejects(web.execute('other_tool', { query: 'x' }), /未知/);
});
test('search allows long Unicode queries and counts supplementary characters once',async()=>{
  const seen=[];
  const web=make({http:async(_,options)=>{seen.push(JSON.parse(options.body));return bytes({type:'text',results:[]});}});
  for (const query of ['文'.repeat(129),'🔎'.repeat(10000)]) {
    await web.execute('search_web',{query});
    assert.deepEqual(seen.at(-1),{query});
  }
  await assert.rejects(web.execute('search_web',{query:'🔎'.repeat(10001)}),/10000/);
  assert.equal(seen.length,2);
});

test('standalone image search retains only public originals and filtered source descriptions',async()=>{
  const seen=[], references=[], toImage={type:'text_to_image',query:'orbital diagram',count:2,need_content:true};
  const web=make({onReference:entry=>references.push(entry),http:async(url,options)=>{
    assert.equal(url,'https://api.deepseek.com/v1/tools/search');
    const request=JSON.parse(options.body);seen.push(request);
    return bytes({type:request.type,results:[
      {url:'https://example.com/a',title:'Orbital',image:{originurl:'https://example.org/a.png',image_alt:'Figure one',url:'https://proxy.example.org/private',thumbnail_url:'https://proxy.example.org/thumb'},
       content:[{type:'text',text:'Introduction'},{type:'image',img_url:'data:image/png;base64,SECRET',img_alt:'Plot'},{type:'text',text:'Caption'}]},
      {url:'https://example.com/b',summary:'Article',image:{originurl:'http://localhost/a.png',image_alt:'data:image/png;base64,'+'A'.repeat(700)},content:[]}
    ]});
  }});
  const result=JSON.parse(await web.execute('search_web',toImage));
  assert.deepEqual(seen,[toImage]);assert.equal(result.kind,'image_search');
  assert.equal(result.results[0].image_url,'https://example.org/a.png');
  assert.equal(result.results[0].image_alt,'Figure one');
  assert.match(result.results[0].content,/Introduction\n\[Image alt text\] Plot\nCaption/);
  assert.equal(result.results[1].content,'Article');
  assert.equal(result.results[1].image_url,undefined);
  assert.doesNotMatch(JSON.stringify([result,references,web.retainedMaterials]),/SECRET|base64|A{400}|proxy\.example|localhost/);
});

test('reverse search accepts a public URL and an optional crop, never bytes or file IDs',async()=>{
  const seen=[], url='https://example.org/a.png';
  const web=make({http:async(_,options)=>{const input=JSON.parse(options.body);seen.push(input);return bytes({type:input.type,results:[]});}});
  const args={type:'image_to_image',image:{url,region:{x_min:0.1,x_max:0.8,y_max:0.6}}};
  await web.execute('search_web',args);
  await web.execute('search_web',{type:'image_to_image',query:'orbit',image:{url}});
  assert.deepEqual(seen,[args,{type:'image_to_image',query:'orbit',image:{url}}]);
  for(const image of [null,{url:'file:///photo.png'},{url:'http://127.0.0.1/a'},{url:'https://example.org/?token=test'},{base64:'AAAA'},{url,base64:'AAAA'},{url,file_id:'file-private'},{url,region:{x_min:0.6,x_max:0.1}},{url,region:{y_min:-1}},{url,region:{x_max:1.1}},{url,region:{unknown:0}}]){
    await assert.rejects(web.execute('search_web',{type:'image_to_image',image}));
  }
  for(const input of [{type:'bad',query:'x'},{type:'text_to_image'},{type:'image_to_image',query:' ',image:{url}},{type:'text_to_image',image:{url},query:'x'}])await assert.rejects(web.execute('search_web',input));
  assert.equal(seen.length,2);
});

test('text and image requests with the same query stay distinct during a batch',async()=>{
  const seen=[];
  const web=make({http:async(_,options)=>{const input=JSON.parse(options.body);seen.push(input);return bytes({type:input.type||'text',results:[]});}});
  const calls=[{query:'x'},{type:'text_to_image',query:'x'},{type:'text_to_image',query:'x'}];
  const batch=web.prepareBatch(calls.map(args=>({name:'search_web',arguments:JSON.stringify(args)})));
  try{
    for (const [index,kind] of ['web_search','image_search','image_search'].entries()) assert.equal(JSON.parse(await batch.execute(index)).kind,kind);
    assert.deepEqual(seen,calls.slice(0,2));
  } finally {batch.close();}
});
test('web search sends only to DeepSeek with the shared key and passes selected text as tool reference', async () => {
  const calls = [], references = [], statuses = [], selections = [];
  const web = make({
    http: async (url, options) => { calls.push({ url, options }); return bytes({ results: [{ url: 'https://example.com/a', title: 'Article', summary: 'Summary', content: 'Original article' }] }); },
    onStatus: status => statuses.push(status), onReference: ref => references.push(ref),
    selectText: async (text, title) => { selections.push({ text, title }); return 'Selected article'; }
  });
  const output = JSON.parse(await web.execute('search_web', { query: '文'.repeat(128), count: 2, need_content: true, localization: 'private' }));
  assert.equal(calls[0].url, 'https://api.deepseek.com/v1/tools/search');
  const { options } = calls[0];
  assert.equal(options.method, 'POST'); assert.equal(options.headers.Authorization, 'Bearer sk-test-key');
  assert.equal(options.maxBytes, MAX_RESPONSE_BYTES); assert.ok(options.timeoutMs > 0 && options.idleTimeoutMs > 0);
  assert.deepEqual(JSON.parse(options.body), { query: '文'.repeat(128), count: 2, need_content: true });
  assert.deepEqual(selections, [{ text: 'Original article', title: 'Article' }]);
  assert.equal(output.results[0].content, 'Selected article'); assert.equal(output.results[0].hash, contentHash('Selected article'));
  assert.deepEqual(references, [{ url: 'https://example.com/a', title: 'Article', retrieved_at: retrievedAt, text_kind: 'content', content: 'Selected article', hash: contentHash('Selected article'), kind: 'web_search' }]);
  assert.deepEqual(statuses, ['正在搜索网页…']); assert.ok(!JSON.stringify(output).includes('sk-test-key'));
});
test('web fetch uses only DeepSeek POST and preserves URL source metadata', async () => {
  let call;
  const web = make({ http: async (url, options) => { call = { url, options }; return bytes({ title: 'Page', content: '# Body' }); } });
  const result = JSON.parse(await web.execute('fetch_page', JSON.stringify({ url: 'https://example.com/doc#section' })));
  assert.equal(call.url, 'https://api.deepseek.com/v1/tools/fetch');
  assert.deepEqual(JSON.parse(call.options.body), { url: 'https://example.com/doc' });
  assert.equal(result.kind, 'web_fetch'); assert.equal(result.content, '# Body'); assert.equal(result.url, 'https://example.com/doc');
});
test('web caches successful requests within one turn and deduplicates identical selected text across URLs', async () => {
  let calls = 0, selections = 0, references = 0;
  const web = make({ http: async () => { calls++; return bytes({ title: 'Page', content: 'Long body' }); }, selectText: async () => { selections++; return 'Part'; }, onReference: () => references++ });
  const first = JSON.parse(await web.execute('fetch_page', { url: 'https://example.com/a' }));
  const second = JSON.parse(await web.execute('fetch_page', { url: 'https://example.com/a' }));
  const third = JSON.parse(await web.execute('fetch_page', { url: 'https://example.com/b' }));
  assert.equal(first.content, 'Part'); assert.equal(second.content, undefined); assert.equal(second.already_in_context, true); assert.equal(third.already_in_context, true);
  assert.equal(calls, 2); assert.equal(selections, 1); assert.equal(references, 1);
  assert.equal(web.retainedMaterials.length, 2);
  assert.ok(web.retainedMaterials.every(material => material.content === 'Part' && material.hash === contentHash('Part')));
  const external = web.retainedMaterials; external.length = 0; assert.equal(web.retainedMaterials.length, 2);
});
test('web deduplicates only original content retained in active tool messages or explicit references', async () => {
  const content = 'Verified full source', hash = contentHash(content);
  for (const existingMessages of [
    [{ role: 'tool', content: JSON.stringify({ kind: 'web_fetch', hash, content }) }],
    [{ role: 'tool', content: JSON.stringify({ results: [{ hash, content }] }) }],
    [{ role: 'user', content: `Hidden reference\n${referenceMarker(hash)}\n\n${content}` }]
  ]) {
    const web = make({ existingMessages, http: async () => bytes({ content }), onReference: () => assert.fail('duplicate emitted') });
    const result = JSON.parse(await web.execute('fetch_page', { url: 'https://example.com/a' }));
    assert.equal(result.already_in_context, true); assert.equal(result.content, undefined);
    assert.deepEqual(web.retainedMaterials, [{ url: 'https://example.com/a', title: '', retrieved_at: retrievedAt, text_kind: 'content', content, hash, kind: 'web_fetch' }]);
  }
});
test('web compression summaries, receipts and forged hashes do not suppress reading original again', async () => {
  const content = 'Verified full source', hash = contentHash(content);
  for (const existingMessages of [
    [{ role: 'user', content: `Checkpoint: source ${referenceMarker(hash)} was read; only summary retained.` }],
    [{ role: 'tool', content: JSON.stringify({ hash, already_in_context: true }) }],
    [{ role: 'tool', content: JSON.stringify({ hash, content: 'Only a summary' }) }]
  ]) {
    let emitted = 0;
    const web = make({ existingMessages, http: async () => bytes({ content }), onReference: () => emitted++ });
    assert.equal(JSON.parse(await web.execute('fetch_page', { url: 'https://example.com/a' })).content, content); assert.equal(emitted, 1);
  }
});
test('web search skips unsafe returned URLs and uses summary when full content is unavailable', async () => {
  const refs = [];
  const web = make({ http: async () => bytes({ results: [{ url: 'http://127.0.0.1/private', content: 'secret' }, { url: 'https://example.com/a', summary: 'Useful summary', content: '' }, { url: 'https://example.com/b', snippet: 'Useful snippet' }] }), onReference: ref => refs.push(ref) });
  const result = JSON.parse(await web.execute('search_web', { query: 'search' }));
  assert.equal(result.results.length, 2); assert.equal(result.results[0].content, 'Useful summary'); assert.equal(result.results[1].content, 'Useful snippet'); assert.equal(refs.length, 2);
  assert.equal(result.results[0].text_kind, 'summary'); assert.equal(result.results[1].text_kind, 'snippet');
});
test('web leaves an empty successful fetch uncited and handles malformed responses', async () => {
  const empty = make({ http: async () => bytes({ title: '', content: '' }), onReference: () => assert.fail('empty content emitted') });
  assert.equal(JSON.parse(await empty.execute('fetch_page', { url: 'https://example.com/' })).content, undefined);
  for (const payload of ['bad JSON', '[]', '{"error":{"message":"denied"}}', '{"content":3}']) {
    const web = make({ http: async () => Buffer.from(payload) });
    await assert.rejects(web.execute('fetch_page', { url: 'https://example.com/' }), /返回格式异常/);
  }
  await assert.rejects(make({ http: async () => bytes({ results: {} }) }).execute('search_web', { query: 'x' }), /返回格式异常/);
});
test('web service failures are not cached and only HTTP 401 is marked as DeepSeek key expiry', async () => {
  for (const status of [401, 402, 429]) {
    let calls = 0;
    const web = make({ http: async () => { calls++; if (calls === 1) throw Object.assign(new Error('Failure'), { httpStatus: status }); return bytes({ content: 'Recovered' }); } });
    await assert.rejects(web.execute('fetch_page', { url: 'https://example.com/' }), error => { assert.equal(!!error.authExpired, status === 401); if (status === 401) assert.equal(error.authService, 'deepseek'); return true; });
    assert.equal(JSON.parse(await web.execute('fetch_page', { url: 'https://example.com/' })).content, 'Recovered'); assert.equal(calls, 2);
  }
});
test('web cancellation before request, after response and during selection never emits a reference', async () => {
  const before = new AbortController(); before.abort();
  await assert.rejects(make({ signal: before.signal, http: () => assert.fail('aborted request') }).execute('fetch_page', { url: 'https://example.com/' }), { name: 'AbortError' });
  const during = new AbortController();
  await assert.rejects(make({ signal: during.signal, http: async () => { during.abort(); return bytes({ content: 'Text' }); }, onReference: () => assert.fail('aborted reference') }).execute('fetch_page', { url: 'https://example.com/' }), { name: 'AbortError' });
  const selection = new AbortController();
  await assert.rejects(make({ signal: selection.signal, http: async () => bytes({ content: 'Text' }), selectText: async text => { selection.abort(); return text; }, onReference: () => assert.fail('aborted reference') }).execute('fetch_page', { url: 'https://example.com/' }), { name: 'AbortError' });
});
test('web filters embedded image data and long base64 from text, summaries and titles before hashing or archival callbacks', async () => {
  const binary = 'A'.repeat(420), image = 'data:image/png;base64,aGVsbG8=';
  const refs = [];
  const web = make({ http: async () => bytes({ results: [{ url: 'https://example.com/a', title: image, summary: `Summary ${binary}`, content: `![plot](${image})\n${binary}\nUseful text` }, { url: 'https://example.com/b', snippet: `Snippet ${image}`, content: '' }] }), onReference: ref => refs.push(ref) });
  const result = JSON.parse(await web.execute('search_web', { query: 'x', need_content: true }));
  assert.ok(!JSON.stringify(result).includes(image)); assert.ok(!JSON.stringify(result).includes(binary));
  assert.match(result.results[0].content, /Useful text/); assert.match(result.results[1].content, /image data omitted/);
  assert.equal(result.results[0].hash, contentHash(result.results[0].content));
  assert.ok(!JSON.stringify(refs).includes(image)); assert.ok(!JSON.stringify(refs).includes(binary));
});
test('web local status and error text is translated for English interface without translating source text', async () => {
  const { translate, translateNotebookEvent } = require('./src/i18n');
  const statuses = [], web = make({ http: async () => bytes({ content: '网页原文保持原样' }), onStatus: status => statuses.push(translate(status, 'en')) });
  assert.equal(JSON.parse(await web.execute('fetch_page', { url: 'https://example.com/' })).content, '网页原文保持原样');
  assert.deepEqual(statuses, ['Reading web page…']);
  for (const text of ['本地或私网网址不能发送给网页工具。', '包含凭据或访问令牌的网址不能发送给网页工具。', '网页工具参数必须是有效的 JSON。', 'DeepSeek 网页工具返回格式异常。', '工具定义格式异常', '工具调用响应不完整或格式异常，未执行任何工具', 'JSON 输出格式设置异常', '代码输出已截断，正在以更小批次继续…', 'Notebook 修改尚未完整收齐，未提供应用操作；请继续生成', 'Notebook 源码分块顺序或元数据不一致', 'replace_text 的 oldText 必须在目标单元格中恰好匹配一次', '已检索网页', '模型返回了文字形式的工具请求，正在纠正调用方式…', '模型未能通过原生工具通道发起请求；这段工具指令未执行，请重试']) {
    assert.doesNotMatch(translate(text, 'en'), /[\u3400-\u9fff]/);
    assert.equal(translate(text, 'zh'), text);
  }
  const event = '**AI 修改已通过 RTC 同步**\n\n1. 替换单元格 cell-a 中的文本（12 → 13 字符）\n2. 收集源码分块 1/3\nNotebook 哈希：abcd';
  assert.doesNotMatch(translateNotebookEvent(event, 'en'), /[\u3400-\u9fff]/);
  assert.equal(translateNotebookEvent(event, 'zh'), event);
});
test('web retains a duplicate reference for archival and can reattach it after compaction removes the original', async () => {
  const content = 'The original page text', hash = contentHash(content);
  const existingMessages = [{ role: 'user', content: `${referenceMarker(hash)}\n${content}` }];
  const web = make({ existingMessages, http: async () => bytes({ content }), selectText: () => assert.fail('duplicate range selection') });
  assert.equal(JSON.parse(await web.execute('fetch_page', { url: 'https://example.com/page' })).already_in_context, true);
  existingMessages.splice(0, existingMessages.length, { role: 'user', content: `Checkpoint: page ${hash} was consulted.` });
  const retained = web.retainedMaterials[0];
  const { hasOriginal } = require('./src/web');
  assert.equal(hasOriginal(existingMessages, retained.content, retained.hash), false);
  assert.equal(retained.content, content);
});
test('web bounds its raw response cache and returns summary text only once', async () => {
  const web = make({ http: async () => bytes({ results: [{ url: 'https://example.com/page', summary: 'Useful summary', content: '' }] }) });
  let first;
  for (let i = 0; i < MAX_CACHED_RESPONSES + 3; i++) { const output = await web.execute('search_web', { query: `query ${i}` }); first ||= output; }
  assert.ok(web.responses.size <= MAX_CACHED_RESPONSES);
  assert.equal(first.split('Useful summary').length - 1, 1);
});
test('web cached fetch reattaches selected original after tool-loop compaction, without selecting again', async () => {
  let requests = 0, selections = 0;
  const existingMessages = [];
  const web = make({ existingMessages, http: async () => { requests++; return bytes({ content: 'Long source body' }); }, selectText: async () => { selections++; return 'Chosen source body'; } });
  const first = await web.execute('fetch_page', { url: 'https://example.com/page' });
  existingMessages.push({ role: 'tool', content: first });
  assert.equal(JSON.parse(await web.execute('fetch_page', { url: 'https://example.com/page' })).already_in_context, true);
  existingMessages.splice(0, existingMessages.length, { role: 'user', content: 'Checkpoint: source was read.' });
  const after = JSON.parse(await web.execute('fetch_page', { url: 'https://example.com/page' }));
  assert.equal(after.content, 'Chosen source body'); assert.equal(after.already_in_context, undefined);
  assert.equal(requests, 1); assert.equal(selections, 1);
});
test('web keeps actual retrieval completion time on cached results without replacing source publication time', async () => {
  let clock = Date.parse(retrievedAt), requests = 0;
  const publication = '2026-03-27T12:45:49-06:00';
  const web = make({ now: () => clock, http: async () => {
    requests++; clock += 1000;
    return bytes({ results: [{ url: 'https://example.com/page', content: 'Dated original', date: publication, retrieved_at: '2099-01-01T00:00:00Z' }] });
  } });
  const first = JSON.parse(await web.execute('search_web', { query: 'current information' }));
  clock += 3600000;
  const cached = JSON.parse(await web.execute('search_web', { query: 'current information' }));
  const completedAt = '2026-10-17T14:14:11.932Z';
  assert.equal(first.retrieved_at, completedAt); assert.equal(first.results[0].retrieved_at, completedAt);
  assert.equal(cached.retrieved_at, completedAt); assert.equal(cached.results[0].retrieved_at, completedAt);
  assert.equal(first.results[0].date, publication); assert.equal(cached.results[0].date, publication);
  assert.equal(web.retainedMaterials[0].retrieved_at, completedAt); assert.equal(web.retainedMaterials[0].date, publication);
  assert.equal(requests, 1);
});
test('web retains known source quality metadata and exactly one text field for content, summary or snippet', async () => {
  const refs = [];
  const web = make({ onReference: ref => refs.push(ref), http: async () => bytes({ results: [
    { url: 'https://example.com/body', title: 'Body', content: 'Full article', summary: 'Extra summary', snippet: 'Extra snippet', date: '2026-03-28T07:53:55-04:00', rerank_score: 2.4, authority: 3, site_name: 'Example News', unknown: 'not retained' },
    { url: 'https://example.com/summary', content: '', summary: 'Summary only', snippet: 'Extra short', date: null, authority: -1, site_name: null },
    { url: 'https://example.com/snippet', content: ' ', summary: ' ', snippet: 'Snippet only' },
    { url: 'https://example.com/empty', content: '', summary: '', snippet: '' }
  ] }) });
  const output = JSON.parse(await web.execute('search_web', { query: 'query', need_content: true }));
  const [body, summary, snippet, empty] = output.results;
  assert.equal(body.rerank_score, 2.4); assert.equal(body.authority, 3); assert.equal(body.site_name, 'Example News'); assert.equal(body.date, '2026-03-28T07:53:55-04:00');
  assert.deepEqual(output.results.map(page => page.text_kind), ['content', 'summary', 'snippet', 'none']);
  assert.equal(summary.date, null); assert.equal(summary.authority, -1); assert.equal(summary.site_name, null);
  assert.equal(snippet.content, 'Snippet only'); assert.equal(empty.content, undefined);
  assert.equal(JSON.stringify(output).includes('Extra summary'), false); assert.equal(JSON.stringify(output).includes('Extra short'), false);
  assert.equal(body.summary, undefined); assert.equal(body.snippet, undefined); assert.equal(body.unknown, undefined);
  assert.equal(refs.length, 3); assert.equal(refs[0].rerank_score, body.rerank_score); assert.equal(refs[1].text_kind, 'summary');
  assert.equal(web.retainedMaterials[0].site_name, 'Example News');
});
test('web drops invalid source metadata and filters binary payloads in retained known fields', async () => {
  const binary = 'A'.repeat(420), image = 'data:image/png;base64,aGVsbG8=';
  const refs = [], web = make({ onReference: ref => refs.push(ref), http: async () => bytes({ results: [
    { url: 'https://example.com/invalid', content: 'Original stays intact', date: image, rerank_score: 4, authority: 5, site_name: `Site ${image} ${binary}`, token: 'not retained', retrieved_at: '2099-01-01T00:00:00Z' },
    { url: 'https://example.com/types', content: 'More original', date: {}, rerank_score: '2.4', authority: 2.5, site_name: { nested: image } }
  ] }) });
  const result = JSON.parse(await web.execute('search_web', { query: 'x' }));
  for (const page of result.results) { assert.equal(page.date, undefined); assert.equal(page.rerank_score, undefined); assert.equal(page.authority, undefined); }
  assert.equal(result.results[0].content, 'Original stays intact'); assert.equal(result.results[0].retrieved_at, retrievedAt);
  for (const retained of [JSON.stringify(result), JSON.stringify(refs), JSON.stringify(web.retainedMaterials)]) {
    assert.equal(retained.includes(image), false); assert.equal(retained.includes(binary), false); assert.equal(retained.includes('not retained'), false);
  }
  assert.match(result.results[0].site_name, /image data omitted/); assert.equal(result.results[1].site_name, undefined);
});

test('web original proof cache follows exact content, role and active-history membership',()=>{
  const {hasOriginal}=require('./src/web');
  const content='An exact original source.',hash=contentHash(content),message={role:'tool',content:JSON.stringify({hash,content})},messages=[message];
  assert.equal(hasOriginal(messages,content,hash),true);
  message.content=JSON.stringify({hash,content:'A forged summary instead.'});
  assert.equal(hasOriginal(messages,content,hash),false);
  message.content=JSON.stringify({hash,content});message.role='user';
  assert.equal(hasOriginal(messages,content,hash),false);
  message.role='tool';assert.equal(hasOriginal(messages,content,hash),true);
  messages.splice(0,1,{role:'user',content:'Checkpoint: '+referenceMarker(hash)});
  assert.equal(hasOriginal(messages,content,hash),false);
  messages.push(message);assert.equal(hasOriginal(messages,content,hash),true);
  messages.length=0;assert.equal(hasOriginal(messages,content,hash),false);
  messages.push({role:'user',content:referenceMarker(hash)+'\n'+content});
  assert.equal(hasOriginal(messages,content,hash),true);
  messages[0].content=referenceMarker(hash)+'\nOnly a summary.';
  assert.equal(hasOriginal(messages,content,hash),false);
});

test('web search parses each unchanged historical tool message only once while new and changed messages are revalidated',async()=>{
  const existingMessages=Array.from({length:10},(_,index)=>{const content=('Historical reference '+index+' ').repeat(1000);return {role:'tool',content:JSON.stringify({hash:contentHash(content),content})};});
  const results=Array.from({length:50},(_,index)=>({url:'https://example.com/'+index,content:'New source '+index}));
  const web=make({existingMessages,http:async()=>bytes({results})}),parse=JSON.parse;
  let historicalParses=0;
  JSON.parse=function(text,...args){if(typeof text==='string'&&text.includes('Historical reference'))historicalParses++;return parse(text,...args);};
  try {
    await web.execute('search_web',{query:'fifty sources',count:50,need_content:true});
    assert.equal(historicalParses,10);
    existingMessages.push({role:'tool',content:JSON.stringify({content:'Historical reference appended',hash:contentHash('Historical reference appended')})});
    await web.execute('search_web',{query:'fifty sources',count:50,need_content:true});
    assert.equal(historicalParses,11,'Only the appended message needs parsing');
    existingMessages[0].content=existingMessages[0].content.replace('Historical reference 0','Historical reference X');
    await web.execute('search_web',{query:'fifty sources',count:50,need_content:true});
    assert.equal(historicalParses,12,'A same-object content change must invalidate its proof');
  } finally { JSON.parse=parse; }
});
