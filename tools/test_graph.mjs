/**
 * B5 graph unit tests (host-authoritative graph, snapshots, honest edges,
 * patches, cycles, dangling policy, backup restore, context/query).
 *
 *   node tools/test_graph.mjs
 */
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createGraph } from '../lib/graph.js';
import { createAudit } from '../lib/audit.js';
import { createNoteStore } from '../lib/notes-store.js';

const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'pt-graph-'));
const docId = 'doc-0123456789ab';
const docDir = path.join(root, docId);
await fsp.mkdir(docDir, { recursive: true });

const notes = {
  roots: [
    {
      id: 'root-aaaaaaaaaaaa', docId, kind: 'root', title: '根随笔', sessionId: 'note-aaaaaaaa', seed: { quote: 'seed' }, createdAt: '2026-01-01', updatedAt: '2026-01-01',
      nodes: [
        {
          id: 'note-bbbbbbbbbbbb', rootId: 'root-aaaaaaaaaaaa', parentId: 'root-aaaaaaaaaaaa', kind: 'note', title: '子节点',
          sessionId: 'note-bbbbbbbb', edge: { type: 'selection', payload: { quote: 'selected sentence', pairId: 'p0001' } },
          seed: { quote: 'selected sentence' }, createdAt: '2026-01-02', updatedAt: '2026-01-02',
        },
        {
          id: 'note-cccccccccccc', rootId: 'root-aaaaaaaaaaaa', parentId: 'note-bbbbbbbbbbbb', kind: 'note', title: '孙节点',
          sessionId: 'note-cccccccc', edge: { type: 'reference', payload: { quote: 'ref' } },
          createdAt: '2026-01-03', updatedAt: '2026-01-03',
        },
      ],
    },
  ],
};

const graph = createGraph({
  resolveDocDir: async () => docDir,
  resolveNotes: async () => notes,
  log: () => {},
});

// Snapshot + node sync.
const rootSync = await graph.syncNode(docId, {
  id: 'root-aaaaaaaaaaaa', rootId: 'root-aaaaaaaaaaaa', kind: 'root', title: '根随笔',
  sessionId: 'note-aaaaaaaa',
  workScene: { objective: '研究 RLHF', selection: { quote: 'seed' }, artifacts: [{ name: 'note-artifact.txt', bytes: 10 }], lastAssistant: '根结论' },
});
assert.ok(rootSync.snapshotId.startsWith('snap_'));
const snapshotFile = path.join(docDir, 'graph', 'snapshots');
const snapshotFiles = await fsp.readdir(snapshotFile);
assert.equal(snapshotFiles.length, 1);
assert.ok(snapshotFiles[0].endsWith('.json'));

const childSync = await graph.syncNode(docId, {
  id: 'note-bbbbbbbbbbbb', rootId: 'root-aaaaaaaaaaaa', kind: 'note', title: '子节点', sessionId: 'note-bbbbbbbb',
  workScene: { objective: '子目标', selection: { quote: 'selected sentence' }, artifacts: [], lastAssistant: '子结论' },
});
assert.ok(childSync.snapshotId.startsWith('snap_'));

// Honest edge: delta exactly what was exchanged; checksum deterministic.
const edgeResult = await graph.addChildEdge(docId, 'root-aaaaaaaaaaaa', notes.roots[0].nodes[0]);
assert.equal(edgeResult.edge.from, 'root-aaaaaaaaaaaa');
assert.equal(edgeResult.edge.to, 'note-bbbbbbbbbbbb');
assert.equal(edgeResult.edge.type, 'selection');
assert.deepEqual(edgeResult.edge.delta, { quote: 'selected sentence', pairId: 'p0001' });
assert.equal(edgeResult.edge.transition.summary, 'selected sentence');
assert.ok(edgeResult.edge.checksum.match(/^[a-f0-9]{64}$/));
assert.ok(edgeResult.edge.baseSnapshot);
assert.ok(edgeResult.edge.childSnapshot);
assert.equal(edgeResult.edge.workSceneBefore.objective, '研究 RLHF');
assert.equal(edgeResult.edge.workSceneAfter.objective, '子目标');

// Parent context includes the parent chain and the exchanged delta.
await graph.syncNode(docId, {
  id: 'root-aaaaaaaaaaaa', rootId: 'root-aaaaaaaaaaaa', kind: 'root', title: '根随笔', sessionId: 'note-aaaaaaaa',
  workScene: { objective: '研究 RLHF', selection: { quote: 'seed' }, artifacts: [{ name: 'note-artifact.txt', bytes: 10 }], lastAssistant: '根结论' },
});
const context = await graph.contextFor(docId, 'note-bbbbbbbbbbbb');
assert.ok(context && context.text.includes('根随笔'));
assert.ok(context.text.includes('研究 RLHF'));
assert.ok(context.text.includes('note-artifact.txt'));
assert.ok(context.text.includes('selected sentence'));
assert.ok(context.bytes <= 5000);

// Backfill is idempotent for the remaining notes and creates edges.
const backfilled = await graph.backfill(docId);
const summaries = await graph.summary(docId);
assert.equal(summaries.counts.nodes, 3);
assert.equal(summaries.counts.edges, 2);
// Every backfilled edge must carry a real baseSnapshot (not null).
for (const edge of summaries.edges) {
  assert.ok(edge.baseSnapshot, `backfilled edge ${edge.id} misses baseSnapshot`);
}
assert.equal(backfilled.edges >= 0, true);
const again = await graph.backfill(docId);
assert.equal(again.edges, 0, 'backfill must be idempotent');
// PT-08 R3: backfill is read-driven. Once the graph is settled it must not
// rewrite graph.json at all (GET /graph and /graph/export call it on every read).
const graphJsonFile = path.join(docDir, 'graph', 'graph.json');
const fileAfterSettledBackfill = await fsp.readFile(graphJsonFile, 'utf8');
const noOpBackfill = await graph.backfill(docId);
assert.equal(noOpBackfill.added, 0, 'a settled backfill must not add nodes');
assert.equal(noOpBackfill.edges, 0, 'a settled backfill must not add edges');
assert.equal(await fsp.readFile(graphJsonFile, 'utf8'), fileAfterSettledBackfill, 'a no-op backfill must not rewrite graph.json');
// Missing notes are still created by backfill (the only thing it may insert).
notes.roots.push({
  id: 'root-r3missing001',
  docId,
  kind: 'root',
  title: 'R3 缺失根',
  sessionId: 'note-r3missing',
  seed: { quote: 'missing root seed' },
  createdAt: '2026-01-04',
  updatedAt: '2026-01-04',
  nodes: [],
});
const createdBackfill = await graph.backfill(docId);
assert.equal(createdBackfill.added, 1, 'backfill must create a missing root node');
const summaryAfterCreate = await graph.summary(docId);
const createdRoot = summaryAfterCreate.nodes.find((node) => node.id === 'root-r3missing001');
assert.ok(createdRoot, 'the missing root must be created');
assert.equal(createdRoot.title, 'R3 缺失根');
const fileAfterCreate = await fsp.readFile(graphJsonFile, 'utf8');
const settledAgain = await graph.backfill(docId);
assert.equal(settledAgain.added, 0);
assert.equal(settledAgain.edges, 0);
assert.equal(await fsp.readFile(graphJsonFile, 'utf8'), fileAfterCreate, 'a settled backfill must not rewrite graph.json');

// Query directions and depth.
const out = await graph.query(docId, { start: 'root-aaaaaaaaaaaa', relation: 'out', depth: 2 });
assert.ok(out.nodes.some((node) => node.id === 'note-bbbbbbbbbbbb'));
assert.ok(out.nodes.some((node) => node.id === 'note-cccccccccccc'));
const incoming = await graph.query(docId, { start: 'note-bbbbbbbbbbbb', relation: 'in', depth: 1 });
assert.ok(incoming.nodes.some((node) => node.id === 'root-aaaaaaaaaaaa'));
assert.ok(incoming.edges.some((edge) => edge.to === 'note-bbbbbbbbbbbb'));

// GraphPatch: workScene update + snapshot + reference edge.
const beforePatchSummary = await graph.summary(docId);
const refsBefore = beforePatchSummary.counts.references;
const patched = await graph.applyPatch(docId, {
  ops: [
    { op: 'setWorkScene', noteId: 'note-bbbbbbbbbbbb', workScene: { objective: '更新后的目标', artifacts: [{ name: 'a.md', bytes: 2 }], lastAssistant: '新结论', selection: { page: null, quote: 'q' } } },
    { op: 'takeSnapshot', noteId: 'note-bbbbbbbbbbbb' },
    { op: 'addReference', from: 'note-bbbbbbbbbbbb', to: 'note-cccccccccccc', delta: { why: 'forward ref' } },
  ],
});
assert.equal(patched.ok, true);
assert.equal(patched.graph.counts.references, refsBefore + 1);
assert.ok(patched.results.some((result) => result.op === 'takeSnapshot'));
// page:null must stay null (not coerced to 0) after sanitization.
const patchedChild = patched.graph.nodes.find((node) => node.id === 'note-bbbbbbbbbbbb');
assert.equal(patchedChild.workScene.selection.page, null);
assert.ok(Array.isArray(patchedChild.tags));
// updateNode tags are visible in summaries, not only in exports.
await graph.applyPatch(docId, { ops: [{ op: 'updateNode', noteId: 'note-bbbbbbbbbbbb', tags: ['tag-a', 'tag-b'] }] });
const tagged = (await graph.summary(docId)).nodes.find((node) => node.id === 'note-bbbbbbbbbbbb');
assert.deepEqual(tagged.tags, ['tag-a', 'tag-b']);

// PT-08 §H2 (G11): a successful updateNode {title} is handed to the host's
// `syncNodeTitle` hook so the backing note JSON title is written in the same
// operation (graph.js never touches note files itself).
const titleSyncCalls = [];
const titleSyncGraph = createGraph({
  resolveDocDir: async () => docDir,
  resolveNotes: async () => notes,
  syncNodeTitle: async (docIdArg, noteIdArg, titleArg) => {
    titleSyncCalls.push({ docIdArg, noteIdArg, titleArg });
    return true;
  },
  log: () => {},
});
const titlePatch = await titleSyncGraph.applyPatch(docId, {
  ops: [{ op: 'updateNode', noteId: 'note-bbbbbbbbbbbb', title: '改后的标题' }],
});
assert.equal(titlePatch.titlesSynced, 1);
assert.deepEqual(titleSyncCalls, [{ docIdArg: docId, noteIdArg: 'note-bbbbbbbbbbbb', titleArg: '改后的标题' }]);
assert.equal((await titleSyncGraph.summary(docId)).nodes.find((node) => node.id === 'note-bbbbbbbbbbbb').title, '改后的标题');
// Titles are clipped to ≤200 chars before the sync, so graph and note agree.
const longPatchTitle = 'X'.repeat(260);
await titleSyncGraph.applyPatch(docId, {
  ops: [{ op: 'updateNode', noteId: 'note-bbbbbbbbbbbb', title: longPatchTitle }],
});
assert.equal(titleSyncCalls[titleSyncCalls.length - 1].titleArg.length, 200);
assert.equal((await titleSyncGraph.summary(docId)).nodes.find((node) => node.id === 'note-bbbbbbbbbbbb').title.length, 200);
// tags-only updateNode never calls the note-title sync.
const tagsOnly = await titleSyncGraph.applyPatch(docId, {
  ops: [{ op: 'updateNode', noteId: 'note-bbbbbbbbbbbb', tags: ['tag-c'] }],
});
assert.equal(titleSyncCalls.length, 2);
assert.equal(Object.hasOwn(tagsOnly, 'titlesSynced'), false);
// A graph-only node (no backing note) keeps the graph update: `false` from the
// hook is not an error and is reported honestly.
const graphOnlyCalls = [];
const graphOnlyGraph = createGraph({
  resolveDocDir: async () => docDir,
  resolveNotes: async () => notes,
  syncNodeTitle: async (docIdArg, noteIdArg, titleArg) => {
    graphOnlyCalls.push({ noteIdArg, titleArg });
    return false;
  },
  log: () => {},
});
const graphOnlyPatch = await graphOnlyGraph.applyPatch(docId, {
  ops: [{ op: 'updateNode', noteId: 'note-cccccccccccc', title: 'graph only' }],
});
assert.equal(graphOnlyPatch.ok, true);
assert.equal(graphOnlyPatch.titlesSynced, 0);
assert.equal(graphOnlyCalls.length, 1);
// A throwing title sync (e.g. note disk error) must not fail the committed
// graph patch; the failure is logged and reported through titlesSynced.
const throwingGraph = createGraph({
  resolveDocDir: async () => docDir,
  resolveNotes: async () => notes,
  syncNodeTitle: async () => { throw new Error('note write failed'); },
  log: () => {},
});
const throwingPatch = await throwingGraph.applyPatch(docId, {
  ops: [{ op: 'updateNode', noteId: 'note-bbbbbbbbbbbb', title: 'still applied' }],
});
assert.equal(throwingPatch.ok, true);
assert.equal(throwingPatch.titlesSynced, 0);
assert.equal((await throwingGraph.summary(docId)).nodes.find((node) => node.id === 'note-bbbbbbbbbbbb').title, 'still applied');
// The original graph instance sees the same committed title.
assert.equal((await graph.summary(docId)).nodes.find((node) => node.id === 'note-bbbbbbbbbbbb').title, 'still applied');
// PT-08 R2: the legacy-title read migration patches the graph title while the
// note JSON keeps its derived seed/default source, so that patch opts out of
// the manual note-title sync with `syncNoteTitles:false`.
const optOutCalls = [];
const optOutGraph = createGraph({
  resolveDocDir: async () => docDir,
  resolveNotes: async () => notes,
  syncNodeTitle: async (docIdArg, noteIdArg, titleArg) => {
    optOutCalls.push({ docIdArg, noteIdArg, titleArg });
    return true;
  },
  log: () => {},
});
const optOutPatch = await optOutGraph.applyPatch(docId, {
  ops: [{ op: 'updateNode', noteId: 'note-bbbbbbbbbbbb', title: '迁移后的图标题' }],
}, { syncNoteTitles: false });
assert.equal(optOutPatch.ok, true);
assert.equal(Object.hasOwn(optOutPatch, 'titlesSynced'), false);
assert.equal(optOutCalls.length, 0, 'syncNoteTitles:false must not run the note-title sync');
assert.equal((await optOutGraph.summary(docId)).nodes.find((node) => node.id === 'note-bbbbbbbbbbbb').title, '迁移后的图标题');
// An explicit default still runs the manual sync (existing G11 behavior).
const optInPatch = await optOutGraph.applyPatch(docId, {
  ops: [{ op: 'updateNode', noteId: 'note-bbbbbbbbbbbb', title: '默认同步标题' }],
});
assert.equal(optInPatch.titlesSynced, 1);
assert.equal(optOutCalls.length, 1);

// Reference cycles are allowed, parent/branch cycles are not.
const beforeCycle = await graph.summary(docId);
await graph.applyPatch(docId, { ops: [{ op: 'addReference', from: 'note-cccccccccccc', to: 'note-bbbbbbbbbbbb', delta: { back: true } }] });
const cycleSummary = await graph.summary(docId);
assert.equal(cycleSummary.counts.references, beforeCycle.counts.references + 1);
await assert.rejects(
  () => graph.applyPatch(docId, { ops: [{ op: 'addEdge', from: 'note-bbbbbbbbbbbb', to: 'root-aaaaaaaaaaaa', type: 'parent' }] }),
  (error) => error.status === 409,
);

// Graph context bytes must match the actual injected text size, and depth ≤4.
const context2 = await graph.contextFor(docId, 'note-bbbbbbbbbbbb');
assert.equal(context2.bytes, Buffer.byteLength(context2.text, 'utf8'));

// Invalid relation is a request error, not silently defaulted.
await assert.rejects(() => graph.query(docId, { start: 'root-aaaaaaaaaaaa', relation: 'sideways' }), (error) => error.status === 400);

// A child sync/edge must not wipe the parent's real workScene (G1 regression).
await graph.applyPatch(docId, {
  ops: [{ op: 'setWorkScene', noteId: 'root-aaaaaaaaaaaa', workScene: { objective: '父目标', lastAssistant: '父结论', artifacts: [{ name: 'parent.txt', bytes: 5 }] } }],
});
await graph.addChildEdge(docId, 'root-aaaaaaaaaaaa', notes.roots[0].nodes[0]);
await graph.ensureParentNode(docId, { id: 'root-aaaaaaaaaaaa', kind: 'root', rootId: 'root-aaaaaaaaaaaa', title: '根随笔', sessionId: 'note-aaaaaaaa', seed: { quote: 'seed' } });
const afterChildEdge = await graph.load(docId);
assert.equal(afterChildEdge.data.nodes['root-aaaaaaaaaaaa'].workScene.lastAssistant, '父结论');
assert.equal(afterChildEdge.data.nodes['root-aaaaaaaaaaaa'].workScene.artifacts[0].name, 'parent.txt');

// PT-08 R3 (B11/E4b): a read-driven backfill must never clobber an existing
// node's workScene/updatedAt/title/sessionId, and a no-op call must not rewrite
// graph.json (GET /graph & GET /graph/export call backfill on every read).
await graph.applyPatch(docId, {
  ops: [
    { op: 'setWorkScene', noteId: 'root-aaaaaaaaaaaa', workScene: { objective: 'R3 根目标', lastAssistant: '已交付', artifacts: [{ name: 'r3.txt', bytes: 7 }] } },
    { op: 'setWorkScene', noteId: 'note-bbbbbbbbbbbb', workScene: { objective: 'R3 子目标', lastAssistant: 'R3 子结论', artifacts: [] } },
  ],
});
const beforeR3Backfill = (await graph.load(docId)).data;
const rootBefore = beforeR3Backfill.nodes['root-aaaaaaaaaaaa'];
const childBefore = beforeR3Backfill.nodes['note-bbbbbbbbbbbb'];
const rootSnapshotBefore = rootBefore.snapshotId;
const fileBeforeNoClobber = await fsp.readFile(graphJsonFile, 'utf8');
const readDrivenBackfill = await graph.backfill(docId);
assert.equal(readDrivenBackfill.added, 0);
assert.equal(readDrivenBackfill.edges, 0);
const afterR3Backfill = (await graph.load(docId)).data;
const rootAfter = afterR3Backfill.nodes['root-aaaaaaaaaaaa'];
const childAfter = afterR3Backfill.nodes['note-bbbbbbbbbbbb'];
assert.deepEqual(rootAfter.workScene, rootBefore.workScene, 'backfill must not clobber the root workScene');
assert.equal(rootAfter.updatedAt, rootBefore.updatedAt, 'backfill must not refresh the root updatedAt');
assert.equal(rootAfter.title, rootBefore.title, 'backfill must not overwrite the root title');
assert.equal(rootAfter.sessionId, rootBefore.sessionId, 'backfill must not overwrite the root sessionId');
assert.equal(rootAfter.snapshotId, rootSnapshotBefore, 'backfill must keep the existing root snapshotId');
assert.deepEqual(childAfter.workScene, childBefore.workScene, 'backfill must not clobber the child workScene');
assert.equal(childAfter.updatedAt, childBefore.updatedAt, 'backfill must not refresh the child updatedAt');
assert.equal(await fsp.readFile(graphJsonFile, 'utf8'), fileBeforeNoClobber, 'backfill must not rewrite graph.json when there is nothing to create');

// ensureParentNode on an existing parent only fills a missing snapshot; it must
// never overwrite the parent's scene/title/sessionId/updatedAt.
await graph.ensureParentNode(docId, {
  id: 'root-aaaaaaaaaaaa',
  kind: 'root',
  rootId: 'root-aaaaaaaaaaaa',
  title: '不应覆盖的标题',
  sessionId: 'note-should-not-overwrite',
  seed: { quote: 'ignored' },
});
const afterEnsureParent = (await graph.load(docId)).data.nodes['root-aaaaaaaaaaaa'];
assert.deepEqual(afterEnsureParent.workScene, rootBefore.workScene, 'ensureParentNode must not clobber the parent workScene');
assert.equal(afterEnsureParent.updatedAt, rootBefore.updatedAt);
assert.equal(afterEnsureParent.title, rootBefore.title);
assert.equal(afterEnsureParent.sessionId, rootBefore.sessionId);

