/**
 * Unit test for the PT-15 notes UI helpers and asset wiring.
 *
 *   node tools/test_notes_ui.mjs
 *
 * The pure helpers live in assets/notes-refs.js (window.PTNotesRefs) and are
 * loaded here through a minimal vm context — no browser and no Host needed. The
 * final section asserts the static wiring that the DOM-level verifier relies on
 * (version string, element ids, script order, absence of innerHTML rendering).
 */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const repoRoot = new URL('../', import.meta.url);
// Normalise CRLF so the static-wiring assertions behave identically in a Linux
// checkout and in a Windows clone (where git checks the tree out with CRLF).
const read = (relative) => readFile(new URL(relative, repoRoot), 'utf8').then((text) => text.replace(/\r\n/g, '\n'));

/* ------------------------------------------------------------------ module */

const notesRefsSource = await read('assets/notes-refs.js');
const sandbox = { window: {} };
vm.createContext(sandbox);
vm.runInContext(notesRefsSource, sandbox, { filename: 'assets/notes-refs.js' });
const refs = sandbox.window.PTNotesRefs;
assert.ok(refs, 'notes-refs.js must expose window.PTNotesRefs');
assert.equal(refs.version, '1.0.0-pt15');

const tokenRaw = (token) => {
  if (!token) return '';
  if (token.type === 'text') return token.text;
  return token.raw ?? token.url ?? '';
};
const joinTokens = (tokens) => tokens.map(tokenRaw).join('');
// vm objects live in another realm; compare their plain JSON shape.
const plain = (value) => JSON.parse(JSON.stringify(value));

/* --------------------------------------------------------- parseReferences */

{
  const text = '见 [[block:b0002]] 与 [ev:ev_abc123] 两个标记。';
  const tokens = refs.parseReferences(text);
  assert.equal(joinTokens(tokens), text, 'tokens must reproduce the input');
  const refTokens = tokens.filter((token) => token.type === 'ref');
  assert.equal(refTokens.length, 2);
  assert.deepEqual([refTokens[0].ref, refTokens[0].value], ['block', 'b0002']);
  assert.deepEqual([refTokens[1].ref, refTokens[1].value], ['evidence', 'ev_abc123']);
}

{
  const tokens = refs.parseReferences('[[file:notes/note-r1/output/report.md]] [[note:note-c1]]');
  const values = tokens.filter((token) => token.type === 'ref').map((token) => [token.ref, token.value]);
  assert.deepEqual(plain(values), [
    ['file', 'notes/note-r1/output/report.md'],
    ['note', 'note-c1'],
  ]);
}

{
  const tokens = refs.parseReferences('详见 [官方文档](https://example.com/a?b=1) 末尾。');
  const link = tokens.find((token) => token.type === 'link');
  assert.equal(link.url, 'https://example.com/a?b=1');
  assert.equal(link.label, '官方文档');
  assert.equal(joinTokens(tokens), '详见 [官方文档](https://example.com/a?b=1) 末尾。');
}

{
  // Bare URL: sentence punctuation stays text, the URL itself is trimmed.
  const tokens = refs.parseReferences('见 https://example.com/x。另 https://a.io/p, 结束');
  const links = tokens.filter((token) => token.type === 'link').map((token) => token.url);
  assert.deepEqual(plain(links), ['https://example.com/x', 'https://a.io/p']);
  assert.equal(joinTokens(tokens), '见 https://example.com/x。另 https://a.io/p, 结束');
}

{
  // Legacy citation form persisted by older jobs.
  const tokens = refs.parseReferences('旧式 [ev_deadbeef] 引用');
  assert.equal(tokens[1].ref, 'evidence');
  assert.equal(tokens[1].value, 'ev_deadbeef');
}

{
  // Balanced parentheses belong to the URL; an unmatched one does not.
  const a = refs.parseReferences('https://en.wikipedia.org/wiki/A_(b) 结束');
  assert.equal(a[0].url, 'https://en.wikipedia.org/wiki/A_(b)');
  const b = refs.parseReferences('（https://example.com/x）');
  assert.equal(b.find((token) => token.type === 'link').url, 'https://example.com/x');
  assert.equal(joinTokens(b), '（https://example.com/x）');
}

