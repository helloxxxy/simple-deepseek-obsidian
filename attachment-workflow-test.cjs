const test = require('node:test');
const assert = require('node:assert/strict');
const {ui} = require('./scripts/test-ui.cjs');
const {fileIds,validateFiles} = require('./src/deepseek-files');
const {parseServiceError} = require('./src/service-errors');
const {rebuildEntryMessages} = require('./src/history');

function file(index) {
  const bytes = Buffer.from('%PDF-' + index);
  return {name:'paper-' + index + '.pdf',size:bytes.length,arrayBuffer:async () => bytes};
}

async function openChat(options = {}) {
  const calls = [], checks = [], missing = new Set(), uploads = [];
  const env = ui(async (_key,messages,_signal,append,_http,params) => {
    calls.push(structuredClone(messages));
    if (options.reply) await options.reply(calls.length,append,params);
    else append('acknowledged');
    return {prompt_tokens:1000,completion_tokens:4};
  },async()=>assert.fail('Unexpected conversion'),{
    ...options,
    deepseekFiles:{
      validateFiles:(messages,key,signal,config) => validateFiles(messages,key,signal,{
        ...config, request:async url => {
          const id = url.split('/').at(-1);
          checks.push(id);
          if (missing.has(id)) throw Object.assign(Error('gone'),{httpStatus:404});
          return Buffer.from(JSON.stringify({id}));
        }
      }),
      uploadFile:async input => {
        uploads.push(input.name);
        return {id:'file-upload-'+uploads.length,name:input.name,bytes:input.size,expiresAt:Date.now()/1000+2592000,
          purpose:input.name.endsWith('.pdf') ? 'rich_layout_recognition' : 'user_data'};
      }
    }
  });
  await env.plugin.onload();
  env.plugin.keys.deepseek='fake';
  const view=env.plugin.factory({});
  await view.onOpen();
  const send=async text=>{view.input.value=text;await view.send();};
  return {...env,view,calls,checks,missing,uploads,send};
}

test('mixed library and local documents are counted before any upload, with hash deduplication',async t=>{
  const library = require('./src/library');
  const env = await openChat({libraryApi:{...library,expandMentions:async (text,_root,_key,_signal,_notify,_parse,opts)=>{
    assert.equal(opts.deferPdf,true);
    await opts.onFile(file(21));
    return text;
  }}});
  t.after(()=>env.view.onClose());
  await env.view.uploadFiles(Array.from({length:20},(_,i)=>file(i+1)));
  await env.send('Compare @[book]');
  assert.equal(env.calls.length,0);
  assert.equal(env.uploads.length,0);
  assert.equal(env.view.pendingFiles.length,20);
  assert.equal(env.view.input.value,'Compare @[book]');
  assert.match(env.view.status.textContent,/20/);
  env.view.pendingFiles.pop();
  await env.view.uploadFiles([file(21)]);
  await env.send('Compare @[book]');
  assert.equal(env.uploads.length,20);
  assert.equal(fileIds(env.calls[0]).length,20);
  assert.equal(env.checks.length,0);
  await env.view.uploadFiles([file(1),file(2)]);
  await env.send('Check them again');
  assert.equal(env.checks.length,0);
  env.plugin.keys.deepseek='different-key';
  await env.send('Recheck the files with another key');
  assert.equal(env.checks.length,20);
  assert.equal(new Set(env.checks).size,20);
  assert.equal(env.uploads.length,20);
});

test('an initial server rejection restores the draft and pending file and leaves the old conversation usable',async t=>{
  const env=await openChat({reply:async (n,append)=>{
    if(n===2) throw Object.assign(Error(),parseServiceError(400,{error:{message:'Parsed text exceeds 8 MiB'}}));
    append('answer');
  }});
  const {view}=env;
  t.after(()=>view.onClose());
  await env.send('Earlier question');
  const history=JSON.stringify(view.messages),meter=JSON.stringify(view.session.meter);
  await view.upload(file(1));
  await env.send('  Analyse this\n');
  assert.equal(view.input.value,'  Analyse this\n');
  assert.equal(view.pendingFiles.length,1);
  assert.equal(view.session.entries.length,2);
  assert.equal(view.rows.size,2);
  assert.equal(JSON.stringify(view.messages),history);
  assert.equal(JSON.stringify(view.session.meter),meter);
  assert.equal(env.conversationState.get(env.plugin.activeConversationId).session.entries.length,2);
  env.doc.querySelector('.sd-pending-image button').click();
  await env.send('Continue');
  assert.deepEqual(fileIds(env.calls[2]),[]);
  assert.equal(view.session.entries.length,4);
});

