const test=require('node:test');
const assert=require('node:assert/strict');
const {ui}=require('./scripts/test-ui.cjs');
const api=require('./src/notebook');
const usage={prompt_tokens:100,completion_tokens:10,prompt_cache_hit_tokens:60,prompt_cache_miss_tokens:40};
const until=async predicate=>{for(let i=0;i<200;i++){if(predicate())return;await new Promise(resolve=>setTimeout(resolve,5));}assert.fail('Workflow checkpoint did not arrive');};
const call=(id,name,args)=>({id,type:'function',function:{name,arguments:JSON.stringify(args)}});
const notebook=source=>({nbformat:4,nbformat_minor:5,metadata:{},cells:[{id:'base',cell_type:'code',source,metadata:{},execution_count:null,outputs:[]}]});
function client(value){return {connected:true,closed:false,read:()=>structuredClone(value),close(){this.closed=true;this.connected=false;}};}
const names=options=>options.tools.map(tool=>tool.function?.name || tool.type);

const firstPlot='R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==';
const secondPlot='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2XkAAAAASUVORK5CYII=';
const plot=(mime,base64)=>({output_type:'display_data',data:{[mime]:base64,'text/plain':'<Figure>'}});

test('plugin unload preserves workspace leaves, flushes received text and closes each owned resource once',async()=>{
  let signal, releaseServer, closes=0, unsubscribed=0, stops=0, tracks=0;
  const server={child:{pid:1}};
  const env=ui(async(_key,_messages,requestSignal,write)=>{
    signal=requestSignal;
    write('Partial answer');
    await new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}));
  },async()=>'',{jupyterLocalApi:{stopLocalJupyter:async local=>{
    assert.equal(local,server);stops++;
    await new Promise(resolve=>releaseServer=resolve);
  }}});
  await env.plugin.onload();
  env.plugin.keys.deepseek='mock';
  const view=env.plugin.factory({});
  await view.onOpen();
  const leaf={view}, inactive={view:{closePanel(){assert.fail('foreign view closed');}}};
  env.plugin.app={workspace:{getLeavesOfType:()=>[leaf,inactive],detachLeavesOfType(){assert.fail('workspace layout changed');}}};
  const book=notebook('print(1)');
  view.notebookClient={...client(book),close(){closes++;}};
  view.stopNotebookChanges=()=>{unsubscribed++;};
  view.localJupyter=server;
  view.notebookPreview.open=true;
  view.renderNotebookPreview(book);
  assert.equal(view.notebookPreviewCells.size,1);
  const speech=view.speech, recording=new AbortController();
  speech.recording={controller:recording,stream:{getTracks:()=>[{stop(){tracks++;}}]}};
  view.input.value='Question';
  const sending=view.send();
  await until(()=>signal && view.session.entries.at(-1).raw==='Partial answer');
  env.plugin.onunload();
  assert.ok(signal.aborted);
  assert.ok(recording.signal.aborted && speech.closed);
  assert.equal(view.notebookPreviewCells.size,0);
  assert.equal(view.rows.size,0);
  assert.equal(view.controller,null);
  const closing=view.onClose();
  await sending;
  await env.plugin.saveQueue;
  assert.equal(env.conversationState.get(env.plugin.activeConversationId).session.entries.at(-1).raw,'Partial answer');
  assert.equal(env.plugin.sessionTimers.size,0);
  releaseServer();
  await closing;
  assert.equal(closes,1);
  assert.equal(unsubscribed,1);
  assert.equal(stops,1);
  assert.equal(tracks,1);
  assert.equal(leaf.view,view);
});

test('an unload during an RTC handshake releases the owned server but never a reused one',async()=>{
  for (const owned of [true,false]) {
    let finish,closes=0,stops=0;
    class ConnectingClient {
      async connect(){await new Promise(resolve=>finish=resolve);return notebook('late connection');}
      close(){closes++;}
    }
    const server={name:'test.ipynb',root:'C:/example',baseUrl:'http://127.0.0.1:1',token:'test',...(owned?{child:{pid:1}}:{reused:true})};
    const env=ui(async()=>{},async()=>'',{
      keyState:{jupyterExecutablePath:'C:/example/jupyter',notebookFilePath:'C:/example/test.ipynb'},
      jupyterLocalApi:{startLocalJupyter:async()=>server,stopLocalJupyter:async local=>{stops++;assert.equal(local,server);}},
      notebookApi:{...api,JupyterRtcClient:ConnectingClient}
    });
    await env.plugin.onload();
    const view=env.plugin.factory({});
    await view.onOpen();
    env.plugin.app={workspace:{getLeavesOfType:()=>[{view}]}};
    view.notebookMode=true;
    const connecting=view.connectNotebook();
    await until(()=>finish);
    const controller=view.notebookConnectController;
    env.plugin.onunload();
    assert.ok(controller.signal.aborted);
    finish();
    await Promise.all([connecting,view.onClose(),env.plugin.saveQueue]);
    assert.equal(closes,1);
    assert.equal(stops,owned?1:0);
    assert.equal(view.notebookClient,null);
    assert.equal(env.opened.length,0);
  }
});

function editCell(cellId,source) {
  return {type:'set_source',cellId,source};
}

async function parallelEditView(respond) {
  const book = notebook('x = 1');
  book.cells.push({...notebook('y = 2').cells[0],id:'second'});
  const baseHash = api.notebookHash(book);
  const edit = (id,operations,done=true,hash=baseHash) => call(id,'stage_notebook_edits',{baseHash:hash,operations,done});
  const requests = [];
  const env = ui(async (_key,messages,_signal,append,_http,options) => {
    requests.push(structuredClone(messages));
    const reply = respond({step:requests.length,edit,baseHash,messages});
    if (typeof reply === 'string') append(reply); else options.onToolCalls(reply);
    return usage;
  },async()=>'',{saved:{uiLanguage:'en',webEnabled:false}});
  await env.plugin.onload();
  env.plugin.keys.deepseek='fake';
  const view = env.plugin.factory({});
  await view.onOpen();
  view.notebookMode=true;
  view.notebookClient=client(book);
  view.input.value='Update both cells';
  await view.send();
  return {...env,view,book,requests,reply:view.session.entries.at(-1)};
}