// Adding/reconstructing a child edge must not touch the parent's or a sibling's
// workScene (only the child's own node/snapshot is written).
await graph.addChildEdge(docId, 'root-aaaaaaaaaaaa', {
  id: 'note-r3child00001',
  rootId: 'root-aaaaaaaaaaaa',
  title: 'R3 子节点',
  sessionId: 'note-r3childsess',
  edge: { type: 'selection', payload: { quote: 'r3 child' } },
});
const afterR3ChildAdd = (await graph.load(docId)).data;
assert.deepEqual(afterR3ChildAdd.nodes['root-aaaaaaaaaaaa'].workScene, rootBefore.workScene, 'child edge reconstruction must not clobber the parent workScene');
assert.equal(afterR3ChildAdd.nodes['root-aaaaaaaaaaaa'].updatedAt, rootBefore.updatedAt);
assert.deepEqual(afterR3ChildAdd.nodes['note-bbbbbbbbbbbb'].workScene, childBefore.workScene, 'child edge reconstruction must not clobber a sibling workScene');
assert.ok(afterR3ChildAdd.nodes['note-r3child00001'], 'the new child node must be created');
assert.ok(Object.values(afterR3ChildAdd.edges).some((edge) => edge.to === 'note-r3child00001'));

// Validation failures.
await assert.rejects(
  () => graph.applyPatch(docId, { ops: [{ op: 'setWorkScene', noteId: 'note-missing', workScene: {} }] }),
  (error) => error.status === 404,
);
await assert.rejects(
  () => graph.applyPatch(docId, { ops: [{ op: 'unknown-op', noteId: 'note-bbbbbbbbbbbb' }] }),
  (error) => error.status === 400,
);
const manyOps = Array.from({ length: 41 }, () => ({ op: 'takeSnapshot', noteId: 'note-bbbbbbbbbbbb' }));
await assert.rejects(
  () => graph.applyPatch(docId, { ops: manyOps }),
  (error) => error.status === 413,
);

// Soft delete marks dangling edges instead of silently dropping them.
// PT-11 §2.3: removeNode now requires an explicit `confirm:true` (same
// assertions below, contract-mandated request shape).
const removed = await graph.applyPatch(docId, { ops: [{ op: 'removeNode', noteId: 'note-cccccccccccc', confirm: true }] });
assert.equal(removed.graph.counts.dangling >= 1, true);
const afterDelete = await graph.summary(docId);
assert.ok(!afterDelete.nodes.some((node) => node.id === 'note-cccccccccccc'));

// PT-08 R3 (P2): a soft-deleted node must not be a query start (matching the
// summary/query visibility rules), and the whole-graph/start-walk query output
// keeps filtering deleted nodes and dangling edges.
await assert.rejects(() => graph.query(docId, { start: 'note-cccccccccccc' }), (error) => error.status === 404);
await assert.rejects(() => graph.query(docId, { start: 'note-does-not-exist' }), (error) => error.status === 404);
const wholeAfterDelete = await graph.query(docId, {});
assert.ok(!wholeAfterDelete.nodes.some((node) => node.id === 'note-cccccccccccc'), 'whole-graph query must filter deleted nodes');
assert.ok(wholeAfterDelete.edges.every((edge) => !edge.dangling), 'whole-graph query must filter dangling edges');
const fromRootAfterDelete = await graph.query(docId, { start: 'root-aaaaaaaaaaaa', relation: 'out', depth: 4 });
assert.ok(!fromRootAfterDelete.nodes.some((node) => node.id === 'note-cccccccccccc'), 'start walk must not reach deleted nodes');
// A read-driven backfill must not resurrect a soft-deleted node.
await graph.backfill(docId);
const afterDeleteBackfill = (await graph.load(docId)).data;
assert.equal(afterDeleteBackfill.nodes['note-cccccccccccc'].deleted, true, 'backfill must not resurrect a soft-deleted node');

// Corrupted graph.json restores from the backup (or quarantines) with a warning.
const graphFile = path.join(docDir, 'graph', 'graph.json');
await fsp.writeFile(graphFile, '{ this is not json', 'utf8');
const recovered = await graph.load(docId);
assert.ok(recovered.data.nodes['root-aaaaaaaaaaaa'], 'backup must recover the graph');
assert.ok(recovered.data.warnings.length > 0);

// Version mismatch also tries the backup before quarantining.
await fsp.writeFile(graphFile, JSON.stringify({ version: 99, nodes: {} }), 'utf8');
const versionRecovered = await graph.load(docId);
assert.ok(versionRecovered.data.nodes['root-aaaaaaaaaaaa'], 'version mismatch must also try the backup');
assert.ok(versionRecovered.data.warnings.some((warning) => warning.includes('backup')));

// Export includes graph + summary.
const exported = await graph.exportGraph(docId);
assert.ok(exported.graph.nodes['root-aaaaaaaaaaaa']);
assert.ok(exported.summary.counts.nodes >= 2);
assert.ok(exported.summary.warnings.length > 0);

/* ============================================================================
 * PT-11 §1-§3: audit, visibility, tombstones, remove policies, restore,
 * removeEdge, reparent, write guards, agent scope, tombstone context, sync /
 * backfill self-heal, legacy data compatibility and note-store tombstones.
 * ========================================================================== */
const room = await fsp.mkdtemp(path.join(os.tmpdir(), 'pt-graph11-'));

/** Per-document directory resolver for fresh PT-11 documents. */
const roomDocDir = async (documentId) => {
  const dir = path.join(room, String(documentId));
  await fsp.mkdir(dir, { recursive: true });
  return dir;
};

/* -------------------------- §1 audit module ------------------------------ */
const docAudit = 'doc-pt11audit001';
const auditDir = path.join(room, docAudit);
await fsp.mkdir(auditDir, { recursive: true });
const auditLogs = [];
// Small injected thresholds so the rotation path is exercised without writing
// multi-megabyte fixtures (additive test seam on createAudit).
const auditStore = createAudit({
  resolveDocDir: async () => auditDir,
  log: (line) => auditLogs.push(line),
  maxBytes: 900,
  maxRotated: 2,
});
const firstAudit = await auditStore.append(docAudit, {
  op: 'graph.setWorkScene',
  actor: { kind: 'user' },
  reason: '审计测试',
  target: { nodeIds: ['note-aaaa000001'] },
});
assert.ok(/^aud-[a-f0-9]{16}$/.test(firstAudit.id), 'audit ids are aud-<16hex>');
assert.ok(String(firstAudit.at).includes('T'), 'audit entries carry an ISO timestamp');
const secondAudit = await auditStore.append(docAudit, {
  op: 'graph.removeNode',
  actor: { kind: 'agent', noteId: 'note-actor000001' },
  requestId: 'req-2',
  target: { nodeIds: ['note-bbbb000001'], edgeIds: ['edge-bbbb000001'] },
  detail: { noteId: 'note-bbbb000001' },
});
const longReason = 'x'.repeat(2500);
const manyNodeIds = Array.from({ length: 300 }, (_value, index) => `note-clip${String(index).padStart(6, '0')}`);
const auditFile = path.join(auditDir, 'graph', 'audit.jsonl');
assert.equal((await fsp.readFile(auditFile, 'utf8')).trim().split('\n').length, 2, 'one JSON line per append');
// Newest→oldest paging with an id cursor.
const page1 = await auditStore.read(docAudit, { limit: 2 });
assert.deepEqual(page1.entries.map((entry) => entry.id), [secondAudit.id, firstAudit.id]);
assert.equal(page1.hasMore, false);
const page1b = await auditStore.read(docAudit, { limit: 1 });
assert.deepEqual(page1b.entries.map((entry) => entry.id), [secondAudit.id]);
assert.equal(page1b.hasMore, true);
assert.equal(page1b.next, secondAudit.id);
const page2 = await auditStore.read(docAudit, { limit: 1, before: page1b.next });
assert.deepEqual(page2.entries.map((entry) => entry.id), [firstAudit.id]);
assert.equal(page2.hasMore, false);
assert.equal(page2.next, null);
// nodeId filter matches target.nodeIds or detail.noteId.
const filteredAudit = await auditStore.read(docAudit, { nodeId: 'note-aaaa000001' });
assert.deepEqual(filteredAudit.entries.map((entry) => entry.id), [firstAudit.id]);
const filteredByDetail = await auditStore.read(docAudit, { nodeId: 'note-bbbb000001' });
assert.deepEqual(filteredByDetail.entries.map((entry) => entry.id), [secondAudit.id]);
// Clipping: reason≤1000 chars, detail JSON≤4000B, target arrays≤200, requestId.
const clippedAudit = await auditStore.append(docAudit, {
  op: 'graph.reparentNode',
  actor: { kind: 'agent', noteId: 'note-actor000001' },
  reason: longReason,
  requestId: 'r'.repeat(300),
  target: { nodeIds: manyNodeIds },
  detail: { blob: 'y'.repeat(6000) },
});
const lastRawLine = (await fsp.readFile(auditFile, 'utf8')).trim().split('\n').filter(Boolean).pop();
const clippedRecord = JSON.parse(lastRawLine);
assert.equal(clippedRecord.id, clippedAudit.id);
assert.equal(clippedRecord.reason.length, 1000, 'reason is clipped to 1000 chars');
assert.equal(clippedRecord.target.nodeIds.length, 200, 'target node ids are clipped to 200');
assert.ok(Buffer.byteLength(JSON.stringify(clippedRecord.detail)) <= 4100, 'detail JSON is clipped to ~4000 bytes');
assert.equal(clippedRecord.detail.truncated, true);
assert.equal(clippedRecord.requestId.length, 160, 'requestId is clipped');
assert.equal(clippedRecord.actor.kind, 'agent');
assert.equal(clippedRecord.actor.noteId, 'note-actor000001');
assert.equal(clippedRecord.docId, docAudit);
// Malformed lines are skipped with a warning (never break the read).
await fsp.appendFile(auditFile, 'not json\n{"id":\n', 'utf8');
const tolerantAudit = await auditStore.read(docAudit, { limit: 1 });
assert.equal(tolerantAudit.entries.length, 1);
assert.ok(tolerantAudit.warnings.some((warning) => warning.includes('malformed')), tolerantAudit.warnings.join('\n'));
// Rotation: appending past the (injected) byte threshold archives segments and
// keeps at most maxRotated of them.
for (let index = 0; index < 12; index += 1) {
  await auditStore.append(docAudit, {
    op: 'graph.test.rotate',
    actor: { kind: 'system' },
    detail: { index, pad: 'z'.repeat(120) },
  });
}
const rotatedSummary = await auditStore.summary(docAudit);
assert.ok(rotatedSummary.rotated.length >= 1, 'rotation must archive at least one segment');
assert.ok(rotatedSummary.rotated.length <= 2, 'rotation must keep at most maxRotated segments');
assert.ok(rotatedSummary.bytes <= 900 + 500, `live journal must stay near the threshold (${rotatedSummary.bytes})`);
assert.equal(rotatedSummary.path, auditFile);
assert.ok(rotatedSummary.count >= 1);
assert.ok(auditLogs.some((line) => line.includes('rotated')), 'rotation is logged');
assert.ok(auditLogs.some((line) => line.includes('deleted old rotated segment')), 'old rotated segments are deleted with a log');
// Audit is usable without a document resolver failure masking: a bad cursor
// degrades to the newest page with a warning instead of throwing.
const badCursor = await auditStore.read(docAudit, { limit: 1, before: 'aud-0000000000000000' });
assert.equal(badCursor.entries.length, 1);
assert.ok(badCursor.warnings.some((warning) => warning.includes('cursor not found')));

/* --------------- §2 graph: visibility / tombstones / policies ------------ */
const docT = 'doc-pt11tomb0001';
const graphAudit = createAudit({ resolveDocDir: roomDocDir, log: () => {} });
const noteLog = { tombstones: [], reparents: [] };
const graphT = createGraph({
  resolveDocDir: roomDocDir,
  resolveNotes: async () => ({ roots: [] }),
  noteTombstone: async (documentId, noteId, payload) => {
    noteLog.tombstones.push({ documentId, noteId, payload });
    return true;
  },
  noteReparent: async (documentId, noteId, parentId) => {
    noteLog.reparents.push({ documentId, noteId, parentId });
    return true;
  },
  audit: graphAudit,
  log: () => {},
});
const T = {
  r: 'root-pt11root0001',
  a: 'note-pt11aaaa0001',
  b: 'note-pt11bbbb0001',
  c: 'note-pt11cccc0001',
  d: 'note-pt11dddd0001',
};
const edgeIdFor = (nodeId) => `edge-${nodeId}`;
for (const [key, nodeId] of Object.entries(T)) {
  const isRoot = key === 'r';
  await graphT.syncNode(docT, {
    id: nodeId,
    rootId: isRoot ? nodeId : T.r,
    kind: isRoot ? 'root' : 'note',
    title: `节点${key}`,
    sessionId: `note-session-${key}`,
    workScene: { objective: `目标${key}`, lastAssistant: `结论${key}`, artifacts: [] },
  });
}
const addStructure = async (from, to) => {
  const patchedEdge = await graphT.applyPatch(docT, {
    ops: [{ op: 'addEdge', from, to, type: 'selection', id: edgeIdFor(to), delta: { quote: `${from}->${to}` } }],
  });
  return patchedEdge.results[0].edgeId;
};
await addStructure(T.r, T.a);
await addStructure(T.a, T.b);
await addStructure(T.b, T.c);
await addStructure(T.r, T.d);

const setupSummary = await graphT.summary(docT);
assert.equal(setupSummary.counts.nodes, 5);
assert.equal(setupSummary.counts.edges, 4);
assert.equal(setupSummary.counts.deleted, 0);
assert.equal(setupSummary.counts.removed, 0);
assert.equal(setupSummary.counts.dangling, 0);
// G2 visibility predicates are exported and are the only truth.
assert.equal(graphT.nodeVisible({}), true);
assert.equal(graphT.nodeVisible({ deleted: false }), true);
assert.equal(graphT.nodeVisible({ deleted: true }), false);
assert.equal(graphT.nodeVisible(undefined), false);
const selfHealData = { nodes: { x: { id: 'x' }, y: { id: 'y', deleted: true } }, edges: { e: { from: 'x', to: 'y' } } };
assert.equal(graphT.edgeVisible(selfHealData, selfHealData.edges.e), false, 'edgeVisible must filter an unmarked edge to a tombstoned endpoint');
const healthyData = { nodes: { x: { id: 'x' }, y: { id: 'y' } }, edges: { e: { from: 'x', to: 'y' }, r: { from: 'x', to: 'y', removed: true }, d: { from: 'x', to: 'y', dangling: true } } };
assert.equal(graphT.edgeVisible(healthyData, healthyData.edges.e), true);
assert.equal(graphT.edgeVisible(healthyData, healthyData.edges.r), false);
assert.equal(graphT.edgeVisible(healthyData, healthyData.edges.d), false);
// Node/edge detail reads.
await assert.rejects(() => graphT.getNode(docT, 'note-missing0001'), (error) => error.status === 404);
const visibleA = await graphT.getNode(docT, T.a);
assert.equal(visibleA.id, T.a);
assert.equal(visibleA.deleted, false);
const visibleEdge = await graphT.getEdge(docT, edgeIdFor(T.a));
assert.equal(visibleEdge.type, 'selection');
assert.equal(visibleEdge.removed, false);
assert.equal(visibleEdge.dangling, false);

// removeNode negatives: confirm, 404, refuse-on-children (409 body contract).
await assert.rejects(
  () => graphT.applyPatch(docT, { ops: [{ op: 'removeNode', noteId: T.a }] }),
  (error) => error.status === 400 && error.code === 'graph/confirm-required',
);
await assert.rejects(
  () => graphT.applyPatch(docT, { ops: [{ op: 'removeNode', noteId: 'note-missing0001', confirm: true }] }),
  (error) => error.status === 404,
);
const childrenError = await graphT.applyPatch(docT, {
  ops: [{ op: 'removeNode', noteId: T.a, confirm: true, policy: 'refuse' }],
}).then(() => null, (error) => error);
assert.equal(childrenError.status, 409);
assert.equal(childrenError.code, 'graph/node-has-children');
assert.equal(childrenError.children.count, 2, 'a has b + c as visible descendants');
assert.equal(childrenError.details.children.count, 2);
assert.ok(Array.isArray(childrenError.details.children.sampleTitles));
await assert.rejects(
  () => graphT.applyPatch(docT, { ops: [{ op: 'removeNode', noteId: T.a, confirm: true }] }),
  (error) => error.status === 409,
);
// cascade: target + all visible descendants become tombstones; incident edges dangle.
const auditBeforeCascade = await graphAudit.summary(docT);
const cascade = await graphT.applyPatch(docT, {
  ops: [{ op: 'removeNode', noteId: T.a, confirm: true, policy: 'cascade', reason: '清理实验' }],
}, { requestId: 'req-cascade-1', actorKind: 'user' });
assert.equal(cascade.ok, true);
assert.deepEqual(cascade.results[0].affected.nodes.slice().sort(), [T.a, T.b, T.c].sort());
assert.equal(cascade.results[0].policy, 'cascade');
assert.equal(cascade.notesSynced.nodes, 3, 'all three note tombstones are written');
assert.equal(cascade.notesFailed.nodes, 0);
assert.deepEqual(noteLog.tombstones.slice(-3).map((call) => call.noteId), [T.a, T.b, T.c]);
assert.equal(noteLog.tombstones[noteLog.tombstones.length - 1].payload.deleted, true);
assert.equal(noteLog.tombstones[noteLog.tombstones.length - 1].payload.reason, '清理实验');
assert.equal(noteLog.tombstones[noteLog.tombstones.length - 1].payload.by, 'user');
assert.ok(cascade.auditId, 'a graph mutation returns its audit id');
assert.equal((await graphAudit.summary(docT)).count, auditBeforeCascade.count + 1);
const cascadeEntry = (await graphT.auditRead(docT, { limit: 1 })).entries[0];
assert.equal(cascadeEntry.id, cascade.auditId);
assert.equal(cascadeEntry.op, 'removeNode');
assert.equal(cascadeEntry.actor.kind, 'user');
assert.equal(cascadeEntry.requestId, 'req-cascade-1');
assert.equal(cascadeEntry.policy, 'cascade');
assert.equal(cascadeEntry.reason, '清理实验');
assert.deepEqual(cascadeEntry.target.nodeIds.slice().sort(), [T.a, T.b, T.c].sort());
const filteredByTombstone = await graphT.auditRead(docT, { nodeId: T.b });
assert.ok(filteredByTombstone.entries.some((entry) => entry.id === cascade.auditId));
const cascadeSummary = await graphT.summary(docT);
assert.equal(cascadeSummary.counts.nodes, 2, 'only the root and the sibling stay visible');
assert.equal(cascadeSummary.counts.deleted, 3);
assert.equal(cascadeSummary.counts.removed, 0, 'cascade dangles edges; it never writes removed');
assert.ok(cascadeSummary.counts.dangling >= 3);
// Already-deleted: 409 with alreadyDeleted, no duplicate data change, no audit.
const alreadyDeletedError = await graphT.applyPatch(docT, {
  ops: [{ op: 'removeNode', noteId: T.a, confirm: true }],
}).then(() => null, (error) => error);
assert.equal(alreadyDeletedError.status, 409);
assert.equal(alreadyDeletedError.details.alreadyDeleted, true);
assert.equal(alreadyDeletedError.alreadyDeleted, true);
assert.equal((await graphAudit.summary(docT)).count, auditBeforeCascade.count + 1, 'a refused mutation writes no audit');
await assert.rejects(() => graphT.getNode(docT, T.a), (error) => error.status === 404);
const tombstoneNode = await graphT.getNode(docT, T.a, { includeDeleted: true });
assert.equal(tombstoneNode.deleted, true);
assert.ok(tombstoneNode.deletedAt);
// Query: tombstoned start is 404 by default; whole-graph output filters G2.
await assert.rejects(() => graphT.query(docT, { start: T.a }), (error) => error.status === 404);
const wholeCascade = await graphT.query(docT, {});
assert.ok(!wholeCascade.nodes.some((node) => node.id === T.a));
assert.ok(wholeCascade.edges.every((edge) => !edge.dangling && !edge.removed));
const wholeCascadeWithDeleted = await graphT.query(docT, { includeDeleted: true });
assert.ok(wholeCascadeWithDeleted.nodes.some((node) => node.id === T.a && node.deleted === true));
// restoreNode: single node restore keeps the dangling parent edge dangling,
// because its parent is still a tombstone.
const restoreC = await graphT.applyPatch(docT, {
  ops: [{ op: 'restoreNode', noteId: T.c, confirm: true, reason: '恢复叶子' }],
}, { requestId: 'req-restore-c' });
assert.deepEqual(restoreC.results[0].restored, [T.c]);
assert.equal(restoreC.notesSynced.nodes, 1);
assert.equal(noteLog.tombstones[noteLog.tombstones.length - 1].payload.deleted, false);
const restoredData = (await graphT.load(docT)).data;
assert.equal(restoredData.nodes[T.b].deleted, true);
assert.equal(restoredData.edges[edgeIdFor(T.c)].dangling, true, 'an edge to a tombstoned parent stays dangling');
assert.equal((await graphAudit.summary(docT)).count >= auditBeforeCascade.count + 2, true);
// formatContext: tombstone ancestor line, budget counted, then continue upwards.
const tombstoneContext = await graphT.contextFor(docT, T.c);
assert.ok(tombstoneContext, 'a restored leaf still gets its context');
assert.ok(tombstoneContext.text.includes('已删除父节点'), tombstoneContext.text);
assert.ok(tombstoneContext.text.includes('节点b'), 'the tombstone line shows the parent title');
assert.ok(tombstoneContext.text.includes('节点a'), 'the walk continues through the deleted ancestor');
assert.ok(tombstoneContext.text.includes('父节点: 节点r'), 'live ancestors above a tombstone still appear');
assert.ok(!tombstoneContext.text.includes('目标b'), 'a tombstone ancestor must not leak its workScene');
assert.ok(tombstoneContext.bytes <= 5000);
assert.equal(tombstoneContext.bytes, Buffer.byteLength(tombstoneContext.text, 'utf8'));
assert.equal(graphT.formatContext(restoredData, T.a), null, 'a tombstoned current node has no context');
// A second restore of a visible node is an audited no-op.
const auditBeforeNoopRestore = (await graphAudit.summary(docT)).count;
const restoreAgain = await graphT.applyPatch(docT, { ops: [{ op: 'restoreNode', noteId: T.c, confirm: true }] });
assert.equal(restoreAgain.results[0].alreadyVisible, true);
assert.equal((await graphAudit.summary(docT)).count, auditBeforeNoopRestore, 'an already-visible restore writes no audit');
// Restore with includeDescendants undoes a cascade.
const restoreA = await graphT.applyPatch(docT, {
  ops: [{ op: 'restoreNode', noteId: T.a, confirm: true, includeDescendants: true, reason: '撤销级联' }],
});
assert.deepEqual(restoreA.results[0].restored.slice().sort(), [T.a, T.b].sort(), 'already-visible descendants are not duplicated');
assert.equal(restoreA.notesSynced.nodes, 2);
const fullyRestored = await graphT.summary(docT);
assert.equal(fullyRestored.counts.deleted, 0);
assert.equal(fullyRestored.counts.edges, 4);
assert.equal(fullyRestored.counts.dangling, 0, 'restore un-dangles edges whose endpoints are visible again');