test('a rejected input keeps a newer draft and successful retry reuses the file',async t=>{
  const env=await openChat({reply:async(n,append)=>{
    if(n===1) {
      env.view.input.value='my next draft';
      throw Object.assign(Error('too large'),{httpStatus:413});
    }
    append('done');
  }});
  t.after(()=>env.view.onClose());
  await env.view.upload(file(1));
  await env.send('attempt');
  assert.equal(env.view.input.value,'my next draft');
  assert.equal(env.view.messages.length,0);
  assert.equal(env.view.pendingFiles.length,1);
  await env.view.send();
  assert.equal(env.uploads.length,1);
  assert.equal(env.calls[1].at(-1).content[0].text,'my next draft');
});

test('a later rejection preserves partial output and the original request',async t=>{
  const env=await openChat({reply:async(_n,append)=>{
    append('partial response');
    throw Object.assign(Error('later failure'),{httpStatus:422});
  }});
  t.after(()=>env.view.onClose());
  await env.view.upload(file(1));await env.send('partial');
  assert.equal(env.view.session.entries.length,2);
  assert.equal(env.view.messages.at(-1).content,'partial response');
  assert.equal(env.view.pendingFiles.length,0);
});

test('rate limit, account, service and network failures before a reply restore drafts and prior context',async t=>{
  for (const status of [401,402,429,503,0]) {
    const env=await openChat({reply:async(n,append)=>{
      if (n===2) {
        if (!status) throw Error('Network connection failed');
        throw Object.assign(Error(),parseServiceError(status,{}));
      }
      append('ok');
    }});
    const {view}=env;
    t.after(()=>view.onClose());
    await view.upload(file(1));await env.send('First');
    const before=JSON.stringify(view.messages);
    await view.upload(file(2));await env.send('  Follow up\n');
    assert.equal(view.input.value,'  Follow up\n');
    assert.deepEqual([...view.pendingFiles].map(item=>item.name),['paper-2.pdf']);
    assert.equal(view.rows.size,2);
    assert.ok(!view.fileRecovery);
    assert.equal(JSON.stringify(view.messages),before);
    assert.equal(env.conversationState.get(env.plugin.activeConversationId).session.entries.length,2);
    env.doc.querySelector('.sd-pending-image button').click();
    await env.send('New question');
    assert.deepEqual(fileIds(env.calls[2]),['file-upload-1']);
    assert.ok(!JSON.stringify(env.calls[2]).includes('Follow up'));
  }
});

test('a transient failure preserves a newer draft and reuses the upload when retried',async t=>{
  const env=await openChat({reply:async(n,append)=>{
    if(n===1) {
      env.view.input.value='newer draft';
      throw Object.assign(Error('busy'),{httpStatus:429});
    }
    append('ok');
  }});
  t.after(()=>env.view.onClose());
  await env.view.upload(file(1));await env.send('First try');
  assert.equal(env.view.input.value,'newer draft');
  await env.view.send();
  assert.equal(env.uploads.length,1);
  assert.equal(env.calls[1].at(-1).content[0].text,'newer draft');
  assert.equal(env.view.session.entries.length,2);
});

test('thinking, web progress, completed tools and an explicit stop protect ongoing turns from rollback',async t=>{
  for (const activity of ['thinking','web','tool','stop']) {
    const env=await openChat({saved:{uiLanguage:'en',webEnabled:activity==='web'},reply:async(n,append,params)=>{
      if (activity==='thinking') params.onThinking('Reasoning already received');
      if (activity==='web') params.onServerToolEvent({type:'call_started',step:0,call:{kind:'search'}});
      if (activity==='tool' && n===1) {
        params.onToolCalls([{id:'step',type:'function',function:{name:'read_notebook',arguments:'{}'}}]);
        return;
      }
      if (activity==='stop') { append('Partial');env.view.sendButton.click(); }
      throw Object.assign(Error('service interrupted'),{httpStatus:503});
    }});
    const {view}=env;
    t.after(()=>view.onClose());
    if (activity==='tool') {
      view.notebookMode=true;
      view.notebookClient={read:()=>({cells:[]}),close(){}};
    }
    await env.send('Question');
    assert.equal(view.session.entries.length,2,activity);
    assert.equal(view.input.value,'');
    if(activity==='tool') assert.ok(view.messages.some(message=>message.role==='tool'&&message.tool_call_id==='step'));
    if(activity==='thinking') assert.equal(view.session.entries[1].thinking,'Reasoning already received');
    if(activity==='stop') assert.equal(view.session.entries[1].raw,'Partial');
  }
});

