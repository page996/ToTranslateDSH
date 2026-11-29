#!/usr/bin/env node
/**
 * PT-19 §5.3 unit test: workbench file-memory UI (assets/workbench.js/html/css).
 *
 *   node tools/test_workbench_memory.mjs
 *
 * workbench.js is a browser-only IIFE, so this test does two complementary
 * things instead of booting the whole window:
 *
 *   1. static assertions on the shipped HTML/CSS/JS wiring (section placement,
 *      `wb-notes-memory-*` ids, dictionary parity, note-switch/reset hooks, the
 *      send path staying untouched by memory failures);
 *   2. behavioral assertions: the contiguous `PT-19 §5.3 file-memory helpers`
 *      block is extracted from workbench.js and evaluated in a `vm` context
 *      with a tiny DOM shim and mocked Host (`apiFetch`, graph refresh,
 *      preview overlay). This exercises the real upload/delete URLs and
 *      payloads, list rendering, 404/405 degradation and note switching.
 *
 * Everything is offline: no browser, no Host, no network, no user data.
 * Exit code 0 = every assertion passed.
 */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const repoRoot = new URL('../', import.meta.url);
// Normalise CRLF so the static assertions behave the same on Windows and Linux.
const read = (relative) => readFile(new URL(relative, repoRoot), 'utf8').then((text) => text.replace(/\r\n/g, '\n'));
const plain = (value) => JSON.parse(JSON.stringify(value));

const html = await read('assets/workbench.html');
const source = await read('assets/workbench.js');
const css = await read('assets/workbench.css');

/* ------------------------------------------------------- source extraction */

/** Skip a quoted JS string starting at `start` (returns the closing index). */
function skipString(text, start) {
  const quote = text[start];
  let index = start + 1;
  while (index < text.length) {
    const char = text[index];
    if (char === '\\') { index += 2; continue; }
    if (char === quote) return index;
    index += 1;
  }
  return text.length - 1;
}

