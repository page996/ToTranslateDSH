/**
 * B5 document note graph (UX-REBUILD-01 / NOTES-GRAPH-01).
 *
 * The host is the single authority for graph data. Note sessions never write
 * graph.json directly: they may submit a schema-validated GraphPatch through the
 * scope-local `graph_patch` tool (or the HTTP patch route); the host applies it
 * atomically and derives snapshots/edges from real note metadata.
 *
 *   <doc>/graph/graph.json                 authoritative graph + snapshot index
 *   <doc>/graph/graph.json.bak             previous valid copy
 *   <doc>/graph/snapshots/<sha256>.json    content-addressed snapshots
 *
 * Edge = { from, to, type, baseSnapshot, delta, childSnapshot, workSceneBefore,
 * workSceneAfter, transition, checksum, label }. The delta/transition payload is
 * exactly what was exchanged with the child (selection/quote/artifacts), so
 * every edge is an honest data-exchange record; `label` is the PT-15 additive,
 * user/agent-facing relation summary ("关系: …") and never participates in the
 * checksum. Parent/branch edges stay acyclic; reference edges may form cycles.
 *
 * PT-11: deletion/removal/reparenting are tombstones, never physical deletes.
 *   nodeVisible(node)            = !node.deleted
 *   edgeVisible(data, edge)      = !edge.removed && !edge.dangling
 *                                  && nodeVisible(from) && nodeVisible(to)
 * Everything user-visible (summary, query, node/edge detail, parent context,
 * route filters) uses those two predicates. Graph mutations are audited and the
 * matching note JSON tombstone/parent rewrite is delegated to injected hooks
 * (`noteTombstone`, `noteReparent`); graph.js itself never reads or writes note
 * files, so a failed hook is reported honestly instead of pretending a
 * cross-store transaction succeeded.
 *
 * PT-20: `purgeNode` is the permanent counterpart of the `removeNode` tombstone.
 * It physically removes an already-tombstoned, non-root node together with every
 * incident edge (structure and reference/embed alike) and delegates the backing
 * note file deletion to the injected `notePurge` hook, so the read-driven
 * backfill cannot resurrect the note (`resolveNotes` no longer lists it).
 *
 * PT-11 R: the audit journal is a precondition of the write. The patch intent is
 * appended before `graph.json` is saved, so an audit outage aborts the mutation
 * (503 `graph/audit-unavailable`) instead of silently committing an unaudited
 * graph change; a failed save appends one `audit/rollback` entry and rethrows.
 */
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { ensureInside, nowIso, readJson } from './util.js';

const GRAPH_VERSION = 1;
const MAX_NODES = 500;
const MAX_EDGES = 2000;
const MAX_SNAPSHOT_BYTES = 256 * 1024;
const MAX_WORKSCENE_BYTES = 32 * 1024;
const MAX_PATCH_OPS = 40;
const MAX_CONTEXT_BYTES = 5000;
const MAX_CONTEXT_DEPTH = 4;
const MAX_DEPTH = 6;
const EDGE_TYPES = new Set(['parent', 'branch', 'selection', 'quote', 'reply', 'reference', 'embed']);
const NODE_KINDS = new Set(['root', 'note']);
/** Edge types that form the note tree (they are walked upwards/downwards as
 * parent/child relations); `reference` is a side link, not a tree edge. */
const STRUCTURE_EDGE_TYPES = new Set(['parent', 'branch', 'selection', 'quote', 'embed', 'reply']);
const REMOVE_POLICIES = new Set(['refuse', 'cascade', 'prune']);
const MAX_AGENT_WALK = 200;

/* PT-13 §2.4: snapshot lifecycle bounds (per node + whole index). */
const SNAPSHOT_RETENTION = 8;
const MAX_SNAPSHOTS = 600;
/* PT-13 §2.4: graph.json warnings stay bounded too (GC reports one line per
 * prune event; a long-lived note graph must not grow its warning list forever). */
const MAX_GRAPH_WARNINGS = 200;
/* PT-13 §2.1: graph-context wire constants — the header and separators are
 * counted against the hard MAX_CONTEXT_BYTES budget. */
const CONTEXT_HEADER = '[graph-context]\n';
const CONTEXT_SEPARATOR = '\n---\n';
const CONTEXT_TRUNCATED_MARKER = '…[truncated]';
/* PT-13 §2.5: workScene field caps (artifacts are clipped instead of 413). */
const MAX_ARTIFACTS = 20;
const MAX_ARTIFACT_NAME = 120;

function httpError(status, message, options = {}) {
  const error = new Error(message);
  error.status = status;
  if (options.code) error.code = options.code;
  if (options.details) error.details = options.details;
  return error;
}

function clip(value, max) {
  const text = String(value == null ? '' : value);
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

const MAX_TITLE = 200;
/* PT-15 §4.3: the user/agent-facing edge relation label is a short single line
 * (code points, ellipsis included). Old graph.json edges read as ''. */
const MAX_EDGE_LABEL = 200;

/** PT-15 §4.3: single-line, code-point-bounded edge label. */
function edgeLabelClip(value) {
  const raw = String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
  const points = Array.from(raw);
  if (points.length <= MAX_EDGE_LABEL) return raw;
  return `${points.slice(0, MAX_EDGE_LABEL - 1).join('').trimEnd()}…`;
}

/** PT-08 §H2: titles stay ≤ MAX_TITLE characters (ellipsis included) so the
 * graph node title and the note JSON title are byte-identical after a patch. */
function titleClip(value) {
  const text = String(value == null ? '' : value);
  return text.length > MAX_TITLE ? `${text.slice(0, MAX_TITLE - 1)}…` : text;
}

/** PT-11 §2.3: boolean checks (`confirm:true`) are not silently coerced. */
function isTrue(value) {
  return value === true;
}

function boundedInt(value, fallback, min, max) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.max(min, Math.min(Math.trunc(number), max));
}

/** Append one graph.json warning (bounded) and log it. */
function pushGraphWarning(data, warning, logLine) {
  if (!Array.isArray(data.warnings)) data.warnings = [];
  data.warnings.push(warning);
  if (data.warnings.length > MAX_GRAPH_WARNINGS) data.warnings.splice(0, data.warnings.length - MAX_GRAPH_WARNINGS);
  logLine(warning);
}

/**
 * PT-13 §2.4: the content signature of a node snapshot. Only the note payload
 * that identifies "the same scene" participates — `takenAt`/`noteId` are
 * deliberately excluded so repeated syncs of unchanged content reuse the
 * existing snapshot instead of growing the index on every turn.
 */
function snapshotSignatureOf(node) {
  return sha256(stableStringify({
    title: String(node?.title ?? ''),
    kind: node?.kind ?? 'note',
    workScene: node?.workScene ?? null,
  }));
}

/**
 * PT-13 §2.4 snapshot GC.
 *
 * Reference set = every `node.snapshotId` + `node.snapshotIds` + every
 * `edge.baseSnapshot` / `edge.childSnapshot`. Unreferenced index entries (orphans
 * and per-node retention overflow) are removed together with their
 * `snapshots/<hash>.json` files (a file deletion failure only logs). The
 * per-node cap is enforced by trimming `node.snapshotIds` (newest first; the
 * node's current `snapshotId` is always kept). If the whole index is still over
 * `maxTotal`, the oldest *retained historical* snapshots are sacrificed next
 * (never a node's current snapshot, never an edge exchange snapshot). Writes a
 * graph.json warning (system maintenance, never an audit entry).
 *
 * Returns `{removed, kept}` (plus `removedIds`, additive for tests).
 */
async function pruneSnapshots(data, paths, options = {}, logLine = () => {}) {
  const keepPerNode = boundedInt(options.keepPerNode, SNAPSHOT_RETENTION, 1, 1000);
  const maxTotal = boundedInt(options.maxTotal, MAX_SNAPSHOTS, 1, 100000);
  if (!data.snapshots || typeof data.snapshots !== 'object') data.snapshots = {};
  if (!Array.isArray(data.warnings)) data.warnings = [];
  const snapshots = data.snapshots;
  const nodes = Object.values(data.nodes ?? {}).filter(Boolean);
  const edges = Object.values(data.edges ?? {}).filter(Boolean);
  const isRef = (id) => typeof id === 'string' && id.length > 0;

  // 1) Normalize the per-node retention list: current snapshot first, deduped,
  //    capped at keepPerNode (newest first). Overflow becomes unreferenced.
  for (const node of nodes) {
    const ids = [];
    if (isRef(node.snapshotId)) ids.push(node.snapshotId);
    if (Array.isArray(node.snapshotIds)) {
      for (const id of node.snapshotIds) if (isRef(id) && !ids.includes(id)) ids.push(id);
    }
    node.snapshotIds = ids.slice(0, keepPerNode);
  }

  const removedIds = [];
  const deleteEntry = async (id) => {
    const entry = snapshots[id];
    delete snapshots[id];
    removedIds.push(id);
    const hash = entry?.hash;
    if (!isRef(hash)) {
      logLine(`graph: pruned snapshot ${id} but it has no content hash; its file was left in place`);
      return;
    }
    const file = ensureInside(paths.snapshots, path.join(paths.snapshots, `${hash}.json`));
    if (!file) {
      logLine(`graph: pruned snapshot ${id} with an invalid snapshot path`);
      return;
    }
    try {
      await fsp.unlink(file);
    } catch (error) {
      if (error?.code !== 'ENOENT') logLine(`graph: could not delete snapshot file ${path.basename(file)}: ${error?.message ?? error}`);
    }
  };
  const isReferenced = (id) => {
    for (const node of nodes) {
      if (node.snapshotId === id) return true;
      if (Array.isArray(node.snapshotIds) && node.snapshotIds.includes(id)) return true;
    }
    for (const edge of edges) {
      if (edge.baseSnapshot === id || edge.childSnapshot === id) return true;
    }
    return false;
  };

  // 2) Unreferenced entries are garbage (orphans + retention overflow).
  for (const id of Object.keys(snapshots)) {
    if (!isReferenced(id)) await deleteEntry(id);
  }

  // 3) Whole-index cap: sacrifice the oldest retained historical snapshots
  //    (never a node's current snapshot, never an edge exchange snapshot).
  let kept = Object.keys(snapshots).length;
  if (kept > maxTotal) {
    const edgeProtected = new Set();
    for (const edge of edges) {
      if (isRef(edge.baseSnapshot)) edgeProtected.add(edge.baseSnapshot);
      if (isRef(edge.childSnapshot)) edgeProtected.add(edge.childSnapshot);
    }
    const candidates = [];
    for (const node of nodes) {
      for (let index = 0; index < node.snapshotIds.length; index += 1) {
        const id = node.snapshotIds[index];
        if (id === node.snapshotId || edgeProtected.has(id)) continue;
        candidates.push({ node, id, at: snapshots[id]?.createdAt ?? '' });
      }
    }
    candidates.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
    for (const candidate of candidates) {
      if (kept <= maxTotal) break;
      const index = candidate.node.snapshotIds.indexOf(candidate.id);
      if (index >= 0) candidate.node.snapshotIds.splice(index, 1);
      if (!snapshots[candidate.id]) continue;
      if (!isReferenced(candidate.id)) {
        await deleteEntry(candidate.id);
        kept = Object.keys(snapshots).length;
      }
    }
    kept = Object.keys(snapshots).length;
    if (kept > maxTotal) {
      pushGraphWarning(data, `graph: snapshot index still holds ${kept} entries (maxTotal ${maxTotal}); every remaining entry is referenced`, logLine);
    }
  }

  const removed = removedIds.length;
  kept = Object.keys(snapshots).length;
  if (removed > 0) {
    pushGraphWarning(data, `graph: pruned ${removed} unreferenced snapshot(s); ${kept} kept`, logLine);
  }
  return { removed, kept, removedIds };
}

function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
}

/** Strict character cap (ellipsis included): a 120-char name never exceeds 120. */
function clipStrict(value, max) {
  const text = String(value == null ? '' : value);
  return text.length > max ? `${text.slice(0, Math.max(0, max - 1))}…` : text;
}

function workSceneBytes(scene) {
  return Buffer.byteLength(JSON.stringify(scene), 'utf8');
}

/** Content key of a workScene, ignoring the volatile `updatedAt` stamp so an
 * unchanged scene can keep its previous timestamp (PT-13 §2.4 signature reuse
 * would otherwise be defeated by a fresh nowIso() on every sanitize call). */
function workSceneContentKey(scene) {
  if (!scene || typeof scene !== 'object') return '';
  return stableStringify({
    objective: scene.objective ?? '',
    selection: scene.selection ?? null,
    artifacts: scene.artifacts ?? [],
    lastAssistant: scene.lastAssistant ?? '',
  });
}