const paperLibrary={
  ...require('./src/library'),
  async expandMentions(text,_root,_key,_signal,_notify,_parse,options) {
    for (const [,number] of text.matchAll(/@\[(\d+)\]/g)) {
      const paper=file(number);
      const marker=await options.onFile(paper,{id:number});
      options.materials.push('Reference ID: '+number+'\nTitle: Book '+number+'\nSource: book/'+number+'/'+paper.name+'\nFile reference:\n\n'+marker);
    }
    return options.materials.length ? text+'\n\n'+options.materials.join('\n\n---\n\n') : text;
  }
};

test('editing a restored library mention sends only the selected paper after reopening, including older archives',async t=>{
  for (const legacy of [false,true]) {
    const env=await openChat({libraryApi:paperLibrary});
    await env.send('Read @[1]');
    const [oldId]=fileIds(env.view.messages);
    await env.view.onClose();
    const conversationState=env.conversationState;
    if (legacy) delete conversationState.get(env.plugin.activeConversationId).session.entries[0].files[0].libraryReference;
    const next=await openChat({saved:env.saved.at(-1),conversationState,libraryApi:paperLibrary});
    t.after(()=>next.view.onClose());
    await next.view.deleteTurn(next.view.session.entries[1]);
    assert.equal(next.view.input.value,'Read @[1]');
    assert.equal(next.view.pendingFiles.length,0);
    next.uploads.push(...env.uploads);
    await next.send('Read @[2]');
    assert.deepEqual(fileIds(next.calls[0]),['file-upload-2']);
    assert.ok(!fileIds(next.calls[0]).includes(oldId));
    await next.view.deleteTurn(next.view.session.entries[1]);
    await next.send('Ordinary chat');
    assert.deepEqual(fileIds(next.calls[1]),[]);
  }
});

test('a manual PDF survives deletion even when a mention resolves to the same upload',async t=>{
  const env=await openChat({libraryApi:paperLibrary});
  await env.view.upload(file(1));
  await env.send('Compare @[1] @[2]');
  assert.equal(env.uploads.length,2);
  assert.ok(env.view.session.files.every(record=>record.libraryReference===undefined));
  await env.view.onClose();
  const next=await openChat({saved:env.saved.at(-1),conversationState:env.conversationState,libraryApi:paperLibrary});
  t.after(()=>next.view.onClose());
  await next.view.deleteTurn(next.view.session.entries[1]);
  assert.deepEqual([...next.view.pendingFiles].map(item=>item.name),['paper-1.pdf']);
  await next.view.send();
  await next.view.deleteTurn(next.view.session.entries[1]);
  assert.deepEqual([...next.view.pendingFiles].map(item=>item.name),['paper-1.pdf']);
  await next.send('Read the direct attachment');
  assert.deepEqual(fileIds(next.calls.at(-1)),['file-upload-1']);
  assert.equal(next.uploads.length,0);
});

test('expired references can be removed individually and stay out after restart, history rebuild and compression',async()=>{
  const env=await openChat({saved:{uiLanguage:'en',webEnabled:false}});
  const {view}=env;
  await view.uploadFiles([file(1),file(2),file(3)]);
  await env.send('Read these documents');
  const [first,second,third]=fileIds(view.messages);
  env.missing.add(first);env.missing.add(third);
  env.plugin.keys.deepseek='another-account';
  await env.send('follow up');
  assert.equal(env.calls.length,1);
  assert.equal(view.input.value,'follow up');
  assert.match(view.fileRecovery.textContent,/paper-1.pdf/);
  assert.match(view.fileRecovery.textContent,/paper-3.pdf/);
  assert.doesNotMatch(view.fileRecovery.textContent,/paper-2.pdf/);
  assert.equal(view.fileRecovery.querySelector('.sd-reattach').textContent,'Reattach');
  view.fileRecovery.querySelectorAll('input')[1].click();
  view.fileRecovery.querySelector('.sd-detach').click();
  assert.deepEqual(fileIds(view.messages),[second,third]);
  assert.deepEqual(fileIds(view.session.entries[0].modelMessages),[first,second,third]);
  await view.onClose();
  const next=await openChat({saved:env.saved.at(-1),conversationState:env.conversationState});
  next.missing.add(first);next.missing.add(third);
  await next.view.manualCompress();
  assert.equal(next.calls.length,0);
  next.view.fileRecovery.querySelector('.sd-detach').click();
  const session=next.view.session;
  assert.deepEqual(fileIds(rebuildEntryMessages(session.entries,session.detachedFileIds)),[second]);
  await next.view.manualCompress();
  assert.deepEqual(fileIds(next.calls[0]),[second]);
  assert.equal(session.compactions,1);
  assert.equal(session.entries.length,2);
  assert.match(JSON.stringify(next.calls[0]),/attachment was removed/);
  await next.view.onClose();
});