{
  // Non-references stay literal text; empty reference values never become chips.
  for (const text of ['[not a link]', '[[block:]]', '[[file:]]', 'plain text only', '']) {
    const tokens = refs.parseReferences(text);
    assert.ok(tokens.every((token) => token.type === 'text'), `unexpected token for ${JSON.stringify(text)}`);
    assert.equal(joinTokens(tokens), text);
  }
  assert.equal(refs.parseReferences(null).length, 0);
}

/* ------------------------------------------------------- classifyFileType */

{
  const image = refs.classifyFileType('fig/FIGURE.PNG');
  assert.equal(image.kind, 'image');
  assert.equal(image.mime, 'image/png');
  assert.equal(image.previewable, true);

  assert.equal(refs.classifyFileType('papers/a.pdf').kind, 'pdf');
  assert.equal(refs.classifyFileType('报告.pdf').kind, 'pdf');
  assert.equal(refs.classifyFileType('page.html').kind, 'html');
  assert.equal(refs.classifyFileType('page.htm').kind, 'html');

  for (const name of ['a.md', 'b.markdown', 'c.json', 'd.csv', 'e.py', 'f.js', 'g.mjs', 'h.txt', 'i.tex', 'j.yml', 'k.log']) {
    assert.equal(refs.classifyFileType(name).kind, 'text', `${name} should be text`);
  }
  for (const name of ['a.docx', 'b.xlsx', 'c.pptx', 'd.zip', 'e.bin', 'no-extension']) {
    const kind = refs.classifyFileType(name);
    assert.equal(kind.kind, 'download', `${name} should be a download`);
    assert.equal(kind.previewable, false);
  }
  assert.equal(refs.classifyFileType('').kind, 'download');
}

/* ------------------------------------------------------ resolveDocFilePath */

{
  const absoluteWindows = 'C:\\ws\\lib\\docs\\doc-1\\notes\\note-r1\\output\\报告.md';
  const resolved = refs.resolveDocFilePath(absoluteWindows, { docId: 'doc-1', rootId: 'note-r1' });
  assert.equal(resolved.absolute, true);
  assert.equal(resolved.mode, 'preview');
  assert.equal(resolved.relative, 'notes/note-r1/output/报告.md');
  assert.equal(
    resolved.url,
    '/paper-translator/api/library/documents/doc-1/files/content?path='
      + 'notes%2Fnote-r1%2Foutput%2F%E6%8A%A5%E5%91%8A.md',
  );
}

{
  // Default docsRoot layout: <...>/docs/<docId>/... is doc-workspace relative.
  const resolved = refs.resolveDocFilePath('/home/u/.dsh-paper-translator/library/docs/doc-9/output/final.pdf', { docId: 'doc-9' });
  assert.equal(resolved.relative, 'output/final.pdf');
}

{
  // Explicit workspace prefix wins (clients that know an absolute workspace).
  const resolved = refs.resolveDocFilePath('/data/ws/docs/doc-2/notes/n1/a.txt', {
    docId: 'doc-2',
    workspace: '/data/ws/docs/doc-2',
  });
  assert.equal(resolved.relative, 'notes/n1/a.txt');
}

{
  // Relative note-relative paths are rebased on the active note root.
  const resolved = refs.resolveDocFilePath('output/report.md', { docId: 'doc-1', rootId: 'note-r1' });
  assert.equal(resolved.relative, 'notes/note-r1/output/report.md');
  // Already doc-workspace relative stays verbatim.
  assert.equal(
    refs.resolveDocFilePath('notes/note-x/out.csv', { docId: 'doc-1' }).relative,
    'notes/note-x/out.csv',
  );
}

{
  const escapes = refs.resolveDocFilePath('../outside/secret.txt', { docId: 'doc-1', rootId: 'note-r1' });
  assert.equal(escapes.relative, null);
  assert.equal(escapes.mode, 'copy');
  const unknown = refs.resolveDocFilePath('C:\\Program Files\\tool\\readme.txt', { docId: 'doc-1' });
  assert.equal(unknown.relative, null);
  assert.equal(unknown.mode, 'copy');
  assert.equal(unknown.url, '');
  assert.equal(refs.resolveDocFilePath('', { docId: 'doc-1' }), null);

  // A document id is required for a preview URL, never for path resolution.
  const noDoc = refs.resolveDocFilePath('notes/n1/a.md', {});
  assert.equal(noDoc.relative, 'notes/n1/a.md');
  assert.equal(noDoc.mode, 'copy');
  assert.equal(noDoc.url, '');

  const customBase = refs.resolveDocFilePath('notes/n1/a.md', { docId: 'd', apiBase: '/custom/api/' });
  assert.ok(customBase.url.startsWith('/custom/api/library/documents/d/files/content?path='));
}