/**
 * PT-13 §2.5 (M7): a workScene is clamped, never rejected with a 413.
 *
 * Per-field caps are applied first (objective/lastAssistant/quote/selection,
 * artifacts ≤ MAX_ARTIFACTS with names ≤ MAX_ARTIFACT_NAME chars). If the
 * serialized scene is still larger than MAX_WORKSCENE_BYTES the payload is
 * shrunk in the contract order lastAssistant → objective → artifacts (then the
 * selection quote as an absolute last resort, so the byte invariant always
 * holds). `onTrim(message)` lets the caller log one honest warning.
 */
function sanitizeWorkScene(raw, onTrim = null) {
  const scene = raw && typeof raw === 'object' ? raw : {};
  const trimmedFields = [];
  const noteTrim = (field) => { if (!trimmedFields.includes(field)) trimmedFields.push(field); };
  const clipField = (field, value, max) => {
    const clipped = clip(value, max);
    if (clipped !== String(value ?? '')) noteTrim(field);
    return clipped;
  };
  const clipStrictField = (field, value, max) => {
    const clipped = clipStrict(value, max);
    if (clipped !== String(value ?? '')) noteTrim(field);
    return clipped;
  };
  const rawArtifacts = Array.isArray(scene.artifacts) ? scene.artifacts : [];
  if (rawArtifacts.length > MAX_ARTIFACTS) noteTrim('artifacts');
  const out = {
    objective: clipField('objective', scene.objective ?? '', 2000),
    selection: scene.selection && typeof scene.selection === 'object' ? {
      quote: clipField('selection.quote', scene.selection.quote ?? '', 4000),
      sentenceIds: Array.isArray(scene.selection.sentenceIds) ? scene.selection.sentenceIds.slice(0, 40).map((id) => clip(id, 80)) : [],
      pairId: clip(scene.selection.pairId ?? '', 80),
      page: scene.selection.page !== null && scene.selection.page !== undefined && Number.isFinite(Number(scene.selection.page))
        ? Number(scene.selection.page)
        : null,
    } : null,
    artifacts: rawArtifacts.slice(0, MAX_ARTIFACTS).map((artifact) => ({
      name: clipStrictField('artifacts.name', artifact?.name ?? '', MAX_ARTIFACT_NAME),
      bytes: Number.isFinite(Number(artifact?.bytes)) ? Number(artifact.bytes) : 0,
      kind: clip(artifact?.kind ?? 'file', 40),
    })),
    lastAssistant: clipField('lastAssistant', scene.lastAssistant ?? '', 4000),
    updatedAt: clip(scene.updatedAt ?? nowIso(), 40),
  };
  let bytes = workSceneBytes(out);
  let guard = 0;
  // Contract order: lastAssistant → objective → artifacts; then (defensive)
  // quote/sentenceIds so the serialized size can never exceed the hard cap.
  while (bytes > MAX_WORKSCENE_BYTES && guard < 500) {
    guard += 1;
    if (out.lastAssistant) {
      out.lastAssistant = out.lastAssistant.slice(0, Math.floor(out.lastAssistant.length / 2));
      noteTrim('lastAssistant');
    } else if (out.objective) {
      out.objective = out.objective.slice(0, Math.floor(out.objective.length / 2));
      noteTrim('objective');
    } else if (out.artifacts.length) {
      out.artifacts.pop();
      noteTrim('artifacts');
    } else if (out.selection?.quote) {
      out.selection.quote = out.selection.quote.slice(0, Math.floor(out.selection.quote.length / 2));
      noteTrim('selection.quote');
    } else if (Array.isArray(out.selection?.sentenceIds) && out.selection.sentenceIds.length) {
      out.selection.sentenceIds.pop();
      noteTrim('selection.sentenceIds');
    } else {
      break;
    }
    bytes = workSceneBytes(out);
  }
  if (trimmedFields.length && typeof onTrim === 'function') {
    onTrim(`graph: workScene trimmed (${trimmedFields.join(', ')}) to fit ${MAX_WORKSCENE_BYTES} bytes`);
  }
  return out;
}