test('two same-base Notebook edits produce one complete review and two ordered receipts',async t=>{
  const env=await parallelEditView(({step,edit})=>step===1
    ? [edit('A',[editCell('base','x = 3')]),edit('B',[editCell('second','y = 4')])]
    : 'Ready for review.');
  t.after(()=>env.view.onClose());
  const receipts=env.requests[1].filter(message=>message.role==='tool');
  assert.deepEqual(receipts.map(message=>message.tool_call_id),['A','B']);
  const results=receipts.map(message=>JSON.parse(message.content));
  assert.ok(results.every(result=>result.revision===1&&result.completedOperations===2&&result.applied===false));
  assert.equal(results[0].currentHash,results[1].currentHash);
  assert.deepEqual(env.reply.notebookPatch.operations.map(op=>op.cellId),['base','second']);
  assert.equal(env.doc.querySelectorAll('.sd-notebook-apply').length,1);
  assert.equal(env.doc.querySelector('.sd-notebook-apply').disabled,false);
  assert.deepEqual(env.book.cells.map(cell=>cell.source),['x = 1','y = 2']);
  const restored=api.NotebookEditBuffer.restore(env.view.session.notebookTasks[env.reply.notebookTaskId].state);
  assert.equal(restored.result().operations.length,2);
});

test('a rejected Notebook group cannot expose a partial edit via text or after a restart',async()=>{
  const env=await parallelEditView(({step,edit,baseHash})=>step===1
    ? [edit('A',[editCell('base','x = 3')]),edit('B',[editCell('base','x = 4')])]
    : 'Ready.\n```notebook-patch\n'+JSON.stringify({baseHash,operations:[editCell('base','x = 3')]})+'\n```');
  const receipts=env.requests[1].filter(m=>m.role==='tool').map(m=>JSON.parse(m.content));
  assert.ok(receipts.length===2 && receipts.every(r=>r.executed===false&&r.batchRejected&&r.revision===0));
  assert.equal(env.reply.notebookPatch,undefined);
  assert.ok(env.reply.notebookEditsIncomplete);
  assert.equal(env.doc.querySelector('.sd-notebook-apply'),null);
  assert.ok(env.doc.querySelector('.sd-notebook-regenerate'));
  await env.view.onClose();
  const reopened=ui(async()=>assert.fail('unexpected request'),async()=>'',{saved:env.saved.at(-1),conversationState:env.conversationState});
  await reopened.plugin.onload();
  const next=reopened.plugin.factory({});
  await next.onOpen();
  assert.equal(reopened.doc.querySelector('.sd-notebook-apply'),null);
  assert.ok(reopened.doc.querySelector('.sd-notebook-regenerate'));
  await next.onClose();
});

test('a rejected sibling group can retry together at the reported staging hash',async t=>{
  const env=await parallelEditView(({step,edit,messages})=>{
    if (step===1) return [edit('A',[editCell('base','x = 3')]),edit('B',[editCell('second','y = 4')],true,'0'.repeat(64))];
    if (step===2) return [edit('retry',[editCell('base','x = 5'),editCell('second','y = 6')],true,JSON.parse(messages.at(-1).content).currentHash)];
    return 'Ready.';
  });
  t.after(()=>env.view.onClose());
  assert.equal(env.requests.length,3);
  assert.ok(!env.reply.notebookEditsIncomplete);
  assert.deepEqual(env.reply.notebookPatch.operations.map(op=>op.source),['x = 5','y = 6']);
  assert.equal(env.doc.querySelectorAll('.sd-notebook-apply').length,1);
  assert.equal(env.doc.querySelector('.sd-notebook-regenerate'),null);
});

test('a retry omitting a rejected sibling cannot finalize just the first cell',async t=>{
  const env=await parallelEditView(({step,edit})=>{
    if (step===1) return [edit('A',[editCell('base','x = 3')]),edit('B',[editCell('second','y = 4')],true,'0'.repeat(64))];
    if (step===2) return [edit('only-A',[editCell('base','x = 3')])];
    return 'Ready.';
  });
  t.after(()=>env.view.onClose());
  assert.equal(env.requests.length,3);
  const result=JSON.parse(env.requests[2].at(-1).content);
  assert.deepEqual(result.missingCellIds,['base','second']);
  assert.equal(result.revision,0);
  assert.equal(env.reply.notebookPatch,undefined);
  assert.equal(env.doc.querySelector('.sd-notebook-apply'),null);
});

test('a live change resets the repeated-read guard but a stationary Notebook still stops looping',async t=>{
  const book=notebook('x = 1');
  let step=0;
  const env=ui(async(_key,_messages,_signal,_append,_http,options)=>{
    step++;
    options.onToolCalls([call('read-'+step,'read_notebook',{cellIds:['base']})]);
    if (step===1) book.cells[0].outputs=[plot('image/gif',firstPlot)];
    return usage;
  },async()=>'',{saved:{uiLanguage:'en',webEnabled:false}});
  await env.plugin.onload();
  env.plugin.keys.deepseek='fixture';
  const view=env.plugin.factory({});
  t.after(()=>view.onClose());
  await view.onOpen();
  view.notebookMode=true;
  view.notebookClient=client(book);
  view.input.value='Check the figure';
  await view.send();
  const receipts=view.messages.filter(m=>m.role==='tool').map(m=>JSON.parse(m.content));
  assert.equal(step,4);
  assert.equal(receipts[1].kind,'notebook_cells');
  assert.equal(receipts[2].executed,false);
  assert.equal(receipts[3].executed,false);
  assert.equal(env.fileUploads.length,1);
});