/** Find the brace that closes the `{` at `openIndex` (strings/comments skipped). */
function findMatchingBrace(text, openIndex) {
  let depth = 0;
  for (let index = openIndex; index < text.length; index += 1) {
    const char = text[index];
    if (char === "'" || char === '"' || char === '`') { index = skipString(text, index); continue; }
    if (char === '/' && text[index + 1] === '/') {
      const end = text.indexOf('\n', index);
      index = end < 0 ? text.length : end;
      continue;
    }
    if (char === '/' && text[index + 1] === '*') {
      const end = text.indexOf('*/', index + 2);
      index = end < 0 ? text.length : end + 1;
      continue;
    }
    if (char === '{') depth += 1;
    else if (char === '}') {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

/** Source text of a top-level `[async] function NAME(...) { ... }` declaration. */
function extractFunction(text, name) {
  const pattern = new RegExp(`(?:async\\s+)?function\\s+${name}\\s*\\(`);
  const match = pattern.exec(text);
  assert.ok(match, `workbench.js must declare function ${name}`);
  const open = text.indexOf('{', match.index + match[0].length - 1);
  assert.ok(open > 0, `function ${name} must have a body`);
  const close = findMatchingBrace(text, open);
  assert.ok(close > open, `function ${name} must have a balanced body`);
  return text.slice(match.index, close + 1);
}

/* The dictionary is a pure object literal; evaluate it to assert zh/en parity
 * without duplicating every key in this test. */
const dictStart = source.indexOf('var DICT = {');
assert.ok(dictStart >= 0, 'workbench.js must declare the DICT table');
const dictOpen = source.indexOf('{', dictStart);
const DICT = vm.runInNewContext(`(${source.slice(dictOpen, findMatchingBrace(source, dictOpen) + 1)})`, {});

/* The file-memory helpers live in one contiguous, marked block. */
const memoryStartMarker = '* PT-19 §5.3: per-note file memory (persistent uploads).';
const memoryEndMarker = '/* ---- end PT-19 §5.3 file-memory helpers';
const memoryStart = source.indexOf(memoryStartMarker);
const memoryEnd = source.indexOf(memoryEndMarker);
assert.ok(memoryStart >= 0, 'the PT-19 §5.3 file-memory block marker is missing');
assert.ok(memoryEnd > memoryStart, 'the PT-19 §5.3 end marker is missing');
const memoryOpen = source.lastIndexOf('/*', memoryStart);
const memorySlice = source.slice(memoryOpen, memoryEnd);

/* ================================================================ static UI */

{
  // §5.3: the block sits above the composer (composer-adjacent) and every DOM
  // id uses the `wb-notes-memory-*` prefix required by the contract.
  const sectionIndex = html.indexOf('id="wb-notes-memory"');
  const composerIndex = html.indexOf('id="wb-notes-composer"');
  assert.ok(sectionIndex > 0, 'workbench.html is missing #wb-notes-memory');
  assert.ok(composerIndex > sectionIndex, 'the file-memory block must sit above the composer');
  for (const id of [
    'wb-notes-memory',
    'wb-notes-memory-title',
    'wb-notes-memory-count',
    'wb-notes-memory-upload',
    'wb-notes-memory-input',
    'wb-notes-memory-refresh',
    'wb-notes-memory-list',
    'wb-notes-memory-empty',
    'wb-notes-memory-status',
  ]) {
    assert.ok(html.includes(`id="${id}"`), `workbench.html is missing #${id}`);
  }
  assert.match(html, /id="wb-notes-memory-input"[^>]*type="file"[^>]*multiple/, 'memory upload must allow multi-select');
  assert.match(html, /id="wb-notes-memory-input"[^>]*multiple[^>]*hidden/, 'memory upload input must stay hidden');
  assert.match(html, /id="wb-notes-memory"[^>]*hidden/, 'the memory block starts hidden until a note is active');
  assert.match(html, /id="wb-notes-memory-status"[^>]*role="status"/, 'memory status must be a live status line');
  assert.equal((html.match(/id="wb-notes-memory-/g) || []).length, 8, 'exactly eight wb-notes-memory-* child ids');
  // The per-turn attachment semantics are untouched: same input, same multi
  // select, and the composer drop handler still routes to attachments only.
  assert.match(html, /id="wb-notes-attach-input"[^>]*multiple/, 'the per-turn attachment input must keep multi-select');
  assert.ok(source.includes('addNoteAttachmentFiles(event.dataTransfer.files);'), 'composer drops must still create turn attachments');
  assert.ok(source.includes('function ensureNoteAttachmentsForSend()'), 'the per-turn attachment preflight must stay intact');
}

{
  // §5.3: the composer/send path must never await or branch on file memory.
  const send = extractFunction(source, 'sendNoteMessage');
  assert.ok(send.includes('await ensureNoteAttachmentsForSend()'), 'send must still preflight turn attachments');
  assert.ok(!/fileMemory|FileMemory|notesMemory|NotesMemory/.test(send), 'the send path must not depend on file memory');
  assert.ok(send.includes('const payload = { text: text, mode: state.notes.mode };'),
    'the send payload must stay {text, mode} (memory must not leak into it)');

  // Note switching/reset/metadata refresh wiring.
  const openNote = extractFunction(source, 'openNote');
  assert.ok(openNote.includes('applyNotesFileMemoryFromNote(data, note)'),
    'openNote must restore the active note file memory');
  const resetNotes = extractFunction(source, 'resetNotesUi');
  assert.ok(resetNotes.includes('resetNotesFileMemory()'),
    'resetNotesUi must drop the previous document/note file memory');
  const refreshMeta = extractFunction(source, 'refreshActiveNoteMeta');
  assert.ok(refreshMeta.includes('data.fileMemory'), 'the detail refresh must read fileMemory from the note detail');
  assert.ok(refreshMeta.includes('normalizeFileMemoryList(memoryList)'),
    'the lightweight detail refresh must sync file memory');
  assert.ok(source.includes('wireNoteMemoryUi();'), 'boot must wire the file-memory block');
}

{
  // zh/en copy: every notesMemory* key exists in both dictionaries.
  const zhKeys = Object.keys(DICT['zh-CN']).filter((key) => key.startsWith('notesMemory'));
  const enKeys = Object.keys(DICT.en).filter((key) => key.startsWith('notesMemory'));
  assert.ok(zhKeys.length >= 20, `expected at least 20 notesMemory* keys, saw ${zhKeys.length}`);
  assert.equal(zhKeys.length, enKeys.length, 'ZH/EN notesMemory* dictionaries must have the same key count');
  for (const key of zhKeys) {
    assert.equal(typeof DICT.en[key], 'string', `missing EN translation for ${key}`);
    assert.ok(DICT.en[key].length > 0, `empty EN translation for ${key}`);
  }
  for (const key of enKeys) {
    assert.equal(typeof DICT['zh-CN'][key], 'string', `missing ZH translation for ${key}`);
    assert.ok(DICT['zh-CN'][key].length > 0, `empty ZH translation for ${key}`);
  }
  assert.equal(DICT['zh-CN'].notesMemoryTitle, '文件记忆');
  assert.equal(DICT.en.notesMemoryTitle, 'File memory');
  for (const key of [
    'notesMemoryTitle', 'notesMemoryCount', 'notesMemoryUpload', 'notesMemoryUploadTitle',
    'notesMemoryRefreshTitle', 'notesMemoryEmpty', 'notesMemoryNeedNote', 'notesMemoryUnavailable',
    'notesMemoryLoading', 'notesMemoryLoadFailed', 'notesMemoryUploading', 'notesMemoryUploaded',
    'notesMemoryUploadFailed', 'notesMemoryLimit', 'notesMemoryDeleting', 'notesMemoryDeleted',
    'notesMemoryDelete', 'notesMemoryDeleteFailed', 'notesMemoryGraphRefreshFailed',
    'notesMemoryPreviewTruncated', 'notesMemoryBinaryHint', 'notesMemoryEmptyFile',
  ]) {
    assert.ok(DICT['zh-CN'][key] && DICT.en[key], `dictionary key ${key} is missing`);
  }
}

{
  // Minimal CSS increment, reusing the notes panel palette (pt-* theme tokens).
  for (const marker of [
    '.notes-memory {', '.notes-memory-head', '.notes-memory-title', '.notes-memory-count',
    '.notes-memory-chip', '.notes-memory-name', '.notes-memory-size', '.notes-memory-remove',
    '.notes-memory-empty', '.notes-memory-status',
    '.notes-memory-status[data-kind="warn"]', '.notes-memory-status[data-kind="error"]',
  ]) {
    assert.ok(css.includes(marker), `workbench.css is missing ${marker}`);
  }
}

{
  // The memory helpers call the existing graph refresh function after a
  // successful upload/delete and contain its failure.
  const graphRefresh = extractFunction(source, 'refreshFileMemoryGraph');
  assert.ok(graphRefresh.includes('refreshNotesGraph()'), 'uploads/deletes must refresh the graph through refreshNotesGraph()');
  assert.ok(/catch \(error\)/.test(graphRefresh), 'a graph refresh failure must be contained');
  assert.ok(source.includes('function fileMemoryApiMissing(error)'), '404/405 detection must be explicit');
  assert.ok(source.includes("'?memoryId='"), 'deletes must use the ?memoryId= query');
  assert.ok(source.includes("'?name='"), 'uploads must use the ?name= query');
}

/* ============================================================== vm harness */

class FakeClassList {
  constructor() { this.values = new Set(); }
  add(...names) { names.forEach((name) => this.values.add(name)); }
  remove(...names) { names.forEach((name) => this.values.delete(name)); }
  contains(name) { return this.values.has(name); }
  toggle(name, force) {
    const on = force === undefined ? !this.values.has(name) : Boolean(force);
    if (on) this.values.add(name); else this.values.delete(name);
    return on;
  }
}

class FakeElement {
  constructor(tagName) {
    this.tagName = String(tagName || 'div').toUpperCase();
    this.children = [];
    this.childNodes = this.children;
    this.attributes = {};
    this.dataset = {};
    this.style = { setProperty() {} };
    this.listeners = {};
    this.classList = new FakeClassList();
    this._text = '';
    this.className = '';
    this.id = '';
    this.title = '';
    this.type = '';
    this.value = '';
    this.files = [];
    this.hidden = false;
    this.disabled = false;
    this.clicks = 0;
    this.parentNode = null;
  }
  get className() { return [...this.classList.values].join(' '); }
  set className(value) {
    this.classList.values = new Set(String(value == null ? '' : value).split(/\s+/).filter(Boolean));
  }
  // Real <input type=file> clears its FileList whenever `.value` is assigned;
  // the upload handler depends on that (snapshot-before-clear pattern).
  get value() { return this._value || ''; }
  set value(next) {
    this._value = String(next == null ? '' : next);
    this.files = [];
  }
  get textContent() {
    if (this.children.length) return this.children.map((child) => child.textContent).join('');
    return this._text;
  }
  set textContent(value) {
    this.children.length = 0;
    this._text = String(value == null ? '' : value);
  }
  appendChild(node) { this.children.push(node); node.parentNode = this; return node; }
  removeChild(node) {
    const index = this.children.indexOf(node);
    if (index >= 0) this.children.splice(index, 1);
    node.parentNode = null;
    return node;
  }
  setAttribute(name, value) {
    this.attributes[name] = String(value);
    if (name === 'class') this.className = String(value);
    if (name === 'id') this.id = String(value);
  }
  getAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null; }
  removeAttribute(name) { delete this.attributes[name]; }
  addEventListener(type, handler) { (this.listeners[type] = this.listeners[type] || []).push(handler); }
  dispatch(type, event) {
    (this.listeners[type] || []).forEach((handler) => handler(event || { target: this }));
  }
  click() { this.clicks += 1; this.dispatch('click'); }
  focus() {}
}

function createMemoryEls() {
  const els = {};
  const specs = {
    notesMemory: 'wb-notes-memory',
    notesMemoryTitle: 'wb-notes-memory-title',
    notesMemoryCount: 'wb-notes-memory-count',
    notesMemoryUpload: 'wb-notes-memory-upload',
    notesMemoryInput: 'wb-notes-memory-input',
    notesMemoryRefresh: 'wb-notes-memory-refresh',
    notesMemoryList: 'wb-notes-memory-list',
    notesMemoryEmpty: 'wb-notes-memory-empty',
    notesMemoryStatus: 'wb-notes-memory-status',
  };
  Object.entries(specs).forEach(([key, id]) => {
    const element = new FakeElement(key === 'notesMemoryInput' ? 'input' : 'div');
    element.id = id;
    els[key] = element;
  });
  els.notesMemoryUpload = new FakeElement('button');
  els.notesMemoryUpload.disabled = false;
  els.notesMemoryRefresh = new FakeElement('button');
  els.notesMemoryStatus.dataset = {};
  return els;
}

const formatSize = (bytes) => {
  const number = Number(bytes);
  if (!Number.isFinite(number) || number < 0) return '';
  if (number < 1024) return `${number} B`;
  if (number < 1024 * 1024) return `${(number / 1024).toFixed(1)} KB`;
  return `${(number / (1024 * 1024)).toFixed(1)} MB`;
};
const setText = (element, value) => { if (element) element.textContent = String(value == null ? '' : value); };
const noteEl = (tag, className, text) => {
  const element = new FakeElement(tag);
  if (className) element.className = className;
  if (text !== undefined && text !== null) element.textContent = String(text);
  return element;
};
const noteClip = (value, max) => {
  const text = String(value == null ? '' : value);
  const limit = Number(max) || 160;
  return text.length > limit ? `${text.slice(0, Math.max(1, limit - 1))}…` : text;
};
const sanitizeAttachmentName = (name) => String(name == null ? '' : name)
  .replace(/[\\/:*?"<>|]/g, '_').trim().slice(0, 120);

/** Build a fresh vm harness around the real PT-19 §5.3 helpers. */
function createHarness(options = {}) {
  const state = {
    docId: 'doc-1',
    notes: {
      activeId: 'note-1',
      fileMemory: [],
      fileMemoryLoaded: false,
      fileMemoryBusy: false,
      fileMemoryApiMissing: false,
      fileMemoryNoteId: '',
      fileMemoryRequestToken: 0,
      fileMemoryStatusText: '',
      fileMemoryStatusKind: '',
      streaming: false,
      attachments: [],
    },
  };
  const els = createMemoryEls();
  const apiCalls = [];
  const graphCalls = [];
  const previewCalls = [];
  const toasts = [];
  let language = options.language || 'zh-CN';
  let apiHandler = async () => ({ ok: true });
  let graphThrows = Boolean(options.graphThrows);

  const context = {
    console,
    state,
    els,
    document: {
      createElement: (tag) => new FakeElement(tag),
      createTextNode: (text) => ({ textContent: String(text) }),
    },
    formatSize,
    setText,
    noteEl,
    noteClip,
    sanitizeAttachmentName,
    notesBase: () => `/paper-translator/api/library/documents/${encodeURIComponent(state.docId)}/notes`,
    t: (key) => (DICT[language] && DICT[language][key] !== undefined ? DICT[language][key] : key),
    tVar: (key, vars) => {
      let text = (DICT[language] && DICT[language][key] !== undefined) ? DICT[language][key] : key;
      Object.entries(vars || {}).forEach(([name, value]) => { text = text.split(`{${name}}`).join(String(value)); });
      return text;
    },
    apiFetch: async (path, options2) => {
      apiCalls.push({ path, options: options2 || null });
      return apiHandler(path, options2);
    },
    showToast: (message) => { toasts.push(String(message)); },
    openDocFilePreview: (opts) => { previewCalls.push(opts); },
    refreshNotesGraph: () => {
      graphCalls.push(true);
      if (graphThrows) throw new Error('graph unavailable');
    },
  };
  vm.createContext(context);
  const factory = `(function () {\n${memorySlice}\nreturn {
    FILE_MEMORY_LIMIT,
    noteFileMemoryBase,
    normalizeFileMemoryList,
    setFileMemoryStatus,
    resetNotesFileMemory,
    renderNotesFileMemory,
    upsertFileMemoryEntry,
    applyNotesFileMemoryFromNote,
    loadNotesFileMemory,
    uploadFileMemoryFiles,
    deleteFileMemoryEntry,
    openFileMemoryEntry,
    wireNoteMemoryUi,
  };\n})()`;
  const api = vm.runInContext(factory, context, { filename: 'workbench-file-memory-slice.js' });
  return {
    api, state, els, apiCalls, graphCalls, previewCalls, toasts,
    setApiHandler(handler) { apiHandler = handler; },
    setLanguage(next) { language = next; },
    setGraphThrows(value) { graphThrows = Boolean(value); },
  };
}

const httpError = (status, message) => Object.assign(new Error(message || `HTTP ${status}`), { status });
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const chipsOf = (harness) => harness.els.notesMemoryList.children;
const chipNamed = (harness, name) => chipsOf(harness).find((chip) => chip.dataset.name === name);
const buttonIn = (chip, className) => chip.children.find((child) => child.classList.contains(className));

/* ======================================================= URL + normalization */

{
  const harness = createHarness();
  assert.equal(
    harness.api.noteFileMemoryBase('note-1'),
    '/paper-translator/api/library/documents/doc-1/notes/note-1/file-memory',
  );
  assert.equal(
    harness.api.noteFileMemoryBase(),
    '/paper-translator/api/library/documents/doc-1/notes/note-1/file-memory',
    'the active note is the default target',
  );
  assert.equal(harness.api.FILE_MEMORY_LIMIT, 100, 'the contract caps file memory at 100 entries');
  const normalized = harness.api.normalizeFileMemoryList([
    { id: 'm2', name: 'b.txt', bytes: '7', mime: 'text/plain', preview: 'bee', path: '/ws/fm/b.txt' },
    { id: 'm1', name: 'a.md', bytes: 12, type: 'text/markdown' },
    { id: 'm3', name: 'c.json', bytes: 1, absolutePath: '/ws/fm/c.json' },
    { id: 'm1', name: 'dup.md', bytes: 1 },
    { name: 'no-id.md' },
    null,
  ]);
  assert.deepEqual(plain(normalized), [
    { id: 'm2', name: 'b.txt', bytes: 7, mime: 'text/plain', createdAt: '', preview: 'bee', path: '/ws/fm/b.txt' },
    { id: 'm1', name: 'a.md', bytes: 12, mime: 'text/markdown', createdAt: '', preview: '', path: '' },
    { id: 'm3', name: 'c.json', bytes: 1, mime: '', createdAt: '', preview: '', path: '/ws/fm/c.json' },
  ]);
  assert.deepEqual(plain(harness.api.normalizeFileMemoryList(null)), []);
}

/* ========================================================== list rendering */

{
  const harness = createHarness();
  const { api, els } = harness;
  els.notesMemoryTitle.textContent = 'ignored';
  api.renderNotesFileMemory();
  assert.equal(els.notesMemory.hidden, false, 'the block is visible for an active note');
  assert.equal(els.notesMemoryCount.textContent, '0 / 100');
  assert.equal(els.notesMemoryEmpty.hidden, false, 'the empty state renders for an empty list');
  assert.equal(els.notesMemoryEmpty.textContent, DICT['zh-CN'].notesMemoryEmpty);
  assert.equal(chipsOf(harness).length, 0);

  harness.state.notes.fileMemory = api.normalizeFileMemoryList([
    { id: 'm1', name: 'notes.md', bytes: 2048, mime: 'text/markdown', preview: '第一行预览内容' },
    { id: 'm2', name: 'figure.png', bytes: 4096, mime: 'image/png', preview: '' },
  ]);
  api.renderNotesFileMemory();
  assert.equal(els.notesMemoryCount.textContent, '2 / 100');
  assert.equal(els.notesMemoryEmpty.hidden, true, 'the empty state hides once entries exist');
  assert.equal(chipsOf(harness).length, 2);
  const textChip = chipNamed(harness, 'notes.md');
  assert.ok(textChip, 'the text file chip must render');
  assert.equal(textChip.dataset.memoryId, 'm1');
  assert.equal(textChip.dataset.status, 'ready');
  const textName = buttonIn(textChip, 'notes-memory-name');
  assert.equal(textName.textContent, 'notes.md');
  assert.equal(textName.title, '第一行预览内容', 'the chip title carries the preview text');
  assert.equal(buttonIn(textChip, 'notes-memory-size').textContent, '2.0 KB');
  assert.ok(buttonIn(textChip, 'notes-memory-remove'), 'every chip needs a remove button');
  const binaryChip = chipNamed(harness, 'figure.png');
  assert.equal(buttonIn(binaryChip, 'notes-memory-size').textContent, '4.0 KB');

  // Text preview opens the existing overlay with the Host preview text; a
  // binary entry degrades to the "use file tools" hint instead.
  textName.click();
  assert.equal(harness.previewCalls.length, 1);
  assert.deepEqual(plain(harness.previewCalls[0]), {
    name: 'notes.md',
    path: 'notes.md',
    kind: 'text',
    text: '第一行预览内容',
    message: DICT['zh-CN'].notesMemoryPreviewTruncated,
  });
  buttonIn(binaryChip, 'notes-memory-name').click();
  assert.equal(harness.previewCalls.length, 2);
  assert.equal(harness.previewCalls[1].kind, 'download');
  assert.equal(harness.previewCalls[1].message, DICT['zh-CN'].notesMemoryBinaryHint);
  assert.ok(harness.previewCalls[1].message.includes('二进制'));

  // No active note: the whole block (and its count) is hidden.
  harness.state.notes.activeId = '';
  api.renderNotesFileMemory();
  assert.equal(els.notesMemory.hidden, true);
  assert.equal(els.notesMemoryCount.textContent, '');
}

/* ============================================================ load (GET) */

{
  const harness = createHarness();
  const { api, els } = harness;
  harness.setApiHandler(async (path) => {
    assert.equal(path, '/paper-translator/api/library/documents/doc-1/notes/note-1/file-memory');
    return {
      ok: true,
      count: 2,
      memory: [
        { id: 'm1', name: 'a.txt', bytes: 3, mime: 'text/plain', preview: 'aaa' },
        { id: 'm2', name: 'b.bin', bytes: 4, mime: 'application/octet-stream' },
      ],
    };
  });
  const result = await api.loadNotesFileMemory('note-1');
  assert.equal(result.ok, true);
  assert.equal(result.count, 2);
  assert.equal(harness.apiCalls.length, 1);
  assert.equal(harness.apiCalls[0].options, null, 'the list load is a plain GET');
  assert.equal(chipsOf(harness).length, 2);
  assert.equal(els.notesMemoryStatus.textContent, '');
  assert.equal(harness.state.notes.fileMemoryNoteId, 'note-1');
}

{
  // 404/405 = the Host predates file memory: warn, expose the unavailable hint
  // and disable mutations, but never throw into a caller.
  for (const status of [404, 405]) {
    const harness = createHarness();
    harness.setApiHandler(async () => { throw httpError(status); });
    const result = await harness.api.loadNotesFileMemory('note-1');
    assert.equal(result.ok, false);
    assert.equal(result.unsupported, true);
    assert.equal(harness.state.notes.fileMemoryApiMissing, true);
    assert.equal(harness.els.notesMemoryStatus.textContent, DICT['zh-CN'].notesMemoryUnavailable);
    assert.equal(harness.els.notesMemoryStatus.dataset.kind, 'warn');
    assert.equal(harness.els.notesMemoryUpload.disabled, true, 'uploads are disabled once the route is known missing');
    assert.equal(harness.graphCalls.length, 0);
  }
}

{
  // A real failure keeps the route "supported" so the user can retry.
  const harness = createHarness();
  harness.setApiHandler(async () => { throw httpError(500, 'boom'); });
  const result = await harness.api.loadNotesFileMemory('note-1');
  assert.equal(result.ok, false);
  assert.equal(result.unsupported, false);
  assert.equal(harness.state.notes.fileMemoryApiMissing, false);
  assert.match(harness.els.notesMemoryStatus.textContent, /加载文件记忆失败：boom/);
  assert.equal(harness.els.notesMemoryStatus.dataset.kind, 'error');
  assert.equal(harness.els.notesMemoryUpload.disabled, false);
}

/* ======================================= note detail preferred over GET */

{
  const harness = createHarness();
  let getCalls = 0;
  harness.setApiHandler(async () => { getCalls += 1; return { ok: true, memory: [] }; });
  harness.api.applyNotesFileMemoryFromNote({
    fileMemory: [{ id: 'm9', name: 'detail.md', bytes: 9, preview: 'from detail' }],
  }, { id: 'note-1' });
  assert.equal(getCalls, 0, 'a note detail carrying fileMemory must not trigger a second GET');
  assert.equal(chipsOf(harness).length, 1);
  assert.equal(chipNamed(harness, 'detail.md').dataset.memoryId, 'm9');
  assert.equal(harness.els.notesMemoryCount.textContent, '1 / 100');

  // An explicit empty list is authoritative too (no fallback GET).
  harness.api.applyNotesFileMemoryFromNote({ fileMemory: [] }, { id: 'note-1' });
  assert.equal(getCalls, 0);
  assert.equal(chipsOf(harness).length, 0);
}

{
  // Older Host: no detail field -> dedicated GET; the section starts empty.
  const harness = createHarness();
  harness.setApiHandler(async () => ({
    ok: true,
    memory: [{ id: 'm3', name: 'fallback.txt', bytes: 1 }],
  }));
  harness.state.notes.fileMemory = [{ id: 'stale', name: 'stale.txt', bytes: 1 }];
  harness.api.applyNotesFileMemoryFromNote({ note: { id: 'note-1' } }, { id: 'note-1' });
  assert.equal(chipsOf(harness).length, 0, 'stale entries are dropped before the fallback GET');
  await tick();
  assert.equal(harness.apiCalls.length, 1);
  assert.equal(harness.apiCalls[0].path, '/paper-translator/api/library/documents/doc-1/notes/note-1/file-memory');
  assert.equal(chipsOf(harness).length, 1);
  assert.ok(chipNamed(harness, 'fallback.txt'));
}

/* ====================================================== upload (POST ?name=) */

{
  const harness = createHarness();
  const { api, els } = harness;
  const file = { name: 'note.md', size: 5, type: 'text/markdown' };
  const second = { name: 'evil name?.txt', size: 7, type: 'text/plain' };
  const observed = [];
  harness.setApiHandler(async (path, options) => {
    observed.push({ path, options });
    const entry = observed.length === 1
      ? { id: 'm1', name: 'note.md', bytes: 5, mime: 'text/markdown', preview: 'hello' }
      : { id: 'm2', name: 'evil name_.txt', bytes: 7, mime: 'text/plain' };
    return { ok: true, entry };
  });
  const result = await api.uploadFileMemoryFiles([file, second]);
  assert.equal(result.ok, true);
  assert.equal(result.uploaded, 2);
  assert.equal(observed.length, 2);
  assert.equal(observed[0].path, '/paper-translator/api/library/documents/doc-1/notes/note-1/file-memory?name=note.md');
  assert.equal(observed[1].path, '/paper-translator/api/library/documents/doc-1/notes/note-1/file-memory?name=evil%20name_.txt',
    'upload names are sanitized and URL-encoded');
  for (const call of observed) {
    assert.equal(call.options.method, 'POST');
    assert.equal(call.options.body, call === observed[0] ? file : second, 'the raw File is the request body');
  }
  assert.equal(observed[0].options.headers['Content-Type'], 'text/markdown');
  assert.equal(observed[1].options.headers['Content-Type'], 'text/plain');
  assert.deepEqual(chipsOf(harness).map((chip) => chip.dataset.memoryId), ['m1', 'm2']);
  assert.equal(els.notesMemoryCount.textContent, '2 / 100');
  assert.equal(els.notesMemoryStatus.textContent, DICT['zh-CN'].notesMemoryUploaded);
  assert.equal(els.notesMemoryStatus.dataset.kind, 'ok');
  assert.ok(harness.graphCalls.length >= 1, 'a successful upload refreshes the graph');
  assert.equal(harness.state.notes.fileMemoryBusy, false, 'busy clears after the batch');
  assert.equal(els.notesMemoryUpload.disabled, false);
}

{
  // A full response `memory` list is accepted as-is (contract allows entry OR
  // list); a response without either falls back to a reconciling GET.
  const harness = createHarness();
  harness.setApiHandler(async () => ({ ok: true, memory: [{ id: 'm4', name: 'list.txt', bytes: 2 }] }));
  await harness.api.uploadFileMemoryFiles([{ name: 'x.txt', size: 1, type: 'text/plain' }]);
  assert.ok(chipNamed(harness, 'list.txt'));

  const reload = createHarness();
  let calls = 0;
  reload.setApiHandler(async (path) => {
    calls += 1;
    if (calls === 1) return { ok: true };
    return { ok: true, memory: [{ id: 'm5', name: 'reconciled.txt', bytes: 3 }] };
  });
  await reload.api.uploadFileMemoryFiles([{ name: 'y.txt', size: 1, type: 'text/plain' }]);
  assert.equal(calls, 2, 'an entry-less POST response triggers one reconciling GET');
  assert.ok(chipNamed(reload, 'reconciled.txt'));
}

{
  // The Host POST response carries both `entry` and the authoritative visible
  // `memory` list (which may include inherited entries); the list wins so the
  // UI cannot drift from the Host after an overwrite or inheritance change.
  const harness = createHarness();
  harness.state.notes.fileMemory = harness.api.normalizeFileMemoryList([{ id: 'stale', name: 'stale.txt', bytes: 1 }]);
  harness.setApiHandler(async () => ({
    ok: true,
    entry: { id: 'm1', name: 'a.txt', bytes: 1 },
    memory: [{ id: 'm1', name: 'a.txt', bytes: 1 }, { id: 'inherited', name: 'parent.md', bytes: 9 }],
  }));
  await harness.api.uploadFileMemoryFiles([{ name: 'a.txt', size: 1, type: 'text/plain' }]);
  assert.deepEqual(chipsOf(harness).map((chip) => chip.dataset.memoryId), ['m1', 'inherited']);
}

{
  // The 100-entry cap is enforced client side (the Host also enforces it).
  const harness = createHarness();
  harness.state.notes.fileMemory = harness.api.normalizeFileMemoryList(
    Array.from({ length: 100 }, (_, index) => ({ id: `m${index}`, name: `f${index}.txt`, bytes: 1 })),
  );
  const result = await harness.api.uploadFileMemoryFiles([{ name: 'over.txt', size: 1 }]);
  assert.equal(result.ok, false);
  assert.equal(result.limit, true);
  assert.equal(harness.apiCalls.length, 0);
  assert.match(harness.els.notesMemoryStatus.textContent, /最多 100 个文件/);
}

{
  // 404 during upload: degrade to the unavailable hint, no graph refresh, no
  // exception, and the normal send path is still untouched.
  const harness = createHarness();
  harness.setApiHandler(async () => { throw httpError(404); });
  const result = await harness.api.uploadFileMemoryFiles([{ name: 'a.txt', size: 1, type: 'text/plain' }]);
  assert.equal(result.ok, false);
  assert.equal(result.unsupported, true);
  assert.equal(harness.state.notes.fileMemoryApiMissing, true);
  assert.equal(harness.els.notesMemoryStatus.textContent, DICT['zh-CN'].notesMemoryUnavailable);
  assert.equal(harness.graphCalls.length, 0);
  assert.equal(harness.state.notes.streaming, false);
  assert.equal(harness.apiCalls.filter((call) => call.path.includes('/messages')).length, 0,
    'a memory failure must never touch the message route');
  assert.equal(harness.state.notes.attachments.length, 0, 'turn attachments stay independent');
}

{
  // Real upload error (413/500): keep the retry surface, clear busy, no throw.
  const harness = createHarness();
  harness.setApiHandler(async () => { throw httpError(413, 'too large'); });
  const result = await harness.api.uploadFileMemoryFiles([{ name: 'big.bin', size: 999999 }]);
  assert.equal(result.ok, false);
  assert.equal(result.failed, 1);
  assert.equal(harness.state.notes.fileMemoryBusy, false);
  assert.match(harness.els.notesMemoryStatus.textContent, /big\.bin/);
  assert.equal(harness.els.notesMemoryStatus.dataset.kind, 'error');
  assert.equal(harness.graphCalls.length, 0);
}

{
  // 409 = the root's 100-entry cap: warn, no retry loop, no throw.
  const harness = createHarness();
  harness.setApiHandler(async () => { throw httpError(409, 'file-memory/limit'); });
  const result = await harness.api.uploadFileMemoryFiles([{ name: 'over.txt', size: 2 }]);
  assert.equal(result.ok, false);
  assert.equal(result.limit, true);
  assert.equal(harness.els.notesMemoryStatus.dataset.kind, 'warn');
  assert.match(harness.els.notesMemoryStatus.textContent, /最多 100 个文件/);
  assert.equal(harness.state.notes.fileMemoryBusy, false);
  assert.equal(harness.graphCalls.length, 0);
}

{
  // An empty File is reported locally (the Host would 400 it) and does not
  // prevent the rest of the batch from uploading.
  const harness = createHarness();
  harness.setApiHandler(async (path) => ({
    ok: true,
    entry: { id: 'm1', name: 'ok.txt', bytes: 2, mime: 'text/plain' },
  }));
  const result = await harness.api.uploadFileMemoryFiles([
    { name: 'empty.txt', size: 0, type: 'text/plain' },
    { name: 'ok.txt', size: 2, type: 'text/plain' },
  ]);
  assert.equal(result.uploaded, 1);
  assert.equal(result.failed, 1);
  assert.equal(harness.apiCalls.length, 1, 'the empty file must not be POSTed');
  assert.equal(harness.apiCalls[0].path.endsWith('?name=ok.txt'), true);
  assert.ok(chipNamed(harness, 'ok.txt'));
}

{
  // Graph refresh failure never fails the upload; it degrades to a warning.
  const harness = createHarness({ graphThrows: true });
  harness.setApiHandler(async () => ({
    ok: true, entry: { id: 'm1', name: 'a.txt', bytes: 1, mime: 'text/plain' },
  }));
  const result = await harness.api.uploadFileMemoryFiles([{ name: 'a.txt', size: 1, type: 'text/plain' }]);
  assert.equal(result.ok, true);
  assert.equal(harness.state.notes.fileMemoryBusy, false);
  assert.equal(harness.els.notesMemoryStatus.dataset.kind, 'warn');
  assert.match(harness.els.notesMemoryStatus.textContent, /图谱刷新失败/);
  assert.equal(chipsOf(harness).length, 1);
}

/* ================================================ delete (DELETE ?memoryId=) */

{
  const harness = createHarness();
  const { api, els } = harness;
  harness.state.notes.fileMemory = api.normalizeFileMemoryList([
    { id: 'm1', name: 'a.txt', bytes: 1 },
    { id: 'm2', name: 'b.txt', bytes: 2 },
  ]);
  api.renderNotesFileMemory();
  harness.setApiHandler(async (path, options) => {
    assert.equal(path, '/paper-translator/api/library/documents/doc-1/notes/note-1/file-memory?memoryId=m2');
    assert.equal(options.method, 'DELETE');
    return { ok: true };
  });
  const result = await api.deleteFileMemoryEntry({ id: 'm2', name: 'b.txt' });
  assert.equal(result.ok, true);
  assert.deepEqual(chipsOf(harness).map((chip) => chip.dataset.memoryId), ['m1']);
  assert.equal(els.notesMemoryCount.textContent, '1 / 100');
  assert.equal(els.notesMemoryStatus.textContent, DICT['zh-CN'].notesMemoryDeleted);
  assert.ok(harness.graphCalls.length >= 1, 'a successful delete refreshes the graph');
  assert.equal(harness.toasts.length, 1);
  assert.equal(harness.state.notes.fileMemoryBusy, false);
}

{
  // The DELETE response also carries the authoritative visible list; inherited
  // entries the local filter does not know about stay visible.
  const harness = createHarness();
  harness.state.notes.fileMemory = harness.api.normalizeFileMemoryList([
    { id: 'm1', name: 'a.txt', bytes: 1 },
    { id: 'm2', name: 'b.txt', bytes: 2 },
  ]);
  harness.api.renderNotesFileMemory();
  harness.setApiHandler(async () => ({
    ok: true,
    removed: 'm2',
    memory: [{ id: 'm1', name: 'a.txt', bytes: 1 }, { id: 'inherited', name: 'parent.md', bytes: 5 }],
  }));
  const result = await harness.api.deleteFileMemoryEntry({ id: 'm2', name: 'b.txt' });
  assert.equal(result.ok, true);
  assert.deepEqual(chipsOf(harness).map((chip) => chip.dataset.memoryId), ['m1', 'inherited']);
}

{
  // Chip remove button drives the same DELETE (event wiring, not just API).
  const harness = createHarness();
  harness.state.notes.fileMemory = harness.api.normalizeFileMemoryList([{ id: 'm1', name: 'a.txt', bytes: 1 }]);
  harness.api.renderNotesFileMemory();
  harness.setApiHandler(async () => ({ ok: true }));
  buttonIn(chipNamed(harness, 'a.txt'), 'notes-memory-remove').click();
  await tick();
  assert.equal(harness.apiCalls.length, 1);
  assert.equal(harness.apiCalls[0].options.method, 'DELETE');
  assert.ok(harness.apiCalls[0].path.endsWith('?memoryId=m1'));
  assert.equal(chipsOf(harness).length, 0);
}

{
  // 404 on delete keeps the entry (Host data is unchanged) and degrades.
  const harness = createHarness();
  harness.state.notes.fileMemory = harness.api.normalizeFileMemoryList([{ id: 'm1', name: 'a.txt', bytes: 1 }]);
  harness.api.renderNotesFileMemory();
  harness.setApiHandler(async () => { throw httpError(405); });
  const result = await harness.api.deleteFileMemoryEntry({ id: 'm1', name: 'a.txt' });
  assert.equal(result.ok, false);
  assert.equal(result.unsupported, true);
  assert.equal(harness.state.notes.fileMemoryApiMissing, true);
  assert.equal(chipsOf(harness).length, 1, 'the entry stays visible when the Host cannot delete it');
  assert.equal(harness.els.notesMemoryStatus.textContent, DICT['zh-CN'].notesMemoryUnavailable);
}

{
  // 500 on delete: error status, entry kept, busy cleared.
  const harness = createHarness();
  harness.state.notes.fileMemory = harness.api.normalizeFileMemoryList([{ id: 'm1', name: 'a.txt', bytes: 1 }]);
  harness.api.renderNotesFileMemory();
  harness.setApiHandler(async () => { throw httpError(500, 'nope'); });
  const result = await harness.api.deleteFileMemoryEntry({ id: 'm1', name: 'a.txt' });
  assert.equal(result.ok, false);
  assert.equal(chipsOf(harness).length, 1);
  assert.equal(harness.els.notesMemoryStatus.dataset.kind, 'error');
  assert.match(harness.els.notesMemoryStatus.textContent, /a\.txt/);
  assert.equal(harness.state.notes.fileMemoryBusy, false);
}

/* =================================================== wiring + note switch */

{
  const harness = createHarness();
  harness.api.wireNoteMemoryUi();
  assert.equal(harness.els.notesMemoryTitle.textContent, DICT['zh-CN'].notesMemoryTitle);
  assert.equal(harness.els.notesMemoryUpload.textContent, DICT['zh-CN'].notesMemoryUpload);
  assert.equal(harness.els.notesMemoryUpload.title, DICT['zh-CN'].notesMemoryUploadTitle);
  assert.equal(harness.els.notesMemoryRefresh.title, DICT['zh-CN'].notesMemoryRefreshTitle);
  // Upload button opens the hidden multi-select input.
  harness.els.notesMemoryUpload.click();
  assert.equal(harness.els.notesMemoryInput.clicks, 1);
  // Change event snapshots + clears the FileList, then starts the upload.
  const file = { name: 'drop.txt', size: 3, type: 'text/plain' };
  harness.els.notesMemoryInput.files = [file];
  harness.setApiHandler(async () => ({ ok: true, entry: { id: 'm1', name: 'drop.txt', bytes: 3 } }));
  harness.els.notesMemoryInput.dispatch('change', { target: harness.els.notesMemoryInput });
  await tick();
  assert.equal(harness.els.notesMemoryInput.value, '');
  assert.equal(harness.apiCalls.length, 1);
  assert.equal(harness.apiCalls[0].options.method, 'POST');
  assert.equal(harness.els.notesMemoryInput.files.length, 0);
  // Refresh button re-reads the list through the GET route.
  harness.apiCalls.length = 0;
  harness.els.notesMemoryRefresh.click();
  await tick();
  assert.equal(harness.apiCalls.length, 1);
  assert.equal(harness.apiCalls[0].path, '/paper-translator/api/library/documents/doc-1/notes/note-1/file-memory');
}

{
  // English UI: the static labels come from the EN dictionary (no zh leftover).
  const harness = createHarness({ language: 'en' });
  harness.api.wireNoteMemoryUi();
  assert.equal(harness.els.notesMemoryTitle.textContent, 'File memory');
  assert.equal(harness.els.notesMemoryUpload.textContent, 'Upload');
  harness.api.renderNotesFileMemory();
  assert.equal(harness.els.notesMemoryEmpty.textContent, DICT.en.notesMemoryEmpty);
  assert.ok(!harness.els.notesMemoryEmpty.textContent.includes('随笔'),
    'the EN empty state must not contain Chinese copy');
}

{
  // Note switch: reset clears state/rendering, and a stale in-flight GET for
  // the previous note can never overwrite the new note's list.
  const harness = createHarness();
  harness.state.notes.fileMemory = harness.api.normalizeFileMemoryList([{ id: 'old', name: 'old.txt', bytes: 1 }]);
  harness.api.renderNotesFileMemory();
  harness.state.notes.activeId = '';
  harness.api.resetNotesFileMemory();
  assert.deepEqual(plain(harness.state.notes.fileMemory), []);
  assert.equal(harness.state.notes.fileMemoryLoaded, false);
  assert.equal(harness.state.notes.fileMemoryApiMissing, false);
  assert.equal(harness.state.notes.fileMemoryStatusText, '');
  assert.equal(harness.els.notesMemory.hidden, true);
  assert.equal(harness.els.notesMemoryCount.textContent, '');
  assert.equal(harness.els.notesMemoryList.textContent, '');

  harness.state.notes.activeId = 'note-1';
  harness.api.renderNotesFileMemory();
  let release = null;
  harness.setApiHandler(() => new Promise((resolve) => { release = resolve; }));
  const pending = harness.api.loadNotesFileMemory('note-1');
  harness.state.notes.activeId = 'note-2';
  harness.api.applyNotesFileMemoryFromNote({ fileMemory: [{ id: 'm2', name: 'new.txt', bytes: 2 }] }, { id: 'note-2' });
  release({ ok: true, memory: [{ id: 'm1', name: 'late.txt', bytes: 1 }] });
  await pending;
  assert.deepEqual(chipsOf(harness).map((chip) => chip.dataset.memoryId), ['m2'],
    'a late GET for the previous note must be ignored');
  assert.equal(harness.els.notesMemoryCount.textContent, '1 / 100');
}

console.log('PASS test_workbench_memory: section/ids, upload/delete URLs+payloads, list rendering, 404/405 degradation, graph refresh, note switching and send isolation');
