/**
 * Module-level test for the per-document workspace store (B2).
 *
 *   node tools/test_workspace.mjs
 *
 * Uses a throwaway directory tree; never touches the real plugin state.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { createWorkspace, isBookkeepingPath } from '../lib/workspace.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'pt-workspace-'));
const workspaceRoot = path.join(root, 'workspace');
const stateRoot = path.join(workspaceRoot, '.dsh-paper-translator');
await fsp.mkdir(path.join(stateRoot, 'library', 'files'), { recursive: true });
const docId = 'doc-0123456789ab';
const uploadRel = '.dsh-paper-translator/library/files/source.pdf';
await fsp.writeFile(path.join(workspaceRoot, uploadRel), '%PDF-1.4 fake');

const documents = new Map([
  [docId, {
    id: docId,
    name: 'paper.pdf',
    path: uploadRel,
    origin: 'upload',
    format: 'pdf',
    bytes: 14,
    sha256: 'f'.repeat(64),
    workspace: `.dsh-paper-translator/library/docs/${docId}`,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  }],
]);
const workspace = createWorkspace({
  stateRoot,
  workspaceRoot,
  log: () => {},
  maxBytes: 1024 * 1024,
  resolveDocument: async (id) => (documents.has(id) ? { document: documents.get(id) } : null),
});

const results = [];
function check(name, fn) {
  return fn().then(() => results.push(['ok', name])).catch((error) => {
    results.push(['FAIL', name, error?.message ?? String(error)]);
  });
}

/** Assert the PT-11 approval guard error shape and that it changed nothing. */
async function expectApprovalRequired(promise, expected) {
  let error = null;
  try {
    await promise;
  } catch (caught) {
    error = caught;
  }
  assert.ok(error, `expected approval-required for ${expected.path}`);
  assert.equal(error.status, 409, `status for ${expected.path}: got ${error.status}`);
  assert.equal(error.code, 'approval-required', `code for ${expected.path}`);
  assert.equal(error.message, 'bookkeeping path requires approval');
  assert.deepEqual(error.details, expected);
  return error;
}

await check('settings defaults to the state docs root', async () => {
  const settings = await workspace.settingsSnapshot();
  assert.equal(settings.docsRootRelative, '.dsh-paper-translator/library/docs');
});

await check('ensureDocumentDirectory creates the reserved layout and copies the upload source', async () => {
  const { dir, meta } = await workspace.ensureDocumentDirectory(docId);
  for (const child of ['source', 'work', 'output', 'notes', 'graph', 'evidence']) {
    const stat = await fsp.stat(path.join(dir, child));
    assert.ok(stat.isDirectory(), `missing ${child}`);
  }
  assert.equal(meta.id, docId);
  const source = await fsp.readFile(path.join(dir, 'source', 'source.pdf'), 'utf8');
  assert.equal(source, '%PDF-1.4 fake');
  const metaFile = JSON.parse(await fsp.readFile(path.join(dir, 'doc.json'), 'utf8'));
  assert.equal(metaFile.format, 'pdf');
});

await check('file listing hides internal files and marks viewable/download-only formats', async () => {
  await workspace.writeFile(docId, 'work/note.md', Buffer.from('# note'));
  await workspace.writeFile(docId, 'work/image.png', Buffer.from('png'));
  await workspace.writeFile(docId, 'work/paper.pdf', Buffer.from('%PDF'));
  const work = await workspace.listFiles(docId, 'work');
  const byName = Object.fromEntries(work.entries.map((entry) => [entry.name, entry]));
  assert.equal(byName['note.md'].viewable, false);
  assert.equal(byName['image.png'].viewable, true);
  assert.equal(byName['paper.pdf'].viewable, true);
});

await check('path escapes and absolute paths are rejected', async () => {
  await assert.rejects(() => workspace.listFiles(docId, '../'), /escapes|POSIX/);
  await assert.rejects(() => workspace.statFile(docId, 'C:\\Windows\\win.ini'), /POSIX|escapes/);
});