// prune + keep: deleted target, kept boundary node reparented to the surviving
// parent, untouched siblings preserved.
const auditBeforePrune = (await graphAudit.summary(docT)).count;
const prune = await graphT.applyPatch(docT, {
  ops: [{ op: 'removeNode', noteId: T.a, confirm: true, policy: 'prune', keep: [T.b], reason: '保留 b' }],
}, { requestId: 'req-prune-1' });
assert.equal(prune.results[0].policy, 'prune');
assert.deepEqual(prune.results[0].deleted, [T.a]);
assert.equal(prune.affected.reparented.length, 1);
assert.equal(prune.affected.reparented[0].noteId, T.b);
assert.equal(prune.affected.reparented[0].parentId, T.r);
assert.equal(prune.notesSynced.nodes, 1);
assert.equal(prune.notesSynced.reparented, 1);
assert.equal(noteLog.reparents[noteLog.reparents.length - 1].noteId, T.b);
assert.equal(noteLog.reparents[noteLog.reparents.length - 1].parentId, T.r);
assert.equal((await graphAudit.summary(docT)).count, auditBeforePrune + 1);
const pruneData = (await graphT.load(docT)).data;
const prunedOldEdge = Object.values(pruneData.edges).find((edge) => edge.from === T.a && edge.to === T.b);
assert.ok(prunedOldEdge, 'the old structure edge is kept as a tombstone');
assert.equal(prunedOldEdge.removed, true, 'the old structure edge is removed (not physically deleted)');
const prunedNewEdge = Object.values(pruneData.edges).find((edge) => edge.from === T.r && edge.to === T.b && edge.removed !== true);
assert.ok(prunedNewEdge, 'a new parent edge is appended for the kept boundary node');
assert.equal(prunedNewEdge.type, 'parent');
assert.equal(prunedNewEdge.transition.kind, 'prune');
assert.equal(prunedNewEdge.transition.from, T.a);
assert.equal(prunedNewEdge.delta, null);
assert.equal(prunedNewEdge.dangling, false);
assert.ok(prunedNewEdge.baseSnapshot, 'the prune edge follows the snapshot rules');
assert.ok(prunedNewEdge.childSnapshot);
assert.equal(Boolean(pruneData.nodes[T.b].deleted), false);
assert.equal(Boolean(pruneData.nodes[T.c].deleted), false);
assert.equal(pruneData.nodes[T.a].deleted, true);
assert.equal(Boolean(pruneData.nodes[T.d].deleted), false, 'a kept node outside the pruned subtree is untouched');
assert.equal(prunedOldEdge.dangling, true);
const pruneSummary = await graphT.summary(docT);
assert.equal(pruneSummary.counts.deleted, 1);
assert.ok(pruneSummary.edges.some((edge) => edge.id === prunedNewEdge.id));
assert.ok(!pruneSummary.edges.some((edge) => edge.id === prunedOldEdge.id));
const prunedContext = await graphT.contextFor(docT, T.c);
assert.ok(prunedContext.text.includes('父节点: 节点b'));
assert.ok(prunedContext.text.includes('父节点: 节点r'), 'the kept boundary node now hangs under the surviving parent');
assert.ok(!prunedContext.text.includes('已删除父节点'));
// prune negatives.
await assert.rejects(
  () => graphT.applyPatch(docT, { ops: [{ op: 'removeNode', noteId: T.b, confirm: true, policy: 'prune', keep: [T.d] }] }),
  (error) => error.status === 400 && error.code === 'graph/invalid-keep',
);
await assert.rejects(
  () => graphT.applyPatch(docT, { ops: [{ op: 'removeNode', noteId: T.r, confirm: true, policy: 'prune', keep: [T.b] }] }),
  (error) => error.status === 409 && error.code === 'graph/root-prune-unsupported',
);
// prune a deeper node: the grandchild becomes the boundary and is reparented.
const pruneDeep = await graphT.applyPatch(docT, {
  ops: [{ op: 'removeNode', noteId: T.b, confirm: true, policy: 'prune', keep: [T.c] }],
});
assert.deepEqual(pruneDeep.results[0].deleted, [T.b]);
assert.equal(pruneDeep.affected.reparented[0].noteId, T.c);
assert.equal(pruneDeep.affected.reparented[0].parentId, T.r);

// reparentNode: old parent edge tombstoned, new parent edge appended, note hook.
const reparent = await graphT.applyPatch(docT, {
  ops: [{ op: 'reparentNode', noteId: T.c, parentId: T.d, confirm: true, reason: '移挂' }],
}, { requestId: 'req-reparent-1' });
assert.equal(reparent.results[0].noteId, T.c);
assert.equal(reparent.results[0].parentId, T.d);
assert.ok(reparent.results[0].edgeId);
assert.ok(reparent.results[0].oldEdgeId);
assert.equal(reparent.notesSynced.reparented, 1);
assert.equal(noteLog.reparents[noteLog.reparents.length - 1].noteId, T.c);
assert.equal(noteLog.reparents[noteLog.reparents.length - 1].parentId, T.d);
const reparentData = (await graphT.load(docT)).data;
const reparentNewEdge = reparentData.edges[reparent.results[0].edgeId];
const reparentOldEdge = reparentData.edges[reparent.results[0].oldEdgeId];
assert.equal(reparentNewEdge.type, 'parent');
assert.equal(reparentNewEdge.transition.kind, 'reparent');
assert.equal(reparentNewEdge.transition.from, T.r);
assert.equal(reparentOldEdge.removed, true);
const reparentEntry = (await graphT.auditRead(docT, { limit: 1 })).entries[0];
assert.equal(reparentEntry.op, 'reparentNode');
assert.equal(reparentEntry.requestId, 'req-reparent-1');
assert.deepEqual(reparentEntry.target.nodeIds, [T.c, T.d]);
// Same-parent reparent is a no-op (no audit).
const auditBeforeReparentNoop = (await graphAudit.summary(docT)).count;
const reparentNoop = await graphT.applyPatch(docT, { ops: [{ op: 'reparentNode', noteId: T.c, parentId: T.d, confirm: true }] });
assert.equal(reparentNoop.results[0].unchanged, true);
assert.equal((await graphAudit.summary(docT)).count, auditBeforeReparentNoop);
// reparent negatives: self, root, cycle, missing/invisible endpoints, confirm.
await assert.rejects(
  () => graphT.applyPatch(docT, { ops: [{ op: 'reparentNode', noteId: T.c, parentId: T.c, confirm: true }] }),
  (error) => error.status === 400 && error.code === 'graph/invalid-parent',
);
await assert.rejects(
  () => graphT.applyPatch(docT, { ops: [{ op: 'reparentNode', noteId: T.r, parentId: T.c, confirm: true }] }),
  (error) => error.status === 409 && error.code === 'graph/root-not-movable',
);
await assert.rejects(
  () => graphT.applyPatch(docT, { ops: [{ op: 'reparentNode', noteId: T.d, parentId: T.c, confirm: true }] }),
  (error) => error.status === 409 && error.code === 'graph/cycle',
);
await assert.rejects(
  () => graphT.applyPatch(docT, { ops: [{ op: 'reparentNode', noteId: T.c, parentId: 'note-missing0001', confirm: true }] }),
  (error) => error.status === 404,
);
await assert.rejects(
  () => graphT.applyPatch(docT, { ops: [{ op: 'reparentNode', noteId: T.a, parentId: T.r, confirm: true }] }),
  (error) => error.status === 404,
  'a tombstoned node cannot be reparented',
);
await assert.rejects(
  () => graphT.applyPatch(docT, { ops: [{ op: 'reparentNode', noteId: T.c, parentId: T.d }] }),
  (error) => error.status === 400 && error.code === 'graph/confirm-required',
);

// removeEdge: removed tombstone, idempotent replay, 404/detail semantics.
const deadEdgeId = edgeIdFor(T.d);
await assert.rejects(
  () => graphT.applyPatch(docT, { ops: [{ op: 'removeEdge', edgeId: deadEdgeId }] }),
  (error) => error.status === 400 && error.code === 'graph/confirm-required',
);
await assert.rejects(
  () => graphT.applyPatch(docT, { ops: [{ op: 'removeEdge', edgeId: 'edge-missing0001', confirm: true }] }),
  (error) => error.status === 404,
);
const removedEdge = await graphT.applyPatch(docT, {
  ops: [{ op: 'removeEdge', edgeId: deadEdgeId, confirm: true, reason: '断链' }],
}, { requestId: 'req-remove-edge' });
assert.equal(removedEdge.results[0].edgeId, deadEdgeId);
const removedEdgeEntry = (await graphT.auditRead(docT, { limit: 1 })).entries[0];
assert.equal(removedEdgeEntry.op, 'removeEdge');
assert.deepEqual(removedEdgeEntry.target.edgeIds, [deadEdgeId]);
const removedEdgeRecord = (await graphT.load(docT)).data.edges[deadEdgeId];
assert.equal(removedEdgeRecord.removed, true);
assert.ok(removedEdgeRecord.removedAt);
assert.equal(removedEdgeRecord.removedReason, '断链');
await assert.rejects(() => graphT.getEdge(docT, deadEdgeId), (error) => error.status === 404);
const tombstoneEdge = await graphT.getEdge(docT, deadEdgeId, { includeDeleted: true });
assert.equal(tombstoneEdge.removed, true);
const auditBeforeRemoveReplay = (await graphAudit.summary(docT)).count;
const removeReplay = await graphT.applyPatch(docT, { ops: [{ op: 'removeEdge', edgeId: deadEdgeId, confirm: true }] });
assert.equal(removeReplay.results[0].alreadyRemoved, true);
assert.equal((await graphAudit.summary(docT)).count, auditBeforeRemoveReplay, 'an already-removed edge writes no audit');
assert.ok((await graphT.summary(docT)).counts.removed >= 1);

// Write guards: tombstoned targets are 404 for scene/title/snapshot ops, edge
// creation against a tombstone is 409, unknown edge types are 400 (no silent
// fallback to reference).
await assert.rejects(
  () => graphT.applyPatch(docT, { ops: [{ op: 'updateNode', noteId: T.a, title: '不能写' }] }),
  (error) => error.status === 404,
);
await assert.rejects(
  () => graphT.applyPatch(docT, { ops: [{ op: 'setWorkScene', noteId: T.a, workScene: {} }] }),
  (error) => error.status === 404,
);
await assert.rejects(
  () => graphT.applyPatch(docT, { ops: [{ op: 'takeSnapshot', noteId: T.a }] }),
  (error) => error.status === 404,
);
await assert.rejects(
  () => graphT.applyPatch(docT, { ops: [{ op: 'addEdge', from: T.r, to: T.a, type: 'selection' }] }),
  (error) => error.status === 409 && error.code === 'graph/node-deleted',
);
await assert.rejects(
  () => graphT.applyPatch(docT, { ops: [{ op: 'addReference', from: T.r, to: T.a }] }),
  (error) => error.status === 409 && error.code === 'graph/node-deleted',
);
await assert.rejects(
  () => graphT.applyPatch(docT, { ops: [{ op: 'addEdge', from: T.r, to: T.d, type: 'bogus' }] }),
  (error) => error.status === 400 && error.code === 'graph/invalid-edge-type',
);

/* ---------------- §2.5 syncNode tombstone skip (no resurrection) --------- */
const deletedAtBefore = (await graphT.load(docT)).data.nodes[T.a].updatedAt;
const skippedSync = await graphT.syncNode(docT, { id: T.a, rootId: T.r, kind: 'note', title: '复活尝试', sessionId: 'note-x', workScene: { objective: 'x' } });
assert.equal(skippedSync.skipped, 'deleted');
assert.equal((await graphT.load(docT)).data.nodes[T.a].title, '节点a', 'a skipped sync must not touch the tombstone');
assert.equal((await graphT.load(docT)).data.nodes[T.a].updatedAt, deletedAtBefore);
// A note that is already deleted is skipped before any graph write happens.
const skippedNoteSync = await graphT.syncNode(docT, { id: 'note-newdeleted001', rootId: T.r, kind: 'note', title: 'x', deleted: true });
assert.equal(skippedNoteSync.skipped, 'deleted');
assert.equal((await graphT.load(docT)).data.nodes['note-newdeleted001'], undefined);

/* ---------------- §2.5 backfill tombstone self-heal ---------------------- */
const docHeal = 'doc-pt11heal0001';
const healAudit = createAudit({ resolveDocDir: roomDocDir, log: () => {} });
const healNotes = {
  roots: [{
    id: 'root-heal00000001',
    kind: 'root',
    title: '自愈根',
    sessionId: 'note-heal-root',
    seed: { quote: 'heal' },
    createdAt: '2026-02-01',
    updatedAt: '2026-02-01',
    nodes: [
      { id: 'note-healvis00001', rootId: 'root-heal00000001', parentId: 'root-heal00000001', kind: 'note', title: '可见子', sessionId: 'note-heal-vis', edge: { type: 'selection', payload: { quote: 'vis' } }, createdAt: '2026-02-02', updatedAt: '2026-02-02' },
      { id: 'note-healdel00001', rootId: 'root-heal00000001', parentId: 'root-heal00000001', kind: 'note', title: '将删子', sessionId: 'note-heal-del', edge: { type: 'selection', payload: { quote: 'del' } }, createdAt: '2026-02-03', updatedAt: '2026-02-03' },
    ],
  }],
};
const graphHeal = createGraph({
  resolveDocDir: roomDocDir,
  resolveNotes: async () => JSON.parse(JSON.stringify(healNotes)),
  noteTombstone: async () => true,
  noteReparent: async () => true,
  audit: healAudit,
  log: () => {},
});
for (const note of [healNotes.roots[0], ...healNotes.roots[0].nodes]) {
  await graphHeal.syncNode(docHeal, {
    id: note.id,
    rootId: note.kind === 'root' ? note.id : note.rootId,
    kind: note.kind,
    title: note.title,
    sessionId: note.sessionId,
    workScene: { objective: note.title, artifacts: [] },
  });
}
for (const child of healNotes.roots[0].nodes) {
  await graphHeal.addChildEdge(docHeal, healNotes.roots[0].id, child);
}
// Tombstone the graph-visible "将删子" and a note that has no graph node yet,
// and detach the visible child's edge so backfill must not resurrect it.
healNotes.roots[0].nodes[1].deleted = true;
healNotes.roots[0].nodes[1].deletedAt = '2026-02-10T00:00:00.000Z';
healNotes.roots[0].nodes[1].deletedReason = '笔记墓碑';
healNotes.roots[0].nodes.push({
  id: 'note-healmiss0001',
  rootId: 'root-heal00000001',
  parentId: 'root-heal00000001',
  kind: 'note',
  title: '先删后建',
  sessionId: 'note-heal-miss',
  edge: { type: 'selection', payload: { quote: 'miss' } },
  deleted: true,
  deletedAt: '2026-02-11T00:00:00.000Z',
  createdAt: '2026-02-04',
  updatedAt: '2026-02-04',
});
await graphHeal.applyPatch(docHeal, { ops: [{ op: 'removeEdge', edgeId: edgeIdFor('note-healvis00001'), confirm: true }] });
const auditBeforeHeal = (await healAudit.summary(docHeal)).count;
const healedBackfill = await graphHeal.backfill(docHeal);
assert.equal(healedBackfill.added, 1, 'the missing deleted note becomes a tombstone node');
assert.equal(healedBackfill.healed, 1, 'the stale visible node is healed into a tombstone');
assert.equal(healedBackfill.edges, 0);
const healedData = (await graphHeal.load(docHeal)).data;
assert.equal(healedData.nodes['note-healdel00001'].deleted, true);
assert.equal(healedData.nodes['note-healdel00001'].deletedReason, '笔记墓碑');
assert.equal(healedData.nodes['note-healmiss0001'].deleted, true);
assert.equal(healedData.nodes['note-healvis00001'].deleted, false);
assert.ok(!Object.values(healedData.edges).some((edge) => edge.to === 'note-healmiss0001'), 'no structure edge for a deleted note');
assert.equal(healedData.edges[edgeIdFor('note-healvis00001')].removed, true, 'a removed edge is not resurrected');
assert.equal((await healAudit.summary(docHeal)).count, auditBeforeHeal, 'read-driven healing writes no audit');
const healedFile = path.join(room, docHeal, 'graph', 'graph.json');
const healedFileBefore = await fsp.readFile(healedFile, 'utf8');
const healedAgain = await graphHeal.backfill(docHeal);
assert.equal(healedAgain.added, 0);
assert.equal(healedAgain.healed, 0);
assert.equal(healedAgain.edges, 0);
assert.equal(await fsp.readFile(healedFile, 'utf8'), healedFileBefore, 'a settled backfill must not rewrite graph.json');
const healedSummary = await graphHeal.summary(docHeal);
assert.equal(healedSummary.counts.deleted, 2);
assert.equal(healedSummary.nodes.length, 2);
const healedQuery = await graphHeal.query(docHeal, {});
assert.ok(!healedQuery.nodes.some((node) => node.id === 'note-healdel00001'));
const healedQueryAll = await graphHeal.query(docHeal, { includeDeleted: true });
assert.ok(healedQueryAll.nodes.some((node) => node.id === 'note-healdel00001'));