test('a stale staging hash cannot be completed with an empty retry after partial progress',async t=>{
  const env=await parallelEditView(({step,edit,messages})=>{
    if (step===1) return [edit('start',[editCell('base','x = 3')],false)];
    if (step===2) return [edit('stale',[editCell('second','y = 4')])];
    if (step===3) return [edit('empty',[],true,JSON.parse(messages.at(-1).content).currentHash)];
    return 'Please retry.';
  });
  t.after(()=>env.view.onClose());
  const stale=JSON.parse(env.requests[2].at(-1).content);
  assert.equal(stale.code,'stale_staging_hash');
  assert.equal(stale.revision,1);
  assert.equal(stale.completedOperations,1);
  assert.equal(env.reply.notebookPatch,undefined);
  assert.equal(env.doc.querySelector('.sd-notebook-apply'),null);
  assert.ok(env.doc.querySelector('.sd-notebook-resume'));
});

test('an additional rejected edit revokes an earlier review button for the same reply',async t=>{
  const env=await parallelEditView(({step,edit})=>{
    if (step===1) return [edit('first',[editCell('base','x = 3')])];
    if (step===2) return [edit('second',[editCell('second','y = 4')])];
    return 'This reply includes an unresolved edit.';
  });
  t.after(()=>env.view.onClose());
  assert.equal(env.requests.length,3);
  assert.equal(env.reply.notebookEditsIncomplete,true);
  assert.equal(env.doc.querySelector('.sd-notebook-apply'),null);
  assert.ok(env.doc.querySelector('.sd-notebook-regenerate'));
  assert.deepEqual(env.book.cells.map(cell=>cell.source),['x = 1','y = 2']);
});

test('old incomplete parallel receipts cannot revive a one-cell review after upgrade',async t=>{
  const first=await parallelEditView(({step,edit})=>step===1 ? [edit('a',[editCell('base','x = 3')])] : 'Done.');
  await first.view.onClose();
  const record=first.conversationState.get(first.plugin.activeConversationId);
  for (const messages of [record.session.messages,record.session.entries.at(-1).modelMessages]) {
    const assistant=messages.find(message=>message.tool_calls);
    assistant.tool_calls.push(call('b','stage_notebook_edits',{baseHash:record.session.entries.at(-1).notebookPatch.baseHash,operations:[editCell('second','y = 4')],done:true}));
    messages.splice(messages.indexOf(assistant)+2,0,{role:'tool',tool_call_id:'b',content:JSON.stringify({error:'Already finalized',executed:false})});
  }
  const next=ui(async()=>assert.fail(),async()=>'',{saved:first.saved.at(-1),conversationState:first.conversationState});
  await next.plugin.onload();
  const view=next.plugin.factory({});
  t.after(()=>view.onClose());
  await view.onOpen();
  assert.ok(view.session.entries.at(-1).notebookEditsIncomplete);
  assert.equal(next.doc.querySelector('.sd-notebook-apply'),null);
  assert.ok(next.doc.querySelector('.sd-notebook-regenerate'));
});

test('an attached image and Notebook plots share the same pre-upload dimension budget',async t=>{
  const book=notebook('display(plots)');
  book.cells[0].outputs=Array.from({length:14},(_,n)=>{
    const bytes=Buffer.from(firstPlot,'base64');
    bytes.writeUInt16LE(n+1,6);
    return plot('image/gif',bytes.toString('base64'));
  });
  const env=ui(async()=>assert.fail('Unexpected chat request'),async()=>'',{saved:{uiLanguage:'en',webEnabled:false}});
  await env.plugin.onload();
  env.plugin.keys.deepseek='offline';
  const view=env.plugin.factory({});
  t.after(()=>view.onClose());
  await view.onOpen();
  view.notebookMode=true;
  view.notebookClient=client(book);
  const bytes=Buffer.from(firstPlot,'base64');
  bytes.writeUInt16LE(4100,6);
  await view.upload({name:'wide.gif',size:bytes.length,arrayBuffer:async()=>bytes});
  view.input.value='compare all';
  await view.send();
  assert.equal(view.messages.length,0);
  assert.equal(env.fileUploads.length,0);
  assert.equal(view.input.value,'compare all');
  assert.equal(view.pendingFiles.length,1);
  assert.match(view.status.textContent,/4096/);
});

async function stageNotebookChange() {
  const book = notebook('x = 1');
  book.cells.push({...notebook('plot(x)').cells[0],id:'graph',outputs:[plot('image/gif',firstPlot)]});
  const requests = [];
  const chat = async (_key,messages,_signal,output,_http,options) => {
    requests.push(structuredClone(messages));
    if (requests.length === 1) {
      options.onToolCalls([call('edit','stage_notebook_edits',{
        baseHash:api.notebookHash(book),operations:[{type:'set_source',cellId:'base',source:'x = 2'}],done:true
      })]);
    } else output('OK');
    return {...usage,prompt_tokens:10000};
  };
  const env = ui(chat,async()=>'',{saved:{uiLanguage:'en',webEnabled:false}});
  await env.plugin.onload();env.plugin.keys.deepseek='fake';
  const open = async app => {
    const view = app.plugin.factory({});await view.onOpen();
    view.notebookMode=true;
    view.notebookClient={...client(book),applyPatch:async patch=>{
      book.cells=api.validatePatch(book,patch).notebook.cells;
      return structuredClone(book);
    }};
    return view;
  };
  const view = await open(env);
  view.input.value='Update x';await view.send();
  const reopen = async () => {
    await view.onClose();
    const app = ui(chat,async()=>'',{saved:env.saved.at(-1),conversationState:env.conversationState,keyState:{deepseek:'fake'}});
    await app.plugin.onload();
    return {env:app,view:await open(app)};
  };
  return {book,requests,env,view,reopen};
}