await check('non-empty folder cannot be deleted without recursive', async () => {
  await workspace.makeDirectory(docId, 'work/tmpdir');
  await workspace.writeFile(docId, 'work/tmpdir/a.txt', Buffer.from('a'));
  await assert.rejects(() => workspace.deleteEntry(docId, 'work/tmpdir'), (error) => error.status === 409);
  const removed = await workspace.deleteEntry(docId, 'work/tmpdir', { recursive: true });
  assert.equal(removed.type, 'dir');
});

await check('aggregateJobOutputs copies only complete deliverables and is idempotent', async () => {
  const jobDir = path.join(root, 'job-1');
  await fsp.mkdir(jobDir, { recursive: true });
  await fsp.writeFile(path.join(jobDir, 'translated.pdf'), '%PDF complete');
  await fsp.writeFile(path.join(jobDir, 'translated.html'), '<html>done</html>');
  await fsp.writeFile(path.join(jobDir, 'extraction.json'), '{"blocks":[]}');
  const first = await workspace.aggregateJobOutputs(docId, jobDir, 'job-1');
  assert.ok(first.files.some((file) => file.name === 'translated.pdf' && !file.skipped));
  assert.ok(!first.files.some((file) => file.name === 'extraction.json'));
  const second = await workspace.aggregateJobOutputs(docId, jobDir, 'job-1');
  assert.ok(second.files.filter((file) => file.name === 'translated.pdf').every((file) => file.skipped));
  const outputs = await workspace.outputFiles(docId);
  assert.deepEqual(outputs.map((file) => file.name).sort(), ['translated.html', 'translated.pdf']);
});

await check('docsRoot change affects only new documents and rejects escapes', async () => {
  const updated = await workspace.setDocsRoot('custom-docs');
  assert.ok(updated.docsRootRelative.endsWith('custom-docs'));
  const newId = 'doc-bbbbbbbbbbbb';
  documents.set(newId, {
    id: newId,
    name: 'other.pdf',
    path: uploadRel,
    origin: 'workspace',
    format: 'pdf',
    bytes: 14,
    sha256: null,
    workspace: `custom-docs/${newId}`,
  });
  const { dir } = await workspace.ensureDocumentDirectory(newId);
  assert.ok(dir.includes(path.join('custom-docs', newId)));
  const link = JSON.parse(await fsp.readFile(path.join(dir, 'source', 'link.json'), 'utf8'));
  assert.equal(link.path, uploadRel);
  await assert.rejects(() => workspace.setDocsRoot('../outside'), (error) => error.status === 400);
  await assert.rejects(() => workspace.setDocsRoot('.dsh-paper-translator/library/files'), (error) => error.status === 400);
});

await check('docsRoot rejects parent overlaps, links that escape, and non-strings', async () => {
  await assert.rejects(() => workspace.setDocsRoot('.dsh-paper-translator'), (error) => error.status === 400);
  await assert.rejects(() => workspace.setDocsRoot('.dsh-paper-translator/library'), (error) => error.status === 400);
  await assert.rejects(() => workspace.setDocsRoot(123), (error) => error.status === 400);
  await assert.rejects(() => workspace.setDocsRoot(['x']), (error) => error.status === 400);
  if (process.platform === 'win32') {
    const outside = path.join(root, 'outside-docs');
    const link = path.join(workspaceRoot, 'docs-junction');
    await fsp.mkdir(outside, { recursive: true });
    const made = spawnSync('cmd', ['/c', 'mklink', '/J', link, outside], { encoding: 'utf8' });
    if (made.status === 0) {
      await assert.rejects(() => workspace.setDocsRoot('docs-junction'), (error) => error.status === 400);
      spawnSync('cmd', ['/c', 'rmdir', link], { encoding: 'utf8' });
    }
  }
});

