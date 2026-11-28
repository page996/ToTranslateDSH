/**
 * B6 evidence tree unit tests.
 *
 *   node tools/test_evidence.mjs
 */
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createEvidence } from '../lib/evidence.js';

const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'pt-evidence-'));
const docId = 'doc-0123456789ab';
const otherDocId = 'doc-bbbbbbbbbbbb';
const docDir = path.join(root, docId);
const otherDir = path.join(root, otherDocId);
await fsp.mkdir(docDir, { recursive: true });
await fsp.mkdir(otherDir, { recursive: true });
await fsp.writeFile(path.join(docDir, 'artifact.txt'), 'file payload', 'utf8');

const evidence = createEvidence({
  resolveDocDir: async (id) => (id === docId ? docDir : (id === otherDocId ? otherDir : null)),
  log: () => {},
});

// Add text (idempotent by content hash).
const first = await evidence.add(docId, { kind: 'quote', title: 'RLHF quote', text: 'RLHF typically begins by SFT.', tags: ['rlhf', 'quote'], noteId: 'note-aaaaaaaa', source: { noteId: 'note-aaaaaaaa', quote: 'RLHF typically begins by SFT.' } });
assert.ok(first.id.startsWith('ev_'));
assert.equal(first.hash.length, 64);
assert.equal(first.deduped, false);
const second = await evidence.add(docId, { kind: 'quote', title: 'duplicate', text: 'RLHF typically begins by SFT.' });
assert.equal(second.id, first.id);
assert.equal(second.deduped, true);
const blobFile = path.join(docDir, 'evidence', 'blobs', first.hash);
const blobStat = await fsp.stat(blobFile);
assert.equal(blobStat.size, Buffer.byteLength('RLHF typically begins by SFT.'));

// Add from a workspace file.
const fromFile = await evidence.add(docId, { kind: 'file', title: 'artifact', path: 'artifact.txt', tags: ['artifact'], noteId: 'note-bbbbbbbb' });
assert.equal(fromFile.bytes, Buffer.byteLength('file payload'));
await assert.rejects(() => evidence.add(docId, { kind: 'file', path: '../escape.txt' }), (error) => error.status === 400);
await assert.rejects(() => evidence.add(docId, { kind: 'wat', text: 'x' }), (error) => error.status === 400);
await assert.rejects(() => evidence.add(docId, { kind: 'quote', text: 'x'.repeat(600 * 1024) }), (error) => error.status === 413);

// Binary payloads are base64-encoded on read (kind=file and kind=image).
const binaryBytes = Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.from([0, 1, 2, 255]), Buffer.from('binary-tail')]);
await fsp.writeFile(path.join(docDir, 'binary.pdf'), binaryBytes);
const binaryFile = await evidence.add(docId, { kind: 'file', title: 'binary pdf', path: 'binary.pdf', tags: ['binary'] });
const binaryGot = await evidence.get(docId, binaryFile.id);
assert.equal(binaryGot.blob.encoding, 'base64');
assert.equal(binaryGot.blob.bytes, binaryBytes.length);
assert.deepEqual(Buffer.from(binaryGot.blob.text, 'base64'), binaryBytes);
const binaryImage = await evidence.add(docId, { kind: 'image', title: 'image kind', path: 'binary.pdf' });
const imageGot = await evidence.get(docId, binaryImage.id);
assert.equal(imageGot.blob.encoding, 'base64');
assert.equal(imageGot.blob.bytes, binaryBytes.length);

// Content-level query searches small text blobs, not only metadata.
const needle = await evidence.add(docId, { kind: 'quote', title: 'blob search target', text: 'hidden needle inside the evidence blob' });
const needleQuery = await evidence.query(docId, { query: 'hidden needle' });
assert.ok(needleQuery.items.some((item) => item.id === needle.id), 'query must search text blob content');

// Get includes the payload; query filters work.
const got = await evidence.get(docId, first.id);
assert.equal(got.entry.id, first.id);
assert.equal(got.blob.encoding, 'utf8');
assert.ok(got.blob.text.includes('RLHF'));
const qText = await evidence.query(docId, { query: 'rlhf' });
assert.ok(qText.items.some((item) => item.id === first.id));
const qTag = await evidence.query(docId, { tags: ['artifact'] });
assert.ok(qTag.items.length === 1 && qTag.items[0].id === fromFile.id);
const qNote = await evidence.query(docId, { noteId: 'note-bbbbbbbb' });
assert.ok(qNote.items.some((item) => item.id === fromFile.id));

// Links: evidence→evidence refs and evidence→note links.
await evidence.link(docId, { from: first.id, to: fromFile.id, relation: 'supports' });
await evidence.link(docId, { evidenceId: fromFile.id, noteId: 'note-cccccccc', relation: 'cited-by' });
const linked = await evidence.get(docId, first.id);
assert.ok(linked.entry.refs.includes(fromFile.id));
const linkedFile = await evidence.get(docId, fromFile.id);
assert.ok(linkedFile.entry.links.some((link) => link.noteId === 'note-cccccccc'));
await assert.rejects(() => evidence.link(docId, { from: first.id, to: 'ev_missing' }), (error) => error.status === 404);

// Summary + context + citations.
const summary = await evidence.summary(docId);
assert.equal(summary.counts.entries, 4);
assert.ok(summary.counts.refs >= 1);
const context = await evidence.contextFor(docId, 'note-bbbbbbbb');
assert.ok(context && context.text.includes(first.id));
assert.equal(context.bytes, Buffer.byteLength(context.text, 'utf8'));
const citations = await evidence.resolveCitations(docId, `see [ev:${first.id}] and [ev:ev_deadbeefdeadbeef]`);
assert.deepEqual(citations.ids, [first.id, 'ev_deadbeefdeadbeef']);
assert.ok(citations.known.includes(first.id));
assert.ok(citations.unknown.includes('ev_deadbeefdeadbeef'));

// Export + document isolation.
const exported = await evidence.exportTree(docId);
assert.equal(Object.keys(exported.tree.entries).length, 4);
const otherSummary = await evidence.summary(otherDocId);
assert.equal(otherSummary.counts.entries, 0);
await evidence.add(otherDocId, { kind: 'quote', text: 'other doc' });
assert.equal((await evidence.summary(docId)).counts.entries, 4);
assert.equal((await evidence.summary(otherDocId)).counts.entries, 1);

// Backup restore: corrupt primary → restore from .bak; version mismatch too.
const treeFile = path.join(docDir, 'evidence', 'tree.json');
await fsp.writeFile(treeFile, '{ broken', 'utf8');
const restored = await evidence.load(docId);
assert.equal(Object.keys(restored.tree.entries).length, 4);
assert.ok(restored.tree.warnings.some((warning) => warning.includes('backup')));
await fsp.writeFile(treeFile, JSON.stringify({ version: 99, entries: {} }), 'utf8');
const versionRestored = await evidence.load(docId);
assert.ok(Object.keys(versionRestored.tree.entries).length >= 4);

// Unknown evidence id → null.
assert.equal(await evidence.get(docId, 'ev_0000000000000000'), null);

await fsp.rm(root, { recursive: true, force: true });
console.log('test_evidence: PASS (content-addressed id/dedupe/blob, file add, path/kind/size validation, get blob, query text/tag/note, refs/links, summary/context/citations, export, doc isolation, backup+version restore)');
process.exit(0);