test('manual compression only restores matching expired originals, leaving unrelated drafts private',async t=>{
  const env=await openChat();
  const {view}=env;
  t.after(()=>view.onClose());
  await view.upload(file(1));await env.send('original');
  env.missing.add('file-upload-1');
  await view.manualCompress();
  assert.equal(env.calls.length,1);
  let clicked=false;view.file.click=()=>{clicked=true;};
  view.fileRecovery.querySelector('.sd-reattach').click();
  assert.ok(clicked);
  await view.uploadFiles([file('private'),file(1)]);
  await view.manualCompress();
  assert.deepEqual(env.uploads,['paper-1.pdf','paper-1.pdf']);
  assert.deepEqual(fileIds(env.calls[1]),['file-upload-2']);
  assert.equal(view.session.compactions,1);
  assert.equal(view.pendingFiles.length,1);
  assert.equal(view.pendingFiles.some(file=>file.name==='paper-private.pdf'),true);
});

test('a legacy conversation with too many files can keep its text and continue without the extra reference',async t=>{
  const env=await openChat();
  const {view}=env;
  t.after(()=>view.onClose());
  view.session.files=Array.from({length:21},(_,i)=>({id:'file-legacy-'+i,purpose:'rich_layout_recognition',name:i+'.pdf',hash:String(i)}));
  view.messages.push({role:'user',content:[{type:'text',text:'existing context'},...view.session.files.map(f=>({type:'file',file_id:f.id}))]});
  await env.send('continue');
  assert.equal(env.calls.length,0);
  assert.equal(view.fileRecovery.querySelectorAll('input').length,21);
  assert.equal(view.fileRecovery.querySelector('.sd-detach').disabled,true);
  view.fileRecovery.querySelector('input').click();
  view.fileRecovery.querySelector('.sd-detach').click();
  await view.send();
  assert.equal(fileIds(env.calls[0]).length,20);
  assert.match(JSON.stringify(env.calls[0]),/existing context/);
});

test('manual compression restores a matching Notebook output only when feedback is enabled',async t=>{
  const env=await openChat();
  const {view}=env;
  t.after(()=>view.onClose());
  const image='R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==';
  const output={output_type:'display_data',data:{'image/gif':image}};
  view.notebookMode=true;
  view.notebookClient={read:()=>({cells:[{cell_type:'code',id:'chart',source:'plot()',outputs:[output]}]}),close(){}};
  view.notebookAttach.value='delta';
  await env.send('read the figure');
  assert.equal(env.uploads.length,1);
  env.missing.add('file-upload-1');
  view.notebookAttach.value='none';
  await view.manualCompress();
  assert.equal(env.uploads.length,1);
  assert.equal(env.calls.length,1);
  assert.ok(view.fileRecovery);
  assert.match(view.fileRecovery.textContent,/Notebook 输出图/);
  view.notebookAttach.value='delta';
  await view.manualCompress();
  assert.equal(env.uploads.length,2);
  assert.equal(view.session.compactions,1);
  assert.deepEqual(fileIds(env.calls[1]),['file-upload-2']);
  assert.ok(!JSON.stringify(view.session).includes(image));
});

test('a rejected cached file clears the availability cache before the user retries',async t=>{
  const env=await openChat({reply:async(n,append)=>{
    if(n===2) throw Object.assign(Error('File unavailable'),{httpStatus:400,serviceCode:'file_expired'});
    append('ok');
  }});
  const {view}=env;
  t.after(()=>view.onClose());
  await view.upload(file(1));await env.send('Read it');
  env.missing.add('file-upload-1');
  await env.send('Again');
  assert.equal(view.input.value,'Again');
  await view.send();
  assert.equal(env.calls.length,2);
  assert.ok(view.fileRecovery.querySelector('.sd-reattach'));
  await view.upload(file(1));
  await view.send();
  assert.equal(env.calls.length,3);
  assert.deepEqual(fileIds(env.calls[2]),['file-upload-2']);
  assert.equal(view.session.entries.length,4);
});