await check('intermediate junctions cannot escape the document workspace', async () => {
  if (process.platform !== 'win32') return;
  const docDir = path.join(workspaceRoot, documents.get(docId).workspace);
  const outside = path.join(root, 'outside-secret');
  await fsp.mkdir(outside, { recursive: true });
  await fsp.writeFile(path.join(outside, 'secret.txt'), 'outside secret');
  const link = path.join(docDir, 'work', 'jt');
  await fsp.mkdir(path.join(docDir, 'work'), { recursive: true });
  const made = spawnSync('cmd', ['/c', 'mklink', '/J', link, outside], { encoding: 'utf8' });
  if (made.status !== 0) {
    console.log('skip junction escape checks (mklink unavailable)');
    return;
  }
  try {
    await assert.rejects(() => workspace.listFiles(docId, 'work/jt'), (error) => error.status === 400);
    await assert.rejects(() => workspace.statFile(docId, 'work/jt/secret.txt'), (error) => error.status === 400);
    await assert.rejects(() => workspace.writeFile(docId, 'work/jt/x.txt', Buffer.from('x')), (error) => error.status === 400);
    await assert.rejects(() => workspace.deleteEntry(docId, 'work/jt/secret.txt'), (error) => error.status === 400);
    await assert.rejects(() => workspace.deleteEntry(docId, 'work/jt', { recursive: true }), (error) => error.status === 400);
    // The outside file must still exist and be untouched.
    const secret = await fsp.readFile(path.join(outside, 'secret.txt'), 'utf8');
    assert.equal(secret, 'outside secret');
  } finally {
    spawnSync('cmd', ['/c', 'rmdir', link], { encoding: 'utf8' });
  }
});

await check('reserved internal paths cannot be written or deleted', async () => {
  await assert.rejects(() => workspace.writeFile(docId, 'doc.json', Buffer.from('{}')), (error) => error.status === 400);
  await assert.rejects(() => workspace.writeFile(docId, 'output/preview/x.pdf', Buffer.from('%PDF')), (error) => error.status === 400);
  await assert.rejects(() => workspace.writeFile(docId, 'output/job-x.json', Buffer.from('{}')), (error) => error.status === 400);
  await assert.rejects(() => workspace.writeFile(docId, 'source/link.json', Buffer.from('{}')), (error) => error.status === 400);
  await assert.rejects(() => workspace.deleteEntry(docId, 'doc.json'), (error) => error.status === 400);
});

/* --------------------------- PT-11 bookkeeping trees / approval gateway */

await check('bookkeeping paths are notes/, graph/ and evidence/ (normalized, case-insensitive)', async () => {
  assert.equal(typeof isBookkeepingPath, 'function');
  assert.equal(workspace.isBookkeepingPath, isBookkeepingPath);
  const bookkeeping = [
    'notes', 'notes/', 'notes/root.json', 'notes/a/b/c.json', 'graph', 'graph/graph.json',
    'evidence', 'evidence/tree.json', './notes/x.json', 'work/../notes/x.json', 'NOTES/x.json',
    'Graph/x.json', 'EVIDENCE',
  ];
  for (const relative of bookkeeping) {
    assert.equal(isBookkeepingPath(relative), true, `expected bookkeeping: ${relative}`);
  }
  const plain = [
    '', 'work', 'work/notes.txt', 'output/x.pdf', 'source/source.pdf', 'notes2/x.json',
    'graph.json', 'evidence2/x.json', 'doc.json', '../notes/x.json', null, undefined, 42,
  ];
  for (const relative of plain) {
    assert.equal(isBookkeepingPath(relative), false, `expected not bookkeeping: ${String(relative)}`);
  }
});