/* ------------------------------------------- formatting / attachments utils */

{
  assert.equal(refs.formatBytes(0), '0 B');
  assert.equal(refs.formatBytes(512), '512 B');
  assert.equal(refs.formatBytes(1024), '1 KB');
  assert.equal(refs.formatBytes(1536), '1.5 KB');
  assert.equal(refs.formatBytes(5 * 1024 * 1024), '5 MB');
  assert.equal(refs.formatBytes(-1), '');
  assert.equal(refs.formatBytes('nope'), '');
}

{
  assert.equal(refs.sanitizeAttachmentName('../evil name.txt'), 'evil name.txt');
  assert.equal(refs.sanitizeAttachmentName('a/b\\c:c*.md'), 'c_c_.md');
  assert.equal(refs.sanitizeAttachmentName('   '), '');
  assert.equal(refs.sanitizeAttachmentName('.'), '');
  // Host strips leading dots/spaces; the client mirrors that so the chip name
  // round-trips through GET /attachments.
  assert.equal(refs.sanitizeAttachmentName('.hidden-file'), 'hidden-file');
  const long = 'x'.repeat(160) + '.md';
  const safe = refs.sanitizeAttachmentName(long);
  assert.ok(safe.length <= 120, `sanitized name too long: ${safe.length}`);
  assert.ok(safe.endsWith('.md'), 'extension should survive truncation');
}

{
  const normalized = refs.normalizeAttachments([
    { name: 'a.txt', bytes: 12, type: 'text/plain', url: '/x' },
    { name: 'a.txt', bytes: 99 },
    { name: '../b.md', bytes: '7' },
    null,
    { name: '' },
  ]);
  assert.equal(normalized.length, 2);
  assert.equal(normalized[0].name, 'a.txt');
  assert.equal(normalized[0].bytes, 12);
  assert.equal(normalized[1].name, 'b.md');
  assert.equal(normalized[1].bytes, 7);
  assert.equal(refs.normalizeAttachments(null).length, 0);

  const many = Array.from({ length: 30 }, (_, index) => ({ name: `f${index}.txt`, bytes: index }));
  assert.equal(refs.normalizeAttachments(many).length, refs.MAX_ATTACHMENTS);
  assert.equal(refs.MAX_ATTACHMENTS, 20);
}

/* ------------------------------------------------------------ asset wiring */

const html = await read('assets/workbench.html');
const workbenchJs = await read('assets/workbench.js');
const workbenchCss = await read('assets/workbench.css');
const notesCss = await read('assets/workbench-notes.css');
const docReaderJs = await read('assets/doc-reader.js');
const compareJs = await read('assets/compare.js');

{
  const versions = [...html.matchAll(/\?v=([A-Za-z0-9._-]+)/g)].map((match) => match[1]);
  assert.ok(versions.length >= 14, `expected every asset to be versioned, saw ${versions.length}`);
  assert.deepEqual([...new Set(versions)], ['20261128-pt15'], 'asset version must be unified');
  assert.ok(!html.includes('20261115-pt12'), 'the old asset version must be gone');
}

