/**
 * PT-19 §5: unit tests for lib/file-memory.js (the persistent per-note-root file
 * memory store). Pure Node built-ins + a temp directory; no Host, no network.
 *
 *   node tools/test_file_memory.mjs
 *
 * Covers: legacy (no metadata) empty reads, add/list/read, text preview cap,
 * binary/PDF preview '', mime inference, sha256, same-name overwrite, per-root
 * 100-entry limit, note visibility, inherit (idempotent + name-conflict skip),
 * detach reference counting + payload cleanup, path-escape rejection (upload
 * names and corrupted metadata), corrupt metadata recovery, per-root isolation,
 * concurrent adds (same root serialised, distinct roots parallel) and atomic
 * metadata writes (no staging files, valid JSON).
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  createFileMemory,
  FILE_MEMORY_DIR,
  FILE_MEMORY_META_FILE,
  isTextualFile,
  MAX_FILE_MEMORY_ENTRIES,
  MAX_FILE_MEMORY_PREVIEW_CHARS,
  memoryMimeType,
  sanitizeMemoryName,
} from '../lib/file-memory.js';

const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'pt-file-memory-'));
const logs = [];
const fm = createFileMemory({ log: (line) => logs.push(String(line)) });

const NOTE_ROOT = 'root-aaaaaaaa-1111';
const NOTE_CHILD = 'note-bbbbbbbb-2222';
const NOTE_OTHER = 'note-cccccccc-3333';
const NOTE_LIMIT = 'root-dddddddd-4444';

async function exists(target) {
  try {
    await fsp.stat(target);
    return true;
  } catch {
    return false;
  }
}

function readMeta(rootDir) {
  return fsp.readFile(path.join(rootDir, FILE_MEMORY_META_FILE), 'utf8').then((text) => JSON.parse(text));
}

function sha256(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function sortedNames(entries) {
  return entries.map((entry) => entry.name).sort();
}

try {
  /* --------------------------------------------------- 1. legacy/empty roots */
  const emptyDir = path.join(tempRoot, 'empty-root');
  assert.deepEqual(await fm.list({ rootDir: emptyDir, noteId: NOTE_ROOT }), [], 'a root without metadata lists as empty');
  assert.equal(await exists(emptyDir), false, 'listing a legacy root must not create its directory');
  await assert.rejects(
    () => fm.read({ rootDir: emptyDir, noteId: NOTE_ROOT, memoryId: 'mem-00000000-0000' }),
    (error) => error.status === 400,
    'reading from an empty root is a 400',
  );
  const noInheritDir = path.join(tempRoot, 'empty-inherit');
  const noInherit = await fm.inherit({ rootDir: noInheritDir, parentNoteId: NOTE_ROOT, childNoteId: NOTE_CHILD });
  assert.deepEqual(noInherit, { added: 0, skipped: 0, count: 0 }, 'inheriting from an empty root is a no-op');
  assert.equal(await exists(path.join(noInheritDir, FILE_MEMORY_META_FILE)), false, 'a no-op inherit must not create metadata');
  console.log('legacy/empty roots read as empty without writing');

  /* ------------------------------------------------------ 2. add + metadata */
  const basicDir = path.join(tempRoot, 'basic');
  const textBody = Buffer.from('第一行 hello\nsecond line\n');
  const added = await fm.add({ rootDir: basicDir, noteId: NOTE_ROOT, name: 'notes.txt', data: textBody });
  assert.match(added.entry.id, /^mem-[a-z0-9-]{4,80}$/);
  assert.equal(added.overwritten, false);
  assert.equal(added.entry.name, 'notes.txt');
  assert.equal(added.entry.bytes, textBody.length);
  assert.equal(added.entry.mime, 'text/plain');
  assert.equal(added.entry.sha256, sha256(textBody));
  assert.equal(added.entry.preview, textBody.toString('utf8'));
  assert.equal(added.entry.createdAt, added.entry.updatedAt);
  assert.equal(added.absolutePath, path.join(basicDir, FILE_MEMORY_DIR, `${added.entry.id}-notes.txt`));
  assert.deepEqual(await fsp.readFile(added.absolutePath), textBody, 'the payload is stored byte-identical');
  const basicMeta = await readMeta(basicDir);
  assert.equal(basicMeta.version, 1);
  assert.equal(basicMeta.entries.length, 1);
  assert.equal(basicMeta.entries[0].storedName, `${added.entry.id}-notes.txt`);
  assert.deepEqual(basicMeta.entries[0].noteIds, [NOTE_ROOT]);
  assert.equal(basicMeta.entries[0].sha256, sha256(textBody));
  const basicList = await fm.list({ rootDir: basicDir, noteId: NOTE_ROOT });
  assert.equal(basicList.length, 1);
  assert.equal(basicList[0].id, added.entry.id);
  assert.equal(basicList[0].absolutePath, added.absolutePath);
  assert.equal(typeof basicList[0].preview, 'string');
  assert.equal(Object.hasOwn(basicList[0], 'storedName'), false, 'list exposes public fields only');
  console.log('add/list/metadata/sha256/storedName ok');

  /* ------------------------------------- 3. preview cap + binary + mime types */
  const longAdd = await fm.add({ rootDir: basicDir, noteId: NOTE_ROOT, name: 'long.log', data: Buffer.from('x'.repeat(7000)) });
  assert.equal(longAdd.entry.preview.length, MAX_FILE_MEMORY_PREVIEW_CHARS, 'text previews are capped at 5000 characters');
  assert.equal(longAdd.entry.mime, 'text/plain');
  const pdfBytes = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, 0x0a, 0x00, 0xff]);
  const pdfAdd = await fm.add({ rootDir: basicDir, noteId: NOTE_ROOT, name: 'paper.pdf', data: pdfBytes });
  assert.equal(pdfAdd.entry.mime, 'application/pdf');
  assert.equal(pdfAdd.entry.preview, '', 'PDFs are never parsed for a preview');
  const pngAdd = await fm.add({ rootDir: basicDir, noteId: NOTE_ROOT, name: 'figure.png', data: Buffer.from([0x89, 0x50, 0x4e, 0x47]) });
  assert.equal(pngAdd.entry.mime, 'image/png');
  assert.equal(pngAdd.entry.preview, '');
  const jsonAdd = await fm.add({ rootDir: basicDir, noteId: NOTE_ROOT, name: 'data.json', data: Buffer.from('{"a":1}') });
  assert.equal(jsonAdd.entry.mime, 'application/json');
  assert.equal(jsonAdd.entry.preview, '{"a":1}');
  const binAdd = await fm.add({ rootDir: basicDir, noteId: NOTE_ROOT, name: 'blob.bin', data: Buffer.from([0, 1, 2, 3]) });
  assert.equal(binAdd.entry.mime, 'application/octet-stream');
  assert.equal(binAdd.entry.preview, '');
  assert.equal(isTextualFile('a.md', 'application/octet-stream'), true, 'known text extensions stay readable');
  assert.equal(isTextualFile('a.pdf', 'application/pdf'), false);
  assert.equal(memoryMimeType('x.md'), 'text/markdown');
  console.log('preview cap / binary preview / mime inference ok');

  /* ------------------------------------------------ 4. same-name overwrite */
  const countBeforeOverwrite = (await fm.list({ rootDir: basicDir, noteId: NOTE_ROOT })).length;
  const rewrittenBody = Buffer.from('rewritten content');
  const rewritten = await fm.add({ rootDir: basicDir, noteId: NOTE_ROOT, name: 'notes.txt', data: rewrittenBody });
  assert.equal(rewritten.overwritten, true);
  assert.equal(rewritten.entry.id, added.entry.id, 'overwriting keeps the entry id');
  assert.equal(rewritten.entry.bytes, rewrittenBody.length);
  assert.equal(rewritten.entry.sha256, sha256(rewrittenBody));
  assert.equal(rewritten.entry.preview, 'rewritten content');
  assert.equal(rewritten.entry.createdAt, added.entry.createdAt, 'overwriting keeps createdAt');
  assert.notEqual(rewritten.entry.updatedAt, added.entry.updatedAt, 'overwriting advances updatedAt');
  const afterOverwrite = await fm.list({ rootDir: basicDir, noteId: NOTE_ROOT });
  assert.equal(afterOverwrite.length, countBeforeOverwrite, 'a same-name overwrite adds no entry');
  assert.deepEqual(await fsp.readFile(rewritten.absolutePath), rewrittenBody);
  assert.equal((await readMeta(basicDir)).entries.length, countBeforeOverwrite);
  console.log('same-name overwrite keeps one entry (id/sha/bytes/preview)');

  /* --------------------------------------------- 5. name sanitisation/limits */
  const escapedName = await fm.add({ rootDir: basicDir, noteId: NOTE_ROOT, name: '../../etc/passwd.txt', data: Buffer.from('x') });
  assert.equal(escapedName.entry.name.includes('/'), false);
  assert.equal(escapedName.entry.name.includes('\\'), false);
  assert.equal(escapedName.absolutePath.startsWith(`${path.join(basicDir, FILE_MEMORY_DIR)}${path.sep}`), true, 'the stored payload stays inside file-memory/');
  assert.equal(sanitizeMemoryName('...'), '');
  await assert.rejects(() => fm.add({ rootDir: basicDir, noteId: NOTE_ROOT, name: '   ', data: Buffer.from('x') }), (error) => error.status === 400);
  await assert.rejects(() => fm.add({ rootDir: basicDir, noteId: NOTE_ROOT, name: '\u0000\u0001', data: Buffer.from('x') }), (error) => error.status === 400);
  await assert.rejects(() => fm.add({ rootDir: basicDir, noteId: NOTE_ROOT, name: 'empty.txt', data: Buffer.alloc(0) }), (error) => error.status === 400);
  await assert.rejects(() => fm.add({ rootDir: basicDir, noteId: NOTE_ROOT, name: 'big.txt', data: Buffer.from('12345'), maxBytes: 4 }), (error) => error.status === 413);
  const exactLimit = await fm.add({ rootDir: basicDir, noteId: NOTE_ROOT, name: 'exact.txt', data: Buffer.from('1234'), maxBytes: 4 });
  assert.equal(exactLimit.entry.bytes, 4);
  await assert.rejects(() => fm.add({ rootDir: basicDir, noteId: NOTE_ROOT, name: 'string.txt', data: 'not a buffer' }), (error) => error.status === 400);
  await assert.rejects(() => fm.add({ rootDir: basicDir, noteId: '../bad', name: 'x.txt', data: Buffer.from('x') }), (error) => error.status === 400);
  await assert.rejects(() => fm.list({ rootDir: basicDir, noteId: '../bad' }), (error) => error.status === 400);
  await assert.rejects(() => fm.list({ noteId: NOTE_ROOT }), /rootDir/);
  console.log('name sanitisation / invalid name / empty / too large / invalid note id ok');

  /* ----------------------------------- 6. multi-note visibility + inheritance */
  const inheritDir = path.join(tempRoot, 'inherit');
  const parentAdd = await fm.add({ rootDir: inheritDir, noteId: NOTE_ROOT, name: 'shared.md', data: Buffer.from('# shared') });
  await fm.add({ rootDir: inheritDir, noteId: NOTE_ROOT, name: 'private.txt', data: Buffer.from('private') });
  assert.equal((await fm.list({ rootDir: inheritDir, noteId: NOTE_CHILD })).length, 0, 'a note does not see the root entries before inheritance');
  assert.equal((await fm.list({ rootDir: inheritDir, noteId: NOTE_OTHER })).length, 0);
  const inherited = await fm.inherit({ rootDir: inheritDir, parentNoteId: NOTE_ROOT, childNoteId: NOTE_CHILD });
  assert.deepEqual(inherited, { added: 2, skipped: 0, count: 2 });
  const childList = await fm.list({ rootDir: inheritDir, noteId: NOTE_CHILD });
  assert.deepEqual(sortedNames(childList), ['private.txt', 'shared.md']);
  assert.equal(childList.find((entry) => entry.name === 'shared.md').id, parentAdd.entry.id, 'inheritance shares the entry, not a copy');
  assert.equal(childList.find((entry) => entry.name === 'shared.md').absolutePath, parentAdd.absolutePath);
  const inheritMeta = await readMeta(inheritDir);
  assert.deepEqual(inheritMeta.entries.find((entry) => entry.name === 'shared.md').noteIds, [NOTE_ROOT, NOTE_CHILD]);
  const inheritAgain = await fm.inherit({ rootDir: inheritDir, parentNoteId: NOTE_ROOT, childNoteId: NOTE_CHILD });
  assert.deepEqual(inheritAgain, { added: 0, skipped: 0, count: 2 }, 'inheritance is idempotent');
  assert.deepEqual((await readMeta(inheritDir)).entries.find((entry) => entry.name === 'shared.md').noteIds, [NOTE_ROOT, NOTE_CHILD]);
  assert.equal((await fm.list({ rootDir: inheritDir, noteId: NOTE_ROOT })).length, 2);
  // The same name on a note with no shared entry is an independent entry.
  const otherAdd = await fm.add({ rootDir: inheritDir, noteId: NOTE_OTHER, name: 'shared.md', data: Buffer.from('other note') });
  assert.notEqual(otherAdd.entry.id, parentAdd.entry.id);
  assert.equal(otherAdd.overwritten, false);
  assert.equal((await fm.list({ rootDir: inheritDir, noteId: NOTE_OTHER })).length, 1);
  assert.equal((await fm.list({ rootDir: inheritDir, noteId: NOTE_ROOT })).find((entry) => entry.name === 'shared.md').bytes, Buffer.byteLength('# shared'));
  // A child that already owns the name keeps its own entry; other names inherit.
  const conflictChild = 'note-eeeeeeee-5555';
  const childOwn = await fm.add({ rootDir: inheritDir, noteId: conflictChild, name: 'shared.md', data: Buffer.from('child own') });
  const conflictInherit = await fm.inherit({ rootDir: inheritDir, parentNoteId: NOTE_ROOT, childNoteId: conflictChild });
  assert.equal(conflictInherit.added, 1, 'the non-conflicting parent entry is inherited');
  assert.equal(conflictInherit.skipped, 1, 'a name the child already owns is skipped');
  assert.equal(conflictInherit.count, 2);
  const conflictList = await fm.list({ rootDir: inheritDir, noteId: conflictChild });
  assert.equal(conflictList.find((entry) => entry.name === 'shared.md').id, childOwn.entry.id);
  const conflictMeta = await readMeta(inheritDir);
  assert.deepEqual(conflictMeta.entries.find((entry) => entry.id === parentAdd.entry.id).noteIds, [NOTE_ROOT, NOTE_CHILD], 'the skipped conflict must not attach the child to the parent entry');
  assert.deepEqual(conflictMeta.entries.find((entry) => entry.id === childOwn.entry.id).noteIds, [conflictChild]);
  console.log('multi-note visibility / inherit / idempotency / name-conflict skip ok');

  /* ------------------------------------------------- 7. read + visibility */
  const readChild = await fm.read({ rootDir: inheritDir, noteId: NOTE_CHILD, memoryId: parentAdd.entry.id });
  assert.equal(readChild.entry.name, 'shared.md');
  assert.equal(readChild.absolutePath, parentAdd.absolutePath);
  assert.equal(readChild.exists, true);
  assert.equal(Object.hasOwn(readChild.entry, 'storedName'), false);
  const readSupplied = await fm.read({
    rootDir: inheritDir,
    noteId: NOTE_ROOT,
    memoryId: parentAdd.entry.id,
    absolutePath: parentAdd.absolutePath,
  });
  assert.equal(readSupplied.absolutePath, parentAdd.absolutePath);
  await assert.rejects(
    () => fm.read({ rootDir: inheritDir, noteId: NOTE_OTHER, memoryId: parentAdd.entry.id }),
    (error) => error.status === 400,
    'a note that cannot see the entry gets a 400',
  );
  await assert.rejects(
    () => fm.read({ rootDir: inheritDir, noteId: NOTE_ROOT, memoryId: 'mem-ffffffff-9999' }),
    (error) => error.status === 400,
    'an unknown memory id is a 400',
  );
  await assert.rejects(
    () => fm.read({ rootDir: inheritDir, noteId: NOTE_ROOT, memoryId: '../escape' }),
    (error) => error.status === 400,
    'invalid memory ids are rejected',
  );
  await assert.rejects(
    () => fm.read({ rootDir: inheritDir, noteId: NOTE_ROOT, memoryId: parentAdd.entry.id, absolutePath: path.join(tempRoot, 'escape.txt') }),
    (error) => error.status === 400,
    'a supplied absolutePath outside file-memory/ is rejected',
  );
  await fsp.rm(parentAdd.absolutePath, { force: true });
  const readMissing = await fm.read({ rootDir: inheritDir, noteId: NOTE_ROOT, memoryId: parentAdd.entry.id });
  assert.equal(readMissing.exists, false, 'read reports a missing payload honestly');
  console.log('read / visibility / supplied path / escape rejection / missing payload ok');

  /* ------------------------------------- 8. detach reference counting/cleanup */
  const detachDir = path.join(tempRoot, 'detach');
  const guide = await fm.add({ rootDir: detachDir, noteId: NOTE_ROOT, name: 'guide.txt', data: Buffer.from('guide') });
  const guideFiles = await fsp.readdir(path.join(detachDir, FILE_MEMORY_DIR));
  assert.equal(guideFiles.length, 1);
  await fm.inherit({ rootDir: detachDir, parentNoteId: NOTE_ROOT, childNoteId: NOTE_CHILD });
  assert.equal((await fm.list({ rootDir: detachDir, noteId: NOTE_CHILD })).length, 1);
  const detachChild = await fm.detach({ rootDir: detachDir, noteId: NOTE_CHILD, memoryId: guide.entry.id });
  assert.equal(detachChild.deleted, false);
  assert.equal(detachChild.remainingNotes, 1);
  assert.equal(await exists(guide.absolutePath), true, 'the parent still owns the payload');
  assert.equal((await fm.list({ rootDir: detachDir, noteId: NOTE_CHILD })).length, 0);
  assert.equal((await fm.list({ rootDir: detachDir, noteId: NOTE_ROOT })).length, 1);
  assert.deepEqual((await readMeta(detachDir)).entries[0].noteIds, [NOTE_ROOT]);
  const detachParent = await fm.detach({ rootDir: detachDir, noteId: NOTE_ROOT, memoryId: guide.entry.id });
  assert.equal(detachParent.deleted, true);
  assert.equal(await exists(guide.absolutePath), false, 'the payload is removed with the last reference');
  assert.equal(await exists(path.join(detachDir, FILE_MEMORY_META_FILE)), false, 'an empty store leaves no metadata file');
  assert.equal(await exists(path.join(detachDir, FILE_MEMORY_DIR)), false, 'an empty store leaves no payload directory');
  assert.deepEqual(await fm.list({ rootDir: detachDir, noteId: NOTE_ROOT }), []);
  await assert.rejects(
    () => fm.detach({ rootDir: detachDir, noteId: NOTE_ROOT, memoryId: guide.entry.id }),
    (error) => error.status === 400,
    'detaching an unknown entry is a 400',
  );
  await assert.rejects(
    () => fm.detach({ rootDir: detachDir, noteId: NOTE_ROOT, memoryId: 'bad id' }),
    (error) => error.status === 400,
    'invalid memory ids are rejected',
  );
  console.log('detach reference counting / payload + metadata cleanup ok');

  /* --------------------------------------- 9. per-root 100-entry limit + overwrite */
  const limitDir = path.join(tempRoot, 'limit');
  for (let index = 0; index < MAX_FILE_MEMORY_ENTRIES; index += 1) {
    await fm.add({
      rootDir: limitDir,
      noteId: NOTE_LIMIT,
      name: `entry-${String(index).padStart(2, '0')}.txt`,
      data: Buffer.from(`entry ${index}`),
    });
  }
  const limitList = await fm.list({ rootDir: limitDir, noteId: NOTE_LIMIT });
  assert.equal(limitList.length, MAX_FILE_MEMORY_ENTRIES);
  assert.equal(MAX_FILE_MEMORY_ENTRIES, 100);
  assert.equal(fm.maxEntries, 100);
  await assert.rejects(
    () => fm.add({ rootDir: limitDir, noteId: NOTE_LIMIT, name: 'overflow.txt', data: Buffer.from('x') }),
    (error) => error.status === 409 && error.code === 'file-memory/limit' && error.details?.limit === 100,
    'the 101st entry is a 409 file-memory/limit',
  );
  const atCapOverwrite = await fm.add({ rootDir: limitDir, noteId: NOTE_LIMIT, name: 'entry-00.txt', data: Buffer.from('overwrite at cap') });
  assert.equal(atCapOverwrite.overwritten, true, 'overwriting an existing entry is allowed at the cap');
  await fm.detach({ rootDir: limitDir, noteId: NOTE_LIMIT, memoryId: limitList[0].id });
  const afterDetachAdd = await fm.add({ rootDir: limitDir, noteId: NOTE_LIMIT, name: 'after-detach.txt', data: Buffer.from('ok') });
  assert.equal(afterDetachAdd.overwritten, false);
  assert.equal((await fm.list({ rootDir: limitDir, noteId: NOTE_LIMIT })).length, MAX_FILE_MEMORY_ENTRIES);
  console.log('per-root 100-entry limit (409) / overwrite-at-cap / add-after-detach ok');

  /* -------------------------------------- 10. corrupt metadata + escape defence */
  const corruptDir = path.join(tempRoot, 'corrupt');
  await fsp.mkdir(corruptDir, { recursive: true });
  await fsp.writeFile(path.join(corruptDir, FILE_MEMORY_META_FILE), '{not json', 'utf8');
  assert.deepEqual(await fm.list({ rootDir: corruptDir, noteId: NOTE_ROOT }), [], 'malformed metadata reads as empty');
  const recovered = await fm.add({ rootDir: corruptDir, noteId: NOTE_ROOT, name: 'recovered.txt', data: Buffer.from('ok') });
  assert.equal(recovered.overwritten, false);
  const recoveredMeta = await readMeta(corruptDir);
  assert.equal(recoveredMeta.version, 1);
  assert.equal(recoveredMeta.entries.length, 1, 'the first add rewrites valid metadata');
  // A hand-edited storedName must never resolve outside file-memory/.
  const escapeDir = path.join(tempRoot, 'escape');
  const evilId = 'mem-evil0000-0000';
  await fsp.mkdir(escapeDir, { recursive: true });
  await fsp.writeFile(path.join(escapeDir, FILE_MEMORY_META_FILE), JSON.stringify({
    version: 1,
    entries: [
      {
        id: evilId,
        name: 'evil.txt',
        storedName: '../../escape.txt',
        bytes: 3,
        mime: 'text/plain',
        sha256: 'a'.repeat(64),
        createdAt: new Date().toISOString(),
        noteIds: [NOTE_ROOT],
        preview: 'bad',
      },
      { id: 'not-a-memory-id', name: 'broken.txt', noteIds: [NOTE_ROOT] },
      { id: 'mem-orphan0000-0000', name: 'orphan.txt', bytes: 1, noteIds: [] },
    ],
  }), 'utf8');
  const escapeList = await fm.list({ rootDir: escapeDir, noteId: NOTE_ROOT });
  assert.equal(escapeList.length, 1, 'invalid/orphan entries are dropped on read');
  assert.equal(escapeList[0].id, evilId);
  assert.equal(escapeList[0].absolutePath, path.join(escapeDir, FILE_MEMORY_DIR, `${evilId}-evil.txt`));
  assert.equal(escapeList[0].absolutePath.includes('..'), false, 'a corrupt storedName is normalised inside file-memory/');
  console.log('corrupt metadata recovery / invalid entry drop / storedName escape normalisation ok');

  /* --------------------------------- 11. per-root isolation + concurrent writes */
  const isoA = path.join(tempRoot, 'iso-a');
  const isoB = path.join(tempRoot, 'iso-b');
  await fm.add({ rootDir: isoA, noteId: NOTE_ROOT, name: 'same.txt', data: Buffer.from('A') });
  await fm.add({ rootDir: isoB, noteId: NOTE_ROOT, name: 'same.txt', data: Buffer.from('B') });
  assert.equal((await fm.list({ rootDir: isoA, noteId: NOTE_ROOT }))[0].bytes, 1);
  assert.equal((await readMeta(isoA)).entries.length, 1);
  assert.equal((await readMeta(isoB)).entries.length, 1);

  const concurrentDir = path.join(tempRoot, 'concurrent');
  const concurrent = await Promise.all(Array.from({ length: 30 }, (_value, index) => fm.add({
    rootDir: concurrentDir,
    noteId: NOTE_ROOT,
    name: `c-${String(index).padStart(2, '0')}.txt`,
    data: Buffer.from(`payload ${index}`),
  })));
  assert.equal(new Set(concurrent.map((result) => result.entry.id)).size, 30, 'concurrent adds get distinct ids');
  assert.equal((await fm.list({ rootDir: concurrentDir, noteId: NOTE_ROOT })).length, 30);
  const concurrentMeta = await readMeta(concurrentDir);
  assert.equal(concurrentMeta.entries.length, 30, 'concurrent adds never lose a metadata entry');
  const concurrentFiles = await fsp.readdir(path.join(concurrentDir, FILE_MEMORY_DIR));
  assert.equal(concurrentFiles.length, 30);
  assert.deepEqual(concurrentFiles.filter((name) => name.endsWith('.tmp')), [], 'no staging files are left behind');

  const overwriteDir = path.join(tempRoot, 'concurrent-overwrite');
  await Promise.all(Array.from({ length: 10 }, (_value, index) => fm.add({
    rootDir: overwriteDir,
    noteId: NOTE_ROOT,
    name: 'same.txt',
    data: Buffer.from(`version ${index}`),
  })));
  const overwriteList = await fm.list({ rootDir: overwriteDir, noteId: NOTE_ROOT });
  assert.equal(overwriteList.length, 1, 'concurrent same-name adds keep exactly one entry');
  assert.equal(overwriteList[0].name, 'same.txt');
  const overwriteFiles = await fsp.readdir(path.join(overwriteDir, FILE_MEMORY_DIR));
  assert.equal(overwriteFiles.length, 1);
  assert.deepEqual(overwriteFiles.filter((name) => name.endsWith('.tmp')), []);

  const parallelA = path.join(tempRoot, 'parallel-a');
  const parallelB = path.join(tempRoot, 'parallel-b');
  await Promise.all([
    Promise.all(Array.from({ length: 10 }, (_value, index) => fm.add({
      rootDir: parallelA, noteId: NOTE_ROOT, name: `a-${index}.txt`, data: Buffer.from('a'),
    }))),
    Promise.all(Array.from({ length: 10 }, (_value, index) => fm.add({
      rootDir: parallelB, noteId: NOTE_ROOT, name: `b-${index}.txt`, data: Buffer.from('b'),
    }))),
  ]);
  assert.equal((await fm.list({ rootDir: parallelA, noteId: NOTE_ROOT })).length, 10);
  assert.equal((await fm.list({ rootDir: parallelB, noteId: NOTE_ROOT })).length, 10);
  console.log('per-root isolation / 30-way concurrent adds / overwrite race / parallel roots ok');

  await fsp.rm(tempRoot, { recursive: true, force: true });
  console.log('test_file_memory: PASS (legacy empty, add/list/read, preview/mime/sha, overwrite, name sanitisation+limits, visibility/inherit/idempotency/conflict, detach reference counting+cleanup, 100-entry limit 409, corrupt metadata+escape defence, isolation, concurrent writes, atomic metadata)');
  process.exit(0);
} catch (error) {
  await fsp.rm(tempRoot, { recursive: true, force: true }).catch(() => {});
  console.error('test_file_memory: FAIL');
  console.error(error);
  process.exit(1);
}