await check('unapproved bookkeeping mutations are 409 approval-required with no side effects', async () => {
  const docDir = path.join(workspaceRoot, documents.get(docId).workspace);
  const metaBefore = await fsp.readFile(path.join(docDir, 'doc.json'), 'utf8');
  await expectApprovalRequired(workspace.writeFile(docId, 'notes/root.json', Buffer.from('{}')), {
    path: 'notes/root.json', op: 'write', recursive: false,
  });
  await expectApprovalRequired(workspace.writeFile(docId, 'graph/nodes/a.json', Buffer.from('{}')), {
    path: 'graph/nodes/a.json', op: 'write', recursive: false,
  });
  await expectApprovalRequired(workspace.writeFile(docId, 'evidence/tree.json', Buffer.from('{}')), {
    path: 'evidence/tree.json', op: 'write', recursive: false,
  });
  await expectApprovalRequired(workspace.makeDirectory(docId, 'notes/child'), {
    path: 'notes/child', op: 'mkdir', recursive: false,
  });
  await expectApprovalRequired(workspace.deleteEntry(docId, 'notes', { recursive: true }), {
    path: 'notes', op: 'delete', recursive: true,
  });
  // Nothing on disk changed; the refused calls returned before the document
  // layout / doc.json was touched.
  const metaAfter = await fsp.readFile(path.join(docDir, 'doc.json'), 'utf8');
  assert.equal(metaAfter, metaBefore, 'a refused bookkeeping mutation must not rewrite doc.json');
  for (const target of ['notes/root.json', 'graph/nodes', 'evidence/tree.json', 'notes/child']) {
    await assert.rejects(() => fsp.stat(path.join(docDir, target)), /ENOENT/);
  }
  // Existing bookkeeping content is protected too.
  await workspace.writeFile(docId, 'notes/kept.json', Buffer.from('keep'), { approvedReserved: true });
  await expectApprovalRequired(workspace.writeFile(docId, 'notes/kept.json', Buffer.from('changed')), {
    path: 'notes/kept.json', op: 'write', recursive: false,
  });
  await expectApprovalRequired(workspace.deleteEntry(docId, 'notes/kept.json'), {
    path: 'notes/kept.json', op: 'delete', recursive: false,
  });
  assert.equal(await fsp.readFile(path.join(docDir, 'notes', 'kept.json'), 'utf8'), 'keep');
});

await check('approvedReserved unlocks bookkeeping mutations while reads stay approval-free', async () => {
  const docDir = path.join(workspaceRoot, documents.get(docId).workspace);
  const saved = await workspace.writeFile(docId, 'graph/graph.json', Buffer.from('{"nodes":[]}'), { approvedReserved: true });
  assert.equal(saved.path, 'graph/graph.json');
  const folder = await workspace.makeDirectory(docId, 'graph/snapshots', { approvedReserved: true });
  assert.equal(folder.type, 'dir');
  await workspace.writeFile(docId, 'graph/snapshots/s1.json', Buffer.from('{}'), { approvedReserved: true });
  const graphList = await workspace.listFiles(docId, 'graph');
  const byName = Object.fromEntries(graphList.entries.map((entry) => [entry.name, entry]));
  assert.equal(byName['graph.json'].bookkeeping, true);
  assert.equal(byName.snapshots.bookkeeping, true);
  // Reads and stats on bookkeeping files need no approval.
  const stat = await workspace.statFile(docId, 'notes/kept.json');
  assert.equal(stat.size, 4);
  const removed = await workspace.deleteEntry(docId, 'graph/snapshots', { recursive: true, approvedReserved: true });
  assert.equal(removed.type, 'dir');
  await assert.rejects(() => fsp.stat(path.join(docDir, 'graph', 'snapshots')), /ENOENT/);
  // Non-bookkeeping paths keep working without any approval.
  await workspace.writeFile(docId, 'work/plain.txt', Buffer.from('plain'));
  await workspace.makeDirectory(docId, 'work/plain-dir');
  await workspace.deleteEntry(docId, 'work/plain.txt');
  await workspace.deleteEntry(docId, 'work/plain-dir');
});