/* ------------------ §0 G8 legacy graph data compatibility --------------- */
const docOld = 'doc-pt11legacy001';
const legacyDir = path.join(room, docOld);
await fsp.mkdir(path.join(legacyDir, 'graph'), { recursive: true });
const legacyRootId = 'root-legacy000001';
const legacyNodeId = 'note-legacy000001';
const legacyEdgeId = 'edge-legacy000001';
await fsp.writeFile(path.join(legacyDir, 'graph', 'graph.json'), JSON.stringify({
  version: 1,
  docId: docOld,
  updatedAt: '2026-01-01T00:00:00.000Z',
  nodes: {
    [legacyRootId]: { id: legacyRootId, rootId: legacyRootId, kind: 'root', title: '旧根', sessionId: '', workScene: { objective: '旧', selection: null, artifacts: [], lastAssistant: '' }, snapshotId: null, createdAt: '2026-01-01', updatedAt: '2026-01-01' },
    [legacyNodeId]: { id: legacyNodeId, rootId: legacyRootId, kind: 'note', title: '旧子', sessionId: '', workScene: { objective: '旧子', selection: null, artifacts: [], lastAssistant: '' }, snapshotId: null, createdAt: '2026-01-01', updatedAt: '2026-01-01' },
  },
  edges: {
    [legacyEdgeId]: { id: legacyEdgeId, from: legacyRootId, to: legacyNodeId, type: 'selection', baseSnapshot: null, delta: null, childSnapshot: null, workSceneBefore: null, workSceneAfter: null, transition: { kind: 'selection', summary: '' }, checksum: 'x', createdAt: '2026-01-01' },
  },
  snapshots: {},
  warnings: [],
}, null, 2), 'utf8');
const graphOld = createGraph({ resolveDocDir: roomDocDir, resolveNotes: async () => ({ roots: [] }), log: () => {} });
const legacyData = (await graphOld.load(docOld)).data;
assert.equal(graphOld.nodeVisible(legacyData.nodes[legacyRootId]), true, 'old nodes read as visible');
assert.equal(graphOld.edgeVisible(legacyData, legacyData.edges[legacyEdgeId]), true, 'old edges read as visible');
const legacySummary = await graphOld.summary(docOld);
assert.equal(legacySummary.counts.deleted, 0);
assert.equal(legacySummary.counts.removed, 0);
assert.equal(legacySummary.counts.dangling, 0);
assert.equal(legacySummary.counts.nodes, 2);
assert.equal(legacySummary.counts.edges, 1);
const legacyEntryRead = await graphOld.auditRead(docOld, { limit: 5 });
assert.deepEqual(legacyEntryRead.entries, [], 'no audit file reads as an empty journal');
const legacyNodeDetail = await graphOld.getNode(docOld, legacyNodeId);
assert.equal(legacyNodeDetail.deleted, false);
assert.equal(legacyNodeDetail.deletedAt, null);

/* --------------- §0 G7 agent own-subtree scope (403) -------------------- */
const docAgent = 'doc-pt11agent0001';
const agentAudit = createAudit({ resolveDocDir: roomDocDir, log: () => {} });
const graphAgent = createGraph({
  resolveDocDir: roomDocDir,
  resolveNotes: async () => ({ roots: [] }),
  noteTombstone: async () => true,
  noteReparent: async () => true,
  audit: agentAudit,
  log: () => {},
});
const A = { r: 'root-agentr0000001', a: 'note-agenta000001', b: 'note-agentb000001' };
for (const [key, nodeId] of Object.entries(A)) {
  const isRoot = key === 'r';
  await graphAgent.syncNode(docAgent, {
    id: nodeId,
    rootId: isRoot ? nodeId : A.r,
    kind: isRoot ? 'root' : 'note',
    title: `代理节点${key}`,
    sessionId: `note-agent-${key}`,
    workScene: { objective: `代理目标${key}`, artifacts: [] },
  });
}
await graphAgent.applyPatch(docAgent, { ops: [{ op: 'addEdge', from: A.r, to: A.a, type: 'selection', id: edgeIdFor(A.a) }] });
await graphAgent.applyPatch(docAgent, { ops: [{ op: 'addEdge', from: A.a, to: A.b, type: 'selection', id: edgeIdFor(A.b) }] });
const agentOptions = { actorKind: 'agent', actorNoteId: A.b };
const forbidden = (error) => error.status === 403 && error.code === 'graph/forbidden';
await assert.rejects(
  () => graphAgent.applyPatch(docAgent, { ops: [{ op: 'removeNode', noteId: A.r, confirm: true, policy: 'cascade' }] }, agentOptions),
  forbidden,
  'an agent cannot remove its ancestor root',
);
await assert.rejects(
  () => graphAgent.applyPatch(docAgent, { ops: [{ op: 'removeNode', noteId: A.a, confirm: true }] }, agentOptions),
  forbidden,
  'an agent cannot remove its parent',
);
await assert.rejects(
  () => graphAgent.applyPatch(docAgent, { ops: [{ op: 'updateNode', noteId: A.r, title: '越权' }] }, agentOptions),
  forbidden,
  'an agent cannot rename a node outside its subtree',
);
await assert.rejects(
  () => graphAgent.applyPatch(docAgent, { ops: [{ op: 'removeEdge', edgeId: edgeIdFor(A.a), confirm: true }] }, agentOptions),
  forbidden,
  'an edge with both endpoints outside the agent subtree is forbidden (r->a)',
);
// An edge that ends inside the agent's own subtree may be removed (a->b).
const agentRemoveEdge = await graphAgent.applyPatch(docAgent, { ops: [{ op: 'removeEdge', edgeId: edgeIdFor(A.b), confirm: true }] }, agentOptions);
assert.equal(agentRemoveEdge.results[0].edgeId, edgeIdFor(A.b));
assert.equal((await agentAudit.summary(docAgent)).count >= 3, true);
const agentEntries = (await graphAgent.auditRead(docAgent, { limit: 10 })).entries;
assert.ok(agentEntries.every((entry) => entry.actor.kind === 'user' || entry.actor.kind === 'agent'));
const agentRemoveEntry = agentEntries.find((entry) => entry.op === 'removeEdge');
assert.equal(agentRemoveEntry.actor.kind, 'agent');
assert.equal(agentRemoveEntry.actor.noteId, A.b);
// Restore of an agent's own tombstone is allowed (lineage walk through the
// dangling parent edge), including the agent's own node.
const agentCascade = await graphAgent.applyPatch(docAgent, {
  ops: [{ op: 'removeNode', noteId: A.b, confirm: true, policy: 'cascade' }],
}, agentOptions);
assert.equal(agentCascade.ok, true);
const agentRestore = await graphAgent.applyPatch(docAgent, {
  ops: [{ op: 'restoreNode', noteId: A.b, confirm: true }],
}, agentOptions);
assert.deepEqual(agentRestore.results[0].restored, [A.b]);
await assert.rejects(
  () => graphAgent.applyPatch(docAgent, { ops: [{ op: 'removeNode', noteId: A.b, confirm: true }] }, { actorKind: 'agent' }),
  forbidden,
  'an agent mutation without its actor note id is forbidden',
);

/* ============================================================================
 * PT-11 R §0 G4 hardening: the audit journal is a precondition of the graph
 * write (audit-before-save). A journal failure aborts the patch; a save failure
 * appends one rollback entry and rethrows the original error with the audit id.
 * ========================================================================== */
const docStrict = 'doc-pt11strict01';
const strictDir = path.join(room, docStrict);
await fsp.mkdir(strictDir, { recursive: true });
const strictAudit = createAudit({ resolveDocDir: roomDocDir, log: () => {} });
const strictGraph = createGraph({
  resolveDocDir: roomDocDir,
  resolveNotes: async () => ({ roots: [] }),
  noteTombstone: async () => true,
  noteReparent: async () => true,
  audit: strictAudit,
  log: () => {},
});
const S = { r: 'root-pt11rstrict01', a: 'note-pt11strict-a01', b: 'note-pt11strict-b01' };
for (const [key, nodeId] of Object.entries(S)) {
  const isRoot = key === 'r';
  await strictGraph.syncNode(docStrict, {
    id: nodeId,
    rootId: isRoot ? nodeId : S.r,
    kind: isRoot ? 'root' : 'note',
    title: `strict-${key}`,
    sessionId: `note-strict-${key}`,
    workScene: { objective: `strict-${key}`, artifacts: [] },
  });
}
await strictGraph.applyPatch(docStrict, {
  ops: [
    { op: 'addEdge', from: S.r, to: S.a, type: 'selection', id: edgeIdFor(S.a) },
    { op: 'addEdge', from: S.a, to: S.b, type: 'selection', id: edgeIdFor(S.b) },
  ],
});
const strictFile = path.join(strictDir, 'graph', 'graph.json');
const strictBytesBefore = await fsp.readFile(strictFile, 'utf8');
const strictSummaryBefore = await strictGraph.summary(docStrict);
const strictAuditBefore = (await strictAudit.summary(docStrict)).count;

// G4 strict: a failing audit backend aborts the whole patch with 503
// `graph/audit-unavailable` before graph.json is touched and before any note
// hook (or title sync) runs; the in-memory data is discarded.
const strictHookCalls = [];
const failingAuditGraph = createGraph({
  resolveDocDir: roomDocDir,
  resolveNotes: async () => ({ roots: [] }),
  syncNodeTitle: async (documentId, noteId, title) => {
    strictHookCalls.push({ kind: 'title', noteId, title });
    return true;
  },
  noteTombstone: async (documentId, noteId) => {
    strictHookCalls.push({ kind: 'tombstone', noteId });
    return true;
  },
  audit: { append: async () => { throw new Error('audit journal unavailable (injected)'); } },
  log: () => {},
});
let auditAbortError = null;
await assert.rejects(
  () => failingAuditGraph.applyPatch(docStrict, {
    ops: [
      { op: 'updateNode', noteId: S.a, title: 'audit 失败不应落地' },
      { op: 'removeNode', noteId: S.b, confirm: true, policy: 'cascade' },
    ],
  }, { actorKind: 'agent', actorNoteId: S.a, requestId: 'pt11r-audit-abort' }),
  (error) => {
    auditAbortError = error;
    assert.equal(error.status, 503);
    assert.equal(error.code, 'graph/audit-unavailable');
    assert.equal(error.details.op, 'updateNode');
    assert.deepEqual(error.details.ops, ['updateNode', 'removeNode']);
    assert.equal(error.details.actorKind, 'agent');
    assert.equal(error.details.actorNoteId, S.a);
    assert.equal(error.details.requestId, 'pt11r-audit-abort');
    assert.deepEqual(error.details.auditIds, []);
    assert.equal(error.details.rollbackAuditId, null);
    assert.ok(String(error.details.cause).includes('injected'), error.details.cause);
    return true;
  },
  'a failing audit backend must abort the patch',
);
assert.ok(auditAbortError, 'the audit failure must surface as a structured error');
assert.equal(await fsp.readFile(strictFile, 'utf8'), strictBytesBefore, 'an aborted patch must not rewrite graph.json');
assert.deepEqual(strictHookCalls, [], 'an aborted patch must not sync titles or tombstone notes');
assert.equal((await strictAudit.summary(docStrict)).count, strictAuditBefore, 'an aborted patch writes no audit');
const afterAuditAbort = await strictGraph.summary(docStrict);
assert.deepEqual(afterAuditAbort.counts, strictSummaryBefore.counts, 'the aborted patch data is discarded (no node change)');
assert.equal((await strictGraph.getNode(docStrict, S.a)).title, 'strict-a');
assert.equal((await strictGraph.getNode(docStrict, S.b)).deleted, false);

// Ordering: the audit entry is appended while graph.json still holds the old
// bytes, the save follows, and the note-title sync still runs after the save.
const orderLog = [];
const orderBytes = {};
let orderAuditBytes = null;
const orderGraph = createGraph({
  resolveDocDir: roomDocDir,
  resolveNotes: async () => ({ roots: [] }),
  syncNodeTitle: async () => {
    orderLog.push('title-sync');
    orderBytes.titleSync = await fsp.readFile(strictFile, 'utf8');
    return true;
  },
  audit: {
    append: async (documentId, entry) => {
      orderLog.push(`audit:${entry.op}`);
      orderAuditBytes = await fsp.readFile(strictFile, 'utf8');
      return { id: 'aud-ordering000001', at: '2026-01-01T00:00:00.000Z' };
    },
  },
  log: () => {},
});
const orderingPatch = await orderGraph.applyPatch(docStrict, {
  ops: [{ op: 'updateNode', noteId: S.b, title: 'ordering-ok' }],
});
assert.equal(orderingPatch.auditId, 'aud-ordering000001');
assert.deepEqual(orderLog, ['audit:updateNode', 'title-sync'], 'audit precedes save; the title sync stays after the save');
assert.equal(orderAuditBytes, strictBytesBefore, 'the audit append happened while graph.json still had the old bytes');
assert.ok(orderBytes.titleSync.includes('ordering-ok'), 'the note-title sync ran after graph.json was saved');
assert.equal((await strictGraph.getNode(docStrict, S.b)).title, 'ordering-ok');

// A failure after a successful audit: make the atomic save fail by occupying
// the `.tmp` staging path with a directory. The intent is audited, the commit
// fails, one `audit/rollback` entry is appended and the original error is
// rethrown carrying the audit ids.
const saveFailTmpPath = `${strictFile}.tmp`;
await fsp.mkdir(saveFailTmpPath, { recursive: true });
const saveFailBytesBefore = await fsp.readFile(strictFile, 'utf8');
const saveFailAuditBefore = (await strictAudit.summary(docStrict)).count;
let saveFailError = null;
await assert.rejects(
  () => strictGraph.applyPatch(docStrict, {
    ops: [{ op: 'addEdge', from: S.a, to: S.b, type: 'reference', id: 'edge-savefail00001' }],
  }, { requestId: 'pt11r-save-fail' }),
  (error) => {
    saveFailError = error;
    assert.notEqual(error.code, 'graph/audit-unavailable', 'a save failure is not an audit failure');
    assert.ok(/^aud-[a-f0-9]{16}$/.test(String(error.auditId ?? '')), `the save failure carries its intent audit id (${error.auditId})`);
    assert.ok(/^aud-[a-f0-9]{16}$/.test(String(error.rollbackAuditId ?? '')), `the save failure appends a rollback audit entry (${error.rollbackAuditId})`);
    assert.equal(error.details.auditId, error.auditId);
    assert.equal(error.details.rollbackAuditId, error.rollbackAuditId);
    assert.equal(error.details.op, 'addEdge');
    assert.deepEqual(error.details.ops, ['addEdge']);
    return true;
  },
  'a failed graph save must rethrow with audit ids',
);
assert.ok(saveFailError, 'the failed save must surface');
assert.equal(await fsp.readFile(strictFile, 'utf8'), saveFailBytesBefore, 'a failed save must not rewrite graph.json');
assert.equal((await strictAudit.summary(docStrict)).count, saveFailAuditBefore + 2, 'save failure appends intent + rollback audit entries');
const saveFailEntries = (await strictAudit.read(docStrict, { limit: 2 })).entries;
assert.equal(saveFailEntries[0].op, 'audit/rollback');
assert.equal(saveFailEntries[0].reason, 'graph save failed');
assert.equal(saveFailEntries[0].detail.failedOp, 'addEdge');
assert.deepEqual(saveFailEntries[0].detail.auditIds, [saveFailError.auditId]);
assert.equal(saveFailEntries[1].op, 'addEdge');
assert.equal(saveFailEntries[1].id, saveFailError.auditId);
assert.equal(saveFailEntries[1].requestId, 'pt11r-save-fail');
assert.equal((await strictGraph.load(docStrict)).data.edges['edge-savefail00001'], undefined, 'the failed-save mutation is discarded');
// Once the staging path is free the same patch commits normally.
await fsp.rm(saveFailTmpPath, { recursive: true, force: true });
const saveRetry = await strictGraph.applyPatch(docStrict, {
  ops: [{ op: 'addEdge', from: S.a, to: S.b, type: 'reference', id: 'edge-savefail00001' }],
});
assert.ok(saveRetry.auditId, 'the retried patch is audited');
assert.equal((await strictGraph.load(docStrict)).data.edges['edge-savefail00001'].type, 'reference');

/* ============================================================================
 * PT-11 R §0 G7 / §2.3: agent structure edges stay inside the agent subtree;
 * `reference` may cross subtrees (it never affects the parent chain); HTTP users
 * are not restricted.
 * ========================================================================== */