export function createGraph({
  resolveDocDir,
  resolveNotes,
  syncNodeTitle,
  // PT-13 §2.4 optional snapshot retention overrides (test/ops seam).
  snapshotRetention,
  // PT-11 §2.1 optional injected note-store hooks (both best-effort).
  noteTombstone,
  noteReparent,
  // PT-20: permanent note-file removal behind `purgeNode` (best-effort, honest
  // failure counts/warnings). Without it a purge still removes graph data.
  notePurge,
  // PT-11 §1 createAudit() instance ({append, read, summary}).
  audit,
  // PT-16/PT-17: per-turn graph-context byte budget. A number or a getter (read
  // on every turn so the Model settings panel takes effect without a reload).
  // 0 means "no limit" (PT-17): the full parent-chain context is injected; a
  // positive number caps it; a missing/negative value keeps the 5000 default.
  contextBudgetBytes = MAX_CONTEXT_BYTES,
  log,
} = {}) {
  const logLine = typeof log === 'function' ? log : () => {};
  /** Resolve the current graph-context budget (0 -> Infinity, bounded positive). */
  function contextBudgetNow() {
    let raw;
    try {
      raw = typeof contextBudgetBytes === 'function' ? contextBudgetBytes() : contextBudgetBytes;
    } catch {
      raw = MAX_CONTEXT_BYTES;
    }
    const value = Number(raw);
    if (value === 0) return Infinity;
    if (!Number.isFinite(value) || value < 0) return MAX_CONTEXT_BYTES;
    return Math.min(Math.trunc(value), 1000000);
  }
  const retention = {
    keepPerNode: boundedInt(snapshotRetention?.keepPerNode, SNAPSHOT_RETENTION, 1, 1000),
    maxTotal: boundedInt(snapshotRetention?.maxTotal, MAX_SNAPSHOTS, 1, 100000),
  };
  const locks = new Map();
  const tombstoneHook = typeof noteTombstone === 'function' ? noteTombstone : null;
  const reparentHook = typeof noteReparent === 'function' ? noteReparent : null;
  const purgeHook = typeof notePurge === 'function' ? notePurge : null;
  const auditBackend = audit && typeof audit.append === 'function' ? audit : null;

  async function graphPaths(docId) {
    if (typeof resolveDocDir !== 'function') throw new Error('graph: document resolver unavailable');
    const docDir = await resolveDocDir(String(docId ?? ''));
    if (!docDir) throw httpError(404, 'document not found');
    const graphDir = path.join(docDir, 'graph');
    await fsp.mkdir(path.join(graphDir, 'snapshots'), { recursive: true });
    return {
      docDir,
      graphDir,
      file: path.join(graphDir, 'graph.json'),
      backup: path.join(graphDir, 'graph.json.bak'),
      snapshots: path.join(graphDir, 'snapshots'),
    };
  }

  function emptyGraph(docId) {
    return {
      version: GRAPH_VERSION,
      docId: String(docId),
      updatedAt: nowIso(),
      nodes: {},
      edges: {},
      snapshots: {},
      warnings: [],
    };
  }

  async function load(docId) {
    const paths = await graphPaths(docId);
    const warnings = [];
    const isValid = (candidate) => Boolean(candidate && candidate.version === GRAPH_VERSION
      && candidate.nodes && typeof candidate.nodes === 'object'
      && candidate.edges && typeof candidate.edges === 'object');
    let data = null;
    let primary = null;
    try {
      primary = await readJson(paths.file);
    } catch (error) {
      if (error && error.code !== 'ENOENT') warnings.push(`graph.json unreadable: ${error.message}`);
      primary = null;
    }
    if (isValid(primary)) {
      data = primary;
    } else {
      let backup = null;
      try {
        backup = await readJson(paths.backup);
      } catch {
        backup = null;
      }
      if (isValid(backup)) {
        data = backup;
        warnings.push('graph.json restored from backup');
      } else {
        if (primary || (await fsp.stat(paths.file).then(() => true).catch(() => false))) {
          const quarantine = path.join(paths.graphDir, `graph.corrupt-${Date.now()}.json`);
          await fsp.rename(paths.file, quarantine).catch(() => {});
          warnings.push(`graph.json was corrupt/unknown; quarantined to ${path.basename(quarantine)}`);
        }
        data = emptyGraph(docId);
      }
    }
    data.docId = String(docId);
    if (!data.nodes) data.nodes = {};
    if (!data.edges) data.edges = {};
    if (!data.snapshots) data.snapshots = {};
    if (!Array.isArray(data.warnings)) data.warnings = [];
    // PT-15 §4.3: old graph.json edges carry no `label`; normalize in memory so
    // every read path (export/query/summary/getEdge) exposes the additive field.
    for (const edge of Object.values(data.edges)) {
      if (!edge || typeof edge !== 'object') continue;
      if (typeof edge.label !== 'string') edge.label = '';
    }
    data.warnings = data.warnings.concat(warnings.filter((warning) => !data.warnings.includes(warning)));
    return { data, paths };
  }

  async function save(paths, data) {
    // PT-13 §2.4: bound the snapshot index/files before every graph write. The
    // GC decision must be part of the persisted graph.json, so it runs here.
    await pruneSnapshots(data, paths, retention, logLine);
    data.updatedAt = nowIso();
    const temp = `${paths.file}.tmp`;
    await fsp.writeFile(temp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
    await fsp.copyFile(paths.file, paths.backup).catch(() => {});
    await fsp.rename(temp, paths.file);
  }

  async function withLock(docId, task) {
    const key = String(docId);
    const previous = locks.get(key) ?? Promise.resolve();
    const run = previous.then(task, task);
    locks.set(key, run.then(() => undefined, () => undefined));
    return run;
  }

  async function putSnapshot(paths, content) {
    const json = stableStringify(content);
    const bytes = Buffer.byteLength(json, 'utf8');
    if (bytes > MAX_SNAPSHOT_BYTES) throw httpError(413, 'snapshot content is too large');
    const hash = sha256(json);
    const file = ensureInside(paths.snapshots, path.join(paths.snapshots, `${hash}.json`));
    if (!file) throw httpError(400, 'invalid snapshot path');
    await fsp.writeFile(file, `${JSON.stringify(content, null, 2)}\n`, 'utf8').catch(() => {});
    return { id: `snap_${hash.slice(0, 16)}`, hash, bytes };
  }

  /**
   * PT-13 §2.4: take the content snapshot of a node, reusing the current one
   * when the node's content signature is unchanged and its index entry still
   * exists. A new snapshot updates `snapshotId`, `snapshotSignature` and the
   * newest-first `snapshotIds` retention list (keepPerNode entries).
   */
  async function takeNodeSnapshot(data, paths, node) {
    if (!data.snapshots || typeof data.snapshots !== 'object') data.snapshots = {};
    const signature = snapshotSignatureOf(node);
    const currentId = typeof node.snapshotId === 'string' && node.snapshotId ? node.snapshotId : null;
    const currentEntry = currentId ? data.snapshots[currentId] : null;
    if (currentEntry && node.snapshotSignature === signature) {
      return { snapshotId: currentId, snapshot: currentEntry, reused: true };
    }
    const content = {
      noteId: node.id,
      title: node.title ?? '',
      kind: node.kind ?? 'note',
      workScene: node.workScene ?? null,
      takenAt: nowIso(),
    };
    const snapshot = await putSnapshot(paths, content);
    const entry = { id: snapshot.id, hash: snapshot.hash, bytes: snapshot.bytes, createdAt: nowIso() };
    data.snapshots[snapshot.id] = entry;
    node.snapshotId = snapshot.id;
    node.snapshotSignature = signature;
    const previous = Array.isArray(node.snapshotIds)
      ? node.snapshotIds.filter((id) => typeof id === 'string' && id && id !== snapshot.id)
      : [];
    node.snapshotIds = [snapshot.id, ...previous].slice(0, retention.keepPerNode);
    return { snapshotId: snapshot.id, snapshot: entry, reused: false };
  }

  /* ----------------------------- visibility ----------------------------- */

  /** PT-11 §0 G2: nodes are visible unless tombstoned (missing → invisible). */
  function nodeVisible(node) {
    return Boolean(node) && node.deleted !== true;
  }

  /** PT-11 §0 G2: the single edge visibility rule used by every read path. */
  function edgeVisible(data, edge) {
    if (!edge) return false;
    if (edge.removed === true || edge.dangling === true) return false;
    const nodes = data?.nodes ?? {};
    return nodeVisible(nodes[edge.from]) && nodeVisible(nodes[edge.to]);
  }

  function publicNode(node) {
    return {
      id: node.id,
      rootId: node.rootId,
      kind: node.kind,
      title: node.title,
      tags: Array.isArray(node.tags) ? node.tags : [],
      sessionId: node.sessionId,
      workScene: node.workScene,
      snapshotId: node.snapshotId,
      // PT-13 §2.4 additive snapshot lifecycle fields (old nodes read as empty).
      snapshotSignature: node.snapshotSignature ?? null,
      snapshotIds: Array.isArray(node.snapshotIds) ? node.snapshotIds : [],
      deleted: Boolean(node.deleted),
      // PT-11 §2.2 additive tombstone fields (old nodes read as null).
      deletedAt: node.deletedAt ?? null,
      deletedBy: node.deletedBy ?? null,
      deletedReason: node.deletedReason ?? null,
      createdAt: node.createdAt,
      updatedAt: node.updatedAt,
    };
  }

  function publicEdge(edge) {
    return {
      id: edge.id,
      from: edge.from,
      to: edge.to,
      type: edge.type,
      // PT-15 §4.3 additive relation label (old edges read as '').
      label: typeof edge.label === 'string' ? edge.label : '',
      baseSnapshot: edge.baseSnapshot,
      delta: edge.delta,
      childSnapshot: edge.childSnapshot,
      workSceneBefore: edge.workSceneBefore,
      workSceneAfter: edge.workSceneAfter,
      transition: edge.transition,
      checksum: edge.checksum,
      dangling: Boolean(edge.dangling),
      // PT-11 §2.2 additive removal tombstone fields.
      removed: Boolean(edge.removed),
      removedAt: edge.removedAt ?? null,
      removedBy: edge.removedBy ?? null,
      removedReason: edge.removedReason ?? null,
      createdAt: edge.createdAt,
    };
  }

  function summary(data) {
    const nodes = Object.values(data.nodes).filter((node) => nodeVisible(node));
    const edges = Object.values(data.edges).filter((edge) => edgeVisible(data, edge));
    const allEdges = Object.values(data.edges);
    return {
      docId: data.docId,
      version: data.version,
      updatedAt: data.updatedAt,
      nodes: nodes.map(publicNode),
      edges: edges.map(publicEdge),
      counts: {
        nodes: nodes.length,
        roots: nodes.filter((node) => node.kind === 'root').length,
        edges: edges.length,
        references: edges.filter((edge) => edge.type === 'reference' || edge.type === 'embed').length,
        dangling: allEdges.filter((edge) => edge.dangling).length,
        // PT-11 §2.2 additive tombstone counters.
        deleted: Object.values(data.nodes).filter((node) => Boolean(node.deleted)).length,
        removed: allEdges.filter((edge) => Boolean(edge.removed)).length,
      },
      warnings: data.warnings,
    };
  }

  /* ------------------------------- nodes -------------------------------- */

  /**
   * Create or update one graph node.
   *
   * `createOnly` is used by read-driven reconstruction (backfill): it must only
   * ever INSERT a missing node and must never touch an existing node. Existing
   * nodes are authoritative for their workScene/title/sessionId/updatedAt —
   * those are updated by real note sync (syncNode) or explicit GraphPatch ops.
   *
   * `deleted:true` is only honoured when the node is created (backfill of a
   * tombstoned note); it must never resurrect/overwrite an existing node.
   */
  function ensureNode(data, input, { createOnly = false } = {}) {
    const id = String(input?.id ?? '').trim();
    if (!/^(root|note)-[a-z0-9-]{4,80}$/.test(id)) throw httpError(400, 'invalid graph node id');
    const existing = data.nodes[id];
    if (existing && createOnly) return existing;
    const creatingTombstone = !existing && input?.deleted === true;
    const node = existing ?? {
      id,
      rootId: String(input.rootId ?? id),
      kind: NODE_KINDS.has(input.kind) ? input.kind : 'note',
      title: '',
      sessionId: '',
      // PT-13 §2.4/§2.5: sanitize once per call (it reports its own warning).
      workScene: sanitizeWorkScene(undefined, logLine),
      snapshotId: null,
      snapshotSignature: null,
      snapshotIds: [],
      deleted: creatingTombstone,
      createdAt: nowIso(),
      updatedAt: nowIso(),
    };
    if (creatingTombstone) {
      node.deletedAt = input.deletedAt ? String(input.deletedAt) : nowIso();
      node.deletedBy = clip(input.deletedBy ?? 'note-store', 120);
      if (input.deletedReason) node.deletedReason = clip(input.deletedReason, 500);
    }
    if (input.title !== undefined) node.title = titleClip(input.title);
    if (input.sessionId !== undefined) node.sessionId = clip(input.sessionId ?? '', 100);
    if (input.workScene !== undefined) {
      const nextScene = sanitizeWorkScene(input.workScene, logLine);
      // PT-13 §2.4: an unchanged scene keeps its previous `updatedAt`, so the
      // content signature is stable across repeated syncs of the same note.
      if (existing?.workScene && input.workScene && typeof input.workScene === 'object'
        && input.workScene.updatedAt === undefined
        && workSceneContentKey(existing.workScene) === workSceneContentKey(nextScene)) {
        nextScene.updatedAt = existing.workScene.updatedAt ?? nextScene.updatedAt;
      }
      node.workScene = nextScene;
    }
    node.updatedAt = nowIso();
    data.nodes[id] = node;
    if (Object.keys(data.nodes).length > MAX_NODES) throw httpError(409, 'graph node limit reached');
    return node;
  }

  function requireVisibleNode(data, noteId) {
    const id = String(noteId ?? '');
    const node = data.nodes[id];
    if (!node) throw httpError(404, `graph node not found: ${id}`);
    if (!nodeVisible(node)) throw httpError(404, `graph node not found: ${id}`);
    return node;
  }

  function nodeHasChildrenError(descendants) {
    const details = {
      children: {
        count: descendants.length,
        ids: descendants.slice(0, 20).map((child) => child.id),
        sampleTitles: descendants.slice(0, 3).map((child) => child.title || child.id),
      },
    };
    const error = httpError(409, 'graph node has visible children', { code: 'graph/node-has-children', details });
    // Convenience copy for callers that surface the error body directly.
    error.children = details.children;
    return error;
  }

  /* ------------------------------- edges -------------------------------- */

  function edgeChecksum(payload) {
    return sha256(stableStringify({
      from: payload.from,
      to: payload.to,
      type: payload.type,
      baseSnapshot: payload.baseSnapshot ?? null,
      delta: payload.delta ?? null,
      childSnapshot: payload.childSnapshot ?? null,
      transition: payload.transition ?? null,
    }));
  }

  function pathExists(data, from, to, depth = 0) {
    if (depth > MAX_DEPTH) return false;
    if (from === to) return true;
    if (!nodeVisible(data.nodes[from])) return false;
    const next = Object.values(data.edges).filter((edge) => !edge.dangling && !edge.removed
      && edge.from === from && edge.type !== 'reference' && edge.type !== 'embed');
    for (const edge of next) {
      if (pathExists(data, edge.to, to, depth + 1)) return true;
    }
    return false;
  }

  /**
   * Resolve the edge type of a request. Internal reconstruction keeps the old
   * lenient fallback (legacy note JSON may carry unknown edge types); an
   * explicit GraphPatch `addEdge` type is strict per PT-11 §2.3.
   */
  function resolveEdgeType(input) {
    const declared = input?.type;
    if (declared === undefined || declared === null || declared === '') return 'reference';
    if (EDGE_TYPES.has(declared)) return declared;
    if (input?.strictType) {
      throw httpError(400, `invalid graph edge type: ${declared}`, { code: 'graph/invalid-edge-type' });
    }
    return 'reference';
  }

  async function addEdgeLocked(data, paths, input) {
    const from = String(input?.from ?? '').trim();
    const to = String(input?.to ?? '').trim();
    if (!data.nodes[from] || !data.nodes[to]) throw httpError(404, 'graph edge endpoint not found');
    // PT-11 §0 G3: an edge may only be created between visible endpoints.
    if (!nodeVisible(data.nodes[from]) || !nodeVisible(data.nodes[to])) {
      throw httpError(409, `graph edge endpoint is deleted: ${!nodeVisible(data.nodes[from]) ? from : to}`, {
        code: 'graph/node-deleted',
        details: { nodeIds: [from, to] },
      });
    }
    if (from === to) throw httpError(400, 'self edges are not allowed');
    const type = resolveEdgeType(input);
    if (type !== 'reference' && type !== 'embed' && pathExists(data, to, from)) {
      throw httpError(409, 'parent/branch edges must stay acyclic');
    }
    if (Object.keys(data.edges).length >= MAX_EDGES) throw httpError(409, 'graph edge limit reached');
    const id = typeof input.id === 'string' && /^edge-[A-Za-z0-9-]{4,80}$/.test(input.id)
      ? input.id
      : `edge-${crypto.randomUUID()}`;
    if (data.edges[id]) throw httpError(409, 'graph edge already exists');
    const fromNode = data.nodes[from];
    const toNode = data.nodes[to];
    const baseSnapshot = input.baseSnapshot ?? fromNode.snapshotId ?? null;
    const childSnapshot = input.childSnapshot ?? toNode.snapshotId ?? null;
    const delta = (() => {
      if (!input.delta || typeof input.delta !== 'object') return null;
      try {
        const json = JSON.stringify(input.delta);
        return json.length <= 8000 ? JSON.parse(json) : { truncated: true, preview: json.slice(0, 8000) };
      } catch {
        return null;
      }
    })();
    const transitionInput = input.transition && typeof input.transition === 'object' ? input.transition : null;
    const transition = transitionInput ? {
      kind: clip(transitionInput.kind ?? type, 40),
      summary: clip(transitionInput.summary ?? '', 2000),
      // PT-11: prune/reparent edges record which node they moved away from.
      ...(Object.hasOwn(transitionInput, 'from')
        ? { from: transitionInput.from ? clip(transitionInput.from, 80) : null }
        : {}),
    } : { kind: type, summary: '' };
    const edge = {
      id,
      from,
      to,
      type,
      // PT-15 §4.3: relation label, default '' and clipped to one line.
      label: input.label === undefined || input.label === null ? '' : edgeLabelClip(input.label),
      baseSnapshot,
      delta,
      childSnapshot,
      workSceneBefore: fromNode.workScene,
      workSceneAfter: toNode.workScene,
      transition,
      checksum: edgeChecksum({ from, to, type, baseSnapshot, delta, childSnapshot, transition }),
      dangling: false,
      createdAt: nowIso(),
    };
    data.edges[id] = edge;
    return edge;
  }

  function markEdgeRemoved(edge, ctx, reason) {
    edge.removed = true;
    edge.removedAt = nowIso();
    edge.removedBy = ctx.actorNoteId ? String(ctx.actorNoteId) : ctx.actorKind;
    const reasonText = clip(reason ?? '', 500);
    if (reasonText) edge.removedReason = reasonText;
  }

  /* --------------------------- structure walk --------------------------- */

  /** First non-removed parent-class in-edge (preferring a visible parent). */
  function findParentEdge(data, nodeId) {
    const candidates = Object.values(data.edges).filter((edge) => edge.to === nodeId
      && edge.removed !== true
      && STRUCTURE_EDGE_TYPES.has(edge.type)
      && Boolean(data.nodes[edge.from]));
    if (!candidates.length) return null;
    return candidates.find((edge) => nodeVisible(data.nodes[edge.from])) ?? candidates[0];
  }

  /**
   * Visible descendants through visible structure edges, breadth-first so the
   * parent of each entry is known (prune-keep needs that to compute boundaries).
   */
  function visibleDescendants(data, nodeId) {
    const out = [];
    const visited = new Set([nodeId]);
    const queue = [{ id: nodeId, parentId: null }];
    while (queue.length) {
      const current = queue.shift();
      for (const edge of Object.values(data.edges)) {
        if (edge.from !== current.id || edge.removed === true || edge.dangling === true) continue;
        if (!STRUCTURE_EDGE_TYPES.has(edge.type)) continue;
        const child = data.nodes[edge.to];
        if (!nodeVisible(child) || visited.has(child.id)) continue;
        visited.add(child.id);
        out.push({ id: child.id, title: child.title || child.id, parentId: current.id });
        queue.push({ id: child.id, parentId: current.id });
      }
    }
    return out;
  }

  /* ------------------------------ agent scope --------------------------- */

  /**
   * PT-11 §0 G7: an agent may only touch its own subtree. The walk goes upwards
   * through non-removed structure edges and tolerates tombstoned intermediates,
   * so an agent can restore a note it deleted (whose parent edge is dangling).
   */
  function isWithinAgentSubtree(data, actorNoteId, targetId) {
    const actorId = String(actorNoteId ?? '');
    const goal = String(targetId ?? '');
    if (!actorId || !goal) return false;
    if (actorId === goal) return true;
    const visited = new Set([goal]);
    const queue = [goal];
    let steps = 0;
    while (queue.length && steps < MAX_AGENT_WALK) {
      const current = queue.shift();
      steps += 1;
      for (const edge of Object.values(data.edges)) {
        if (edge.to !== current || edge.removed === true) continue;
        if (!STRUCTURE_EDGE_TYPES.has(edge.type)) continue;
        const parentId = edge.from;
        if (parentId === actorId) return true;
        if (visited.has(parentId) || !data.nodes[parentId]) continue;
        visited.add(parentId);
        queue.push(parentId);
      }
    }
    return false;
  }

  function requireAgentScope(data, ctx, targetId, label = 'node') {
    if (ctx.actorKind !== 'agent') return;
    const actorId = ctx.actorNoteId ? String(ctx.actorNoteId) : '';
    if (!actorId) {
      throw httpError(403, 'agent graph writes need their actor note id', { code: 'graph/forbidden' });
    }
    if (!isWithinAgentSubtree(data, actorId, targetId)) {
      throw httpError(403, `agent may only modify its own subtree: ${label} ${targetId}`, {
        code: 'graph/forbidden',
        details: { actorNoteId: actorId, targetId: String(targetId) },
      });
    }
  }

  /* ----------------------------- note sync ------------------------------ */

  /**
   * Create/refresh a node from real note metadata and take its snapshot.
   *
   * PT-11 §2.5: a tombstoned graph node is never rewritten (title/sessionId/
   * workScene/snapshot/updatedAt stay frozen) and a note that is already deleted
   * is skipped outright, so an automatic post-turn sync cannot resurrect it.
   */
  async function syncNode(docId, note) {
    const id = String(note?.id ?? '').trim();
    if (!id) throw httpError(400, 'a note id is required');
    if (note?.deleted === true) {
      logLine(`graph: syncNode skipped ${id} (note is deleted)`);
      return { skipped: 'deleted', noteId: id };
    }
    return withLock(docId, async () => {
      const { data, paths } = await load(docId);
      const existing = data.nodes[id];
      if (existing && !nodeVisible(existing)) {
        logLine(`graph: syncNode skipped ${id} (graph node is a tombstone)`);
        return { skipped: 'deleted', noteId: id, node: publicNode(existing) };
      }
      const previous = existing ? {
        title: existing.title,
        rootId: existing.rootId,
        sessionId: existing.sessionId,
        workScene: stableStringify(existing.workScene ?? null),
        updatedAt: existing.updatedAt,
      } : null;
      const isRoot = id.startsWith('root-');
      const node = ensureNode(data, {
        id,
        rootId: isRoot ? id : String(note.rootId ?? id),
        kind: isRoot ? 'root' : 'note',
        title: note.title ?? '',
        sessionId: note.sessionId ?? '',
        workScene: note.workScene ?? {
          objective: note.title ?? '',
          selection: note.seed ?? note.edge?.payload ?? null,
          artifacts: [],
          lastAssistant: '',
        },
      });
      // PT-13 §2.4: unchanged content reuses the existing snapshot; an unchanged
      // sync is a no-op write (graph.json bytes stay stable) instead of creating
      // a new snapshot entry every turn.
      const snapshot = await takeNodeSnapshot(data, paths, node);
      const unchanged = Boolean(previous)
        && previous.title === node.title
        && previous.rootId === node.rootId
        && previous.sessionId === node.sessionId
        && previous.workScene === stableStringify(node.workScene ?? null);
      if (unchanged && snapshot.reused) {
        node.updatedAt = previous.updatedAt;
        return { node: publicNode(node), snapshotId: snapshot.snapshotId, snapshotIds: node.snapshotIds ?? [], reused: true, saved: false };
      }
      await save(paths, data);
      return { node: publicNode(node), snapshotId: snapshot.snapshotId, snapshotIds: node.snapshotIds ?? [], reused: snapshot.reused, saved: true };
    });
  }

  /** Create a child node + honest edge from its parent. */
  async function addChildEdge(docId, parentId, child) {
    return withLock(docId, async () => {
      const { data, paths } = await load(docId);
      const existingEdgeId = `edge-${child.id}`;
      if (data.edges[existingEdgeId]) {
        return { node: data.nodes[child.id] ? publicNode(data.nodes[child.id]) : null, edge: publicEdge(data.edges[existingEdgeId]), existing: true };
      }
      // PT-11 §2.5: a deleted parent/child cannot grow a new structure edge.
      if (child?.deleted === true) {
        throw httpError(409, `child note is deleted: ${child.id}`, { code: 'graph/node-deleted', details: { nodeIds: [String(child.id)] } });
      }
      if (!data.nodes[parentId]) {
        await syncNodeLockedInto(data, paths, parentId);
      }
      const parent = data.nodes[parentId];
      if (!parent) throw httpError(404, 'parent graph node not found');
      if (!nodeVisible(parent)) {
        throw httpError(409, `parent graph node is deleted: ${parentId}`, { code: 'graph/node-deleted', details: { nodeIds: [String(parentId)] } });
      }
      const existingChild = data.nodes[child.id];
      if (existingChild && !nodeVisible(existingChild)) {
        throw httpError(409, `child graph node is deleted: ${child.id}`, { code: 'graph/node-deleted', details: { nodeIds: [String(child.id)] } });
      }
      const childNode = ensureNode(data, {
        id: child.id,
        rootId: child.rootId ?? child.id,
        kind: 'note',
        title: child.title ?? '',
        sessionId: child.sessionId ?? '',
        workScene: existingChild?.workScene ?? {
          objective: child.title ?? '',
          selection: child.edge?.payload ?? child.seed ?? null,
          artifacts: [],
          lastAssistant: '',
        },
      });
      // PT-13 §2.4: reuse the child's existing snapshot when its content did not
      // change; a snapshot is created only for a new/changed child scene.
      const childSnapshot = await takeNodeSnapshot(data, paths, childNode);
      const edge = await addEdgeLocked(data, paths, {
        from: parentId,
        to: child.id,
        type: child.edge?.type ?? 'selection',
        // PT-15 §4.3: the caller may hand over the relation label with the child
        // note edge (user filled "关系" when creating the node).
        label: child.edge?.label ?? '',
        baseSnapshot: parent.snapshotId ?? null,
        childSnapshot: childSnapshot.snapshotId,
        delta: child.edge?.payload ?? child.seed ?? null,
        transition: {
          kind: child.edge?.type ?? 'selection',
          summary: clip(child.edge?.payload?.quote ?? child.seed?.quote ?? '', 2000),
        },
        id: `edge-${child.id}`,
      });
      await save(paths, data);
      return { node: publicNode(childNode), edge: publicEdge(edge) };
    });
  }

  async function syncNodeLockedInto(data, paths, noteId) {
    // Used by backfill/edge creation when the parent was never synced: build a
    // minimal node from the note store if possible.
    if (typeof resolveNotes !== 'function') return;
    try {
      const notes = await resolveNotes(data.docId);
      const all = [...(notes.roots ?? []), ...(notes.roots ?? []).flatMap((root) => root.nodes ?? [])];
      const found = all.find((item) => item.id === noteId);
      if (!found) return;
      const deleted = found.deleted === true;
      const node = ensureNode(data, {
        id: found.id,
        rootId: found.kind === 'root' ? found.id : found.rootId,
        kind: found.kind === 'root' ? 'root' : 'note',
        title: found.title,
        sessionId: found.sessionId,
        deleted,
        ...(deleted ? { deletedAt: found.deletedAt, deletedBy: found.deletedBy, deletedReason: found.deletedReason } : {}),
        workScene: { objective: found.title ?? '', selection: found.seed ?? found.edge?.payload ?? null, artifacts: [], lastAssistant: '' },
      }, { createOnly: true });
      // PT-13 §2.4: a visible node backfilled without a snapshot takes one now
      // (content-signature reuse applies if it already has one).
      if (nodeVisible(node) && !node.snapshotId) {
        await takeNodeSnapshot(data, paths, node);
      }
    } catch (error) {
      logLine(`graph: could not backfill node ${noteId}: ${error.message}`);
    }
  }

  /** Ensure a parent node exists (with snapshot) without overwriting its scene. */
  async function ensureParentNode(docId, parent) {
    return withLock(docId, async () => {
      const { data, paths } = await load(docId);
      let changed = false;
      const parentId = String(parent?.id ?? '');
      let node = data.nodes[parentId];
      // PT-11 §2.5: never resurrect a deleted parent and never create a fresh
      // node from an already-deleted note.
      if (node && !nodeVisible(node)) {
        logLine(`graph: ensureParentNode kept tombstone ${parentId}`);
        return publicNode(node);
      }
      if (!node && parent?.deleted === true) {
        logLine(`graph: ensureParentNode skipped deleted note ${parentId}`);
        return null;
      }
      if (!node) {
        node = ensureNode(data, {
          id: parentId,
          rootId: parent.kind === 'root' ? parentId : parent.rootId,
          kind: parent.kind === 'root' ? 'root' : 'note',
          title: parent.title ?? '',
          sessionId: parent.sessionId ?? '',
          workScene: { objective: parent.title ?? '', selection: parent.seed ?? null, artifacts: [], lastAssistant: '' },
        });
        changed = true;
      }
      // PT-08 R3: an existing parent keeps its workScene/title/sessionId/updatedAt;
      // only a missing snapshot may be filled in (PT-13 §2.4: reuse-aware).
      if (!node.snapshotId) {
        await takeNodeSnapshot(data, paths, node);
        changed = true;
      }
      if (changed) await save(paths, data);
      return publicNode(node);
    });
  }

  /* ------------------------------ backfill ------------------------------ */

  function tombstoneSnapshotFields(source) {
    return {
      deletedAt: source?.deletedAt ?? nowIso(),
      deletedBy: clip(source?.deletedBy ?? 'note-store', 120),
      ...(source?.deletedReason ? { deletedReason: clip(source.deletedReason, 500) } : {}),
    };
  }

  /** PT-11 §2.5 self-heal: a note tombstone wins over a stale visible graph node. */
  function healTombstonedNode(data, note, warnings) {
    if (note?.deleted !== true) return false;
    const node = data.nodes[note.id];
    if (!node || !nodeVisible(node)) return false;
    node.deleted = true;
    Object.assign(node, tombstoneSnapshotFields(note));
    node.updatedAt = nowIso();
    for (const edge of Object.values(data.edges)) {
      if (edge.from === node.id || edge.to === node.id) edge.dangling = true;
    }
    const warning = `graph: node ${node.id} was visible but its note is deleted; healed as a tombstone`;
    warnings.push(warning);
    logLine(warning);
    return true;
  }

  function createNodeFromNote(data, note, { kind, rootId }, warnings) {
    const deleted = note?.deleted === true;
    ensureNode(data, {
      id: note.id,
      rootId,
      kind,
      title: note.title,
      sessionId: note.sessionId,
      workScene: { objective: note.title ?? '', selection: note.seed ?? note.edge?.payload ?? null, artifacts: [], lastAssistant: '' },
      deleted,
      ...(deleted ? tombstoneSnapshotFields(note) : {}),
    }, { createOnly: true });
    if (deleted) {
      const warning = `graph: created tombstone node ${note.id} from a deleted note`;
      warnings.push(warning);
      logLine(warning);
    }
  }

  /**
   * Backfill every note of the document into the graph (idempotent).
   *
   * PT-08 R3: this is a READ-driven reconstruction and must only CREATE missing
   * nodes/edges. Existing nodes are authoritative for their workScene/updatedAt/
   * title/sessionId (they are maintained by syncNode after a note turn and by
   * explicit GraphPatch ops); clobbering them here made `GET /graph` /
   * `GET /graph/export` erase a root node's lastAssistant/artifacts. No-op calls
   * also must not rewrite graph.json.
   *
   * PT-11 §2.5: `resolveNotes` is expected to include deleted notes
   * (`includeDeleted:true`). A deleted note gets a tombstone node instead of a
   * visible one, an existing visible node is healed into a tombstone (with a
   * warning, and deliberately WITHOUT an audit entry: a read path must not write
   * audit noise), tombstone nodes never get structure edges, and removed edges
   * are never resurrected.
   */
  async function backfill(docId) {
    if (typeof resolveNotes !== 'function') return { added: 0, edges: 0 };
    return withLock(docId, async () => {
      const { data, paths } = await load(docId);
      const notes = await resolveNotes(docId);
      const warnings = [];
      let added = 0;
      let edges = 0;
      let healed = 0;
      let changed = false;
      for (const root of notes.roots ?? []) {
        const existing = data.nodes[root.id];
        if (existing) {
          if (healTombstonedNode(data, root, warnings)) {
            healed += 1;
            changed = true;
          }
          continue; // never overwrite an existing node
        }
        createNodeFromNote(data, root, { kind: 'root', rootId: root.id }, warnings);
        added += 1;
        changed = true;
      }
      if (changed) await save(paths, data);
      // Edges are created per child note after nodes exist.
      for (const root of notes.roots ?? []) {
        for (const note of root.nodes ?? []) {
          const { data: current, paths: currentPaths } = await load(docId);
          let touched = false;
          if (!current.nodes[note.id]) {
            createNodeFromNote(current, note, { kind: 'note', rootId: root.id }, warnings);
            added += 1;
            touched = true;
          } else if (healTombstonedNode(current, note, warnings)) {
            healed += 1;
            touched = true;
          }
          const currentNode = current.nodes[note.id];
          if (!currentNode || !nodeVisible(currentNode)) {
            if (touched) await save(currentPaths, current);
            continue;
          }
          if (Object.values(current.edges).some((edge) => edge.to === note.id)) {
            if (touched) await save(currentPaths, current);
            continue; // an existing (possibly removed) edge is never resurrected
          }
          const parentId = note.parentId && current.nodes[note.parentId] ? note.parentId : root.id;
          const parentNode = current.nodes[parentId];
          if (!parentNode || !nodeVisible(parentNode)) {
            if (touched) await save(currentPaths, current);
            continue;
          }
          // An existing parent only gets its missing snapshot filled; its scene
          // is never overwritten by the child's edge reconstruction.
          if (!parentNode.snapshotId) {
            await takeNodeSnapshot(current, currentPaths, parentNode);
          }
          const childNode = ensureNode(current, {
            id: note.id,
            rootId: root.id,
            kind: 'note',
            title: note.title,
            sessionId: note.sessionId,
            workScene: { objective: note.title ?? '', selection: note.edge?.payload ?? note.seed ?? null, artifacts: [], lastAssistant: '' },
          }, { createOnly: true });
          // An existing child keeps its snapshot too; only a missing one is made.
          let childSnapshotId = childNode.snapshotId;
          if (!childSnapshotId) {
            childSnapshotId = (await takeNodeSnapshot(current, currentPaths, childNode)).snapshotId;
          }
          await addEdgeLocked(current, currentPaths, {
            from: parentId,
            to: childNode.id,
            type: note.edge?.type ?? 'selection',
            // PT-15 §4.3: backfill keeps a relation label stored on the note edge.
            label: note.edge?.label ?? '',
            baseSnapshot: parentNode.snapshotId,
            childSnapshot: childSnapshotId,
            delta: note.edge?.payload ?? note.seed ?? null,
            transition: { kind: note.edge?.type ?? 'selection', summary: clip(note.edge?.payload?.quote ?? '', 2000) },
            id: `edge-${note.id}`,
          });
          await save(currentPaths, current);
          edges += 1;
        }
      }
      return { added, edges, healed };
    });
  }

  /* ------------------------------ mutation ------------------------------ */

  function validatePatch(data, patch) {
    const ops = Array.isArray(patch?.ops) ? patch.ops : null;
    if (!ops || !ops.length) throw httpError(400, 'a graph patch needs at least one op');
    if (ops.length > MAX_PATCH_OPS) throw httpError(413, 'too many graph patch ops');
    const allowed = new Set([
      'setWorkScene', 'updateNode', 'addEdge', 'addReference', 'removeNode',
      'restoreNode', 'removeEdge', 'reparentNode', 'takeSnapshot', 'updateEdge',
      // PT-20: permanent removal of an already-tombstoned node (+ its edges).
      'purgeNode',
    ]);
    for (const op of ops) {
      if (!op || typeof op !== 'object') throw httpError(400, 'invalid graph patch op');
      if (!allowed.has(op.op)) throw httpError(400, `unknown graph patch op: ${op.op}`);
      if (['setWorkScene', 'updateNode', 'takeSnapshot'].includes(op.op) && !data.nodes[op.noteId]) {
        throw httpError(404, `graph node not found: ${op.noteId}`);
      }
      if ((op.op === 'addEdge' || op.op === 'addReference') && (!data.nodes[op.from] || !data.nodes[op.to])) {
        throw httpError(404, 'graph edge endpoint not found');
      }
      if (op.op === 'updateEdge') {
        // PT-15 §4.3: the label is a required string (an empty string clears it).
        if (typeof op.edgeId !== 'string' || !op.edgeId) {
          throw httpError(400, 'updateEdge needs an edgeId', { code: 'graph/invalid-edge-id' });
        }
        if (!data.edges[op.edgeId]) {
          throw httpError(404, `graph edge not found: ${op.edgeId}`, { code: 'graph/edge-not-found', details: { edgeId: op.edgeId } });
        }
        if (typeof op.label !== 'string') {
          throw httpError(400, 'updateEdge needs a string label', { code: 'graph/invalid-label', details: { edgeId: op.edgeId } });
        }
      }
    }
    return ops;
  }

  function tombstonePayload(call) {
    return { deleted: call.deleted, at: call.at, by: call.by, reason: call.reason };
  }

  async function applyRemoveNode(data, paths, op, ctx) {
    if (!isTrue(op.confirm)) {
      throw httpError(400, 'confirm:true is required to remove a graph node', { code: 'graph/confirm-required' });
    }
    const noteId = String(op.noteId ?? '');
    const node = data.nodes[noteId];
    if (!node) throw httpError(404, `graph node not found: ${noteId}`);
    requireAgentScope(data, ctx, noteId);
    if (!nodeVisible(node)) {
      const details = { alreadyDeleted: true, nodeId: noteId };
      const error = httpError(409, `graph node is already deleted: ${noteId}`, { code: 'graph/node-already-deleted', details });
      error.alreadyDeleted = true;
      throw error;
    }
    const policy = op.policy === undefined || op.policy === null || op.policy === '' ? 'refuse' : String(op.policy);
    if (!REMOVE_POLICIES.has(policy)) {
      throw httpError(400, `invalid remove policy: ${policy}`, { code: 'graph/invalid-policy' });
    }
    const descendants = visibleDescendants(data, noteId);
    let keep = [];
    if (policy === 'refuse' && descendants.length) throw nodeHasChildrenError(descendants);
    if (policy === 'prune') {
      if (node.kind === 'root') {
        throw httpError(409, 'root nodes cannot be pruned; use cascade or refuse', { code: 'graph/root-prune-unsupported' });
      }
      const descendantIds = new Set(descendants.map((child) => child.id));
      for (const raw of Array.isArray(op.keep) ? op.keep : []) {
        const id = String(raw ?? '').trim();
        if (!id || keep.includes(id)) continue;
        if (!descendantIds.has(id)) {
          throw httpError(400, `keep must name a visible descendant of ${noteId}: ${id}`, { code: 'graph/invalid-keep' });
        }
        keep.push(id);
      }
    }
    // A kept boundary node keeps its whole subtree: only descendants NOT covered
    // by a kept node (or by another kept node's subtree) are tombstoned.
    const keepSet = new Set(keep);
    const keptSubtree = new Set();
    for (const child of descendants) {
      if (keepSet.has(child.id) || (child.parentId && keptSubtree.has(child.parentId))) {
        keptSubtree.add(child.id);
      }
    }
    const keptIds = descendants.filter((child) => keptSubtree.has(child.id)).map((child) => child.id);
    const deletedIds = [noteId, ...descendants.filter((child) => !keptSubtree.has(child.id)).map((child) => child.id)];
    const deletionSet = new Set(deletedIds);
    const parentEdge = findParentEdge(data, noteId);
    const survivingParentId = parentEdge ? parentEdge.from : null;
    const reparented = [];
    if (policy === 'prune') {
      const boundary = descendants.filter((child) => keepSet.has(child.id) && deletionSet.has(child.parentId));
      for (const child of boundary) {
        if (!survivingParentId || deletionSet.has(survivingParentId)) {
          throw httpError(409, `cannot prune ${noteId}: it has no surviving parent for kept descendants`, { code: 'graph/prune-no-parent' });
        }
        const keptEdge = findParentEdge(data, child.id);
        if (keptEdge) markEdgeRemoved(keptEdge, ctx, op.reason);
        const newEdge = await addEdgeLocked(data, paths, {
          from: survivingParentId,
          to: child.id,
          type: 'parent',
          delta: null,
          transition: { kind: 'prune', from: noteId },
        });
        reparented.push({
          noteId: child.id,
          parentId: survivingParentId,
          oldEdgeId: keptEdge ? keptEdge.id : null,
          edgeId: newEdge.id,
        });
        ctx.reparents.push({ noteId: child.id, parentId: survivingParentId });
      }
    }
    const at = nowIso();
    const by = ctx.actorNoteId ? String(ctx.actorNoteId) : ctx.actorKind;
    const reason = clip(op.reason ?? '', 500);
    for (const id of deletedIds) {
      const target = data.nodes[id];
      target.deleted = true;
      target.deletedAt = at;
      target.deletedBy = by;
      if (reason) target.deletedReason = reason;
      target.updatedAt = at;
      ctx.tombstones.push({ noteId: id, deleted: true, at, by, reason });
    }
    const affectedEdges = new Set();
    for (const edge of Object.values(data.edges)) {
      if (!deletionSet.has(edge.from) && !deletionSet.has(edge.to)) continue;
      affectedEdges.add(edge.id);
      edge.dangling = true; // PT-11: removed is untouched, dangling records the tombstone link
    }
    ctx.changed = true;
    ctx.audits.push({
      op: 'removeNode',
      reason: op.reason,
      policy,
      target: { nodeIds: deletedIds },
      affected: { nodes: deletedIds, edges: [...affectedEdges], reparented: reparented.map((item) => item.noteId) },
      detail: { policy, deleted: deletedIds.length, kept: keptIds.length, reparented: reparented.map((item) => item.noteId) },
    });
    return {
      op: 'removeNode',
      noteId,
      policy,
      deleted: deletedIds,
      affected: { nodes: deletedIds, edges: [...affectedEdges], reparented },
    };
  }

  async function applyRestoreNode(data, op, ctx) {
    if (!isTrue(op.confirm)) {
      throw httpError(400, 'confirm:true is required to restore a graph node', { code: 'graph/confirm-required' });
    }
    const noteId = String(op.noteId ?? '');
    const node = data.nodes[noteId];
    if (!node) throw httpError(404, `graph node not found: ${noteId}`);
    requireAgentScope(data, ctx, noteId);
    if (nodeVisible(node)) {
      return { op: 'restoreNode', noteId, alreadyVisible: true, affected: { nodes: [], edges: [], reparented: [] } };
    }
    const includeDescendants = isTrue(op.includeDescendants);
    const restored = [noteId];
    if (includeDescendants) {
      const visited = new Set([noteId]);
      const queue = [noteId];
      while (queue.length) {
        const current = queue.shift();
        for (const edge of Object.values(data.edges)) {
          if (edge.from !== current || edge.removed === true) continue;
          if (!STRUCTURE_EDGE_TYPES.has(edge.type)) continue;
          const child = data.nodes[edge.to];
          if (!child || visited.has(child.id)) continue;
          visited.add(child.id);
          if (child.deleted === true) restored.push(child.id);
          queue.push(child.id);
        }
      }
    }
    const at = nowIso();
    const by = ctx.actorNoteId ? String(ctx.actorNoteId) : ctx.actorKind;
    const reason = clip(op.reason ?? '', 500);
    for (const id of restored) {
      const target = data.nodes[id];
      delete target.deleted;
      delete target.deletedAt;
      delete target.deletedBy;
      delete target.deletedReason;
      target.updatedAt = at;
      ctx.tombstones.push({ noteId: id, deleted: false, at, by, reason });
    }
    const restoredSet = new Set(restored);
    const affectedEdges = [];
    for (const edge of Object.values(data.edges)) {
      if (edge.removed === true || edge.dangling !== true) continue;
      const touchesRestored = restoredSet.has(edge.from) || restoredSet.has(edge.to);
      if (!touchesRestored) continue;
      if (!nodeVisible(data.nodes[edge.from]) || !nodeVisible(data.nodes[edge.to])) continue;
      edge.dangling = false;
      affectedEdges.push(edge.id);
    }
    ctx.changed = true;
    ctx.audits.push({
      op: 'restoreNode',
      reason: op.reason,
      target: { nodeIds: restored },
      affected: { nodes: restored, edges: affectedEdges },
      detail: { includeDescendants, restored: restored.length },
    });
    return {
      op: 'restoreNode',
      noteId,
      restored,
      affected: { nodes: restored, edges: affectedEdges, reparented: [] },
    };
  }

  /**
   * PT-20: permanently remove one tombstoned node.
   *
   * `purgeNode` is the physical counterpart of the PT-11 `removeNode` tombstone:
   * the node and **every** incident edge (structure and reference/embed alike)
   * are deleted from `graph.json`, so the node vanishes from every read path and
   * from the raw export instead of lingering as a tombstone. The injected
   * `notePurge` hook (index.js -> noteStore.markPurged) then physically deletes
   * the backing note file, which is what keeps the read-driven backfill from
   * recreating the tombstone (`resolveNotes` would otherwise keep listing it).
   *
   * v1 boundaries: only a `deleted === true` node may be purged; root nodes are
   * refused because their folder hosts the note session/attachments of the whole
   * tree; the audit journal is append-only (historical `removeNode` entries are
   * never rewritten). Snapshots of the removed node/edges become unreferenced and
   * are reclaimed by the regular save() snapshot GC.
   */
  async function applyPurgeNode(data, op, ctx) {
    if (!isTrue(op.confirm)) {
      throw httpError(400, 'confirm:true is required to purge a graph node', { code: 'graph/confirm-required' });
    }
    const noteId = String(op.noteId ?? '');
    const node = data.nodes[noteId];
    if (!node) {
      throw httpError(404, `graph node not found: ${noteId}`, { code: 'graph/node-not-found', details: { nodeId: noteId } });
    }
    requireAgentScope(data, ctx, noteId);
    // A root folder is the session cwd / attachment host of the whole note tree;
    // physically removing it would orphan them, so v1 refuses root purges.
    if (node.kind === 'root' || noteId.startsWith('root-')) {
      throw httpError(400, `root node cannot be purged: ${noteId}`, {
        code: 'graph/purge-root-unsupported',
        details: { nodeId: noteId },
      });
    }
    if (node.deleted !== true) {
      throw httpError(400, `graph node is not deleted: ${noteId}`, {
        code: 'graph/node-not-purged',
        details: { nodeId: noteId },
      });
    }
    const removedEdgeIds = [];
    for (const edge of Object.values(data.edges)) {
      if (edge.from !== noteId && edge.to !== noteId) continue;
      removedEdgeIds.push(edge.id);
      delete data.edges[edge.id];
    }
    delete data.nodes[noteId];
    const at = nowIso();
    const by = ctx.actorNoteId ? String(ctx.actorNoteId) : ctx.actorKind;
    const reason = clip(op.reason ?? '', 500);
    ctx.changed = true;
    // The note-file deletion is delegated to runNoteHooks after the graph commit
    // (same honest failure accounting as tombstone/reparent).
    ctx.purged.push({ noteId, at, by, reason });
    ctx.audits.push({
      op: 'purgeNode',
      reason: op.reason,
      target: { nodeIds: [noteId], edgeIds: removedEdgeIds },
      affected: { nodes: [noteId], edges: removedEdgeIds },
      detail: { kind: node.kind, edges: removedEdgeIds.length },
    });
    return {
      op: 'purgeNode',
      noteId,
      purged: true,
      affected: { nodes: [noteId], edges: removedEdgeIds, reparented: [] },
    };
  }

  function applyRemoveEdge(data, op, ctx) {
    if (!isTrue(op.confirm)) {
      throw httpError(400, 'confirm:true is required to remove a graph edge', { code: 'graph/confirm-required' });
    }
    const edgeId = String(op.edgeId ?? '');
    const edge = data.edges[edgeId];
    if (!edge) throw httpError(404, `graph edge not found: ${edgeId}`);
    if (ctx.actorKind === 'agent') {
      const actorId = ctx.actorNoteId ? String(ctx.actorNoteId) : '';
      if (!actorId) throw httpError(403, 'agent graph writes need their actor note id', { code: 'graph/forbidden' });
      if (!isWithinAgentSubtree(data, actorId, edge.from) && !isWithinAgentSubtree(data, actorId, edge.to)) {
        throw httpError(403, `agent may only remove edges inside its own subtree: ${edgeId}`, {
          code: 'graph/forbidden',
          details: { actorNoteId: actorId, edgeId },
        });
      }
    }
    if (edge.removed === true) {
      return { op: 'removeEdge', edgeId, alreadyRemoved: true, affected: { nodes: [], edges: [], reparented: [] } };
    }
    markEdgeRemoved(edge, ctx, op.reason);
    ctx.changed = true;
    ctx.audits.push({
      op: 'removeEdge',
      reason: op.reason,
      target: { edgeIds: [edgeId], nodeIds: [edge.from, edge.to] },
    });
    return {
      op: 'removeEdge',
      edgeId,
      affected: { nodes: [edge.from, edge.to], edges: [edgeId], reparented: [] },
    };
  }

  /**
   * PT-15 §4.3: rewrite the relation label of an existing edge. Additive and
   * audited; removed/dangling edges are 409 (they no longer describe a live
   * relation) and an unknown edge is 404, matching the existing error style.
   */
  function applyUpdateEdge(data, op, ctx) {
    const edgeId = String(op.edgeId ?? '');
    const edge = data.edges[edgeId];
    if (!edge) {
      throw httpError(404, `graph edge not found: ${edgeId}`, { code: 'graph/edge-not-found', details: { edgeId } });
    }
    if (edge.removed === true || edge.dangling === true) {
      throw httpError(409, `graph edge is removed: ${edgeId}`, {
        code: 'graph/edge-removed',
        details: { edgeId, removed: Boolean(edge.removed), dangling: Boolean(edge.dangling) },
      });
    }
    if (ctx.actorKind === 'agent') {
      const actorId = ctx.actorNoteId ? String(ctx.actorNoteId) : '';
      if (!actorId) throw httpError(403, 'agent graph writes need their actor note id', { code: 'graph/forbidden' });
      if (!isWithinAgentSubtree(data, actorId, edge.from) && !isWithinAgentSubtree(data, actorId, edge.to)) {
        throw httpError(403, `agent may only edit edges inside its own subtree: ${edgeId}`, {
          code: 'graph/forbidden',
          details: { actorNoteId: actorId, edgeId },
        });
      }
    }
    const label = edgeLabelClip(op.label);
    const previous = typeof edge.label === 'string' ? edge.label : '';
    edge.label = label;
    if (label !== previous) ctx.changed = true;
    ctx.audits.push({
      op: 'updateEdge',
      reason: op.reason,
      target: { edgeIds: [edgeId], nodeIds: [edge.from, edge.to] },
      detail: {
        edgeId,
        // PT-15 §4.3: audit carries the edge id and the final label length.
        labelLength: Array.from(label).length,
        changed: label !== previous,
      },
    });
    return {
      op: 'updateEdge',
      edgeId,
      label,
      affected: { nodes: [edge.from, edge.to], edges: [edgeId], reparented: [] },
    };
  }

  async function applyReparentNode(data, paths, op, ctx) {
    if (!isTrue(op.confirm)) {
      throw httpError(400, 'confirm:true is required to reparent a graph node', { code: 'graph/confirm-required' });
    }
    const noteId = String(op.noteId ?? '');
    const parentId = String(op.parentId ?? '');
    if (!noteId || !parentId) throw httpError(400, 'reparentNode needs noteId and parentId');
    const node = requireVisibleNode(data, noteId);
    const parent = data.nodes[parentId];
    if (!parent || !nodeVisible(parent)) throw httpError(404, `graph parent node not found: ${parentId}`);
    requireAgentScope(data, ctx, noteId);
    if (node.kind === 'root') {
      throw httpError(409, `root node cannot be reparented: ${noteId}`, { code: 'graph/root-not-movable' });
    }
    if (parentId === noteId) {
      throw httpError(400, 'a node cannot be its own parent', { code: 'graph/invalid-parent' });
    }
    // Cycle check uses the existing structure walk (reference/embed excluded).
    if (pathExists(data, noteId, parentId)) {
      throw httpError(409, `reparenting ${noteId} under ${parentId} would create a cycle`, { code: 'graph/cycle' });
    }
    const oldEdge = findParentEdge(data, noteId);
    if (oldEdge && oldEdge.from === parentId) {
      return {
        op: 'reparentNode',
        noteId,
        parentId,
        unchanged: true,
        affected: { nodes: [], edges: [], reparented: [] },
      };
    }
    if (oldEdge) markEdgeRemoved(oldEdge, ctx, op.reason);
    const newEdge = await addEdgeLocked(data, paths, {
      from: parentId,
      to: noteId,
      type: 'parent',
      delta: null,
      transition: { kind: 'reparent', from: oldEdge ? oldEdge.from : null },
    });
    node.updatedAt = nowIso();
    ctx.reparents.push({ noteId, parentId });
    ctx.changed = true;
    ctx.audits.push({
      op: 'reparentNode',
      reason: op.reason,
      target: { nodeIds: [noteId, parentId] },
      detail: { parentId, oldParentId: oldEdge ? oldEdge.from : null, edgeId: newEdge.id },
    });
    return {
      op: 'reparentNode',
      noteId,
      parentId,
      edgeId: newEdge.id,
      oldEdgeId: oldEdge ? oldEdge.id : null,
      affected: {
        nodes: [noteId, parentId],
        edges: [newEdge.id, ...(oldEdge ? [oldEdge.id] : [])],
        reparented: [{ noteId, parentId, oldEdgeId: oldEdge ? oldEdge.id : null, edgeId: newEdge.id }],
      },
    };
  }

  async function applyOneOp(data, paths, op, ctx) {
    if (op.op === 'setWorkScene') {
      const node = requireVisibleNode(data, op.noteId);
      requireAgentScope(data, ctx, node.id);
      node.workScene = sanitizeWorkScene(op.workScene, logLine);
      node.updatedAt = nowIso();
      ctx.changed = true;
      ctx.audits.push({
        op: 'setWorkScene',
        reason: op.reason,
        target: { nodeIds: [node.id] },
        detail: { objective: clip(node.workScene.objective, 200) },
      });
      return { op: 'setWorkScene', noteId: node.id, affected: { nodes: [node.id], edges: [], reparented: [] } };
    }
    if (op.op === 'updateNode') {
      const node = requireVisibleNode(data, op.noteId);
      requireAgentScope(data, ctx, node.id);
      if (typeof op.title === 'string') node.title = titleClip(op.title);
      if (Array.isArray(op.tags)) node.tags = op.tags.slice(0, 20).map((tag) => clip(tag, 40));
      node.updatedAt = nowIso();
      ctx.changed = true;
      ctx.audits.push({
        op: 'updateNode',
        reason: op.reason,
        target: { nodeIds: [node.id] },
        detail: { title: typeof op.title === 'string' ? titleClip(op.title) : null, tags: Array.isArray(node.tags) ? node.tags.length : 0 },
      });
      return { op: 'updateNode', noteId: node.id, affected: { nodes: [node.id], edges: [], reparented: [] } };
    }
    if (op.op === 'takeSnapshot') {
      const node = requireVisibleNode(data, op.noteId);
      requireAgentScope(data, ctx, node.id);
      // PT-13 §2.4: reuse the current snapshot when the node content signature is
      // unchanged (an explicit takeSnapshot of an unchanged scene is a no-op).
      const snapshot = await takeNodeSnapshot(data, paths, node);
      if (!snapshot.reused) ctx.changed = true;
      ctx.audits.push({
        op: 'takeSnapshot',
        reason: op.reason,
        target: { nodeIds: [node.id] },
        detail: { snapshotId: snapshot.snapshotId, reused: snapshot.reused },
      });
      return {
        op: 'takeSnapshot',
        noteId: node.id,
        snapshotId: snapshot.snapshotId,
        reused: snapshot.reused,
        affected: { nodes: [node.id], edges: [], reparented: [] },
      };
    }
    if (op.op === 'addEdge' || op.op === 'addReference') {
      const from = String(op.from ?? '');
      const to = String(op.to ?? '');
      // PT-11 R §0 G7 / §2.3: resolve the effective edge type before the scope
      // check, so an agent cannot turn a checked `addEdge` into a structure edge
      // by omitting `type` (default `reply`) or by using `addReference`.
      let type = 'reference';
      if (op.op === 'addEdge') {
        if (op.type !== undefined && op.type !== null && op.type !== '' && !EDGE_TYPES.has(String(op.type))) {
          throw httpError(400, `invalid graph edge type: ${op.type}`, { code: 'graph/invalid-edge-type' });
        }
        type = op.type === undefined || op.type === null || op.type === '' ? 'reply' : String(op.type);
      }
      const fromNode = data.nodes[from];
      const toNode = data.nodes[to];
      if (!fromNode || !toNode) throw httpError(404, 'graph edge endpoint not found');
      if (!nodeVisible(fromNode) || !nodeVisible(toNode)) {
        throw httpError(409, `graph edge endpoint is deleted: ${!nodeVisible(fromNode) ? from : to}`, {
          code: 'graph/node-deleted',
          details: { nodeIds: [from, to] },
        });
      }
      requireAgentScope(data, ctx, from, 'edge source');
      // Structure edges form the note tree, so an agent may only point them at
      // its own subtree; `reference` is a side link and may cross subtrees (it
      // never affects the parent chain). HTTP users are not restricted (G7).
      if (ctx.actorKind === 'agent' && STRUCTURE_EDGE_TYPES.has(type)) {
        const actorId = String(ctx.actorNoteId ?? '');
        if (!isWithinAgentSubtree(data, actorId, to)) {
          throw httpError(403, `agent may only add structure edges inside its own subtree: ${from} -> ${to}`, {
            code: 'graph/forbidden',
            details: { actorNoteId: actorId, from, to, type },
          });
        }
      }
      const edge = await addEdgeLocked(data, paths, {
        from,
        to,
        type,
        delta: op.delta ?? null,
        transition: op.transition ?? null,
        // PT-15 §4.3: `addEdge` accepts the relation label directly.
        label: op.label,
        id: op.id,
      });
      ctx.changed = true;
      ctx.audits.push({
        op: op.op,
        reason: op.reason,
        target: { nodeIds: [from, to], edgeIds: [edge.id] },
        detail: { type: edge.type, labelLength: Array.from(edge.label ?? '').length },
      });
      return { op: op.op, edgeId: edge.id, checksum: edge.checksum, label: edge.label, affected: { nodes: [from, to], edges: [edge.id], reparented: [] } };
    }
    if (op.op === 'removeNode') return applyRemoveNode(data, paths, op, ctx);
    if (op.op === 'restoreNode') return applyRestoreNode(data, op, ctx);
    // PT-20: permanent removal of a tombstoned node (+ every incident edge).
    if (op.op === 'purgeNode') return applyPurgeNode(data, op, ctx);
    if (op.op === 'removeEdge') return applyRemoveEdge(data, op, ctx);
    if (op.op === 'updateEdge') return applyUpdateEdge(data, op, ctx);
    if (op.op === 'reparentNode') return applyReparentNode(data, paths, op, ctx);
    throw httpError(400, `unknown graph patch op: ${op.op}`);
  }

  /** Apply the injected note-store hooks, reporting honest success/failure counts. */
  async function runNoteHooks(docId, ctx, runtimeWarnings) {
    const notesSynced = { nodes: 0, reparented: 0, purged: 0 };
    const notesFailed = { nodes: 0, reparented: 0, purged: 0 };
    if (ctx.tombstones.length) {
      if (!tombstoneHook) {
        runtimeWarnings.push(`note tombstone hook is unavailable; ${ctx.tombstones.length} note file(s) were not tombstoned`);
        logLine(`graph: noteTombstone hook is not configured (${ctx.tombstones.length} tombstone(s) not written)`);
      } else {
        for (const call of ctx.tombstones) {
          try {
            const ok = await tombstoneHook(docId, call.noteId, tombstonePayload(call));
            if (ok) {
              notesSynced.nodes += 1;
            } else {
              notesFailed.nodes += 1;
              runtimeWarnings.push(`note tombstone skipped ${call.noteId}: the note id has no backing note file`);
            }
          } catch (error) {
            notesFailed.nodes += 1;
            runtimeWarnings.push(`note tombstone failed for ${call.noteId}: ${error?.message ?? error}`);
            logLine(`graph: note tombstone failed for ${call.noteId}: ${error?.message ?? error}`);
          }
        }
      }
    }
    if (ctx.reparents.length) {
      if (!reparentHook) {
        runtimeWarnings.push(`note reparent hook is unavailable; ${ctx.reparents.length} note file(s) keep their previous parent`);
        logLine(`graph: noteReparent hook is not configured (${ctx.reparents.length} reparent(s) not written)`);
      } else {
        for (const call of ctx.reparents) {
          try {
            const ok = await reparentHook(docId, call.noteId, call.parentId);
            if (ok) {
              notesSynced.reparented += 1;
            } else {
              notesFailed.reparented += 1;
              runtimeWarnings.push(`note reparent skipped ${call.noteId} -> ${call.parentId}: the note id has no backing note file`);
            }
          } catch (error) {
            notesFailed.reparented += 1;
            runtimeWarnings.push(`note reparent failed for ${call.noteId} -> ${call.parentId}: ${error?.message ?? error}`);
            logLine(`graph: note reparent failed for ${call.noteId}: ${error?.message ?? error}`);
          }
        }
      }
    }
    if (ctx.purged.length) {
      // PT-20: the graph node is already physically removed; the injected hook
      // deletes the backing note file so a later backfill cannot resurrect it.
      // A failure is reported honestly (warning + log) exactly like tombstones.
      if (!purgeHook) {
        runtimeWarnings.push(`note purge hook is unavailable; ${ctx.purged.length} note file(s) were not purged`);
        logLine(`graph: notePurge hook is not configured (${ctx.purged.length} purge(s) not written)`);
      } else {
        for (const call of ctx.purged) {
          try {
            const ok = await purgeHook(docId, call.noteId);
            if (ok) {
              notesSynced.purged += 1;
            } else {
              notesFailed.purged += 1;
              runtimeWarnings.push(`note purge skipped ${call.noteId}: the note id has no backing note file`);
            }
          } catch (error) {
            notesFailed.purged += 1;
            runtimeWarnings.push(`note purge failed for ${call.noteId}: ${error?.message ?? error}`);
            logLine(`graph: note purge failed for ${call.noteId}: ${error?.message ?? error}`);
          }
        }
      }
    }
    return { notesSynced, notesFailed };
  }

  function auditActor(ctx) {
    return { kind: ctx.actorKind, ...(ctx.actorNoteId ? { noteId: String(ctx.actorNoteId) } : {}) };
  }

  /**
   * PT-11 R §0 G4 hardening: the audit journal is a **precondition** of a graph
   * mutation, not a best-effort side effect. One append-only entry per mutating
   * op is written before `graph.json` (audit-before-save). An append failure
   * aborts the patch with 503 `graph/audit-unavailable`: nothing is persisted, no
   * note hook runs and the in-memory data is discarded, so the journal never
   * claims a mutation that did not land. A missing backend is still tolerated for
   * legacy/test compositions (log warning, `auditId:null`); production injects
   * `createAudit()`.
   */
  async function runAudit(docId, ctx, runtimeWarnings) {
    if (!ctx.audits.length) return { auditId: null, auditIds: [] };
    if (!auditBackend) {
      logLine('graph: audit backend is not configured; the committed mutation was not audited');
      return { auditId: null, auditIds: [] };
    }
    const auditIds = [];
    for (const record of ctx.audits) {
      let appended;
      try {
        appended = await auditBackend.append(docId, {
          op: record.op,
          actor: auditActor(ctx),
          reason: record.reason,
          policy: record.policy,
          target: record.target,
          affected: record.affected,
          requestId: ctx.requestId ?? undefined,
          detail: record.detail,
        });
      } catch (error) {
        // Earlier ops of the same patch may already be audited even though none of
        // their data will ever be committed; record that rollback so the journal
        // stays interpretable (best-effort: the backend is failing after all).
        let rollbackAuditId = null;
        if (auditIds.length) {
          try {
            const rollback = await auditBackend.append(docId, {
              op: 'audit/rollback',
              actor: auditActor(ctx),
              reason: 'graph audit append failed; the patch was aborted before save',
              detail: { failedOp: record.op, ops: ctx.audits.map((item) => item.op), auditIds },
            });
            rollbackAuditId = rollback?.id ?? null;
          } catch (rollbackError) {
            logLine(`graph: rollback audit append failed: ${rollbackError?.message ?? rollbackError}`);
          }
        }
        logLine(`graph: audit append failed for ${record.op}; the graph patch was aborted: ${error?.message ?? error}`);
        throw httpError(503, 'graph audit journal is unavailable; the patch was not applied', {
          code: 'graph/audit-unavailable',
          details: {
            docId: String(docId),
            op: record.op,
            ops: ctx.audits.map((item) => item.op),
            actorKind: ctx.actorKind,
            actorNoteId: ctx.actorNoteId ? String(ctx.actorNoteId) : null,
            requestId: ctx.requestId ?? null,
            auditIds,
            rollbackAuditId,
            cause: String(error?.message ?? error),
          },
        });
      }
      if (appended?.id) auditIds.push(appended.id);
    }
    return { auditId: auditIds.length ? auditIds[auditIds.length - 1] : null, auditIds };
  }

  /**
   * PT-11 R: the audit entry was written but `save` failed. Append one rollback
   * entry (the mutation never landed) best-effort and report the id so the
   * caller can correlate the failed write with the journal.
   */
  async function appendRollbackAudit(docId, ctx, auditIds, failedOp, reason, error) {
    if (!auditBackend || !ctx.audits.length) return null;
    try {
      const appended = await auditBackend.append(docId, {
        op: 'audit/rollback',
        actor: auditActor(ctx),
        reason,
        detail: {
          failedOp: failedOp ?? null,
          ops: ctx.audits.map((record) => record.op),
          auditIds,
          cause: String(error?.message ?? error),
        },
      });
      return appended?.id ?? null;
    } catch (rollbackError) {
      logLine(`graph: rollback audit append failed: ${rollbackError?.message ?? rollbackError}`);
      return null;
    }
  }

  function aggregateAffected(results) {
    const affected = { nodes: [], edges: [], reparented: [] };
    for (const result of results) {
      const item = result?.affected;
      if (!item) continue;
      for (const id of item.nodes ?? []) if (!affected.nodes.includes(id)) affected.nodes.push(id);
      for (const id of item.edges ?? []) if (!affected.edges.includes(id)) affected.edges.push(id);
      for (const entry of item.reparented ?? []) {
        if (!affected.reparented.some((existing) => existing.noteId === entry.noteId && existing.parentId === entry.parentId)) {
          affected.reparented.push(entry);
        }
      }
    }
    return affected;
  }

  async function applyPatch(docId, patch, {
    actorNoteId = null,
    actorKind = 'user',
    requestId = null,
    syncNoteTitles = true,
  } = {}) {
    return withLock(docId, async () => {
      const { data, paths } = await load(docId);
      const ops = validatePatch(data, patch);
      const ctx = {
        actorKind: actorKind === 'agent' ? 'agent' : (actorKind === 'system' ? 'system' : 'user'),
        actorNoteId,
        requestId,
        changed: false,
        audits: [],
        tombstones: [],
        reparents: [],
        // PT-20: nodes physically removed by this patch (note-file purge calls).
        purged: [],
      };
      const results = [];
      for (const op of ops) {
        results.push(await applyOneOp(data, paths, op, ctx));
      }
      const runtimeWarnings = [];
      // PT-11 R §0 G4 hardening: audit the patch intent BEFORE the graph file is
      // written. A journal failure aborts the whole patch (graph.json untouched,
      // note hooks skipped, in-memory data discarded) with 503
      // `graph/audit-unavailable`; `auditId` is only returned once the commit
      // succeeded.
      const auditResult = await runAudit(docId, ctx, runtimeWarnings);
      const auditId = auditResult.auditId;
      if (ctx.changed) {
        try {
          await save(paths, data);
        } catch (error) {
          // The intent is already in the journal but the commit failed: append a
          // rollback entry (best-effort) and rethrow the original error carrying
          // the audit id so the failed patch can be traced.
          const rollbackAuditId = await appendRollbackAudit(
            docId, ctx, auditResult.auditIds, ctx.audits[0]?.op ?? null, 'graph save failed', error,
          );
          logLine(`graph: graph.json save failed; the patch was rolled back: ${error?.message ?? error}`);
          if (error && typeof error === 'object') {
            error.auditId = auditId;
            error.rollbackAuditId = rollbackAuditId;
            const existingDetails = error.details && typeof error.details === 'object' ? error.details : {};
            error.details = {
              ...existingDetails,
              docId: String(docId),
              op: ctx.audits[0]?.op ?? null,
              ops: ctx.audits.map((record) => record.op),
              auditId,
              rollbackAuditId,
            };
          }
          throw error;
        }
      }
      // PT-08 §H2 (G11): a successful `updateNode {title}` must also update the
      // backing note JSON (`titleSource:"manual"`), so the graph and the notes
      // list never disagree. The host injects `syncNodeTitle`; graph.js itself
      // never reads or writes note files. `syncNoteTitles:false` is used by the
      // legacy-title read migration, where the note JSON was already persisted
      // with its derived `seed`/`default` source and must not flip to manual.
      const titleOps = typeof syncNodeTitle === 'function' && syncNoteTitles !== false
        ? ops.filter((op) => op.op === 'updateNode' && typeof op.title === 'string')
        : [];
      let titlesSynced = 0;
      for (const op of titleOps) {
        const node = data.nodes[op.noteId];
        if (!node) continue;
        try {
          if (await syncNodeTitle(docId, op.noteId, node.title)) titlesSynced += 1;
        } catch (error) {
          // The graph patch is already committed; report the failed note sync
          // in the log instead of pretending the whole patch failed.
          logLine(`graph: could not sync the note title for ${op.noteId}: ${error?.message ?? error}`);
        }
      }
      const noteHookResult = await runNoteHooks(docId, ctx, runtimeWarnings);
      const result = {
        ok: true,
        results,
        affected: aggregateAffected(results),
        graph: summary(data),
        actorNoteId,
        actorKind: ctx.actorKind,
        notesSynced: noteHookResult.notesSynced,
        notesFailed: noteHookResult.notesFailed,
        auditId: auditResult.auditId,
        auditIds: auditResult.auditIds,
        warnings: data.warnings.concat(runtimeWarnings),
      };
      if (titleOps.length) result.titlesSynced = titlesSynced;
      return result;
    });
  }

  /* --------------------------- context / reads -------------------------- */

  /**
   * Parent-chain context (PT-11 §2.4, tightened by PT-13 §2.1 / G5).
   *
   * Walks upwards through the first non-removed parent-class in-edge (dangling
   * is allowed: after a cascade the surviving child's parent edge is dangling).
   * A tombstoned ancestor is represented by one `已删除父节点: <title|id>` line
   * that counts against both the depth and the byte budget, and the walk
   * continues along that deleted node's own parent edge so the live ancestors
   * above a tombstone still reach the model.
   *
   * Budget (strict): `[graph-context]\n` (header) and every `\n---\n` separator
   * count against the hard MAX_CONTEXT_BYTES UTF-8 cap; `bytes` is always
   * `Buffer.byteLength(text)`. A block that does not fit is never dropped
   * outright: its first line (`父节点:` / `已删除父节点:`) is kept, remaining
   * fields are appended in priority order (objective → lastAssistant → quote →
   * artifacts → edge label → edge delta) within the remaining budget and
   * `…[truncated]` ends the block. Budget for the ancestor title lines is reserved up front, so a
   * single oversized ancestor cannot starve the rest of the chain. Returns null
   * when nothing fits / there is no parent chain.
   *
   * Additive result: `{text, bytes, truncated, layers, droppedLayers}`.
   */
  function formatContext(data, noteId) {
    const budgetBytes = contextBudgetNow();
    const start = data.nodes[noteId];
    if (!start || !nodeVisible(start)) return null;
    const chain = [];
    let cursor = start;
    const seen = new Set([start.id]);
    while (cursor && chain.length < MAX_CONTEXT_DEPTH) {
      const parentEdge = Object.values(data.edges).find((edge) => edge.removed !== true
        && edge.to === cursor.id
        && STRUCTURE_EDGE_TYPES.has(edge.type)
        && !seen.has(edge.from));
      const parent = parentEdge ? data.nodes[parentEdge.from] : null;
      if (!parent) break;
      seen.add(parent.id);
      chain.push({ node: parent, edge: parentEdge });
      cursor = parent;
    }
    if (!chain.length) return null;
    const byteLength = (value) => Buffer.byteLength(value, 'utf8');
    const layers = chain.map(({ node, edge }) => {
      const visible = nodeVisible(node);
      const titleLine = visible ? `父节点: ${node.title || node.id}` : `已删除父节点: ${node.title || node.id}`;
      const fieldLines = [];
      if (visible) {
        const scene = node.workScene ?? {};
        // Contract priority: objective → lastAssistant → quote → artifacts → delta.
        if (scene.objective) fieldLines.push(`目标: ${clip(scene.objective, 400)}`);
        if (scene.lastAssistant) fieldLines.push(`上轮结论: ${clip(scene.lastAssistant, 700)}`);
        if (scene.selection?.quote) fieldLines.push(`引用: ${clip(scene.selection.quote, 500)}`);
        if (scene.artifacts?.length) fieldLines.push(`产物: ${scene.artifacts.slice(0, 8).map((artifact) => artifact.name).join(', ')}`);
        // PT-15 §4.3: the edge relation label is the primary "边传递" fact; the
        // raw delta (when present) is appended after it. A label-only edge emits
        // no (empty) delta line.
        const edgeLabel = typeof edge?.label === 'string' ? edge.label.trim() : '';
        if (edgeLabel) fieldLines.push(`关系: ${clip(edgeLabel, 200)}`);
        if (edge?.delta) fieldLines.push(`边传递: ${clip(JSON.stringify(edge.delta), 500)}`);
      }
      return { titleLine, fieldLines, titleBytes: byteLength(titleLine) };
    });

    const headerBytes = byteLength(CONTEXT_HEADER);
    const separatorBytes = byteLength(CONTEXT_SEPARATOR);
    const markerBytes = byteLength(`\n${CONTEXT_TRUNCATED_MARKER}`);
    const fullParts = layers.map((layer) => [layer.titleLine, ...layer.fieldLines].join('\n'));
    const fullBytes = headerBytes + fullParts.reduce((sum, part, index) => sum + (index ? separatorBytes : 0) + byteLength(part), 0);
    if (fullBytes <= budgetBytes) {
      const text = `${CONTEXT_HEADER}${fullParts.join(CONTEXT_SEPARATOR)}`;
      return { text, bytes: byteLength(text), truncated: false, layers: fullParts.length, droppedLayers: 0 };
    }

    // Reserve the separator + title line (+ marker, if the layer has fields) of
    // every deeper ancestor so the head of the chain cannot starve the tail.
    const reserveAfter = new Array(layers.length + 1).fill(0);
    for (let index = layers.length - 1; index >= 0; index -= 1) {
      const layer = layers[index];
      reserveAfter[index] = reserveAfter[index + 1] + separatorBytes + layer.titleBytes + (layer.fieldLines.length ? markerBytes : 0);
    }
    const parts = [];
    let remaining = budgetBytes - headerBytes;
    let truncated = false;
    let dropped = 0;
    for (let index = 0; index < layers.length; index += 1) {
      const layer = layers[index];
      const separatorCost = index > 0 ? separatorBytes : 0;
      const available = remaining - separatorCost - reserveAfter[index + 1];
      if (available < layer.titleBytes) {
        dropped = layers.length - index;
        break;
      }
      let block = layer.titleLine;
      let used = layer.titleBytes;
      let cut = false;
      for (const fieldLine of layer.fieldLines) {
        const cost = 1 + byteLength(fieldLine);
        if (used + cost <= available) {
          block += `\n${fieldLine}`;
          used += cost;
        } else {
          cut = true;
          break;
        }
      }
      if (cut) {
        truncated = true;
        if (used + markerBytes <= available) {
          block += `\n${CONTEXT_TRUNCATED_MARKER}`;
          used += markerBytes;
        }
      }
      parts.push(block);
      remaining -= separatorCost + used;
    }
    if (!parts.length) return null;
    if (dropped > 0) truncated = true;
    const text = `${CONTEXT_HEADER}${parts.join(CONTEXT_SEPARATOR)}`;
    return {
      text,
      bytes: byteLength(text),
      truncated,
      layers: parts.length,
      droppedLayers: dropped,
    };
  }

  async function contextFor(docId, noteId) {
    const { data } = await load(docId);
    return formatContext(data, noteId);
  }

  async function query(docId, options = {}) {
    const { data } = await load(docId);
    const start = String(options.start ?? '').trim();
    const depth = Math.max(1, Math.min(Number(options.depth) || 2, MAX_DEPTH));
    const relationRaw = String(options.relation ?? 'out').toLowerCase();
    if (!['out', 'in', 'both'].includes(relationRaw)) throw httpError(400, 'invalid graph relation');
    const relation = relationRaw;
    const includeDeleted = options.includeDeleted === true;
    const nodes = [];
    const edges = [];
    if (start) {
      // PT-08 R3 (P2): the start node must be a visible node, matching the
      // summary/query filtering of deleted nodes and dangling edges. An explicit
      // `includeDeleted:true` (agent graph_query) may start at a tombstone.
      const startNode = data.nodes[start];
      if (!startNode || (!includeDeleted && !nodeVisible(startNode))) throw httpError(404, 'graph start node not found');
      const queue = [{ id: start, depth: 0 }];
      const visited = new Set([start]);
      while (queue.length) {
        const current = queue.shift();
        nodes.push(publicNode(data.nodes[current.id]));
        if (current.depth >= depth) continue;
        for (const edge of Object.values(data.edges)) {
          // PT-11 §0 G2: one visibility rule; endpoint tombstones make the edge
          // invisible even before the self-heal pass flags it dangling.
          if (!includeDeleted && !edgeVisible(data, edge)) continue;
          const match = relation === 'in' ? edge.to === current.id : (relation === 'both' ? (edge.from === current.id || edge.to === current.id) : edge.from === current.id);
          if (!match) continue;
          const next = edge.from === current.id ? edge.to : edge.from;
          const nextNode = data.nodes[next];
          if (!nextNode || (!includeDeleted && !nodeVisible(nextNode))) continue;
          if (!edges.some((item) => item.id === edge.id)) edges.push(publicEdge(edge));
          if (next && !visited.has(next)) {
            visited.add(next);
            queue.push({ id: next, depth: current.depth + 1 });
          }
        }
      }
    } else {
      for (const node of Object.values(data.nodes)) if (includeDeleted || nodeVisible(node)) nodes.push(publicNode(node));
      for (const edge of Object.values(data.edges)) if (includeDeleted || edgeVisible(data, edge)) edges.push(publicEdge(edge));
    }
    return {
      docId: data.docId,
      start: start || null,
      relation,
      depth,
      includeDeleted,
      nodes,
      edges,
      warnings: data.warnings,
    };
  }

  async function exportGraph(docId) {
    const { data } = await load(docId);
    // PT-11 §2.2: raw graph (tombstones included) + the visibility summary; no
    // physical cleanup and no audit inlining.
    return { graph: data, summary: summary(data) };
  }

  /** PT-11 §2.2: single node read with the unified visibility rule. 404 by default
   * for a missing or tombstoned node; `includeDeleted:true` returns the tombstone. */
  async function getNode(docId, nodeId, { includeDeleted = false } = {}) {
    const { data } = await load(docId);
    const id = String(nodeId ?? '');
    const node = data.nodes[id];
    if (!node) throw httpError(404, 'graph node not found', { code: 'graph/node-not-found', details: { nodeId: id } });
    if (!includeDeleted && !nodeVisible(node)) {
      throw httpError(404, 'graph node not found', { code: 'graph/node-not-found', details: { nodeId: id } });
    }
    return publicNode(node);
  }

  /** PT-11 §2.2: single edge read; `removed`/`dangling` are 404 unless
   * `includeDeleted:true`. */
  async function getEdge(docId, edgeId, { includeDeleted = false } = {}) {
    const { data } = await load(docId);
    const id = String(edgeId ?? '');
    const edge = data.edges[id];
    if (!edge) throw httpError(404, 'graph edge not found', { code: 'graph/edge-not-found', details: { edgeId: id } });
    if (!includeDeleted && !edgeVisible(data, edge)) {
      throw httpError(404, 'graph edge not found', { code: 'graph/edge-not-found', details: { edgeId: id } });
    }
    return publicEdge(edge);
  }

  /** PT-11 §2.2: delegate to the injected audit backend (safe degrade without it). */
  async function auditRead(docId, options = {}) {
    if (!auditBackend || typeof audit.read !== 'function') {
      logLine('graph: auditRead requested without an audit backend');
      return { entries: [], hasMore: false, next: null, warnings: ['audit backend unavailable'] };
    }
    return audit.read(docId, options);
  }

  return {
    load,
    summary: async (docId) => summary((await load(docId)).data),
    syncNode,
    ensureParentNode,
    addChildEdge,
    backfill,
    applyPatch,
    contextFor,
    query,
    exportGraph,
    formatContext,
    // PT-11 §2.2 unified visibility + detail/audit reads.
    nodeVisible,
    edgeVisible,
    getNode,
    getEdge,
    auditRead,
    // PT-13 §2.4 snapshot lifecycle (the automatic GC runs before every save;
    // this explicit seam supports ops/tests with custom thresholds).
    pruneSnapshots: (data, paths, options = {}) => pruneSnapshots(data, paths, { ...retention, ...options }, logLine),
    takeNodeSnapshot,
    snapshotRetention: { ...retention },
    snapshotSignatureOf,
    maxNodes: MAX_NODES,
    maxEdges: MAX_EDGES,
    maxSnapshots: retention.maxTotal,
  };
}