await check('hard-reserved plugin paths stay 400 even with approvedReserved', async () => {
  const rejected = [
    () => workspace.writeFile(docId, 'doc.json', Buffer.from('{}'), { approvedReserved: true }),
    () => workspace.writeFile(docId, 'source/link.json', Buffer.from('{}'), { approvedReserved: true }),
    () => workspace.writeFile(docId, 'output/preview/x.pdf', Buffer.from('%PDF'), { approvedReserved: true }),
    () => workspace.writeFile(docId, 'output/job-a.json', Buffer.from('{}'), { approvedReserved: true }),
    () => workspace.deleteEntry(docId, 'doc.json', { approvedReserved: true }),
    () => workspace.makeDirectory(docId, 'output/preview', { approvedReserved: true }),
  ];
  for (const attempt of rejected) await assert.rejects(attempt, (error) => error.status === 400);
});

await check('file listings keep bookkeeping trees visible and flag their entries', async () => {
  const listing = await workspace.listFiles(docId, '');
  const names = listing.entries.map((entry) => entry.name);
  for (const dir of ['notes', 'graph', 'evidence']) assert.ok(names.includes(dir), `missing ${dir}`);
  const byName = Object.fromEntries(listing.entries.map((entry) => [entry.name, entry]));
  assert.equal(byName.notes.bookkeeping, true);
  assert.equal(byName.graph.bookkeeping, true);
  assert.equal(byName.evidence.bookkeeping, true);
  assert.equal(byName.work.bookkeeping, false);
  assert.equal(byName.output.bookkeeping, false);
  assert.equal(byName.source.bookkeeping, false);
  assert.ok(!names.includes('doc.json'), 'doc.json must stay hidden');
  const notes = await workspace.listFiles(docId, 'notes');
  assert.equal(notes.entries.find((entry) => entry.name === 'kept.json').bookkeeping, true);
});

await check('a refused bookkeeping write does not create the document layout', async () => {
  const freshId = 'doc-dddddddddddd';
  documents.set(freshId, {
    id: freshId,
    name: 'fresh.pdf',
    path: uploadRel,
    origin: 'workspace',
    format: 'pdf',
    bytes: 14,
    sha256: null,
    workspace: `custom-docs/${freshId}`,
  });
  const freshDir = path.join(workspaceRoot, 'custom-docs', freshId);
  await assert.rejects(() => fsp.stat(freshDir), /ENOENT/);
  await expectApprovalRequired(workspace.writeFile(freshId, 'notes/root.json', Buffer.from('{}')), {
    path: 'notes/root.json', op: 'write', recursive: false,
  });
  await assert.rejects(() => fsp.stat(freshDir), /ENOENT/, 'the document layout must not be created by a refused mutation');
  await workspace.writeFile(freshId, 'notes/root.json', Buffer.from('{}'), { approvedReserved: true });
  await fsp.stat(path.join(freshDir, 'notes', 'root.json'));
});

await check('approvedReserved cannot bypass junction containment', async () => {
  if (process.platform !== 'win32') return;
  const docDir = path.join(workspaceRoot, documents.get(docId).workspace);
  const outside = path.join(root, 'outside-approved');
  await fsp.mkdir(outside, { recursive: true });
  await fsp.writeFile(path.join(outside, 'secret.txt'), 'outside secret');
  const link = path.join(docDir, 'notes', 'jt-approved');
  const made = spawnSync('cmd', ['/c', 'mklink', '/J', link, outside], { encoding: 'utf8' });
  if (made.status !== 0) {
    console.log('skip approved junction escape check (mklink unavailable)');
    return;
  }
  try {
    await assert.rejects(
      () => workspace.writeFile(docId, 'notes/jt-approved/x.txt', Buffer.from('x'), { approvedReserved: true }),
      (error) => error.status === 400,
    );
    await assert.rejects(
      () => workspace.deleteEntry(docId, 'notes/jt-approved/secret.txt', { approvedReserved: true }),
      (error) => error.status === 400,
    );
    await assert.rejects(
      () => workspace.deleteEntry(docId, 'notes/jt-approved', { recursive: true, approvedReserved: true }),
      (error) => error.status === 400,
    );
    assert.equal(await fsp.readFile(path.join(outside, 'secret.txt'), 'utf8'), 'outside secret');
  } finally {
    spawnSync('cmd', ['/c', 'rmdir', link], { encoding: 'utf8' });
  }
});