const docAgentEdge = 'doc-pt11edge00001';
const agentEdgeAudit = createAudit({ resolveDocDir: roomDocDir, log: () => {} });
const graphAgentEdge = createGraph({
  resolveDocDir: roomDocDir,
  resolveNotes: async () => ({ roots: [] }),
  noteTombstone: async () => true,
  noteReparent: async () => true,
  audit: agentEdgeAudit,
  log: () => {},
});
const AE = { r: 'root-pt11edger01', a: 'note-pt11edge-a01', b: 'note-pt11edge-b01', x: 'note-pt11edge-x01' };
for (const [key, nodeId] of Object.entries(AE)) {
  const isRoot = key === 'r';
  await graphAgentEdge.syncNode(docAgentEdge, {
    id: nodeId,
    rootId: isRoot ? nodeId : AE.r,
    kind: isRoot ? 'root' : 'note',
    title: `edge-${key}`,
    sessionId: `note-edge-${key}`,
    workScene: { objective: `edge-${key}`, artifacts: [] },
  });
}
await graphAgentEdge.applyPatch(docAgentEdge, {
  ops: [
    { op: 'addEdge', from: AE.r, to: AE.a, type: 'selection', id: edgeIdFor(AE.a) },
    { op: 'addEdge', from: AE.a, to: AE.b, type: 'selection', id: edgeIdFor(AE.b) },
    { op: 'addEdge', from: AE.r, to: AE.x, type: 'selection', id: edgeIdFor(AE.x) },
  ],
});
// Actor = AE.a; its own subtree is {a, b}; r (ancestor) and x (sibling) are out.
const edgeOptions = { actorKind: 'agent', actorNoteId: AE.a };
const edgeFile = path.join(room, docAgentEdge, 'graph', 'graph.json');
const edgeBytesBefore = await fsp.readFile(edgeFile, 'utf8');
const edgeAuditBefore = (await agentEdgeAudit.summary(docAgentEdge)).count;
const forbiddenEdge = (type, from, to) => (error) => {
  assert.equal(error.status, 403);
  assert.equal(error.code, 'graph/forbidden');
  assert.equal(error.details.actorNoteId, AE.a);
  assert.equal(error.details.from, from);
  assert.equal(error.details.to, to);
  assert.equal(error.details.type, type);
  return true;
};
for (const type of ['parent', 'branch', 'selection', 'quote', 'embed', 'reply']) {
  await assert.rejects(
    () => graphAgentEdge.applyPatch(docAgentEdge, {
      ops: [{ op: 'addEdge', from: AE.a, to: AE.x, type, id: `edge-out-${type}` }],
    }, edgeOptions),
    forbiddenEdge(type, AE.a, AE.x),
    `an agent may not add a ${type} structure edge outside its subtree`,
  );
}
// addEdge without a type defaults to `reply` (a structure edge) and is checked.
await assert.rejects(
  () => graphAgentEdge.applyPatch(docAgentEdge, { ops: [{ op: 'addEdge', from: AE.a, to: AE.x }] }, edgeOptions),
  forbiddenEdge('reply', AE.a, AE.x),
  'the addEdge default type reply is a structure edge and cannot leave the subtree',
);
// `addReference` resolves to the `reference` type, which is allowed to cross
// subtrees (covered by the positive cases below); only structure edges are
// restricted. The edge source must still be inside the agent subtree.
await assert.rejects(
  () => graphAgentEdge.applyPatch(docAgentEdge, { ops: [{ op: 'addEdge', from: AE.x, to: AE.a, type: 'parent' }] }, edgeOptions),
  (error) => {
    assert.equal(error.status, 403);
    assert.equal(error.code, 'graph/forbidden');
    assert.equal(error.details.actorNoteId, AE.a);
    assert.equal(error.details.targetId, AE.x);
    return true;
  },
  'an agent may not add an edge whose source is outside its subtree',
);
assert.equal(await fsp.readFile(edgeFile, 'utf8'), edgeBytesBefore, 'forbidden edge attempts must not rewrite graph.json');
assert.equal((await agentEdgeAudit.summary(docAgentEdge)).count, edgeAuditBefore, 'forbidden edge attempts write no audit');
// A reference from inside the subtree may point at another subtree.
const agentReference = await graphAgentEdge.applyPatch(docAgentEdge, {
  ops: [{ op: 'addReference', from: AE.a, to: AE.x }],
}, edgeOptions);
assert.equal(agentReference.ok, true);
const agentReferenceRecord = (await graphAgentEdge.load(docAgentEdge)).data.edges[agentReference.results[0].edgeId];
assert.equal(agentReferenceRecord.type, 'reference');
assert.equal(agentReferenceRecord.from, AE.a);
assert.equal(agentReferenceRecord.to, AE.x);
// An explicit addEdge type=reference also crosses the subtree boundary.
const agentReferenceEdge = await graphAgentEdge.applyPatch(docAgentEdge, {
  ops: [{ op: 'addEdge', from: AE.b, to: AE.x, type: 'reference', id: 'edge-refoutside01' }],
}, edgeOptions);
assert.equal(agentReferenceEdge.ok, true);
assert.equal((await graphAgentEdge.load(docAgentEdge)).data.edges['edge-refoutside01'].type, 'reference');
// Structure edges inside the agent subtree stay allowed.
const agentInsideEdge = await graphAgentEdge.applyPatch(docAgentEdge, {
  ops: [{ op: 'addEdge', from: AE.a, to: AE.b, type: 'branch', id: 'edge-branchinside' }],
}, edgeOptions);
assert.equal(agentInsideEdge.ok, true);
// HTTP users are not restricted by the agent subtree rule.
const userParentEdge = await graphAgentEdge.applyPatch(docAgentEdge, {
  ops: [{ op: 'addEdge', from: AE.a, to: AE.x, type: 'parent', id: 'edge-userparent001' }],
}, { actorKind: 'user' });
assert.equal(userParentEdge.ok, true);
assert.equal((await graphAgentEdge.load(docAgentEdge)).data.edges['edge-userparent001'].type, 'parent');
console.log('PT-11R audit-before-save (strict abort + save rollback) + agent structure-edge subtree scope ok');

/* --------------- §2.1 note hooks missing / failing (honest counts) ------- */
const docNoHooks = 'doc-pt11nohooks01';
const noHookLogs = [];
const graphNoHooks = createGraph({ resolveDocDir: roomDocDir, log: (line) => noHookLogs.push(line) });
const N = { r: 'root-nohookr000001', a: 'note-nohooka000001', b: 'note-nohookb000001' };
for (const [key, nodeId] of Object.entries(N)) {
  const isRoot = key === 'r';
  await graphNoHooks.syncNode(docNoHooks, { id: nodeId, rootId: isRoot ? nodeId : N.r, kind: isRoot ? 'root' : 'note', title: key, sessionId: `note-nohook-${key}`, workScene: { objective: key } });
}
await graphNoHooks.applyPatch(docNoHooks, { ops: [{ op: 'addEdge', from: N.r, to: N.a, type: 'selection', id: edgeIdFor(N.a) }] });
await graphNoHooks.applyPatch(docNoHooks, { ops: [{ op: 'addEdge', from: N.a, to: N.b, type: 'selection', id: edgeIdFor(N.b) }] });
const noHooksDelete = await graphNoHooks.applyPatch(docNoHooks, {
  ops: [{ op: 'removeNode', noteId: N.a, confirm: true, policy: 'cascade' }],
});
assert.equal(noHooksDelete.auditId, null, 'without an audit backend the mutation reports auditId:null');
assert.deepEqual(noHooksDelete.auditIds, []);
assert.equal(noHooksDelete.notesSynced.nodes, 0);
assert.equal(noHooksDelete.notesFailed.nodes, 0);
assert.ok(noHooksDelete.warnings.some((warning) => warning.includes('note tombstone hook is unavailable')), noHooksDelete.warnings.join('\n'));
assert.ok(noHookLogs.some((line) => line.includes('audit backend is not configured')));
assert.equal((await graphNoHooks.summary(docNoHooks)).counts.deleted, 2, 'the graph commit still happens without hooks/audit');

const docFail = 'doc-pt11failhooks1';
const failAudit = createAudit({ resolveDocDir: roomDocDir, log: () => {} });
const failCalls = [];
const graphFail = createGraph({
  resolveDocDir: roomDocDir,
  resolveNotes: async () => ({ roots: [] }),
  noteTombstone: async (documentId, noteId, payload) => {
    failCalls.push({ noteId, payload });
    if (failCalls.length === 1) throw new Error('note write failed');
    if (failCalls.length === 2) return false;
    return true;
  },
  noteReparent: async () => false,
  audit: failAudit,
  log: () => {},
});
const F = { r: 'root-failr00000001', a: 'note-faila00000001', b: 'note-failb00000001', c: 'note-failc00000001' };
for (const [key, nodeId] of Object.entries(F)) {
  const isRoot = key === 'r';
  await graphFail.syncNode(docFail, { id: nodeId, rootId: isRoot ? nodeId : F.r, kind: isRoot ? 'root' : 'note', title: key, sessionId: `note-fail-${key}`, workScene: { objective: key } });
}
await graphFail.applyPatch(docFail, {
  ops: [
    { op: 'addEdge', from: F.r, to: F.a, type: 'selection', id: edgeIdFor(F.a) },
  ],
});
await graphFail.applyPatch(docFail, { ops: [{ op: 'addEdge', from: F.a, to: F.b, type: 'selection', id: edgeIdFor(F.b) }] });
await graphFail.applyPatch(docFail, { ops: [{ op: 'addEdge', from: F.b, to: F.c, type: 'selection', id: edgeIdFor(F.c) }] });
const failDelete = await graphFail.applyPatch(docFail, {
  ops: [{ op: 'removeNode', noteId: F.a, confirm: true, policy: 'cascade' }],
});
assert.equal(failDelete.notesSynced.nodes, 1, 'only the third hook call really wrote a note');
assert.equal(failDelete.notesFailed.nodes, 2, 'throwing and false hooks are counted as failures, not success');
assert.ok(failDelete.warnings.some((warning) => warning.includes('note tombstone failed')), failDelete.warnings.join('\n'));
assert.ok(failDelete.warnings.some((warning) => warning.includes('no backing note file')));
assert.ok(failDelete.auditId, 'the graph commit is still audited when note hooks fail');
// noteReparent failures are counted honestly too (fresh tree: a2/b2 under r2;
// b2 moves under a2, so the hook is really invoked).
const docFail2 = 'doc-pt11failrep001';
const FR = { r: 'root-failrep000001', a: 'note-failrepa001', b: 'note-failrepb001' };
for (const [key, nodeId] of Object.entries(FR)) {
  const isRoot = key === 'r';
  await graphFail.syncNode(docFail2, { id: nodeId, rootId: isRoot ? nodeId : FR.r, kind: isRoot ? 'root' : 'note', title: key, sessionId: `note-failrep-${key}`, workScene: { objective: key } });
}
await graphFail.applyPatch(docFail2, {
  ops: [
    { op: 'addEdge', from: FR.r, to: FR.a, type: 'selection', id: edgeIdFor(FR.a) },
    { op: 'addEdge', from: FR.r, to: FR.b, type: 'selection', id: edgeIdFor(FR.b) },
  ],
});
const failReparent = await graphFail.applyPatch(docFail2, {
  ops: [{ op: 'reparentNode', noteId: FR.b, parentId: FR.a, confirm: true }],
});
assert.equal(failReparent.notesSynced.reparented, 0);
assert.equal(failReparent.notesFailed.reparented, 1);
assert.ok(failReparent.warnings.some((warning) => warning.includes('note reparent skipped')), failReparent.warnings.join('\n'));
// A graph composed without the optional hooks reports a warning instead of
// pretending the note parent was rewritten.
const noReparentGraph = createGraph({ resolveDocDir: roomDocDir, resolveNotes: async () => ({ roots: [] }), noteTombstone: async () => true, log: () => {} });
const docNoReparent = 'doc-pt11norepar01';
const NR = { r: 'root-norepr000001', a: 'note-norepra000001', b: 'note-noreprb000001' };
for (const [key, nodeId] of Object.entries(NR)) {
  const isRoot = key === 'r';
  await noReparentGraph.syncNode(docNoReparent, { id: nodeId, rootId: isRoot ? nodeId : NR.r, kind: isRoot ? 'root' : 'note', title: key, sessionId: `note-norepr-${key}`, workScene: { objective: key } });
}
await noReparentGraph.applyPatch(docNoReparent, {
  ops: [
    { op: 'addEdge', from: NR.r, to: NR.a, type: 'selection', id: edgeIdFor(NR.a) },
    { op: 'addEdge', from: NR.r, to: NR.b, type: 'selection', id: edgeIdFor(NR.b) },
  ],
});
const hooklessReparent = await noReparentGraph.applyPatch(docNoReparent, {
  ops: [{ op: 'reparentNode', noteId: NR.b, parentId: NR.a, confirm: true }],
});
assert.equal(hooklessReparent.notesSynced.reparented, 0);
assert.ok(hooklessReparent.warnings.some((warning) => warning.includes('note reparent hook is unavailable')), hooklessReparent.warnings.join('\n'));

/* ------------------- §3 notes-store tombstones + queue ------------------ */
const docNotesT = 'doc-pt11notes001';
const notesDirT = path.join(room, docNotesT);
await fsp.mkdir(notesDirT, { recursive: true });
const noteStoreT = createNoteStore({ resolveDocDir: async () => notesDirT, log: () => {} });
const noteRoot = await noteStoreT.createRoot(docNotesT, { seed: { quote: '并发根' } });
assert.equal(noteRoot.deleted, false);
const noteParent = await noteStoreT.createNode(docNotesT, { rootId: noteRoot.id, title: '父节点' });
const noteChild = await noteStoreT.createNode(docNotesT, { rootId: noteRoot.id, parentId: noteParent.id, title: '子节点' });
assert.equal(await noteStoreT.markDeleted(docNotesT, noteChild.id, { at: '2026-03-01T00:00:00.000Z', by: 'tester', reason: '测试删除' }), true);
assert.equal(await noteStoreT.get(docNotesT, noteChild.id), null, 'deleted note reads as null by default');
const deletedNote = await noteStoreT.get(docNotesT, noteChild.id, { includeDeleted: true });
assert.equal(deletedNote.deleted, true);
assert.equal(deletedNote.deletedAt, '2026-03-01T00:00:00.000Z');
const defaultList = await noteStoreT.list(docNotesT);
assert.ok(!defaultList.roots.flatMap((root) => root.nodes).some((node) => node.id === noteChild.id));
const allList = await noteStoreT.list(docNotesT, { includeDeleted: true });
assert.ok(allList.roots.flatMap((root) => root.nodes).some((node) => node.id === noteChild.id && node.deleted === true));
assert.equal(await noteStoreT.markDeleted(docNotesT, noteChild.id), true, 'tombstoning is idempotent');
assert.equal(await noteStoreT.markDeleted(docNotesT, 'note-missing0001'), false);
await assert.rejects(
  () => noteStoreT.createNode(docNotesT, { rootId: noteRoot.id, parentId: noteChild.id, title: '不该创建' }),
  (error) => error.status === 409 && error.message.includes('parent note is deleted'),
);
assert.equal(await noteStoreT.markRestored(docNotesT, noteChild.id), true);
assert.equal((await noteStoreT.get(docNotesT, noteChild.id)).deleted, false);
assert.equal(await noteStoreT.updateParent(docNotesT, noteChild.id, noteRoot.id), true);
const childFile = path.join(notesDirT, 'notes', noteRoot.id, 'nodes', `${noteChild.id}.json`);
assert.equal(JSON.parse(await fsp.readFile(childFile, 'utf8')).parentId, noteRoot.id);
assert.equal(await noteStoreT.updateParent(docNotesT, noteChild.id, noteParent.id), true);
assert.equal(await noteStoreT.updateParent(docNotesT, 'note-missing0001', noteRoot.id), false);
assert.equal(await noteStoreT.updateParent(docNotesT, noteChild.id, 'note-missing0001'), false);
const otherRoot = await noteStoreT.createRoot(docNotesT, { title: '另一个根' });
assert.equal(await noteStoreT.updateParent(docNotesT, noteChild.id, otherRoot.id), false, 'cross-root reparent is refused');
assert.equal(await noteStoreT.updateParent(docNotesT, noteRoot.id, otherRoot.id), true, 'root records need no parent write');
// Concurrent writes: 18 parallel note creations (same root.json + distinct node
// files) must produce complete JSON with no EPERM/ENOENT crashes.
const concurrent = await Promise.all(Array.from({ length: 18 }, (_value, index) => noteStoreT.createNode(docNotesT, {
  rootId: noteRoot.id,
  title: `并发-${index}`,
})));
assert.equal(new Set(concurrent.map((note) => note.id)).size, 18, 'every concurrent note gets a distinct id');
const nodeFilesAfter = await fsp.readdir(path.join(notesDirT, 'notes', noteRoot.id, 'nodes'));
assert.equal(nodeFilesAfter.length, 20, '18 concurrent notes + parent + child');
for (const note of concurrent) {
  const parsed = JSON.parse(await fsp.readFile(path.join(notesDirT, 'notes', noteRoot.id, 'nodes', `${note.id}.json`), 'utf8'));
  assert.equal(parsed.id, note.id);
  assert.equal(parsed.title, note.title);
}
assert.equal(JSON.parse(await fsp.readFile(path.join(notesDirT, 'notes', noteRoot.id, 'root.json'), 'utf8')).id, noteRoot.id);
// 18 parallel title writes to the SAME note file stay atomic and complete.
const titles = await Promise.all(Array.from({ length: 18 }, (_value, index) => noteStoreT.updateTitle(docNotesT, noteChild.id, `并发标题-${index}`)));
assert.equal(titles.every(Boolean), true);
const finalChild = JSON.parse(await fsp.readFile(childFile, 'utf8'));
assert.ok(finalChild.title.startsWith('并发标题-'), 'the last title write wins with complete JSON');
assert.equal(finalChild.id, noteChild.id);
// 18 parallel tombstones of the same note are idempotent and leave valid JSON.
const tombstoneResults = await Promise.all(Array.from({ length: 18 }, () => noteStoreT.markDeleted(docNotesT, noteChild.id, { by: 'test' })));
assert.equal(tombstoneResults.every(Boolean), true);
assert.equal(JSON.parse(await fsp.readFile(childFile, 'utf8')).deleted, true);

/* ============================================================================
 * PT-13 §2: graph-context strict byte budget (G5), snapshot reuse / retention /
 * GC (G6) and workScene clipping instead of 413 (M7). Additive — every
 * PT-08/PT-11 assertion above must keep passing unchanged.
 * ========================================================================== */
const pt13Root = await fsp.mkdtemp(path.join(root, 'pt13-'));
const pt13Logs = [];
const pt13ResolveDocDir = async (documentId) => {
  const dir = path.join(pt13Root, String(documentId));
  await fsp.mkdir(dir, { recursive: true });
  return dir;
};
const pt13Graph = createGraph({
  resolveDocDir: pt13ResolveDocDir,
  resolveNotes: async () => ({ roots: [] }),
  log: (line) => pt13Logs.push(String(line)),
});

/** Build an in-memory parent chain: layers[0] is the direct parent. */
function pt13ContextFixture(layerSpecs) {
  const startId = 'note-p13start0001';
  const nodes = {
    [startId]: {
      id: startId, rootId: startId, kind: 'note', title: '当前节点', sessionId: '',
      workScene: { objective: '', selection: null, artifacts: [], lastAssistant: '' },
      snapshotId: null, createdAt: '2026-01-01', updatedAt: '2026-01-01',
    },
  };
  const edges = {};
  let childId = startId;
  for (let index = 0; index < layerSpecs.length; index += 1) {
    const spec = layerSpecs[index];
    const parentId = `note-p13parent${String(index).padStart(3, '0')}`;
    nodes[parentId] = {
      id: parentId, rootId: parentId,
      kind: index === layerSpecs.length - 1 ? 'root' : 'note',
      title: spec.title ?? `父层${index}`,
      sessionId: '',
      workScene: spec.scene ?? { objective: '', selection: null, artifacts: [], lastAssistant: '' },
      ...(spec.deleted === true ? { deleted: true } : {}),
      createdAt: '2026-01-01', updatedAt: '2026-01-01',
    };
    edges[`edge-p13${index}`] = { id: `edge-p13${index}`, from: parentId, to: childId, type: 'selection', delta: spec.delta ?? null };
    childId = parentId;
  }
  return {
    data: { version: 1, docId: 'doc-pt13ctx0001', updatedAt: '2026-01-01T00:00:00.000Z', nodes, edges, snapshots: {}, warnings: [] },
    startId,
  };
}
const p13Cjk = (count, char = '目') => char.repeat(count);

// (1a) Normal 1–2 layer context stays readable AND includes header/separator
// exactly once: the returned text is byte-identical to the expected wire form.
const p13Normal = pt13ContextFixture([
  { title: '第一层', scene: { objective: '研究 RLHF', selection: { quote: '引用句子' }, artifacts: [{ name: 'a.md' }], lastAssistant: '上轮结论' } },
  { title: '根层', scene: { objective: '根目标', selection: null, artifacts: [], lastAssistant: '' } },
]);
const p13NormalCtx = pt13Graph.formatContext(p13Normal.data, p13Normal.startId);
assert.ok(p13NormalCtx, 'a normal parent chain produces graph context');
assert.equal(p13NormalCtx.layers, 2);
assert.equal(p13NormalCtx.truncated, false);
assert.equal(p13NormalCtx.droppedLayers, 0);
assert.equal(p13NormalCtx.bytes, Buffer.byteLength(p13NormalCtx.text, 'utf8'));
assert.ok(p13NormalCtx.bytes <= 5000);
assert.equal(
  p13NormalCtx.text,
  '[graph-context]\n父节点: 第一层\n目标: 研究 RLHF\n上轮结论: 上轮结论\n引用: 引用句子\n产物: a.md\n---\n父节点: 根层\n目标: 根目标',
  'the header and every separator are part of the exact context text',
);

