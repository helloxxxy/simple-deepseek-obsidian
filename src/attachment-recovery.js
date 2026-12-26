const {check} = require('./core');
const {fileIds,validateFiles} = require('./deepseek-files');
const {prepareFile} = require('./chat-files');
const {notebookDelta,figureFile} = require('./notebook');

// The same checks precede chat and manual compression. Only exact originals
// may replace an expired ID already present in the effective conversation.
async function resolveFileReferences(turn, key, signal, fileChecks, files = [], candidates = []) {
  const session = turn.session;
  const restoredDrafts = new Set();
  const messages = [...session.messages, {role:'user',content:files.map(file => ({type:'file',file_id:file.id}))}];
  if (!fileIds(messages).length) return restoredDrafts;
  try {
    await validateFiles(messages,key,signal,{fileChecks});
    return restoredDrafts;
  } catch (error) {
    check(signal);
    if (error.code !== 'FILE_UNAVAILABLE' || !error.fileId) throw error;
    const missing = new Set(error.fileIds || [error.fileId]);
    const old = new Map();
    for (const record of session.files || []) if (missing.has(record.id)) old.set(record.purpose + ':' + record.hash,record);
    const restore = async file => {
      const restored = await prepareFile(file,session,key,signal,{fileChecks,restoreIds:missing});
      check(signal);
      if (!restored) return;
      const previous = old.get(restored.purpose + ':' + restored.hash);
      if (!previous) return;
      missing.delete(previous.id);
      for (const [index,record] of files.entries()) if (record.id === previous.id) files[index] = restored;
      return restored;
    };
    for (const candidate of candidates) {
      if (!missing.size) break;
      if (!candidate.remote && await restore(candidate)) restoredDrafts.add(candidate);
    }
    if (!missing.size) return restoredDrafts;
    const live = turn.readNotebook();
    if (live) {
      const outputs = new Map();
      for (const cell of notebookDelta(live,null).changed) {
        for (const image of cell.figures || []) outputs.set(image.digest,{index:cell.index,image});
      }
      for (const id of missing) {
        const source = outputs.get(session.files?.find(file => file.id === id)?.hash);
        if (!source || !turn.notebookAvailable) continue;
        await restore(figureFile(live,source.index,source.image));
      }
    }
    if (missing.size) {
      error.fileIds = [...missing];
      error.fileId = error.fileIds[0];
      throw error;
    }
    return restoredDrafts;
  }
}

function showFileRecovery(view, error) {
  const session = view.session;
  const expired = error.code === 'FILE_UNAVAILABLE';
  const ids = expired ? error.fileIds || [error.fileId] : fileIds(session.messages);
  const choices = [...new Set(ids.filter(Boolean))];
  if (!choices.length) return;
  const panel = view.contentEl.createDiv({cls:'sd-file-recovery'});
  view.status.after(panel);
  view.fileRecovery = panel;
  panel.createEl('strong',{text:expired ? '失效的附件' : '已使用的附件'});
  const list = panel.createDiv({cls:'sd-file-recovery-list'});
  const selected = new Set();
  for (const id of choices) {
    const record = session.files?.find(file => file.id === id);
    const label = list.createEl('label');
    const box = label.createEl('input',{type:'checkbox'});
    const figure = record?.name?.match(/^notebook-([a-f0-9]{64})\./);
    let name = record?.name || id;
    if (figure) {
      label.createSpan({text:'Notebook 输出图'});
      const cell = Object.values(session.notebookSnapshot?.cells || {}).find(item => item.figures?.some(image => image.digest === record.hash));
      const output = cell?.figures.find(image => image.digest === record.hash);
      name = output ? `#${cell.index+1} · ${output.outputIndex+1}` : figure[1].slice(0,10);
    }
    label.createSpan({cls:'sd-image-name',text:name});
    box.checked = expired;
    if (box.checked) selected.add(id);
    box.addEventListener('change',() => {
      if (box.checked) selected.add(id); else selected.delete(id);
      remove.disabled = !selected.size;
    });
  }
  const actions = panel.createDiv({cls:'sd-actions'});
  const current = () => view.session === session && view.fileRecovery === panel && !view.isBusy();
  if (expired) {
    const attach = actions.createEl('button',{cls:'sd-reattach',text:'重新附加'});
    attach.addEventListener('click',() => { if (current()) view.file.click(); });
  }
  const remove = actions.createEl('button',{cls:'sd-detach',text:'移除所选引用'});
  remove.disabled = !selected.size;
  remove.addEventListener('click',() => {
    if (current() && selected.size) view.removeFileReferences([...selected]);
  });
  const close = actions.createEl('button',{text:'取消'});
  close.addEventListener('click',() => { if (current()) view.dismissFileRecovery(); });
  view.localizeTree(panel);
}

module.exports = { resolveFileReferences, showFileRecovery };