await check('deleteDocumentWorkspace refuses a tampered workspace pointing at a docs root', async () => {
  const tamperedId = 'doc-cccccccccccc';
  documents.set(tamperedId, {
    id: tamperedId,
    name: 'tampered.pdf',
    path: uploadRel,
    origin: 'workspace',
    format: 'pdf',
    bytes: 14,
    sha256: null,
    workspace: '.dsh-paper-translator/library/docs',
  });
  await assert.rejects(() => workspace.deleteDocumentWorkspace(tamperedId), (error) => error.status === 400 || error.status === 404);
  // The docs root itself must still exist.
  await fsp.stat(path.join(workspaceRoot, '.dsh-paper-translator', 'library', 'docs'));
});

await check('deleteDocumentWorkspace removes only the document folder', async () => {
  const dir = path.join(workspaceRoot, documents.get(docId).workspace);
  await workspace.deleteDocumentWorkspace(docId);
  await assert.rejects(() => fsp.stat(dir), /ENOENT/);
  await fsp.stat(path.join(workspaceRoot, uploadRel)); // the library copy is untouched
});

await check('missing docsRoot behind a junctioned workspace still initializes', async () => {
  // Regression (PT-06 startup hardening): a cleaned workspace can be missing the
  // docs directory. When the workspace itself is reached through a junction the
  // missing root must be anchored to the nearest existing ancestor's REAL path,
  // otherwise initialization throws and the whole plugin load fails.
  if (process.platform !== 'win32') return;
  const realRoot = path.join(root, 'real-junction-workspace');
  const junctionRoot = path.join(root, 'junctioned-workspace');
  await fsp.mkdir(realRoot, { recursive: true });
  const made = spawnSync('cmd', ['/c', 'mklink', '/J', junctionRoot, realRoot], { encoding: 'utf8' });
  if (made.status !== 0) {
    console.log('skip junctioned docsRoot check (mklink unavailable)');
    return;
  }
  try {
    const junctionState = path.join(junctionRoot, '.dsh-paper-translator');
    const docsLexical = path.join(junctionState, 'library', 'docs');
    const first = createWorkspace({
      stateRoot: junctionState,
      workspaceRoot: junctionRoot,
      log: () => {},
      maxBytes: 1024,
    });
    await first.settingsSnapshot();
    await fsp.stat(docsLexical);
    // Simulate the cleaned state: the configured docs root no longer exists.
    await fsp.rm(docsLexical, { recursive: true, force: true });
    const second = createWorkspace({
      stateRoot: junctionState,
      workspaceRoot: junctionRoot,
      log: () => {},
      maxBytes: 1024,
    });
    const settings = await second.settingsSnapshot();
    await fsp.stat(docsLexical);
    assert.ok(settings.docsRoot.startsWith(junctionState), `docsRoot=${settings.docsRoot}`);
  } finally {
    spawnSync('cmd', ['/c', 'rmdir', junctionRoot], { encoding: 'utf8' });
  }
});


let failures = 0;
for (const [status, name, detail] of results) {
  if (status === 'ok') console.log('ok', name);
  else {
    failures += 1;
    console.error('FAIL', name, detail);
  }
}
if (failures > 0) process.exit(1);
console.log(`test_workspace: PASS (${results.length} checks)`);
process.exit(0);