// (1b) A combination tuned just under the cap: full blocks are kept (no cut) and
// `bytes` is exactly the UTF-8 size including header/separators.
const p13Near = pt13ContextFixture([
  { title: '近预算层甲', scene: { objective: p13Cjk(260), selection: { quote: p13Cjk(260) }, artifacts: [], lastAssistant: p13Cjk(260) } },
  { title: '近预算层乙', scene: { objective: p13Cjk(260), selection: { quote: p13Cjk(260) }, artifacts: [], lastAssistant: p13Cjk(260) } },
]);
const p13NearCtx = pt13Graph.formatContext(p13Near.data, p13Near.startId);
assert.ok(p13NearCtx);
assert.equal(p13NearCtx.bytes, Buffer.byteLength(p13NearCtx.text, 'utf8'));
assert.ok(p13NearCtx.bytes <= 5000, `near-budget context must honour the hard cap (${p13NearCtx.bytes})`);
assert.ok(p13NearCtx.bytes > 4500, `near-budget context should sit close to the cap (${p13NearCtx.bytes})`);
assert.equal(p13NearCtx.truncated, false, 'two blocks that fit are not marked truncated');
assert.equal(p13NearCtx.layers, 2);

// (1b2) Exact 5000-byte boundary: a single full block is composed so the wire
// text (header included) is exactly 5000 bytes → returned verbatim; adding one
// more 3-byte character makes the *block* fit 5000 but the header push the text
// to 5003 → it must be truncated instead of overrunning (the old budget code
// counted block bytes only and would have returned 5003).
const p13BoundaryNames = Array.from({ length: 8 }, () => 'x'.repeat(120));
const p13BoundaryPart = (objectiveChars) => [
  '父节点: 边界',
  `目标: ${'目'.repeat(objectiveChars)}`,
  `上轮结论: ${'答'.repeat(700)}`,
  `引用: ${'引'.repeat(500)}`,
  `产物: ${p13BoundaryNames.join(', ')}`,
].join('\n');
let p13BoundaryLen = -1;
for (let chars = 0; chars < 400; chars += 1) {
  if (Buffer.byteLength(`[graph-context]\n${p13BoundaryPart(chars)}`, 'utf8') === 5000) {
    p13BoundaryLen = chars;
    break;
  }
}
assert.ok(p13BoundaryLen >= 0, 'the test oracle must compose an exact 5000-byte context');
const p13BoundaryScene = (objectiveChars) => ({
  objective: '目'.repeat(objectiveChars),
  selection: { quote: '引'.repeat(500) },
  artifacts: p13BoundaryNames.map((name) => ({ name })),
  lastAssistant: '答'.repeat(700),
});
const p13Boundary = pt13ContextFixture([{ title: '边界', scene: p13BoundaryScene(p13BoundaryLen) }]);
const p13BoundaryCtx = pt13Graph.formatContext(p13Boundary.data, p13Boundary.startId);
assert.ok(p13BoundaryCtx);
assert.equal(p13BoundaryCtx.bytes, 5000, 'the exact-boundary context fills the 5000-byte budget');
assert.equal(p13BoundaryCtx.bytes, Buffer.byteLength(p13BoundaryCtx.text, 'utf8'));
assert.equal(p13BoundaryCtx.truncated, false);
assert.equal(p13BoundaryCtx.text, `[graph-context]\n${p13BoundaryPart(p13BoundaryLen)}`, 'header bytes are part of the exact wire text');
const p13OverBoundary = pt13ContextFixture([{ title: '边界', scene: p13BoundaryScene(p13BoundaryLen + 1) }]);
const p13OverBoundaryCtx = pt13Graph.formatContext(p13OverBoundary.data, p13OverBoundary.startId);
assert.ok(p13OverBoundaryCtx);
assert.equal(p13OverBoundaryCtx.bytes, Buffer.byteLength(p13OverBoundaryCtx.text, 'utf8'));
assert.ok(p13OverBoundaryCtx.bytes <= 5000, `the header must count: got ${p13OverBoundaryCtx.bytes} bytes`);
assert.equal(p13OverBoundaryCtx.truncated, true, 'a block that only overflows once the header is counted is truncated');
assert.ok(p13OverBoundaryCtx.text.includes('…[truncated]'));
assert.notEqual(p13OverBoundaryCtx.text, `[graph-context]\n${p13BoundaryPart(p13BoundaryLen + 1)}`);

// (1c) One oversized ancestor: the title line + priority fields survive and the
// block ends with the truncation marker (the old code returned an empty header).
const p13Huge = pt13ContextFixture([{
  title: '超大父层',
  scene: {
    objective: p13Cjk(400),
    selection: { quote: p13Cjk(500) },
    artifacts: Array.from({ length: 8 }, (_value, index) => ({ name: `产物${index}.md` })),
    lastAssistant: p13Cjk(700),
  },
  delta: { quote: p13Cjk(200) },
}]);
const p13HugeCtx = pt13Graph.formatContext(p13Huge.data, p13Huge.startId);
assert.ok(p13HugeCtx, 'an oversized single ancestor still yields context');
assert.ok(p13HugeCtx.text.length > 20);
assert.ok(p13HugeCtx.text.startsWith('[graph-context]\n父节点: 超大父层'), p13HugeCtx.text.slice(0, 80));
assert.ok(p13HugeCtx.text.includes('目标: '), 'the highest-priority field is kept');
assert.ok(p13HugeCtx.text.includes('上轮结论: '));
assert.ok(p13HugeCtx.text.includes('引用: '));
assert.ok(p13HugeCtx.text.includes('…[truncated]'), 'the cut block ends with the truncation marker');
assert.ok(!p13HugeCtx.text.includes('边传递'), 'the lowest-priority field is dropped first');
assert.equal(p13HugeCtx.truncated, true);
assert.equal(p13HugeCtx.layers, 1);
assert.equal(p13HugeCtx.droppedLayers, 0);
assert.equal(p13HugeCtx.bytes, Buffer.byteLength(p13HugeCtx.text, 'utf8'));
assert.ok(p13HugeCtx.bytes <= 5000, `hard cap violated (${p13HugeCtx.bytes})`);

// (1d) Four mixed oversized layers: every ancestor keeps at least its title line
// (no starvation) even though the head blocks are cut hard.
const p13Mixed = pt13ContextFixture(Array.from({ length: 4 }, (_value, index) => ({
  title: `混合层${index}`,
  scene: { objective: p13Cjk(400), selection: { quote: p13Cjk(500) }, artifacts: [], lastAssistant: p13Cjk(700) },
  delta: { stage: 'x'.repeat(300) },
})));
const p13MixedCtx = pt13Graph.formatContext(p13Mixed.data, p13Mixed.startId);
assert.ok(p13MixedCtx);
assert.equal(p13MixedCtx.layers, 4, 'all four ancestor layers are represented');
assert.equal(p13MixedCtx.droppedLayers, 0, 'no ancestor layer is starved by the oversized head');
assert.equal(p13MixedCtx.truncated, true);
for (let index = 0; index < 4; index += 1) {
  assert.ok(p13MixedCtx.text.includes(`父节点: 混合层${index}`), `layer ${index} must keep its title line`);
}
assert.ok(p13MixedCtx.text.includes('…[truncated]'));
assert.equal(p13MixedCtx.bytes, Buffer.byteLength(p13MixedCtx.text, 'utf8'));
assert.ok(p13MixedCtx.bytes <= 5000, `hard cap violated (${p13MixedCtx.bytes})`);

// (1e) Tombstone ancestor: the deleted title line counts against the budget and
// the walk still continues to the live ancestor above it.
const p13Tomb = pt13ContextFixture([
  { title: '已删中间层', deleted: true },
  { title: '存活根层', scene: { objective: '存活目标', selection: null, artifacts: [], lastAssistant: '' } },
]);
const p13TombCtx = pt13Graph.formatContext(p13Tomb.data, p13Tomb.startId);
assert.ok(p13TombCtx);
assert.equal(p13TombCtx.layers, 2);
assert.ok(p13TombCtx.text.includes('已删除父节点: 已删中间层'));
assert.ok(p13TombCtx.text.includes('父节点: 存活根层'));
assert.ok(p13TombCtx.text.includes('目标: 存活目标'));
assert.equal(p13TombCtx.bytes, Buffer.byteLength(p13TombCtx.text, 'utf8'));
assert.ok(p13TombCtx.bytes <= 5000);

// (1f) No parent chain → null.
const p13NoParent = pt13ContextFixture([]);
assert.equal(pt13Graph.formatContext(p13NoParent.data, p13NoParent.startId), null);
assert.equal(pt13Graph.formatContext(p13NoParent.data, 'note-missing0001'), null);

/* ------------------- (2) snapshot reuse / retention / GC ------------------ */
const p13Scene = (version) => ({
  objective: `目标-${version}`,
  selection: { quote: `引用-${version}` },
  artifacts: [],
  lastAssistant: `结论-${version}`,
});
const p13ReadGraphJson = async (documentId) => JSON.parse(await fsp.readFile(path.join(pt13Root, documentId, 'graph', 'graph.json'), 'utf8'));
const p13GraphJson = (documentId) => path.join(pt13Root, documentId, 'graph', 'graph.json');
const p13SnapshotDir = (documentId) => path.join(pt13Root, documentId, 'graph', 'snapshots');
const p13FileCount = async (dir) => fsp.readdir(dir).then((entries) => entries.length).catch(() => 0);
const p13Exists = async (file) => fsp.stat(file).then(() => true).catch(() => false);
const p13SnapshotFile = (documentId, index, id) => path.join(p13SnapshotDir(documentId), `${index.snapshots[id].hash}.json`);
const p13CreateSnapGraph = (overrides = {}) => createGraph({
  resolveDocDir: pt13ResolveDocDir,
  resolveNotes: async () => ({ roots: [] }),
  log: () => {},
  ...overrides,
});

// (2a) Two syncs of identical content → no new snapshot entry and no graph.json
// rewrite at all (byte stable); changed content → exactly one new snapshot.
const p13DocSnap = 'doc-pt13snap0001';
const p13GraphSnap = p13CreateSnapGraph();
const p13NoteSnap = { id: 'note-p13snap0001', rootId: 'root-p13snap0001', kind: 'note', title: '快照节点', sessionId: 'note-p13snap' };
const p13FirstSync = await p13GraphSnap.syncNode(p13DocSnap, { ...p13NoteSnap, workScene: p13Scene(1) });
assert.ok(p13FirstSync.snapshotId.startsWith('snap_'));
assert.equal(p13FirstSync.reused, false);
let p13SnapIndex = await p13ReadGraphJson(p13DocSnap);
assert.equal(Object.keys(p13SnapIndex.snapshots).length, 1);
assert.equal(await p13FileCount(p13SnapshotDir(p13DocSnap)), 1);
assert.match(p13SnapIndex.nodes[p13NoteSnap.id].snapshotSignature, /^[a-f0-9]{64}$/);
assert.deepEqual(p13SnapIndex.nodes[p13NoteSnap.id].snapshotIds, [p13FirstSync.snapshotId]);
const p13BytesAfterFirstSync = await fsp.readFile(p13GraphJson(p13DocSnap), 'utf8');
const p13SecondSync = await p13GraphSnap.syncNode(p13DocSnap, { ...p13NoteSnap, workScene: p13Scene(1) });
assert.equal(p13SecondSync.reused, true, 'identical content reuses the snapshot');
assert.equal(p13SecondSync.snapshotId, p13FirstSync.snapshotId);
assert.equal(p13SecondSync.saved, false, 'an unchanged sync is a no-op write');
p13SnapIndex = await p13ReadGraphJson(p13DocSnap);
assert.equal(Object.keys(p13SnapIndex.snapshots).length, 1, 'identical sync adds no graph.json snapshot entry');
assert.equal(await p13FileCount(p13SnapshotDir(p13DocSnap)), 1, 'identical sync writes no snapshot file');
assert.equal(await fsp.readFile(p13GraphJson(p13DocSnap), 'utf8'), p13BytesAfterFirstSync, 'identical sync keeps graph.json byte-stable');
const p13ThirdSync = await p13GraphSnap.syncNode(p13DocSnap, { ...p13NoteSnap, workScene: p13Scene(2) });
assert.equal(p13ThirdSync.reused, false, 'changed content takes a new snapshot');
assert.notEqual(p13ThirdSync.snapshotId, p13FirstSync.snapshotId);
p13SnapIndex = await p13ReadGraphJson(p13DocSnap);
assert.equal(Object.keys(p13SnapIndex.snapshots).length, 2);
assert.deepEqual(p13SnapIndex.nodes[p13NoteSnap.id].snapshotIds, [p13ThirdSync.snapshotId, p13FirstSync.snapshotId]);
assert.equal(p13SnapIndex.nodes[p13NoteSnap.id].snapshotId, p13ThirdSync.snapshotId);

// (2b) snapshotIds keeps the newest 8; the index/files are GC'd to that bound.
let p13LatestSnapshot = p13ThirdSync.snapshotId;
for (let version = 3; version <= 12; version += 1) {
  const synced = await p13GraphSnap.syncNode(p13DocSnap, { ...p13NoteSnap, workScene: p13Scene(version) });
  assert.equal(synced.reused, false);
  p13LatestSnapshot = synced.snapshotId;
}
p13SnapIndex = await p13ReadGraphJson(p13DocSnap);
const p13Retained = p13SnapIndex.nodes[p13NoteSnap.id];
assert.equal(p13Retained.snapshotIds.length, 8, 'per-node retention keeps exactly 8 snapshot ids');
assert.equal(p13Retained.snapshotIds[0], p13LatestSnapshot, 'snapshotIds is newest first');
assert.equal(p13Retained.snapshotId, p13LatestSnapshot);
assert.equal(new Set(p13Retained.snapshotIds).size, 8);
assert.ok(Object.keys(p13SnapIndex.snapshots).length <= 8, `snapshot index is bounded (${Object.keys(p13SnapIndex.snapshots).length})`);
assert.ok((await p13FileCount(p13SnapshotDir(p13DocSnap))) <= 8, 'snapshot files are bounded');
for (const id of p13Retained.snapshotIds) assert.ok(p13SnapIndex.snapshots[id], `retained snapshot ${id} stays indexed`);
assert.ok(p13SnapIndex.warnings.some((warning) => warning.includes('pruned')), 'snapshot GC writes a graph.json warning');

// (2c) takeSnapshot of unchanged content is a reuse, not a new index entry.
const p13BeforeTake = await p13ReadGraphJson(p13DocSnap);
const p13TakeReuse = await p13GraphSnap.applyPatch(p13DocSnap, { ops: [{ op: 'takeSnapshot', noteId: p13NoteSnap.id }] });
assert.equal(p13TakeReuse.results[0].reused, true);
assert.equal(p13TakeReuse.results[0].snapshotId, p13LatestSnapshot);
const p13AfterTake = await p13ReadGraphJson(p13DocSnap);
assert.deepEqual(Object.keys(p13AfterTake.snapshots).sort(), Object.keys(p13BeforeTake.snapshots).sort(), 'takeSnapshot reuse adds no index entry');

// (2d) Edge exchange snapshots (base/child) are protected from the GC.
const p13DocRef = 'doc-pt13snapref1';
const p13GraphRef = p13CreateSnapGraph();
const p13RootRef = { id: 'root-p13ref000001', rootId: 'root-p13ref000001', kind: 'root', title: '引用根', sessionId: 'note-p13ref-root' };
const p13ChildRef = { id: 'note-p13refchild01', rootId: 'root-p13ref000001', kind: 'note', title: '引用子', sessionId: 'note-p13ref-child' };
await p13GraphRef.syncNode(p13DocRef, { ...p13RootRef, workScene: p13Scene(1) });
await p13GraphRef.syncNode(p13DocRef, { ...p13ChildRef, workScene: p13Scene(1) });
const p13RefEdgeResult = await p13GraphRef.addChildEdge(p13DocRef, p13RootRef.id, {
  ...p13ChildRef,
  edge: { type: 'selection', payload: { quote: '引用子选区' } },
});
let p13RefIndex = await p13ReadGraphJson(p13DocRef);
const p13RefEdge = p13RefIndex.edges[p13RefEdgeResult.edge.id];
assert.ok(p13RefEdge.baseSnapshot && p13RefEdge.childSnapshot);
const p13ProtectedBase = p13RefEdge.baseSnapshot;
const p13ProtectedChild = p13RefEdge.childSnapshot;
assert.ok(p13RefIndex.snapshots[p13ProtectedBase] && p13RefIndex.snapshots[p13ProtectedChild]);
const p13ProtectedBaseFile = p13SnapshotFile(p13DocRef, p13RefIndex, p13ProtectedBase);
const p13ProtectedChildFile = p13SnapshotFile(p13DocRef, p13RefIndex, p13ProtectedChild);
for (let version = 2; version <= 12; version += 1) {
  await p13GraphRef.syncNode(p13DocRef, { ...p13RootRef, workScene: p13Scene(version) });
}
p13RefIndex = await p13ReadGraphJson(p13DocRef);
const p13RefNode = p13RefIndex.nodes[p13RootRef.id];
assert.ok(p13RefNode.snapshotIds.length <= 8);
assert.ok(p13RefIndex.snapshots[p13ProtectedBase], 'edge baseSnapshot survives the retention GC');
assert.ok(p13RefIndex.snapshots[p13ProtectedChild], 'edge childSnapshot survives the retention GC');
assert.equal(await p13Exists(p13ProtectedBaseFile), true, 'the protected base snapshot file is kept');
assert.equal(await p13Exists(p13ProtectedChildFile), true, 'the protected child snapshot file is kept');
assert.ok(p13RefIndex.snapshots[p13RefNode.snapshotId], 'the current node snapshot survives');

// (2e) pruneSnapshots boundaries (explicit seam): 12 historical entries for one
// node + an orphan entry+file + protected refs → per-node overflow/orphan are
// deleted with their files; node.snapshotId/snapshotIds and edge refs stay.
const { data: p13GcData, paths: p13GcPaths } = await p13GraphRef.load(p13DocRef);
const p13GcNode = p13GcData.nodes[p13RootRef.id];
const p13FakeIds = [];
const p13FakeHashes = [];
for (let index = 0; index < 12; index += 1) {
  const hash = `${index.toString(16).padStart(2, '0')}${'ab'.repeat(31)}`;
  const id = `snap_${hash.slice(0, 16)}`;
  p13FakeIds.push(id);
  p13FakeHashes.push(hash);
  p13GcData.snapshots[id] = { id, hash, bytes: 10, createdAt: `2020-01-01T00:00:${String(index).padStart(2, '0')}.000Z` };
  await fsp.writeFile(path.join(p13GcPaths.snapshots, `${hash}.json`), '{"fake":true}\n', 'utf8');
}
p13GcNode.snapshotId = p13FakeIds[0];
p13GcNode.snapshotIds = [...p13FakeIds];
const p13OrphanHash = 'f'.repeat(64);
const p13OrphanId = `snap_${p13OrphanHash.slice(0, 16)}`;
p13GcData.snapshots[p13OrphanId] = { id: p13OrphanId, hash: p13OrphanHash, bytes: 5, createdAt: '2019-01-01T00:00:00.000Z' };
await fsp.writeFile(path.join(p13GcPaths.snapshots, `${p13OrphanHash}.json`), '{"orphan":true}\n', 'utf8');
const p13PruneResult = await p13GraphRef.pruneSnapshots(p13GcData, p13GcPaths);
assert.ok(p13PruneResult.removed >= 5, `prune removes per-node overflow + orphans (${p13PruneResult.removed})`);
assert.equal(p13PruneResult.kept, Object.keys(p13GcData.snapshots).length);
assert.deepEqual(p13GcNode.snapshotIds, p13FakeIds.slice(0, 8), 'the node keeps its newest 8 historical ids');
for (const id of p13FakeIds.slice(0, 8)) assert.ok(p13GcData.snapshots[id], `retained ${id} stays indexed`);
for (const id of p13FakeIds.slice(8)) assert.equal(p13GcData.snapshots[id], undefined, `overflow ${id} is pruned`);
assert.equal(p13GcData.snapshots[p13OrphanId], undefined, 'the unreferenced orphan entry is pruned');
assert.equal(p13GcData.snapshots[p13ProtectedBase]?.hash, p13RefIndex.snapshots[p13ProtectedBase]?.hash, 'the referenced edge base snapshot is never pruned');
assert.ok(p13GcData.snapshots[p13ProtectedChild], 'the referenced edge child snapshot is never pruned');
assert.equal(p13GcNode.snapshotId, p13FakeIds[0], 'the current snapshot id is protected');
assert.equal(await p13Exists(path.join(p13GcPaths.snapshots, `${p13FakeHashes[11]}.json`)), false, 'pruned overflow file is deleted');
assert.equal(await p13Exists(path.join(p13GcPaths.snapshots, `${p13OrphanHash}.json`)), false, 'pruned orphan file is deleted');
assert.equal(await p13Exists(path.join(p13GcPaths.snapshots, `${p13FakeHashes[0]}.json`)), true, 'retained snapshot file is kept');