async function applyStagedChange(env,view) {
  env.doc.querySelector('.sd-notebook-apply').click();
  await until(()=>env.doc.querySelector('.sd-confirm .mod-cta'));
  env.doc.querySelector('.sd-confirm .mod-cta').click();
  await until(()=>!view.notebookOperationToken && !view.applyingNotebookPatch && view.session.entries.some(entry=>entry.notebookApplied));
}

test('applying a restored patch keeps a new draft and plot private through Do not send, then sends both once',async()=>{
  const {book,requests,reopen}=await stageNotebookChange();
  const {env,view}=await reopen();
  view.notebookAttach.value='none';
  book.cells[1].source='PRIVATE_DRAFT';
  book.cells[1].outputs=[plot('image/png',secondPlot)];
  await applyStagedChange(env,view);
  assert.equal(book.cells[0].source,'x = 2');
  assert.equal(env.fileUploads.length,0);
  assert.doesNotMatch(JSON.stringify(view.messages),/PRIVATE_DRAFT|image\/png/);
  assert.equal(view.notebookSnapshot.cells.graph.source,'plot(x)');
  assert.equal(view.notebookSnapshot.cells.base.source,'x = 2');
  view.input.value='Unrelated';await view.send();
  assert.doesNotMatch(JSON.stringify(requests.at(-1)),/PRIVATE_DRAFT|image\/png/);
  assert.equal(env.fileUploads.length,0);
  view.notebookAttach.value='delta';view.input.value='Inspect chart';await view.send();
  const parts=requests.at(-1).at(-1).content;
  assert.equal(parts.filter(part=>part.type==='file').length,1);
  const change=JSON.parse(parts[0].text.split('[Notebook delta')[1].split('\n')[1]);
  assert.deepEqual(change.changed.map(cell=>cell.cellId),['graph']);
  assert.equal(change.changed[0].source,'PRIVATE_DRAFT');
  assert.equal(env.fileUploads.length,1);
  assert.ok(!JSON.stringify(view.session).includes(secondPlot));
  view.input.value='Next';await view.send();
  assert.equal(env.fileUploads.length,1);
  assert.equal(api.notebookDelta(book,view.notebookSnapshot).changed.length,0);
  await view.onClose();
});

test('the same cell with a replacement plot remains pending after apply, reload and deletion',async()=>{
  const {book,requests,env,view,reopen}=await stageNotebookChange();
  book.cells[1].outputs=[plot('image/png',secondPlot)];
  await applyStagedChange(env,view);
  assert.equal(api.notebookDelta(book,view.notebookSnapshot).changed.length,1);
  const restored=await reopen();
  restored.view.input.value='Read chart';await restored.view.send();
  assert.equal(restored.env.fileUploads.length,1);
  const sent=requests.at(-1).at(-1).content;
  assert.equal(sent.at(-1).file_id,restored.env.fileUploads[0].id);
  assert.ok(!sent[0].text.includes('x = 2'));
  await restored.view.deleteTurn(restored.view.session.entries.at(-1));
  assert.ok(api.notebookDelta(book,restored.view.notebookSnapshot).changed.some(cell=>cell.cellId==='graph' && cell.figures?.length));
  await restored.view.onClose();
});

test('applying after compression cannot turn a checkpoint into a received Notebook snapshot',async()=>{
  const {book,env,view}=await stageNotebookChange();
  await view.manualCompress();
  assert.equal(view.notebookSnapshot,null);
  book.cells[1].source='UNSENT_NOTE';
  await applyStagedChange(env,view);
  assert.equal(view.notebookSnapshot,null);
  assert.ok(!JSON.stringify(view.messages).includes('UNSENT_NOTE'));
  assert.equal(api.notebookDelta(book,view.notebookSnapshot).changed.length,2);
  await view.onClose();
});

test('a pending archived pre-apply delta is excluded from send and history rebuild while prior sent content remains',async()=>{
  for(const sent of [false,true]) {
    const {book,env,view,reopen,requests}=await stageNotebookChange();
    await applyStagedChange(env,view);
    const event=view.session.entries.at(-1);
    book.cells[1].source='LEGACY_MANUAL_CHANGE';
    const delta={role:'user',content:api.notebookContext(api.notebookDelta(book,view.notebookSnapshot))+'\n\n[Notebook live state before applying edits]\nThese live edits must be preserved; the following receipt describes only the applied AI operations.'};
    event.modelMessages.unshift(delta);
    view.messages.splice(-1,0,delta);
    if(sent) {
      view.notebookAttach.value='none';view.input.value='Earlier';await view.send();
    }
    const restored=await reopen();
    const archived=restored.view.session.entries.find(item=>item.notebookEvent);
    assert.ok(archived.modelMessages[0].content.includes('LEGACY_MANUAL_CHANGE'));
    assert.equal(JSON.stringify(require('./src/history').rebuildEntryMessages(restored.view.session.entries)).includes('LEGACY_MANUAL_CHANGE'),sent);
    restored.view.notebookAttach.value='none';restored.view.input.value='Ordinary chat';await restored.view.send();
    assert.equal(JSON.stringify(requests.at(-1)).includes('LEGACY_MANUAL_CHANGE'),sent);
    await restored.view.onClose();
  }
});

