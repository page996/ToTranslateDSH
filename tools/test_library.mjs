#!/usr/bin/env node
/**
 * Offline unit test for the material-library backend (`lib/library.js`).
 *
 * Pure module test: no Host, no HTTP, no job queue, no LLM. A throwaway
 * workspace is created under `tools-test-workspace/` so the real
 * `.dsh-paper-translator` state directory is never touched.
 *
 *   node tools/test_library.mjs
 *
 * Exit code 0 = PASS, 1 = assertion failed.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const pluginDir = path.resolve(here, '..');
const toolsWorkspace = path.resolve(pluginDir, '..', 'tools-test-workspace');
await fsp.mkdir(toolsWorkspace, { recursive: true });
// Drop leftovers from an interrupted earlier run of this test only.
for (const entry of await fsp.readdir(toolsWorkspace)) {
  if (entry.startsWith('.tmp-library-test-')) {
    await fsp.rm(path.join(toolsWorkspace, entry), { recursive: true, force: true });
  }
}

const { createLibrary } = await import(pathToFileURL(path.join(pluginDir, 'lib', 'library.js')).href);

const root = path.join(toolsWorkspace, `.tmp-library-test-${process.pid}-${Date.now()}`);
const stateRoot = path.join(root, '.dsh-paper-translator');
const PDF_BYTES = Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n');

/** @type {Array<() => void>} */
const results = [];
function ok(name) {
  results.push(() => {});
  console.log(`ok ${results.length} - ${name}`);
}

async function expectError(promise, status, label) {
  try {
    await promise;
  } catch (error) {
    assert.equal(error.status, status, `${label}: expected status ${status}, got ${error.status} (${error.message})`);
    return error;
  }
  assert.fail(`${label}: expected an error with status ${status}`);
}

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function fakeJob(overrides = {}) {
  return {
    id: overrides.id ?? 'paper-fake',
    docId: overrides.docId ?? null,
    sourcePath: overrides.sourcePath ?? 'C:\\nowhere\\paper.pdf',
    status: overrides.status ?? 'completed',
    phase: overrides.phase ?? 'done',
    progress: overrides.progress ?? 100,
    message: overrides.message ?? '',
    targetLang: overrides.targetLang ?? 'zh-CN',
    alignmentReady: overrides.alignmentReady ?? true,
    createdAt: overrides.createdAt ?? '2026-10-01T00:00:00.000Z',
    updatedAt: overrides.updatedAt ?? overrides.createdAt ?? '2026-10-01T00:00:00.000Z',
    finishedAt: overrides.finishedAt ?? null,
    error: overrides.error ?? null,
  };
}

const library = createLibrary({
  stateRoot,
  workspaceRoot: root,
  log: (message) => console.log(`[library] ${message}`),
});