// (2f) Injected maxTotal caps the whole index (small seam instead of 600 entries).
const p13DocMax = 'doc-pt13snapmax1';
const p13GraphMax = p13CreateSnapGraph({ snapshotRetention: { keepPerNode: 8, maxTotal: 4 } });
assert.deepEqual(p13GraphMax.snapshotRetention, { keepPerNode: 8, maxTotal: 4 });
const p13MaxNodeIds = ['note-p13max0000001', 'note-p13max0000002', 'note-p13max0000003'];
for (const nodeId of p13MaxNodeIds) {
  await p13GraphMax.syncNode(p13DocMax, { id: nodeId, rootId: 'root-p13maxroot01', kind: 'note', title: nodeId, sessionId: `note-${nodeId}`, workScene: p13Scene(1) });
}
for (let version = 2; version <= 3; version += 1) {
  for (const nodeId of p13MaxNodeIds) {
    await p13GraphMax.syncNode(p13DocMax, { id: nodeId, rootId: 'root-p13maxroot01', kind: 'note', title: nodeId, sessionId: `note-${nodeId}`, workScene: p13Scene(version) });
  }
}
const p13MaxIndex = await p13ReadGraphJson(p13DocMax);
assert.ok(Object.keys(p13MaxIndex.snapshots).length <= 4, `maxTotal caps the index (${Object.keys(p13MaxIndex.snapshots).length})`);
assert.ok((await p13FileCount(p13SnapshotDir(p13DocMax))) <= 4, 'maxTotal caps the snapshot files');
for (const nodeId of p13MaxNodeIds) {
  assert.ok(p13MaxIndex.snapshots[p13MaxIndex.nodes[nodeId].snapshotId], `current snapshot of ${nodeId} survives the total cap`);
}
assert.ok(p13MaxIndex.warnings.some((warning) => warning.includes('pruned')), 'the capped GC records a warning');

/* -------------------- (3) workScene clipping (no 413) -------------------- */
const p13DocScene = 'doc-pt13scene001';
const p13SceneLogs = [];
const p13GraphScene = createGraph({
  resolveDocDir: pt13ResolveDocDir,
  resolveNotes: async () => ({ roots: [] }),
  log: (line) => p13SceneLogs.push(String(line)),
});
const p13HugeScene = {
  objective: p13Cjk(5000),
  selection: {
    quote: p13Cjk(5000),
    sentenceIds: Array.from({ length: 60 }, (_value, index) => `s${index}`.repeat(30)),
    pairId: 'p'.repeat(200),
    page: 3,
  },
  artifacts: Array.from({ length: 30 }, (_value, index) => ({ name: `${p13Cjk(150, '名')}-${index}.md`, bytes: index, kind: 'file' })),
  lastAssistant: p13Cjk(5000, '答'),
};
const p13SceneSync = await p13GraphScene.syncNode(p13DocScene, {
  id: 'note-p13scene0001', rootId: 'root-p13scene0001', kind: 'note', title: '裁剪节点', sessionId: 'note-p13scene', workScene: p13HugeScene,
});
assert.ok(p13SceneSync.snapshotId.startsWith('snap_'), 'an oversized workScene is clipped, not rejected with 413');
const p13StoredScene = (await p13GraphScene.load(p13DocScene)).data.nodes['note-p13scene0001'].workScene;
assert.ok(Buffer.byteLength(JSON.stringify(p13StoredScene), 'utf8') <= 32 * 1024, 'stored workScene serializes to ≤32KB');
assert.ok(p13StoredScene.objective.length <= 2001, `objective is clipped (${p13StoredScene.objective.length})`);
assert.ok(p13StoredScene.selection.quote.length <= 4001, `quote is clipped (${p13StoredScene.selection.quote.length})`);
assert.ok(p13StoredScene.lastAssistant.length <= 4001);
assert.ok(p13StoredScene.artifacts.length <= 20, `artifacts are capped at 20 (${p13StoredScene.artifacts.length})`);
for (const artifact of p13StoredScene.artifacts) assert.ok(artifact.name.length <= 120, `artifact names are capped at 120 (${artifact.name.length})`);
assert.ok(p13SceneLogs.some((line) => line.includes('workScene') && line.includes('trim')), `workScene trimming is logged (${p13SceneLogs.join(' | ')})`);

// The GraphPatch setWorkScene path clamps the same way instead of returning 413.
const p13ScenePatch = await p13GraphScene.applyPatch(p13DocScene, {
  ops: [{ op: 'setWorkScene', noteId: 'note-p13scene0001', workScene: { ...p13HugeScene, objective: `P-${p13HugeScene.objective}` } }],
});
assert.equal(p13ScenePatch.ok, true);
const p13PatchedScene = (await p13GraphScene.load(p13DocScene)).data.nodes['note-p13scene0001'].workScene;
assert.ok(Buffer.byteLength(JSON.stringify(p13PatchedScene), 'utf8') <= 32 * 1024, 'patched workScene serializes to ≤32KB');
assert.ok(p13PatchedScene.artifacts.length <= 20);
for (const artifact of p13PatchedScene.artifacts) assert.ok(artifact.name.length <= 120);
assert.ok(p13SceneLogs.filter((line) => line.includes('workScene') && line.includes('trim')).length >= 2, 'both sync and patch report the trim');

console.log('PT-13 graph-context budget / snapshot lifecycle / workScene clipping ok');

/* ============================================================================
 * PT-15 §4.3: edge labels + updateEdge (additive, audited, old-data safe).
 * ========================================================================== */
const pt15Root = await fsp.mkdtemp(path.join(os.tmpdir(), 'pt-graph15-'));
const pt15ResolveDocDir = async (documentId) => {
  const dir = path.join(pt15Root, String(documentId));
  await fsp.mkdir(dir, { recursive: true });
  return dir;
};
const pt15Audit = createAudit({ resolveDocDir: pt15ResolveDocDir, log: () => {} });
const pt15Graph = createGraph({
  resolveDocDir: pt15ResolveDocDir,
  resolveNotes: async () => ({ roots: [] }),
  audit: pt15Audit,
  log: () => {},
});
const pt15Doc = 'doc-pt15labels001';
const pt15 = { r: 'root-pt15root0001', a: 'note-pt15a000001', b: 'note-pt15b000001', c: 'note-pt15c000001' };
for (const nodeId of Object.values(pt15)) {
  const isRoot = nodeId.startsWith('root-');
  await pt15Graph.syncNode(pt15Doc, {
    id: nodeId,
    rootId: isRoot ? nodeId : pt15.r,
    kind: isRoot ? 'root' : 'note',
    title: `PT15-${nodeId.slice(-4)}`,
    sessionId: `note-pt15-${nodeId.slice(-4)}`,
    workScene: { objective: `目标 ${nodeId.slice(-4)}`, artifacts: [], lastAssistant: '' },
  });
}
const pt15Cjk = (count) => '关'.repeat(count);

// (1) A plain addEdge defaults to label '' and every read path exposes the field.
const pt15EdgeA = `edge-${pt15.a}`;
const pt15EdgeB = `edge-${pt15.b}`;
const pt15EdgeC = `edge-${pt15.c}`;
const pt15AddA = await pt15Graph.applyPatch(pt15Doc, {
  ops: [{ op: 'addEdge', from: pt15.r, to: pt15.a, type: 'selection', id: pt15EdgeA, delta: { quote: '带 delta 的父边' } }],
});
assert.equal(pt15AddA.results[0].op, 'addEdge');
assert.equal(pt15AddA.results[0].label, '', 'addEdge returns the default empty label');
const pt15EdgeADefault = await pt15Graph.getEdge(pt15Doc, pt15EdgeA);
assert.equal(pt15EdgeADefault.label, '', 'addEdge without a label stores an empty label');
const pt15SummaryDefault = await pt15Graph.summary(pt15Doc);
assert.ok(pt15SummaryDefault.edges.every((edge) => typeof edge.label === 'string'), 'summary edges carry a label string');
assert.equal(pt15SummaryDefault.edges.find((edge) => edge.id === pt15EdgeA).label, '');
const pt15QueryDefault = await pt15Graph.query(pt15Doc, { start: pt15.r });
assert.ok(pt15QueryDefault.edges.every((edge) => typeof edge.label === 'string'), 'query edges carry a label string');
const pt15ExportDefault = await pt15Graph.exportGraph(pt15Doc);
assert.equal(pt15ExportDefault.graph.edges[pt15EdgeA].label, '', 'raw export edges carry the label');

// (2) addEdge accepts a label: single line, code-point clipped, public everywhere.
const pt15AddB = await pt15Graph.applyPatch(pt15Doc, {
  ops: [{ op: 'addEdge', from: pt15.r, to: pt15.b, type: 'selection', id: pt15EdgeB, label: '第一行\n第二行  关系' }],
});
assert.equal(pt15AddB.results[0].label, '第一行 第二行 关系', 'addEdge label is collapsed to one line');
const pt15LongLabel = await pt15Graph.applyPatch(pt15Doc, {
  ops: [{ op: 'addEdge', from: pt15.r, to: pt15.c, type: 'selection', id: pt15EdgeC, label: pt15Cjk(260) }],
});
const pt15LongStored = pt15LongLabel.results[0].label;
assert.equal(Array.from(pt15LongStored).length, 200, 'addEdge label is clipped to 200 code points (ellipsis included)');
assert.ok(pt15LongStored.endsWith('…'), 'a clipped label ends with the ellipsis marker');
const pt15EdgeBRead = await pt15Graph.getEdge(pt15Doc, pt15EdgeB);
assert.equal(pt15EdgeBRead.label, '第一行 第二行 关系', 'getEdge returns the stored label');
assert.equal((await pt15Graph.summary(pt15Doc)).edges.find((edge) => edge.id === pt15EdgeB).label, '第一行 第二行 关系');
assert.equal((await pt15Graph.exportGraph(pt15Doc)).graph.edges[pt15EdgeB].label, '第一行 第二行 关系');

// (3) updateEdge rewrites the label, returns the affected edge and writes an audit
// entry with the edge id + final label length. The checksum never covers label.
const pt15ChecksumBefore = (await pt15Graph.getEdge(pt15Doc, pt15EdgeA)).checksum;
const pt15AuditBefore = (await pt15Graph.auditRead(pt15Doc, { limit: 100 })).entries.length;
const pt15Update = await pt15Graph.applyPatch(pt15Doc, {
  ops: [{ op: 'updateEdge', edgeId: pt15EdgeA, label: '父节点给出方法与局限', reason: '手动补充关系' }],
});
assert.equal(pt15Update.ok, true);
assert.equal(pt15Update.results[0].op, 'updateEdge');
assert.equal(pt15Update.results[0].edgeId, pt15EdgeA);
assert.deepEqual(pt15Update.results[0].affected.edges, [pt15EdgeA], 'updateEdge reports the affected edge');
assert.ok(pt15Update.results[0].affected.nodes.includes(pt15.r));
const pt15EdgeAUpdated = await pt15Graph.getEdge(pt15Doc, pt15EdgeA);
assert.equal(pt15EdgeAUpdated.label, '父节点给出方法与局限');
assert.equal(pt15EdgeAUpdated.checksum, pt15ChecksumBefore, 'the edge checksum does not cover the additive label');
assert.equal((await pt15Graph.summary(pt15Doc)).edges.find((edge) => edge.id === pt15EdgeA).label, '父节点给出方法与局限');
assert.equal((await pt15Graph.query(pt15Doc, { start: pt15.r, relation: 'both', depth: 3 })).edges.find((edge) => edge.id === pt15EdgeA).label, '父节点给出方法与局限');
const pt15Journal = await pt15Graph.auditRead(pt15Doc, { limit: 100 });
assert.equal(pt15Journal.entries.length, pt15AuditBefore + 1, 'updateEdge appends exactly one audit entry');
const pt15UpdateEntry = pt15Journal.entries[0];
assert.equal(pt15UpdateEntry.op, 'updateEdge');
assert.equal(pt15UpdateEntry.detail.edgeId, pt15EdgeA, 'the audit detail names the edge');
assert.equal(pt15UpdateEntry.detail.labelLength, Array.from('父节点给出方法与局限').length, 'the audit detail records the label length');
assert.deepEqual(pt15UpdateEntry.target.edgeIds, [pt15EdgeA]);
assert.ok(pt15UpdateEntry.target.nodeIds.includes(pt15.r) && pt15UpdateEntry.target.nodeIds.includes(pt15.a));

// Clearing a label is an explicit empty-string update.
const pt15Clear = await pt15Graph.applyPatch(pt15Doc, {
  ops: [{ op: 'updateEdge', edgeId: pt15EdgeB, label: '' }],
});
assert.equal(pt15Clear.results[0].label, '');
assert.equal((await pt15Graph.getEdge(pt15Doc, pt15EdgeB)).label, '', 'an empty label clears the relation');

// (4) updateEdge error semantics: unknown edge 404, removed edge 409, bad label 400.
await assert.rejects(
  () => pt15Graph.applyPatch(pt15Doc, { ops: [{ op: 'updateEdge', edgeId: 'edge-pt15missing01', label: 'x' }] }),
  (error) => error.status === 404 && error.code === 'graph/edge-not-found',
  'updating an unknown edge is 404 graph/edge-not-found',
);
await assert.rejects(
  () => pt15Graph.applyPatch(pt15Doc, { ops: [{ op: 'updateEdge', edgeId: pt15EdgeC, label: 42 }] }),
  (error) => error.status === 400 && error.code === 'graph/invalid-label',
  'a non-string label is rejected with 400',
);
await pt15Graph.applyPatch(pt15Doc, { ops: [{ op: 'removeEdge', edgeId: pt15EdgeC, confirm: true }] });
await assert.rejects(
  () => pt15Graph.applyPatch(pt15Doc, { ops: [{ op: 'updateEdge', edgeId: pt15EdgeC, label: 'removed edge' }] }),
  (error) => error.status === 409 && error.code === 'graph/edge-removed',
  'updating a removed edge is 409 graph/edge-removed',
);

// (5) Agent scope: an agent may not edit an edge outside its own subtree.
await assert.rejects(
  () => pt15Graph.applyPatch(pt15Doc, { ops: [{ op: 'updateEdge', edgeId: pt15EdgeA, label: 'proxy' }] }, { actorKind: 'agent', actorNoteId: pt15.b }),
  (error) => error.status === 403 && error.code === 'graph/forbidden',
  'an agent cannot relabel an edge outside its subtree',
);

// (6) contextFor: the edge label wins over the raw delta and a label-only edge
// emits no empty "边传递" line. Existing delta-only blocks stay unchanged.
await pt15Graph.applyPatch(pt15Doc, {
  ops: [{ op: 'updateEdge', edgeId: pt15EdgeA, label: '关系标签优先' }],
});
await pt15Graph.applyPatch(pt15Doc, {
  ops: [{ op: 'updateEdge', edgeId: pt15EdgeB, label: '仅标签无边传递' }],
});
const pt15CtxA = await pt15Graph.contextFor(pt15Doc, pt15.a);
assert.ok(pt15CtxA.text.includes('关系: 关系标签优先'), 'contextFor prints the edge relation label');
assert.ok(pt15CtxA.text.indexOf('关系: 关系标签优先') < pt15CtxA.text.indexOf('边传递:'), 'the label precedes the raw delta line');
const pt15CtxB = await pt15Graph.contextFor(pt15Doc, pt15.b);
assert.ok(pt15CtxB.text.includes('关系: 仅标签无边传递'), 'a label-only edge reaches the context');
assert.ok(!pt15CtxB.text.includes('边传递:'), 'a label-only edge emits no empty delta line');
assert.ok(pt15CtxB.bytes <= 5000, 'the labelled context still respects the byte budget');

// (7) addChildEdge / backfill accept a label carried on the note edge.
const pt15Child = await pt15Graph.addChildEdge(pt15Doc, pt15.r, {
  id: 'note-pt15child001',
  rootId: pt15.r,
  title: '带标签子节点',
  sessionId: 'note-pt15child01',
  edge: { type: 'selection', label: '用户填写的关系', payload: { quote: '片段' } },
  seed: { quote: '片段' },
});
assert.equal(pt15Child.edge.label, '用户填写的关系', 'addChildEdge accepts the relation label on the note edge');
assert.equal((await pt15Graph.getEdge(pt15Doc, pt15Child.edge.id)).label, '用户填写的关系');

// (8) Old graph.json without any label reads as '' (no rewrite, no crash).
const pt15LegacyDoc = 'doc-pt15legacy001';
const pt15LegacyDir = path.join(pt15Root, pt15LegacyDoc, 'graph');
await fsp.mkdir(pt15LegacyDir, { recursive: true });
await fsp.writeFile(path.join(pt15LegacyDir, 'graph.json'), JSON.stringify({
  version: 1,
  docId: pt15LegacyDoc,
  updatedAt: '2026-01-01T00:00:00.000Z',
  nodes: {
    'root-pt15legacy01': { id: 'root-pt15legacy01', rootId: 'root-pt15legacy01', kind: 'root', title: '旧根', sessionId: '', workScene: { objective: '旧', selection: null, artifacts: [], lastAssistant: '' }, snapshotId: null, createdAt: '2026-01-01', updatedAt: '2026-01-01' },
    'note-pt15legacy01': { id: 'note-pt15legacy01', rootId: 'root-pt15legacy01', kind: 'note', title: '旧子', sessionId: '', workScene: { objective: '旧子', selection: null, artifacts: [], lastAssistant: '' }, snapshotId: null, createdAt: '2026-01-01', updatedAt: '2026-01-01' },
  },
  edges: {
    'edge-pt15legacy01': { id: 'edge-pt15legacy01', from: 'root-pt15legacy01', to: 'note-pt15legacy01', type: 'selection', baseSnapshot: null, delta: { legacy: true }, childSnapshot: null, workSceneBefore: null, workSceneAfter: null, transition: { kind: 'selection', summary: '' }, checksum: 'legacy', createdAt: '2026-01-01' },
  },
  snapshots: {},
  warnings: [],
}, null, 2), 'utf8');
const pt15LegacyGraph = createGraph({ resolveDocDir: pt15ResolveDocDir, resolveNotes: async () => ({ roots: [] }), log: () => {} });
const pt15LegacyRead = await pt15LegacyGraph.getEdge(pt15LegacyDoc, 'edge-pt15legacy01');
assert.equal(pt15LegacyRead.label, '', 'an old graph.json edge reads as an empty label');
assert.equal((await pt15LegacyGraph.summary(pt15LegacyDoc)).edges[0].label, '', 'old edges read as empty labels in summary');
assert.equal((await pt15LegacyGraph.exportGraph(pt15LegacyDoc)).graph.edges['edge-pt15legacy01'].label, '', 'old edges are normalized to empty labels in export');
const pt15LegacyUpdate = await pt15LegacyGraph.applyPatch(pt15LegacyDoc, {
  ops: [{ op: 'updateEdge', edgeId: 'edge-pt15legacy01', label: '旧图也能补标签' }],
});
assert.equal(pt15LegacyUpdate.results[0].label, '旧图也能补标签', 'an old edge accepts a label update');
assert.equal((await pt15LegacyGraph.getEdge(pt15LegacyDoc, 'edge-pt15legacy01')).label, '旧图也能补标签');
const pt15LegacyCtx = await pt15LegacyGraph.contextFor(pt15LegacyDoc, 'note-pt15legacy01');
assert.ok(pt15LegacyCtx.text.includes('关系: 旧图也能补标签'), 'old data keeps the label in context');
assert.ok(pt15LegacyCtx.text.includes('边传递:'), 'old data keeps its delta block when one exists');