test('Notebook figures use native file blocks and a changed figure alone counts as a pending delta',async()=>{
  const values=[],book=notebook('display(plot)');
  book.cells[0].outputs=[plot('image/gif',firstPlot),plot('image/gif',firstPlot)];
  const env=ui(async(_k,m,_s,d)=>{values.push(m.at(-1).content);d('answer');return usage;},async()=>'');
  await env.plugin.onload();env.plugin.keys.deepseek='fake';
  const view=env.plugin.factory({});await view.onOpen();view.notebookMode=true;view.notebookClient=client(book);
  const send=async mode=>{view.notebookAttach.value=mode;view.input.value='figure';await view.send();};
  await send('none');assert.equal(env.fileUploads.length,0);
  await send('delta');assert.equal(env.fileUploads.length,1);
  assert.equal(values[1].filter(p=>p.type==='file').length,1);
  assert.ok(values[1][0].text.includes(env.fileUploads[0].hash));
  assert.equal(view.session.entries[2].files[0].notebookFigure,true);
  await send('delta');assert.equal(typeof values[2],'string');assert.equal(env.fileUploads.length,1);
  book.cells[0].outputs[1]=plot('image/png',secondPlot);
  assert.equal(api.notebookDelta(book,view.notebookSnapshot).changed.length,1);
  await send('delta');assert.equal(env.fileUploads.length,2);assert.equal(values[3].filter(p=>p.type==='file').length,1);
  await send('all');assert.equal(typeof values[4],'string');assert.equal(env.fileUploads.length,2);
  const previous=view.session.entries.at(-1);await view.deleteTurn(previous);
  assert.equal(view.pendingFiles.length,0);
  assert.ok(!JSON.stringify(view.session).includes(firstPlot));assert.ok(!JSON.stringify(view.session).includes(secondPlot));
  assert.ok(!JSON.stringify(api.resultJson(book)).includes('figures'));
  await view.onClose();
});

test('a Notebook disconnected during output image upload cannot attach that image to the pending request',async()=>{
  const book=notebook('display(plot)');book.cells[0].outputs=[plot('image/gif',firstPlot)];
  let finish,request;
  const env=ui(async(_k,m,_s,d)=>{request=m;d('answer');return usage;},async()=>'',{deepseekFiles:{uploadFile:async(file)=>new Promise(resolve=>{finish=()=>resolve({id:'file-api-stale',name:file.name,bytes:file.size,purpose:'user_data',expiresAt:Date.now()/1000+1000});})}});
  await env.plugin.onload();env.plugin.keys.deepseek='fake';const view=env.plugin.factory({});await view.onOpen();view.notebookMode=true;view.notebookClient=client(book);
  view.input.value='figure';const sending=view.send();await until(()=>finish);
  await view.disconnectNotebook();finish();await sending;
  assert.ok(request);assert.ok(!JSON.stringify(request).includes('file-api-stale'));assert.ok(!JSON.stringify(request).includes('display(plot)'));
  assert.equal(view.session.entries[0].files.length,0);await view.onClose();
});

test('a changed plot arrives as native vision on the next Notebook tool step and survives history reload',async()=>{
  const book=notebook('display(plot)');book.cells[0].outputs=[plot('image/gif',firstPlot)];
  let calls=0,second;
  const env=ui(async(_k,m,_s,d,_h,options)=>{
    if (++calls===1) {
      options.onToolCalls([call('read','read_notebook',{})]);
      book.cells[0].outputs=[plot('image/png',secondPlot)];
    } else { second=m;d('answer'); }
    return usage;
  },async()=>'');
  await env.plugin.onload();env.plugin.keys.deepseek='fake';const view=env.plugin.factory({});await view.onOpen();view.notebookMode=true;view.notebookClient=client(book);
  view.input.value='Read the figure';await view.send();
  assert.equal(calls,2);assert.equal(env.fileUploads.length,2);
  const changed=second.at(-1);assert.equal(changed.role,'user');assert.ok(changed.content[0].text.includes('Notebook changed during generation'));
  assert.equal(changed.content.at(-1).file_id,env.fileUploads[1].id);assert.ok(!JSON.stringify(second).includes(secondPlot));
  const expected=JSON.stringify(view.messages);await view.onClose();
  const reopened=ui(async()=>{},async()=>'',{saved:env.saved.at(-1),conversationState:env.conversationState});
  await reopened.plugin.onload();assert.deepEqual(JSON.parse(JSON.stringify(reopened.plugin.session.messages)),JSON.parse(expected));
});

test('after context compression a Notebook plot can be sent again by file ID without reuploading bytes',async()=>{
  const book=notebook('display(plot)');book.cells[0].outputs=[plot('image/gif',firstPlot)];
  const env=ui(async(_k,_m,_s,d)=>{d('short answer');return {...usage,prompt_tokens:10000};},async()=>'');
  await env.plugin.onload();env.plugin.keys.deepseek='fake';const view=env.plugin.factory({});await view.onOpen();view.notebookMode=true;view.notebookClient=client(book);
  view.input.value='figure';await view.send();await view.manualCompress();
  assert.equal(view.notebookSnapshot,null);assert.equal(view.session.compactions,1);
  view.input.value='review it';await view.send();
  const again=view.messages.findLast(m=>m.role==='user'&&Array.isArray(m.content));assert.ok(again);
  assert.equal(again.content.at(-1).file_id,env.fileUploads[0].id);assert.equal(env.fileUploads.length,1);
  await view.onClose();
});