try {
  /* ---------------------------------------------------------- initialization */
  await library.initialize();
  {
    const snapshot = await library.snapshot();
    assert.deepEqual(snapshot, { version: 1, folders: [], documents: [] });
    ok('initialize creates an empty version-1 library');
    // snapshot is a deep copy: mutating it must not leak into the store.
    snapshot.folders.push({ id: 'fold-000000000000', name: 'boom' });
    assert.equal((await library.snapshot()).folders.length, 0);
    ok('snapshot returns a deep copy');
  }

  await fsp.mkdir(path.join(root, 'papers'), { recursive: true });
  const paperA = path.join(root, 'papers', 'a.pdf');
  const paperB = path.join(root, 'papers', 'b.pdf');
  await fsp.writeFile(paperA, Buffer.concat([PDF_BYTES, Buffer.from('A')]));
  await fsp.writeFile(paperB, PDF_BYTES);
  await fsp.writeFile(path.join(root, 'papers', 'notes.txt'), 'not a pdf');
  await fsp.mkdir(path.join(root, '.dsh-paper-translator', 'jobs', 'paper-x'), { recursive: true });
  await fsp.writeFile(path.join(root, '.dsh-paper-translator', 'jobs', 'paper-x', 'source.pdf'), PDF_BYTES);

  /* ---------------------------------------------------------------- folders */
  const rootFolder = await library.createFolder({ name: '论文' });
  assert.match(rootFolder.id, /^fold-[a-f0-9]{12}$/);
  assert.equal(rootFolder.parentId, null);
  const childFolder = await library.createFolder({ name: '强化学习', parentId: rootFolder.id });
  const siblingFolder = await library.createFolder({ name: '强化学习' });
  ok('createFolder creates nested folders and allows the same name in another parent');

  await expectError(library.createFolder({ name: '论文' }), 409, 'duplicate root folder');
  await expectError(library.createFolder({ name: '强化学习', parentId: rootFolder.id }), 409, 'duplicate nested folder');
  await library.createFolder({ name: 'CaseTest' });
  await expectError(library.createFolder({ name: 'casetest' }), 409, 'case-insensitive duplicate');
  await expectError(library.createFolder({ name: '   ' }), 400, 'empty folder name');
  await expectError(library.createFolder({ name: 'x'.repeat(81) }), 409, 'folder name over the 80-char limit');
  await expectError(library.createFolder({ name: 'bad/name' }), 400, 'folder name with a path separator');
  await expectError(library.createFolder({ name: 'child', parentId: 'fold-000000000000' }), 404, 'missing parent folder');
  await expectError(library.createFolder({ name: 'child', parentId: 'nope' }), 400, 'malformed parent folder id');
  ok('folder validation: duplicate/limit/invalid/missing parent');

  // Rename + move.
  const renamed = await library.updateFolder(childFolder.id, { name: 'RL' });
  assert.equal(renamed.name, 'RL');
  const moved = await library.updateFolder(childFolder.id, { parentId: siblingFolder.id });
  assert.equal(moved.parentId, siblingFolder.id);
  const cycleChild = await library.createFolder({ name: 'cycle-child', parentId: rootFolder.id });
  await expectError(library.updateFolder(rootFolder.id, { parentId: cycleChild.id }), 409, 'move a folder under itself');
  await expectError(library.updateFolder(rootFolder.id, { parentId: rootFolder.id }), 409, 'folder as its own parent');
  await expectError(library.updateFolder('fold-000000000000', { name: 'ghost' }), 404, 'update unknown folder');
  ok('updateFolder renames, moves, and rejects cycles');

  // Depth limit: build a chain to depth 8, then the 9th level must be rejected.
  let deep = rootFolder;
  for (let depth = 2; depth <= 8; depth += 1) {
    deep = await library.createFolder({ name: `depth-${depth}`, parentId: deep.id });
  }
  await expectError(library.createFolder({ name: 'depth-9', parentId: deep.id }), 409, 'folder depth over 8');
  await expectError(library.updateFolder(rootFolder.id, { parentId: deep.id }), 409, 'move root under the deepest chain');
  ok('folder depth is capped at 8 levels');

  // Delete: non-empty without recursive is refused; an empty leaf is removable.
  await expectError(library.deleteFolder(rootFolder.id), 409, 'non-empty folder without recursive');
  const emptyLeaf = await library.createFolder({ name: 'leaf' });
  const leafRemoval = await library.deleteFolder(emptyLeaf.id);
  assert.deepEqual(leafRemoval.removed, { folders: 1, documents: 0 });
  await expectError(library.deleteFolder(emptyLeaf.id), 404, 'delete unknown folder');
  ok('deleteFolder refuses non-empty folders and removes empty leaves');

  /* -------------------------------------------------------------- documents */
  const uploaded = await library.addDocumentFromBuffer({
    name: 'upload.pdf',
    bytes: PDF_BYTES,
    folderId: rootFolder.id,
  });
  assert.match(uploaded.id, /^doc-[a-f0-9]{12}$/);
  assert.equal(uploaded.origin, 'upload');
  assert.equal(uploaded.folderId, rootFolder.id);
  assert.equal(uploaded.bytes, PDF_BYTES.length);
  assert.equal(uploaded.sha256, sha256(PDF_BYTES));
  assert.match(uploaded.path, /^\.dsh-paper-translator\/library\/files\/doc-[a-f0-9]{12}-upload\.pdf$/);
  await fsp.access(path.join(root, uploaded.path));
  const storedBytes = await fsp.readFile(path.join(root, uploaded.path));
  assert.deepEqual(storedBytes, PDF_BYTES);
  ok('addDocumentFromBuffer stores a library-owned copy with size + sha256');

  await expectError(
    library.addDocumentFromBuffer({ name: 'upload.PDF', bytes: PDF_BYTES, folderId: rootFolder.id }),
    409,
    'duplicate upload name (case-insensitive)',
  );
  await expectError(library.addDocumentFromBuffer({ name: 'x.txt', bytes: PDF_BYTES }), 400, 'non-pdf upload');
  await expectError(library.addDocumentFromBuffer({ name: 'empty.pdf', bytes: Buffer.alloc(0) }), 400, 'empty upload');
  await expectError(library.addDocumentFromBuffer({ name: 'in-folder.pdf', bytes: PDF_BYTES, folderId: 'fold-000000000000' }), 404, 'upload into missing folder');
  await expectError(library.addDocumentFromBuffer({ name: 'x'.repeat(161) + '.pdf', bytes: PDF_BYTES }), 409, 'document name over 160 chars');
  ok('upload validation: duplicate/non-pdf/empty/missing folder/name limit');

  const importedA = await library.importWorkspaceDocument({ path: 'papers/a.pdf', folderId: rootFolder.id });
  assert.equal(importedA.origin, 'workspace');
  assert.equal(importedA.path, 'papers/a.pdf');
  assert.equal(importedA.name, 'a.pdf');
  assert.equal(importedA.sha256, sha256(await fsp.readFile(paperA)));
  await fsp.access(paperA); // import never moves/copies the workspace file
  ok('importWorkspaceDocument registers a workspace PDF without copying it');

  const duplicateImport = await expectError(
    library.importWorkspaceDocument({ path: paperA }),
    409,
    'duplicate import by absolute path',
  );
  assert.equal(duplicateImport.docId, importedA.id);
  ok('duplicate workspace import reports the existing docId (409)');

  await expectError(library.importWorkspaceDocument({ path: '../outside.pdf' }), 400, 'import outside the workspace');
  await expectError(library.importWorkspaceDocument({ path: '.dsh-paper-translator/jobs/paper-x/source.pdf' }), 400, 'import of a job artifact');
  await expectError(library.importWorkspaceDocument({ path: uploaded.path }), 400, 'import of a library copy');
  await expectError(library.importWorkspaceDocument({ path: 'papers/notes.txt' }), 400, 'import of a non-pdf');
  await expectError(library.importWorkspaceDocument({ path: 'papers/missing.pdf' }), 404, 'import of a missing file');
  ok('import rejects escapes, job artifacts, library copies, non-pdfs and missing files');

  // Rename/move documents.
  const renamedDoc = await library.updateDocument(uploaded.id, { name: 'renamed.pdf' });
  assert.equal(renamedDoc.name, 'renamed.pdf');
  const movedDoc = await library.updateDocument(uploaded.id, { folderId: childFolder.id });
  assert.equal(movedDoc.folderId, childFolder.id);
  await expectError(library.updateDocument('doc-000000000000', { name: 'ghost.pdf' }), 404, 'update unknown document');
  await expectError(library.updateDocument(uploaded.id, { folderId: 'fold-000000000000' }), 404, 'move to a missing folder');
  await expectError(library.updateDocument(uploaded.id, { folderId: 'bad' }), 400, 'move to a malformed folder id');
  ok('updateDocument renames and moves documents');

  const detail = await library.getDocument(uploaded.id);
  assert.equal(detail.document.id, uploaded.id);
  assert.equal(detail.absolutePath, path.join(root, movedDoc.path));
  assert.equal(await library.documentFile(uploaded.id), detail.absolutePath);
  assert.equal(await library.getDocument('doc-000000000000'), null);
  assert.equal(await library.documentFile('doc-000000000000'), null);
  assert.equal((await library.findDocumentByPath(paperA))?.id, importedA.id);
  assert.equal(await library.findDocumentByPath(path.join(root, 'nope.pdf')), null);
  ok('getDocument/documentFile/findDocumentByPath resolve only registered files');

  /* ---------------------------------------------------- document <-> job join */
  {
    const documents = (await library.snapshot()).documents;
    const absoluteA = (await library.getDocument(importedA.id)).absolutePath;
    const absoluteUpload = (await library.getDocument(uploaded.id)).absolutePath;

    const untranslated = library.enrich(documents, []);
    assert.equal(untranslated.length, documents.length);
    assert.ok(untranslated.every((item) => item.status === 'untranslated' && item.translation === null));
    assert.equal(documents[0].status, undefined, 'enrich must not mutate the input documents');
    ok('enrich reports untranslated documents without jobs');

    // Path-based historical job (no docId) is associated by absolute sourcePath.
    const oldFailed = fakeJob({
      id: 'paper-old-failed',
      sourcePath: absoluteA,
      status: 'failed',
      createdAt: '2026-09-01T00:00:00.000Z',
      error: 'boom',
    });
    const completedAt = fakeJob({
      id: 'paper-completed',
      // The library normalises path case only on Windows; on POSIX a lowercased
      // path would be a different file, so use the platform-correct variant.
      sourcePath: process.platform === 'win32' ? absoluteA.toLowerCase() : absoluteA,
      status: 'completed',
      createdAt: '2026-09-02T00:00:00.000Z',
      finishedAt: '2026-09-02T00:10:00.000Z',
    });
    let enriched = library.enrich(documents, [oldFailed, completedAt]);
    let docView = enriched.find((item) => item.id === importedA.id);
    assert.equal(docView.status, 'translated');
    assert.equal(docView.translation.jobId, 'paper-completed');
    assert.equal(docView.translation.translationReady, true);
    assert.equal(docView.translation.alignmentReady, true);
    assert.equal(docView.translation.finishedAt, '2026-09-02T00:10:00.000Z');
    assert.deepEqual(
      Object.keys(docView.translation).sort(),
      [
        'alignmentReady', 'createdAt', 'error', 'finishedAt', 'jobId', 'message', 'phase',
        'progress', 'status', 'targetLang', 'translationReady', 'updatedAt',
      ].sort(),
    );
    ok('enrich associates historical path-based jobs and prefers the newest completed job');

    // An active job (queued or running) outranks completed/failed.
    const running = fakeJob({
      id: 'paper-running',
      docId: importedA.id,
      status: 'running',
      phase: 'translate',
      progress: 42,
      createdAt: '2026-10-01T00:00:00.000Z',
      alignmentReady: false,
    });
    enriched = library.enrich(documents, [oldFailed, completedAt, running]);
    docView = enriched.find((item) => item.id === importedA.id);
    assert.equal(docView.status, 'running');
    assert.equal(docView.translation.jobId, 'paper-running');
    assert.equal(docView.translation.progress, 42);
    assert.equal(docView.translation.phase, 'translate');
    assert.equal(docView.translation.translationReady, false);

    const queued = fakeJob({
      id: 'paper-queued',
      docId: importedA.id,
      status: 'queued',
      createdAt: '2026-09-30T00:00:00.000Z',
    });
    enriched = library.enrich(documents, [queued, completedAt]);
    docView = enriched.find((item) => item.id === importedA.id);
    assert.equal(docView.status, 'running', 'queued jobs report the running status');
    // Newest active job wins: `running` (2026-10-01) is newer than `queued`.
    enriched = library.enrich(documents, [queued, running]);
    assert.equal(enriched.find((item) => item.id === importedA.id).translation.jobId, 'paper-running');
    ok('enrich gives queued/running jobs priority and picks the newest one');

    // Newest completed wins over an older completed job.
    const completedNewer = fakeJob({
      id: 'paper-completed-newer',
      docId: importedA.id,
      status: 'completed',
      createdAt: '2026-09-03T00:00:00.000Z',
    });
    enriched = library.enrich(documents, [completedAt, completedNewer]);
    assert.equal(enriched.find((item) => item.id === importedA.id).translation.jobId, 'paper-completed-newer');
    ok('enrich picks the newest completed job');

    // failed-only -> failed; cancelled is not a translation outcome.
    enriched = library.enrich(documents, [oldFailed]);
    docView = enriched.find((item) => item.id === importedA.id);
    assert.equal(docView.status, 'failed');
    assert.equal(docView.translation.error, 'boom');
    enriched = library.enrich(documents, [fakeJob({ id: 'paper-cancelled', sourcePath: absoluteA, status: 'cancelled' })]);
    assert.equal(enriched.find((item) => item.id === importedA.id).status, 'untranslated');
    ok('enrich reports failed jobs and treats cancelled as untranslated');

    // docId association for the uploaded document (no useful sourcePath match).
    const uploadedJob = fakeJob({ id: 'paper-uploaded', docId: uploaded.id, status: 'completed', sourcePath: 'C:\\nowhere\\x.pdf' });
    enriched = library.enrich(documents, [uploadedJob]);
    docView = enriched.find((item) => item.id === uploaded.id);
    assert.equal(docView.status, 'translated');
    assert.equal(docView.translation.jobId, 'paper-uploaded');
    const related = library.relatedJobs({ ...uploaded, path: movedDoc.path }, [uploadedJob]);
    assert.deepEqual(related.map((job) => job.id), ['paper-uploaded']);
    assert.equal(library.relatedJobs({ ...uploaded, path: movedDoc.path }, new Map([['x', uploadedJob]])).length, 1);
    ok('enrich/relatedJobs match by docId and accept a Map of jobs');
  }

  /* --------------------------------------------------------- resolveForJob */
  {
    const resolved = await library.resolveForJob({ docId: importedA.id });
    assert.equal(resolved.document.id, importedA.id);
    assert.equal(resolved.absolutePath, paperA);
    assert.ok(resolved.stat.isFile());
    assert.equal(await library.resolveForJob({}), null);
    assert.equal(await library.resolveForJob({ docId: '' }), null);
    const invalid = await expectError(library.resolveForJob({ docId: 'nope' }), 400, 'malformed docId');
    assert.equal(invalid.status, 400);
    await expectError(library.resolveForJob({ docId: 'doc-000000000000' }), 404, 'unknown docId');

    // A registered document whose workspace file vanished throws instead of
    // silently falling back to a path.
    const vanishing = await library.importWorkspaceDocument({ path: 'papers/b.pdf' });
    await fsp.rm(paperB);
    await expectError(library.resolveForJob({ docId: vanishing.id }), 404, 'registered document with missing file');
    assert.equal(await library.documentFile(vanishing.id), null);
    ok('resolveForJob resolves library documents and throws when the file is gone');
  }

  /* ---------------------------------------------------- removal semantics */
  {
    const uploadDetail = await library.getDocument(uploaded.id);
    const uploadCopy = uploadDetail.absolutePath;
    await fsp.access(uploadCopy);
    const removal = await library.removeDocument(uploaded.id);
    assert.equal(removal.id, uploaded.id);
    let copyExists = true;
    try { await fsp.access(uploadCopy); } catch { copyExists = false; }
    assert.equal(copyExists, false, 'removing an upload must delete the library copy');
    assert.equal(await library.getDocument(uploaded.id), null);

    await library.removeDocument(importedA.id);
    await fsp.access(paperA); // workspace original must survive removal
    assert.equal((await library.snapshot()).documents.some((doc) => doc.id === importedA.id), false);
    await expectError(library.removeDocument(importedA.id), 404, 'remove unknown document');
    ok('removeDocument deletes only library copies and never workspace originals');

    // Recursive folder delete removes nested folders + documents and their copies.
    const folder = await library.createFolder({ name: 'to-delete' });
    const nested = await library.createFolder({ name: 'nested', parentId: folder.id });
    const inside = await library.addDocumentFromBuffer({ name: 'inside.pdf', bytes: PDF_BYTES, folderId: nested.id });
    const insideCopy = (await library.getDocument(inside.id)).absolutePath;
    await fsp.access(insideCopy);
    await expectError(library.deleteFolder(folder.id), 409, 'recursive delete requires recursive=1');
    const recursiveRemoval = await library.deleteFolder(folder.id, { recursive: true });
    assert.deepEqual(recursiveRemoval.removed, { folders: 2, documents: 1 });
    let insideExists = true;
    try { await fsp.access(insideCopy); } catch { insideExists = false; }
    assert.equal(insideExists, false, 'recursive delete removes uploaded copies');
    const afterDelete = await library.snapshot();
    assert.equal(afterDelete.folders.some((item) => item.id === folder.id || item.id === nested.id), false);
    assert.equal(afterDelete.documents.some((item) => item.id === inside.id), false);
    ok('recursive folder delete removes descendants and library copies');
  }

  /* ------------------------------------------------------------ persistence */
  {
    // Optional maxBytes cap (the Host passes config.maxUploadBytes).
    const capped = createLibrary({
      stateRoot: path.join(root, 'capped-state', '.dsh-paper-translator'),
      workspaceRoot: root,
      maxBytes: 16,
    });
    await capped.initialize();
    await expectError(
      capped.addDocumentFromBuffer({ name: 'big.pdf', bytes: PDF_BYTES }),
      413,
      'upload over the configured maxBytes',
    );
    await expectError(capped.importWorkspaceDocument({ path: 'papers/a.pdf' }), 413, 'import over the configured maxBytes');
    ok('configured maxBytes caps both uploads and workspace imports');

    const before = await library.snapshot();
    await fsp.access(path.join(stateRoot, 'library', 'library.json'));
    const reloaded = createLibrary({ stateRoot, workspaceRoot: root });
    await reloaded.initialize();
    assert.deepEqual(await reloaded.snapshot(), before);
    assert.equal((await library.reload()).documents.length, before.documents.length);
    ok('library.json persists and a fresh instance reloads the same tree');

    // A corrupted manifest (or a path escaping the workspace) must not make the
    // file route resolve arbitrary files.
    const tampered = {
      version: 1,
      folders: [],
      documents: [{
        id: 'doc-aaaaaaaaaaaa',
        name: 'evil.pdf',
        folderId: null,
        path: '../outside.pdf',
        origin: 'workspace',
        bytes: 1,
        sha256: null,
        createdAt: '2026-10-01T00:00:00.000Z',
        updatedAt: '2026-10-01T00:00:00.000Z',
      }],
    };
    await fsp.writeFile(path.join(stateRoot, 'library', 'library.json'), JSON.stringify(tampered));
    const corrupted = createLibrary({ stateRoot, workspaceRoot: root });
    await corrupted.initialize();
    assert.equal(await corrupted.documentFile('doc-aaaaaaaaaaaa'), null);
    await expectError(corrupted.resolveForJob({ docId: 'doc-aaaaaaaaaaaa' }), 400, 'manifest path escaping the workspace');
    const sanitized = await corrupted.snapshot();
    assert.equal(sanitized.documents.length, 1);
    ok('a tampered manifest cannot expose files outside the workspace (and survives load)');
  }

  console.log(`\ntest_library: PASS (${results.length} checks)`);
} finally {
  await fsp.rm(root, { recursive: true, force: true }).catch(() => {});
}
process.exit(0);