console.log('PT-15 edge label / updateEdge / context priority / legacy data ok');

/* ============================================================================
 * PT-20: purgeNode — permanent removal of a tombstoned graph node.
 *
 * Covers the whole v1 contract: confirm/root/not-tombstoned guards, physical
 * node + incident edge (parent/reference) removal, one append-only audit entry
 * next to the untouched removeNode history, snapshot GC, the notePurge hook
 * (success / missing / throwing / "no backing note") and the backfill
 * non-resurrection guarantee.
 * ========================================================================== */
const pt20Root = await fsp.mkdtemp(path.join(root, 'pt20-'));
const pt20ResolveDocDir = async (documentId) => {
  const dir = path.join(pt20Root, String(documentId));
  await fsp.mkdir(dir, { recursive: true });
  return dir;
};

/* ---- (0) fixture: real note store so the purge/backfill loop is honest ---- */
const pt20Doc = 'doc-pt20purge01';
const pt20DocDir = await pt20ResolveDocDir(pt20Doc);
const pt20Audit = createAudit({ resolveDocDir: pt20ResolveDocDir, log: () => {} });
const pt20NoteStore = createNoteStore({ resolveDocDir: pt20ResolveDocDir, log: () => {} });
const pt20RootNote = await pt20NoteStore.createRoot(pt20Doc, { title: '永久移除根', seed: { quote: 'purge seed' } });
const pt20Leaf = await pt20NoteStore.createNode(pt20Doc, {
  rootId: pt20RootNote.id,
  parentId: pt20RootNote.id,
  title: '待永久移除',
  seed: { quote: 'purge leaf' },
  edge: { type: 'selection', payload: { quote: 'purge leaf' } },
});
const pt20Keep = await pt20NoteStore.createNode(pt20Doc, {
  rootId: pt20RootNote.id,
  parentId: pt20RootNote.id,
  title: '保留节点',
  seed: { quote: 'keep me' },
  edge: { type: 'reference', payload: { quote: 'keep me' } },
});
const pt20NotesDir = path.join(pt20DocDir, 'notes', pt20RootNote.id, 'nodes');
const pt20LeafFile = path.join(pt20NotesDir, `${pt20Leaf.id}.json`);
assert.ok(await fsp.stat(pt20LeafFile).then((stat) => stat.isFile()), 'fixture: the leaf note file exists');
const pt20Graph = createGraph({
  resolveDocDir: pt20ResolveDocDir,
  resolveNotes: async (documentId) => pt20NoteStore.list(documentId, { includeDeleted: true }),
  noteTombstone: async (documentId, noteId, payload = {}) => (payload?.deleted === false
    ? pt20NoteStore.markRestored(documentId, noteId)
    : pt20NoteStore.markDeleted(documentId, noteId, {
      at: payload?.at ?? null,
      by: payload?.by ?? null,
      reason: payload?.reason ?? null,
    })),
  notePurge: async (documentId, noteId) => pt20NoteStore.markPurged(documentId, noteId),
  audit: pt20Audit,
  log: () => {},
});
const pt20Backfill = await pt20Graph.backfill(pt20Doc);
assert.equal(pt20Backfill.added, 3, 'backfill creates the root and both child nodes');
// A reference edge is incident too and must be physically removed by the purge.
const pt20Reference = await pt20Graph.applyPatch(pt20Doc, {
  ops: [{ op: 'addReference', from: pt20Keep.id, to: pt20Leaf.id, delta: { why: 'purge reference' } }],
});
const pt20ReferenceEdgeId = pt20Reference.results[0].edgeId;
const pt20ParentEdgeId = `edge-${pt20Leaf.id}`;
const pt20ExportBefore = await pt20Graph.exportGraph(pt20Doc);
assert.ok(pt20ExportBefore.graph.nodes[pt20Leaf.id], 'fixture: the leaf node exists');
assert.equal(pt20ExportBefore.graph.nodes[pt20Leaf.id].deleted, false);
const pt20ChildSnapshotId = pt20ExportBefore.graph.nodes[pt20Leaf.id].snapshotId;
assert.ok(pt20ChildSnapshotId && pt20ExportBefore.graph.snapshots[pt20ChildSnapshotId], 'fixture: the leaf has a snapshot');
const pt20ChildSnapshotHash = pt20ExportBefore.graph.snapshots[pt20ChildSnapshotId].hash;
const pt20ChildSnapshotFile = path.join(pt20DocDir, 'graph', 'snapshots', `${pt20ChildSnapshotHash}.json`);
assert.ok(await fsp.stat(pt20ChildSnapshotFile).then((stat) => stat.isFile()), 'fixture: the leaf snapshot file exists');
assert.ok(pt20ExportBefore.graph.edges[pt20ParentEdgeId], 'fixture: the backfilled parent edge exists');
const pt20GraphFile = path.join(pt20DocDir, 'graph', 'graph.json');
const pt20AuditAfterFixture = await pt20Audit.summary(pt20Doc);
assert.equal(pt20AuditAfterFixture.count, 1, 'fixture: the reference-edge patch is audited');

/* ---- (1) guards: confirm / 404 / not tombstoned / root, no side effects ---- */
const pt20FileBeforeGuards = await fsp.readFile(pt20GraphFile, 'utf8');
await assert.rejects(
  () => pt20Graph.applyPatch(pt20Doc, { ops: [{ op: 'purgeNode', noteId: pt20Leaf.id }] }),
  (error) => error.status === 400 && error.code === 'graph/confirm-required',
  'purgeNode requires confirm:true',
);
await assert.rejects(
  () => pt20Graph.applyPatch(pt20Doc, { ops: [{ op: 'purgeNode', noteId: 'note-pt20missing1', confirm: true }] }),
  (error) => error.status === 404,
  'purging an unknown node is 404',
);
await assert.rejects(
  () => pt20Graph.applyPatch(pt20Doc, { ops: [{ op: 'purgeNode', noteId: pt20Leaf.id, confirm: true }] }),
  (error) => error.status === 400 && error.code === 'graph/node-not-purged',
  'a visible (non-tombstoned) node cannot be purged',
);
await assert.rejects(
  () => pt20Graph.applyPatch(pt20Doc, { ops: [{ op: 'purgeNode', noteId: pt20RootNote.id, confirm: true }] }),
  (error) => error.status === 400 && error.code === 'graph/purge-root-unsupported',
  'root nodes cannot be purged (their folder hosts sessions/attachments)',
);
const pt20AuditAfterGuards = await pt20Audit.summary(pt20Doc);
assert.equal(pt20AuditAfterGuards.count, pt20AuditAfterFixture.count, 'rejected purges write no audit entry');
assert.equal(await fsp.readFile(pt20GraphFile, 'utf8'), pt20FileBeforeGuards, 'rejected purges must not rewrite graph.json');
const pt20SummaryAfterGuards = await pt20Graph.summary(pt20Doc);
assert.equal(pt20SummaryAfterGuards.counts.nodes, 3, 'rejected purges do not touch the graph');

/* ---- (2) tombstone then purge: node + every incident edge disappear -------- */
const pt20Delete = await pt20Graph.applyPatch(pt20Doc, {
  ops: [{ op: 'removeNode', noteId: pt20Leaf.id, confirm: true, policy: 'refuse', reason: '先墓碑' }],
});
assert.equal(pt20Delete.notesSynced.nodes, 1, 'the tombstone hook wrote the note JSON');
assert.ok(await fsp.stat(pt20LeafFile), 'a tombstoned note keeps its backing file');
const pt20AuditAfterDelete = await pt20Audit.summary(pt20Doc);
assert.equal(pt20AuditAfterDelete.count, pt20AuditAfterFixture.count + 1);
const pt20Purge = await pt20Graph.applyPatch(pt20Doc, {
  ops: [{ op: 'purgeNode', noteId: pt20Leaf.id, confirm: true, reason: '永久移除测试' }],
});
assert.equal(pt20Purge.ok, true);
assert.equal(pt20Purge.results[0].op, 'purgeNode');
assert.equal(pt20Purge.results[0].noteId, pt20Leaf.id);
assert.equal(pt20Purge.results[0].purged, true);
assert.deepEqual(pt20Purge.results[0].affected.nodes, [pt20Leaf.id]);
assert.ok(pt20Purge.results[0].affected.edges.includes(pt20ParentEdgeId), 'the parent edge is reported as affected');
assert.ok(pt20Purge.results[0].affected.edges.includes(pt20ReferenceEdgeId), 'the reference edge is reported as affected');
assert.equal(pt20Purge.notesSynced.purged, 1, 'the note purge hook physically deleted the backing file');
assert.equal(pt20Purge.notesFailed.purged, 0);
await assert.rejects(() => fsp.stat(pt20LeafFile), (error) => error.code === 'ENOENT', 'the backing note file is physically deleted');
assert.equal(await pt20NoteStore.get(pt20Doc, pt20Leaf.id), null);
assert.equal(await pt20NoteStore.get(pt20Doc, pt20Leaf.id, { includeDeleted: true }), null, 'a purged note is not readable even with includeDeleted');
assert.equal(await pt20NoteStore.locate(pt20Doc, pt20Leaf.id), null, 'a purged note cannot be located (no session/cwd handoff)');
const pt20AfterPurge = await pt20Graph.exportGraph(pt20Doc);
assert.equal(pt20AfterPurge.graph.nodes[pt20Leaf.id], undefined, 'the purged node is gone from the raw graph');
assert.equal(pt20AfterPurge.graph.edges[pt20ParentEdgeId], undefined, 'the incident parent edge is physically deleted');
assert.equal(pt20AfterPurge.graph.edges[pt20ReferenceEdgeId], undefined, 'the incident reference edge is physically deleted');
assert.ok(pt20AfterPurge.graph.nodes[pt20RootNote.id] && pt20AfterPurge.graph.nodes[pt20Keep.id], 'unrelated nodes stay');
assert.equal(pt20AfterPurge.graph.snapshots[pt20ChildSnapshotId], undefined, 'the purged node snapshot entry is pruned by the save() GC');
await assert.rejects(() => fsp.stat(pt20ChildSnapshotFile), (error) => error.code === 'ENOENT', 'the orphaned snapshot file is deleted');
assert.ok(pt20AfterPurge.graph.snapshots[pt20ExportBefore.graph.nodes[pt20RootNote.id].snapshotId], 'the surviving root snapshot is kept');
await assert.rejects(
  () => pt20Graph.getNode(pt20Doc, pt20Leaf.id, { includeDeleted: true }),
  (error) => error.status === 404,
  'getNode 404s for a purged node even with includeDeleted',
);

/* ---- (3) audit is append-only: one purgeNode entry, old removeNode kept ---- */
const pt20AuditAfterPurge = await pt20Audit.summary(pt20Doc);
assert.equal(pt20AuditAfterPurge.count, pt20AuditAfterDelete.count + 1, 'purgeNode appends exactly one audit entry');
const pt20Entries = (await pt20Graph.auditRead(pt20Doc, { limit: 50 })).entries;
assert.equal(pt20Entries[0].op, 'purgeNode');
assert.equal(pt20Entries[0].reason, '永久移除测试');
assert.deepEqual(pt20Entries[0].target.nodeIds, [pt20Leaf.id]);
assert.ok(pt20Entries[0].target.edgeIds.includes(pt20ParentEdgeId));
assert.ok(pt20Entries[0].target.edgeIds.includes(pt20ReferenceEdgeId));
assert.ok(pt20Entries[0].affected.nodes.includes(pt20Leaf.id));
assert.ok(pt20Entries.some((entry) => entry.op === 'removeNode' && entry.target.nodeIds.includes(pt20Leaf.id)), 'the historical removeNode entry is untouched');

/* ---- (4) read-driven backfill / export must not resurrect the purged node -- */
const pt20Rebackfill = await pt20Graph.backfill(pt20Doc);
assert.equal(pt20Rebackfill.added, 0, 'backfill must not re-create a purged node');
assert.equal(pt20Rebackfill.edges, 0, 'backfill must not re-create edges for a purged node');
const pt20AfterBackfill = await pt20Graph.exportGraph(pt20Doc);
assert.equal(pt20AfterBackfill.graph.nodes[pt20Leaf.id], undefined);
assert.equal((await pt20Graph.summary(pt20Doc)).nodes.some((node) => node.id === pt20Leaf.id), false);
const pt20ListedAfter = await pt20NoteStore.list(pt20Doc, { includeDeleted: true });
assert.equal(
  pt20ListedAfter.roots.some((root) => (root.nodes ?? []).some((node) => node.id === pt20Leaf.id)),
  false,
  'the notes list (includeDeleted) never shows a purged note again',
);

/* ---- (5) purging again is a 404 and writes no audit ----------------------- */
await assert.rejects(
  () => pt20Graph.applyPatch(pt20Doc, { ops: [{ op: 'purgeNode', noteId: pt20Leaf.id, confirm: true }] }),
  (error) => error.status === 404,
  'an already purged node is 404',
);
assert.equal((await pt20Audit.summary(pt20Doc)).count, pt20AuditAfterPurge.count);

/* ---- (6) hook honesty: missing / throwing / "no backing file" ------------- */
const pt20HookIds = { r: 'root-pt20hooks001', n: 'note-pt20hooks001' };
async function pt20PrepareTombstone(graph, documentId) {
  for (const [key, nodeId] of Object.entries(pt20HookIds)) {
    await graph.syncNode(documentId, {
      id: nodeId,
      rootId: key === 'r' ? nodeId : pt20HookIds.r,
      kind: key === 'r' ? 'root' : 'note',
      title: key,
      sessionId: `note-pt20-${key}`,
      workScene: { objective: key },
    });
  }
  await graph.applyPatch(documentId, {
    ops: [{ op: 'addEdge', from: pt20HookIds.r, to: pt20HookIds.n, type: 'selection', id: 'edge-pt20hooks01' }],
  });
  await graph.applyPatch(documentId, {
    ops: [{ op: 'removeNode', noteId: pt20HookIds.n, confirm: true, policy: 'refuse' }],
  });
}
// (6a) no notePurge hook configured: warning, graph commit still lands.
const pt20NoHookDoc = 'doc-pt20nohook01';
const pt20NoHookLogs = [];
const pt20NoHookGraph = createGraph({
  resolveDocDir: pt20ResolveDocDir,
  resolveNotes: async () => ({ roots: [] }),
  log: (line) => pt20NoHookLogs.push(String(line)),
});
await pt20PrepareTombstone(pt20NoHookGraph, pt20NoHookDoc);
const pt20NoHookPurge = await pt20NoHookGraph.applyPatch(pt20NoHookDoc, {
  ops: [{ op: 'purgeNode', noteId: pt20HookIds.n, confirm: true }],
});
assert.equal(pt20NoHookPurge.ok, true);
assert.equal(pt20NoHookPurge.notesSynced.purged, 0);
assert.equal(pt20NoHookPurge.notesFailed.purged, 0);
assert.ok(pt20NoHookPurge.warnings.some((warning) => warning.includes('note purge hook is unavailable')), pt20NoHookPurge.warnings.join('\n'));
assert.ok(pt20NoHookLogs.some((line) => line.includes('notePurge hook is not configured')));
assert.equal((await pt20NoHookGraph.summary(pt20NoHookDoc)).counts.nodes, 1, 'the graph commit happens without the hook');

// (6b) throwing hook: counted as a failure, warning + log, graph commit stays.
const pt20ThrowDoc = 'doc-pt20throw001';
const pt20ThrowGraph = createGraph({
  resolveDocDir: pt20ResolveDocDir,
  resolveNotes: async () => ({ roots: [] }),
  notePurge: async () => { throw new Error('purge denied by test'); },
  log: () => {},
});
await pt20PrepareTombstone(pt20ThrowGraph, pt20ThrowDoc);
const pt20ThrowPurge = await pt20ThrowGraph.applyPatch(pt20ThrowDoc, {
  ops: [{ op: 'purgeNode', noteId: pt20HookIds.n, confirm: true }],
});
assert.equal(pt20ThrowPurge.ok, true);
assert.equal(pt20ThrowPurge.notesSynced.purged, 0);
assert.equal(pt20ThrowPurge.notesFailed.purged, 1);
assert.ok(pt20ThrowPurge.warnings.some((warning) => warning.includes('note purge failed for')), pt20ThrowPurge.warnings.join('\n'));

// (6c) hook returns false (no backing note file): honest "skipped" warning.
const pt20SkipDoc = 'doc-pt20skip0001';
const pt20SkipGraph = createGraph({
  resolveDocDir: pt20ResolveDocDir,
  resolveNotes: async () => ({ roots: [] }),
  notePurge: async () => false,
  log: () => {},
});
await pt20PrepareTombstone(pt20SkipGraph, pt20SkipDoc);
const pt20SkipPurge = await pt20SkipGraph.applyPatch(pt20SkipDoc, {
  ops: [{ op: 'purgeNode', noteId: pt20HookIds.n, confirm: true }],
});
assert.equal(pt20SkipPurge.notesFailed.purged, 1);
assert.ok(pt20SkipPurge.warnings.some((warning) => warning.includes('note purge skipped')), pt20SkipPurge.warnings.join('\n'));
// The sibling node and root are untouched by every hook test.
assert.ok((await pt20SkipGraph.summary(pt20SkipDoc)).nodes.some((node) => node.id === pt20HookIds.r));

// (7) agent scope: an agent may only purge inside its own subtree.
const pt20AgentDoc = 'doc-pt20agent001';
const pt20AgentGraph = createGraph({
  resolveDocDir: pt20ResolveDocDir,
  resolveNotes: async () => ({ roots: [] }),
  log: () => {},
});
await pt20PrepareTombstone(pt20AgentGraph, pt20AgentDoc);
await assert.rejects(
  () => pt20AgentGraph.applyPatch(pt20AgentDoc, {
    ops: [{ op: 'purgeNode', noteId: pt20HookIds.n, confirm: true }],
  }, { actorKind: 'agent', actorNoteId: 'note-pt20agent001' }),
  (error) => error.status === 403 && error.code === 'graph/forbidden',
  'an agent cannot purge a tombstone outside its subtree',
);
assert.ok((await pt20AgentGraph.exportGraph(pt20AgentDoc)).graph.nodes[pt20HookIds.n], 'the rejected agent purge keeps the tombstone');

console.log('PT-20 purgeNode guards/physical removal/audit/snapshot GC/backfill non-resurrection/hook honesty/agent scope ok');

await fsp.rm(pt20Root, { recursive: true, force: true });
await fsp.rm(pt15Root, { recursive: true, force: true });
await fsp.rm(pt13Root, { recursive: true, force: true });
await fsp.rm(root, { recursive: true, force: true });
await fsp.rm(room, { recursive: true, force: true });
console.log('test_graph: PASS (snapshots, honest edges, workScene/transition, backfill idempotent + non-clobbering/no-op writes + missing-node creation, query, deleted-start 404, patch, title sync hook + syncNoteTitles opt-out, reference cycle, parent cycle rejected, validation, dangling, backup restore, export, PT-11 audit append/read/paging/filter/rotate/bad-line, visibility G2, getNode/getEdge, cascade/refuse/prune-keep/restore/removeEdge/reparent + write guards + agent subtree 403, tombstone context, sync/backfill tombstone self-heal + legacy data, note hooks missing/failing counts, notes-store tombstone/updateParent/includeDeleted + 18-way concurrent writes, PT-13 graph-context strict 5000B budget + truncation/no-starvation, snapshot signature reuse/8-retention/GC reference protection/maxTotal cap, workScene 32KB clipping without 413, PT-15 edge label default/addEdge/updateEdge 404+409+400+audit+agent scope, contextFor label priority, addChildEdge label, legacy old-data label compatibility, PT-20 purgeNode confirm/404/not-tombstoned/root guards + physical node/parent/reference edge removal + append-only purge audit next to intact removeNode history + snapshot GC + backfill non-resurrection + notePurge hook missing/throwing/skipped honesty + agent scope)');
process.exit(0);