test('a connection replaced during model discovery cannot supply either Notebook to that turn',async()=>{
  let discover,requests=0;const a=client(notebook('NOTEBOOK_A')),b=client(notebook('NOTEBOOK_B'));
  const env=ui(async(k,m,s,d,h,o)=>{if(requests++===0){assert.deepEqual(names(o),['deepseek_web_search','deepseek_read_url']);assert.ok(!m.at(-1).content.includes('NOTEBOOK_A'));assert.ok(!m.at(-1).content.includes('NOTEBOOK_B'));}else{assert.ok(names(o).includes('stage_notebook_edits'));assert.ok(m.at(-1).content.includes('NOTEBOOK_B'));}d('Answer');return usage;},async()=>'',{saved:{uiLanguage:'en'},listModels:async()=>new Promise(resolve=>discover=()=>resolve({data:[]}))});
  await env.plugin.onload();env.plugin.keys.deepseek='fake';const view=env.plugin.factory({});await view.onOpen();view.notebookMode=true;view.notebookClient=a;view.input.value='Discuss the notebook';const sending=view.send();await until(()=>discover);await view.disconnectNotebook();view.notebookClient=b;discover();await sending;
  assert.equal(view.session.entries[0].notebookAttached,undefined);view.input.value='Now read the notebook';await view.send();assert.equal(requests,2);await view.onClose();
});

test('Notebook mode permits ordinary chat while connecting and grants access only to a later ready turn',async()=>{
  const c=client(notebook('READY_NOTEBOOK'));c.connected=false;let requests=0;
  const env=ui(async(k,m,s,d,h,o)=>{if(!requests++){assert.deepEqual(names(o),[]);assert.match(m[0].content,/Notebook access is unavailable/);}else{assert.ok(names(o).includes('read_notebook'));assert.ok(m.at(-1).content.includes('READY_NOTEBOOK'));}d('Ordinary answer');return usage;},async()=>'',{saved:{uiLanguage:'en',webEnabled:false}});
  await env.plugin.onload();env.plugin.keys.deepseek='fake';const view=env.plugin.factory({});await view.onOpen();view.notebookMode=true;view.notebookClient=c;view.input.value='Explain a loop';await view.send();assert.equal(view.session.meter.includeReasoning,false);assert.equal(view.session.meter.systemPrompt,view.requestPrompt());assert.ok(!view.metrics.textContent.includes('~'));
  c.connected=true;view.input.value='Read this Notebook';await view.send();assert.equal(requests,2);await view.onClose();
});

test('accepted edits survive disconnect while a web tool finishes and a replacement cannot join the old turn',async()=>{
  let step=0,releaseWeb,firstContext,webCalls=0;
  const a=client(notebook('ORIGINAL_NOTEBOOK')),b=client(notebook('REPLACEMENT_NOTEBOOK'));
  const env=ui(async(k,m,s,d,h,o)=>{
    if(step===0){firstContext=m.at(-1).content;const task=JSON.parse(firstContext.split('[Notebook edit task]\n')[1].split('\n')[0]);o.onToolCalls([call('chunk','stage_notebook_edits',{baseHash:task.currentHash,operations:[{type:'source_chunk',chunkId:'source',part:0,operation:{type:'insert_cell',index:1,cellType:'code'},source:'print("part one")\n'}],done:false})]);}
    else if(step===1)o.onToolCalls([call('search','search_web',{query:'reference'})]);
    else if(step===2){assert.deepEqual(names(o),['search_web','fetch_page']);assert.ok(m.some(message=>message.content?.includes('[Notebook unavailable]')));assert.ok(!JSON.stringify(m).includes('REPLACEMENT_NOTEBOOK'));d('The connection was closed; staged edits were kept.');}
    else{assert.ok(names(o).includes('stage_notebook_edits'));assert.ok(m.at(-1).content.includes('REPLACEMENT_NOTEBOOK'));d('New turn uses the replacement.');}
    step++;return usage;
  },async()=>'',{saved:{uiLanguage:'en',webEnabled:true},webHttp:async()=>{webCalls++;await new Promise(resolve=>releaseWeb=resolve);return Buffer.from(JSON.stringify({results:[]}));}});
  await env.plugin.onload();env.plugin.keys.deepseek='fake';const view=env.plugin.factory({});await view.onOpen();view.notebookMode=true;view.notebookClient=a;view.input.value='Prepare code and read a reference';const sending=view.send();await until(()=>releaseWeb);await view.disconnectNotebook();view.notebookClient=b;releaseWeb();await sending;
  const entry=view.session.entries.at(-1),task=view.session.notebookTasks[entry.notebookTaskId];assert.equal(task.state.revision,1);assert.equal(api.NotebookEditBuffer.restore(task.state).status().pendingChunks,1);assert.equal(entry.notebookPatch,undefined);assert.ok(view.session.entries[0].contextText.includes('[Notebook edit task]'));assert.ok(view.session.messages[0].content.includes('[Notebook edit task]'));assert.equal(view.session.entries[0].contextText,firstContext);assert.equal(webCalls,1);
  const toolResults=entry.modelMessages.filter(message=>message.role==='tool').map(message=>message.tool_call_id);assert.deepEqual(Array.from(toolResults),['chunk','search']);view.input.value='Use the new Notebook';await view.send();assert.equal(step,4);await view.onClose();
});

test('web failure and a checkbox change preserve current scope and affect only the next turn',async()=>{
  let step=0;
  const env=ui(async(k,m,s,d,h,o)=>{
    const current=step++;
    if(current===0){
      assert.ok(names(o).includes('deepseek_web_search'));
      view.searchFetchToggle.checked=false;view.searchFetchToggle.dispatchEvent(new env.dom.window.Event('change'));
      assert.ok(names(o).includes('deepseek_web_search'));
      o.onServerToolEvent({type:'call_started',step:0,call:{type:'deepseek_web_search',action:{type:'search',queries:['current information']}}});
      throw Error('Network lost');
    }
    if(current===1){assert.deepEqual(names(o),[]);d('Answer without web access.');}
    else{assert.ok(names(o).includes('deepseek_web_search'));d('Web is available again.');}
    return usage;
  },async()=>'',{saved:{uiLanguage:'en',webEnabled:true},webHttp:async()=>assert.fail('Native web must stay on the chat endpoint')});
  await env.plugin.onload();env.plugin.keys.deepseek='fake';const view=env.plugin.factory({});await view.onOpen();view.input.value='Find a source';await view.send();assert.equal(view.sendButton.disabled,false);view.input.value='Continue offline';await view.send();view.searchFetchToggle.checked=true;view.searchFetchToggle.dispatchEvent(new env.dom.window.Event('change'));view.input.value='Try online again';await view.send();assert.equal(step,3);await view.onClose();
});