{
  const requiredIds = [
    'wb-notes-split',
    'wb-notes-graph-pane',
    'wb-notes-graph-resizer',
    'wb-notes-graph-toggle',
    'wb-notes-graph-new',
    'wb-notes-graph-edge',
    'wb-notes-graph-refresh',
    'wb-notes-graph-expand',
    'wb-notes-graph-popout',
    'wb-notes-graph-collapse',
    'wb-notes-graph',
    'wb-notes-attach',
    'wb-notes-attach-input',
    'wb-notes-attach-chips',
    'wb-notes-attach-status',
    'wb-notes-selection',
    'wb-note-preview',
    'wb-capture-banner',
    'wb-capture-cancel',
  ];
  for (const id of requiredIds) {
    assert.ok(html.includes(`id="${id}"`), `workbench.html is missing #${id}`);
  }
  assert.match(html, /id="wb-notes-attach-input"[^>]*multiple/, 'attachment input must allow multi-select');
  const scriptTag = (name) => html.indexOf(`<script src="./${name}`);
  assert.ok(scriptTag('doc-reader.js') >= 0 && scriptTag('doc-reader.js') < scriptTag('compare.js'), 'doc-reader.js must load before compare.js');
  assert.ok(scriptTag('notes-refs.js') > scriptTag('compare.js'), 'notes-refs.js loads after the reader adapter');
  assert.ok(scriptTag('notes-refs.js') < scriptTag('workbench.js'), 'notes-refs.js must load before workbench.js');
  assert.ok(scriptTag('graph-console.js') >= 0, 'the graph console module must be loaded');
  assert.ok(scriptTag('graph-console.js') < scriptTag('workbench.js'), 'graph-console.js must load before workbench.js');
}

{
  // R2-3: injection ends the front-end component — menu closes, chip clears and
  // stays closable; the failure path restores it for retry.
  assert.match(workbenchJs, /function clearNotesSelection\(\)/, 'a single clear-notes-selection helper is required');
  assert.ok((workbenchJs.match(/clearNotesSelection\(\)/g) || []).length >= 5, 'every injection path must clear the chip');
  assert.ok(workbenchJs.includes('persistedSelection'), 'the send path must remember the selection for retry');
  assert.ok(workbenchJs.includes("className = 'sel-close'"), 'the selection chip needs a close button');
  assert.ok(workbenchJs.includes('clearCompareMenu();\n        try {'), 'documented menu actions close the menu and run guarded');

  // §4.4 graph wiring
  for (const marker of [
    'PTGraphConsole',
    'pt.notesGraphWidth',
    'captureSelection',
    'pt-graph-changed',
    'openCreateNode',
    'openCreateEdge',
    'graph-window.html',
    "storageKey: 'pt.notesGraphConsole'",
    // §4.7 post-turn naming frame (after turn-end, before done)
    "case 'naming'",
    'applyNamingEvent',
    'scheduleNamingRefresh',
  ]) {
    assert.ok(workbenchJs.includes(marker), `workbench.js is missing graph-console wiring: ${marker}`);
  }

  // §4.6 attachments / preview / references
  for (const marker of [
    "'/attachments'",
    "'?name='",
    'ensureNoteAttachmentsForSend',
    'uploadPendingNoteAttachments',
    'renderNoteAttachments',
    'openDocFilePreview',
    'appendRichNoteText',
  ]) {
    assert.ok(workbenchJs.includes(marker), `workbench.js is missing attachments/preview wiring: ${marker}`);
  }
  assert.ok(!/\.innerHTML\s*=/.test(workbenchJs), 'model text must be rendered through DOM nodes, never innerHTML');
  assert.ok(workbenchJs.includes('PTCompare.focusBlock'), 'the [[block:]] jump must call PTCompare.focusBlock');

  // §4.6 reader/compare focusBlock API
  assert.match(docReaderJs, /DocReaderView\.prototype\.focusBlock = function/);
  assert.match(docReaderJs, /DocReaderView\.prototype\.clearBlockFocus = function/);
  assert.match(docReaderJs, /focusBlock: function \(blockId\)/);
  assert.match(compareJs, /focusBlock: function \(blockId\)/);
}

{
  // Layout CSS: split, resizer, drawer fallback, preview modal and chips.
  for (const marker of [
    '.notes-graph-panel',
    '.notes-graph-resizer',
    '[data-narrow="true"]',
    'data-collapsed',
    '.note-preview',
    '.wb-capture-banner',
    '.notes-selection .sel-close',
  ]) {
    assert.ok(workbenchCss.includes(marker), `workbench.css is missing ${marker}`);
  }
  for (const marker of ['.note-ref', '.note-attach-chip', '.notes-composer.drag-over', '.note-user-files']) {
    assert.ok(notesCss.includes(marker), `workbench-notes.css is missing ${marker}`);
  }
}

console.log('PASS test_notes_ui: reference parsing, file typing, path resolution and PT-15 asset wiring');