test('native web sources, signed history and estimated context survive view close and reload',async()=>{
  const steps=[{index:0,reasoning_content:'Search',calls:[{index:0,type:'deepseek_read_url',kind:'read_link',status:'completed',page:{url:'https://example.com',title:'Example'},signature:'opaque'}]}];
  const env=ui(async(k,m,s,d,h,o)=>{
    assert.deepEqual(names(o),['deepseek_web_search','deepseek_read_url']);
    o.onThinking('Search');o.onServerToolEvent({type:'call_completed',step:0,call:steps[0].calls[0]});
    d('Answer');o.onServerToolCalls(steps,{reasoningContent:'Final'});o.onAnnotations([{type:'url_citation',url_citation:{url:'https://example.com',title:'Example',start_index:0,end_index:6}}]);
    return {...usage,prompt_tokens:2000000};
  },async()=>'',{saved:{uiLanguage:'en',webEnabled:true}});
  await env.plugin.onload();env.plugin.keys.deepseek='fake';const view=env.plugin.factory({});await view.onOpen();view.input.value='Read a source';await view.send();
  assert.equal(view.session.meter.estimated,true);assert.equal(view.session.meter.upperBound,true);assert.equal(view.session.meter.tokens,2000010);assert.equal(view.session.meter.systemPrompt,view.requestPrompt());
  assert.equal(view.session.entries.at(-1).sources[0].url,'https://example.com');
  assert.equal(view.session.messages.at(-1).server_tool_calls[0].calls[0].signature,'opaque');
  await view.onClose();
  const restored=ui(async()=>assert.fail('Reload cannot request the model'),async()=>'',{saved:env.saved.at(-1),conversationState:env.conversationState});
  await restored.plugin.onload();
  assert.equal(restored.plugin.session.messages.at(-1).server_tool_calls[0].calls[0].signature,'opaque');
  assert.equal(restored.plugin.session.meter.estimated,true);
  assert.equal(restored.plugin.session.meter.upperBound,true);
});

test('an AI transport error is archived and does not disconnect the independent Notebook',async()=>{
  let requests=0;const c=client(notebook('print(42)'));c.executeCell=async()=>({index:0,outputs:[{output_type:'stream',name:'stdout',text:'42'}],notebook:c.read()});
  const env=ui(async(k,m,s,d,h,o)=>{if(!requests++){o.onThinking('Received before the local failure.');throw TypeError('Illegal invocation');}d('Retry succeeds.');return usage;},async()=>'',{saved:{uiLanguage:'en',webEnabled:true}});
  await env.plugin.onload();env.plugin.keys.deepseek='fake';const view=env.plugin.factory({});await view.onOpen();view.notebookMode=true;view.notebookClient=c;view.input.value='Explain';await view.send();const entry=view.session.entries.at(-1);assert.equal(entry.failedRequests[0].error,'Illegal invocation');assert.equal(entry.thinking,'Received before the local failure.');assert.equal(c.closed,false);assert.equal(view.notebookClient,c);assert.equal(view.sendButton.disabled,false);
  await view.runNotebookCell();assert.ok(view.session.entries.at(-1).notebookEvent);view.input.value='Retry';await view.send();assert.equal(view.session.entries.at(-1).raw,'Retry succeeds.');await view.onClose();const restored=ui(async()=>assert.fail('Reload cannot request the model'),async()=>'',{saved:env.saved.at(-1),conversationState:env.conversationState});await restored.plugin.onload();assert.ok(restored.plugin.session.entries.some(item=>item.failedRequests?.[0]?.error==='Illegal invocation'));
});

test('review confirmation cannot transfer permission to a replacement Notebook connection',async()=>{
  const value={nbformat:4,nbformat_minor:5,metadata:{},cells:[]};let oldApplied=0,newApplied=0;
  const a=client(value),b=client(value);a.applyPatch=async()=>{oldApplied++;return value;};b.applyPatch=async patch=>{newApplied++;return api.validatePatch(value,patch).notebook;};
  const env=ui(async()=>{},async()=>'',{saved:{uiLanguage:'en'}});await env.plugin.onload();const view=env.plugin.factory({});await view.onOpen();view.notebookClient=a;view.row('你','Add code');const row=view.row('deepseek-flash','Ready.');row.entry.notebookPatch={baseHash:api.notebookHash(value),operations:[{type:'insert_cell',index:0,cellType:'code',source:'print(42)'}]};view.addPatchAction(row);row.patchButton.click();await until(()=>env.doc.querySelector('.sd-confirm'));await view.disconnectNotebook();view.notebookClient=b;view.setNotebookStatus('connected');env.doc.querySelector('.sd-confirm .mod-cta').click();await new Promise(setImmediate);
  assert.equal(oldApplied,0);assert.equal(newApplied,0);assert.match(view.status.textContent,/connection changed/);assert.equal(view.notebookStatus.textContent,'RTC connected');row.patchButton.click();await until(()=>env.doc.querySelector('.sd-confirm'));env.doc.querySelector('.sd-confirm .mod-cta').click();await until(()=>!view.applyingNotebookPatch&&!view.notebookOperationToken);assert.equal(newApplied,1);assert.equal(oldApplied,0);await view.onClose();
});

test('an applied old transaction retains its receipt after disconnect without replacing new UI state',async()=>{
  const value={nbformat:4,nbformat_minor:5,metadata:{},cells:[]},replacement=notebook('NEW_CONNECTION');let finish,applied=0;
  const a=client(value),b=client(replacement);a.applyPatch=async patch=>{applied++;await new Promise(resolve=>finish=resolve);throw Object.assign(Error('Confirmation lost'),{applied:true,notebook:api.validatePatch(value,patch).notebook});};
  const env=ui(async()=>{},async()=>'',{saved:{uiLanguage:'en'}});await env.plugin.onload();const view=env.plugin.factory({});await view.onOpen();view.notebookClient=a;view.row('你','Add code');const row=view.row('deepseek-flash','Ready.');row.entry.notebookPatch={baseHash:api.notebookHash(value),operations:[{type:'insert_cell',index:0,cellId:'submitted',cellType:'code',source:'print(42)'}]};view.addPatchAction(row);row.patchButton.click();await until(()=>env.doc.querySelector('.sd-confirm'));env.doc.querySelector('.sd-confirm .mod-cta').click();await until(()=>finish);await view.disconnectNotebook();view.notebookClient=b;view.notebookLatest=replacement;view.setNotebookStatus('connected');finish();await until(()=>!view.applyingNotebookPatch);
  assert.equal(row.entry.notebookApplied,true);assert.equal(row.entry.notebookUnverified,true);assert.equal(row.patchButton.disabled,true);assert.equal(view.notebookLatest,replacement);assert.equal(view.notebookStatus.textContent,'RTC connected');assert.ok(view.session.messages.some(message=>message.content?.includes('"verified":false')));row.patchButton.click();assert.equal(applied,1);await view.onClose();
});

test('late handshake and old status callbacks cannot replace a newer connection',async()=>{
  const instances=[],stopped=[],locations={jupyterExecutablePath:'C:/test/jupyter.exe',notebookFilePath:'C:/test/test.ipynb'};let starts=0;
  class PendingClient{
    constructor(options){this.options=options;this.closed=false;this.connected=false;this.number=instances.length;instances.push(this);}
    async connect(){this.options.onStatus('connecting');await new Promise(resolve=>this.finish=resolve);this.connected=true;this.options.onStatus('connected');return this.read();}
    read(){return notebook('CONNECTION_'+this.number);}
    onChange(fn){this.change=fn;return()=>{};}
    close(){if(this.closed)return;this.closed=true;this.connected=false;this.options.onStatus('disconnected',Error('Closed'));}
  }
  const env=ui(async()=>{},async()=>'',{saved:{uiLanguage:'en'},keyState:locations,notebookApi:{...api,JupyterRtcClient:PendingClient},jupyterLocalApi:{startLocalJupyter:async()=>{const number=++starts;return{number,child:{pid:number},root:'C:/test',name:'test.ipynb',baseUrl:'http://127.0.0.1:'+number,token:'test',browserUrl:'http://127.0.0.1:'+number+'/lab'};},stopLocalJupyter:async local=>{if(local)stopped.push(local.number);}}});
  await env.plugin.onload();const view=env.plugin.factory({});await view.onOpen();view.notebookMode=true;const first=view.connectNotebook();await until(()=>instances[0]?.finish);await view.connectNotebook();assert.equal(starts,1);await view.disconnectNotebook();const second=view.connectNotebook();await until(()=>instances[1]?.finish);const newer=instances[1];instances[0].finish();await first;
  assert.equal(view.notebookClient,newer);assert.equal(view.notebookStatus.textContent,'Connecting…');assert.ok(!stopped.includes(2));newer.finish();await second;instances[0].options.onStatus('disconnected',Error('Late old failure'));assert.equal(view.notebookClient,newer);assert.equal(view.notebookStatus.textContent,'RTC connected');assert.equal(view.session.entries.filter(entry=>entry.notebookEvent).length,1);assert.deepEqual(env.opened,['http://127.0.0.1:2/lab']);await view.onClose();
});

test('repeated disconnect keeps the pending owned-server shutdown barrier for the next connection',async()=>{
  let finishShutdown,starts=0,stops=0;
  class ReadyClient{constructor(){this.closed=false;this.connected=true;}async connect(){return notebook('READY');}read(){return notebook('READY');}onChange(){return()=>{};}close(){this.closed=true;this.connected=false;}}
  const env=ui(async()=>{},async()=>'',{saved:{uiLanguage:'en'},keyState:{jupyterExecutablePath:'C:/test/jupyter.exe',notebookFilePath:'C:/test/test.ipynb'},notebookApi:{...api,JupyterRtcClient:ReadyClient},jupyterLocalApi:{startLocalJupyter:async()=>{starts++;return{root:'C:/test',name:'test.ipynb',baseUrl:'http://127.0.0.1:2',token:'test',browserUrl:'http://127.0.0.1:2/lab'};},stopLocalJupyter:async()=>{stops++;await new Promise(resolve=>finishShutdown=resolve);}}});
  await env.plugin.onload();const view=env.plugin.factory({});await view.onOpen();view.notebookMode=true;view.notebookClient=new ReadyClient();view.localJupyter={child:{pid:1}};const first=view.disconnectNotebook(),second=view.disconnectNotebook();assert.equal(first,second);const connecting=view.connectNotebook();await new Promise(setImmediate);assert.equal(starts,0);assert.equal(stops,1);finishShutdown();await Promise.all([first,connecting]);assert.equal(starts,1);assert.equal(view.notebookStatus.textContent,'RTC connected');await view.onClose();
});
