/**
 * B4 document-scoped note store.
 *
 * Layout (inside the document workspace, so the existing file API also sees it):
 *
 *   <doc>/notes/<rootNoteId>/root.json
 *   <doc>/notes/<rootNoteId>/nodes/<noteId>.json
 *
 * The store only owns metadata, edge payloads and seeds. Conversations live in
 * real DSH sessions (see lib/note-sessions.js); a note file never duplicates the
 * session transcript as its source of truth.
 */
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { ensureInside, nowIso } from './util.js';

const NOTE_ID_RE = /^(root|note)-[a-z0-9-]{4,80}$/;
const SESSION_ID_RE = /^note-[a-z0-9-]{4,80}$/;
const MAX_ROOTS = 120;
const MAX_NODES_PER_ROOT = 200;
const MAX_TITLE = 200;
const MAX_SEED = 16000;
const MAX_EDGE = 12000;

function httpError(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function clip(value, max) {
  const text = String(value == null ? '' : value);
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** PT-08 §H2: auto titles keep the first 40 single-line characters. */
export const MAX_AUTO_TITLE_CHARS = 40;
// PT-15: `summary` is the post-turn one-line task summary written by the host;
// it behaves like `message` (automatic, never overrides a manual title).
const TITLE_SOURCES = new Set(['manual', 'seed', 'message', 'default', 'summary']);

/** Collapse every whitespace run/newline to one line and bound the auto title. */
export function singleLineTitle(value, max = MAX_AUTO_TITLE_CHARS) {
  const flat = String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
  if (!flat) return '';
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

/** Store-local title bound: at most MAX_TITLE characters (ellipsis included). */
function clipTitle(value) {
  const text = String(value == null ? '' : value).trim();
  if (text.length <= MAX_TITLE) return text;
  return `${text.slice(0, MAX_TITLE - 1)}…`;
}

function firstTitle(candidates) {
  for (const candidate of candidates) {
    const title = singleLineTitle(candidate);
    if (title) return title;
  }
  return '';
}

/** Deterministic root-note title derived from the seed (`seed` / `default`). */
export function deriveSeedTitle(seed) {
  const source = seed && typeof seed === 'object' ? seed : {};
  const title = firstTitle([source.text, source.quote]);
  return title ? { title, titleSource: 'seed' } : { title: '新随笔', titleSource: 'default' };
}

/** Deterministic child-note title derived from the edge payload (`seed` / `default`). */
export function deriveEdgeTitle(edge) {
  const payload = edge && typeof edge === 'object' && edge.payload && typeof edge.payload === 'object' ? edge.payload : {};
  const title = firstTitle([payload.quote, payload.text]);
  return title ? { title, titleSource: 'seed' } : { title: '随笔节点', titleSource: 'default' };
}

/**
 * Resolve the title/titleSource pair for a freshly created note: an explicit
 * non-empty title wins (`manual`), otherwise the deterministic seed/edge title
 * or the default placeholder is used.
 */
function createTitle(input, derived) {
  const explicit = clipTitle(input?.title);
  return explicit ? { title: explicit, titleSource: 'manual' } : derived;
}

/**
 * PT-08 R2: titles produced by older plugin versions (before `titleSource`
 * existed) were wall-clock placeholders. Only these are lazily migrated; a
 * legacy note with a real custom title stays untouched.
 */
const LEGACY_AUTO_TITLES = new Set(['新随笔', '随笔节点']);

function isLegacyAutoTitle(value) {
  const text = String(value == null ? '' : value).trim();
  if (!text) return false;
  if (LEGACY_AUTO_TITLES.has(text)) return true;
  // `随笔 <locale date>` / `随笔 <anything>` — the old workbench used
  // `随笔 ${new Date().toLocaleString()}` as the root note title.
  return /^随笔\s+\S/.test(text);
}

function safeNodeId(value) {
  const id = String(value == null ? '' : value).trim();
  if (!NOTE_ID_RE.test(id)) throw httpError(400, 'invalid note id');
  return id;
}

function safeSessionId(value) {
  const id = String(value == null ? '' : value).trim();
  if (!SESSION_ID_RE.test(id)) throw httpError(400, 'invalid note session id');
  return id;
}

/**
 * PT-11R §3: serialise the whole read → modify → write transaction of one note
 * file, keyed by the logical note (docId + noteId). Every note id maps to exactly
 * one JSON file (`<doc>/notes/<root>/root.json` or
 * `<doc>/notes/<root>/nodes/<note>.json`), and writes to `root.json` use the root
 * note id as the key, so a root file has a single queue too.
 *
 * PT-11 only serialised the *write* of a file. That still failed under Windows:
 * a concurrent read handle on the same file makes `rename(temp -> target)` fail
 * with EPERM (sharing violation), so 18-way same-note read-modify-write could
 * abort. The transaction now covers the read as well, so our own tasks never read
 * and replace one note concurrently; different notes stay parallel. Handlers
 * inside a transaction must only call the unqueued helpers
 * (`readRoot`/`readNodeFile`/`writeJsonAtomic`/`findNote`) and must never
 * re-enter `enqueueNoteTxn` (that would deadlock). A bounded retry keeps the
 * atomic temp+rename write safe against external readers/scanners.
 */
const noteTxns = new Map();
const TRANSIENT_FS_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const WRITE_RETRIES = 8;
const WRITE_RETRY_MS = 12;

function delay(ms) {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

function enqueueNoteTxn(key, task) {
  const previous = noteTxns.get(key) ?? Promise.resolve();
  const run = previous.then(task, task);
  const tracked = run.then(() => undefined, () => undefined);
  noteTxns.set(key, tracked);
  tracked.then(() => {
    if (noteTxns.get(key) === tracked) noteTxns.delete(key);
  });
  return run;
}

function noteTxnKey(docId, noteId) {
  return `${String(docId)}\u0000${String(noteId)}`;
}

/** Read one note JSON; transient sharing errors are retried, anything else reads as null. */
async function readNoteJson(file) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return JSON.parse(await fsp.readFile(file, 'utf8'));
    } catch (error) {
      if (TRANSIENT_FS_CODES.has(error?.code) && attempt < WRITE_RETRIES) {
        await delay(WRITE_RETRY_MS * (attempt + 1));
        continue;
      }
      return null;
    }
  }
}

async function writeJsonAtomic(target, payload) {
  const line = `${JSON.stringify(payload, null, 2)}\n`;
  const temp = `${target}.tmp`;
  // A read handle held by another process (or an external scanner) can make the
  // atomic replace fail with a transient sharing violation; retry with backoff.
  for (let attempt = 0; ; attempt += 1) {
    try {
      await fsp.writeFile(temp, line, 'utf8');
      await fsp.rename(temp, target);
      return;
    } catch (error) {
      if (!TRANSIENT_FS_CODES.has(error?.code) || attempt >= WRITE_RETRIES) throw error;
      await delay(WRITE_RETRY_MS * (attempt + 1));
    }
  }
}

/**
 * PT-20: delete one note file with the same transient-sharing retry as the
 * atomic write above (a scanner/read handle on Windows can make unlink fail with
 * EPERM/EBUSY). Returns true when a file was removed, false when it was already
 * gone (which is not an error for an idempotent purge).
 */
async function unlinkNoteFile(file) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await fsp.unlink(file);
      return true;
    } catch (error) {
      if (error?.code === 'ENOENT') return false;
      if (!TRANSIENT_FS_CODES.has(error?.code) || attempt >= WRITE_RETRIES) throw error;
      await delay(WRITE_RETRY_MS * (attempt + 1));
    }
  }
}

export function createNoteStore({ resolveDocDir, log } = {}) {
  const logLine = typeof log === 'function' ? log : () => {};

  async function docNotesDir(docId) {
    if (typeof resolveDocDir !== 'function') throw new Error('note store: document resolver is unavailable');
    const docDir = await resolveDocDir(String(docId ?? ''));
    if (!docDir) throw httpError(404, 'document not found');
    const notesDir = path.join(docDir, 'notes');
    await fsp.mkdir(notesDir, { recursive: true });
    return { docDir, notesDir };
  }

  function rootDir(notesDir, rootId) {
    const dir = ensureInside(notesDir, path.join(notesDir, safeNodeId(rootId)));
    if (!dir) throw httpError(400, 'note path escapes the workspace');
    return dir;
  }

  /** PT-11R §3: run a whole note transaction inside that note's queue. */
  function withNoteTxn(docId, noteId, task) {
    return enqueueNoteTxn(noteTxnKey(docId, noteId), task);
  }

  async function readRoot(notesDir, rootId) {
    const dir = rootDir(notesDir, rootId);
    const file = path.join(dir, 'root.json');
    const root = await readNoteJson(file);
    if (!root || root.id !== rootId) return null;
    return { root, dir };
  }

  async function readNodeFile(notesDir, rootId, noteId) {
    if (noteId === rootId) {
      const found = await readRoot(notesDir, rootId);
      return found ? { ...found, kind: 'root' } : null;
    }
    const dir = rootDir(notesDir, rootId);
    const file = ensureInside(dir, path.join(dir, 'nodes', `${safeNodeId(noteId)}.json`));
    if (!file) throw httpError(400, 'note path escapes the workspace');
    const node = await readNoteJson(file);
    if (!node || node.id !== noteId) return null;
    return { node, dir, kind: 'node' };
  }

  /**
   * Resolve a note id to its backing file using directory listings only: locating
   * a note must never hold a file handle (a read handle would make another task's
   * atomic replace fail on Windows). The content is read and validated by
   * `readLocatedNote` afterwards.
   */
  async function locateNoteFile(notesDir, noteId) {
    const id = safeNodeId(noteId);
    const roots = await fsp.readdir(notesDir, { withFileTypes: true }).catch(() => []);
    for (const entry of roots) {
      if (!entry.isDirectory() || !NOTE_ID_RE.test(entry.name)) continue;
      const dir = rootDir(notesDir, entry.name);
      if (entry.name === id) {
        const files = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
        if (files.some((file) => file.isFile() && file.name === 'root.json')) {
          return { kind: 'root', rootId: id, dir, file: path.join(dir, 'root.json') };
        }
        continue;
      }
      const nodesDir = path.join(dir, 'nodes');
      const files = await fsp.readdir(nodesDir, { withFileTypes: true }).catch(() => []);
      if (files.some((file) => file.isFile() && file.name === `${id}.json`)) {
        return { kind: 'node', rootId: entry.name, dir, file: path.join(nodesDir, `${id}.json`) };
      }
    }
    return null;
  }

  /** Read/validate the note JSON a location points at (inside its transaction). */
  async function readLocatedNote(located, noteId) {
    if (!located) return null;
    const payload = await readNoteJson(located.file);
    if (!payload || payload.id !== noteId) return null;
    if (located.kind === 'root') return { root: payload, dir: located.dir, rootId: located.rootId, kind: 'root' };
    return { node: payload, dir: located.dir, rootId: located.rootId, kind: 'node' };
  }

  /** Find a note without knowing its root: locate the file by name, then read it. */
  async function findNote(docId, noteId) {
    const { notesDir } = await docNotesDir(docId);
    const id = safeNodeId(noteId);
    const located = await locateNoteFile(notesDir, id);
    return readLocatedNote(located, id);
  }

  /** Cheap pre-check: only legacy placeholder titles without a source are migrated. */
  function needsLegacyTitleMigration(item) {
    if (!item || typeof item !== 'object') return false;
    const hasSource = item.titleSource !== undefined && item.titleSource !== null;
    return !hasSource && isLegacyAutoTitle(item.title);
  }

  /**
   * PT-08 R2: lazily migrate one old note JSON in place. Older plugin versions
   * wrote `title: "随笔 <locale date>"` / `新随笔` / `随笔节点` and had no
   * `titleSource`. On a read, such a note gets the same deterministic derived
   * title a fresh note would get now (`seed` when a seed/edge payload exists,
   * otherwise the canonical default with `titleSource:"default"`).
   *
   * PT-11R §3: the re-read + write runs inside that note's transaction, so the
   * migration can never interleave with another writer (or hold a read handle
   * across another task's atomic replace). Writes are atomic (temp + rename) and
   * idempotent: once `titleSource` is set the note is never touched again. A
   * write failure only logs and leaves the stored title in place — reads must
   * never fail because of the migration.
   *
   * @returns {Promise<object|null>} the fresh raw note payload (also when no
   *   migration was needed), or null when the note disappeared.
   */
  async function migrateLegacyTitle(docId, noteId, onMigrated) {
    return withNoteTxn(docId, noteId, async () => {
      const found = await findNote(docId, noteId);
      if (!found) return null;
      const kind = found.kind;
      const target = kind === 'root' ? found.root : found.node;
      if (target.deleted === true) return target;
      if (!needsLegacyTitleMigration(target)) return target;
      const derived = kind === 'root' ? deriveSeedTitle(target.seed) : deriveEdgeTitle(target.edge);
      if (!derived || !derived.title) return target;
      const previousTitle = target.title;
      target.title = derived.title;
      target.titleSource = derived.titleSource;
      try {
        await writeJsonAtomic(targetFile(found, target.id), target);
      } catch (error) {
        // Degrade: return the stored title and keep reads working.
        target.title = previousTitle;
        delete target.titleSource;
        logLine(`notes: could not migrate the legacy title of ${target.id ?? 'unknown'}: ${error?.message ?? error}`);
        return target;
      }
      logLine(`notes: migrated legacy title of ${target.id ?? 'unknown'} (${derived.titleSource})`);
      if (typeof onMigrated === 'function') {
        try {
          await onMigrated(kind === 'root' ? publicRoot(target) : publicNode(target));
        } catch (error) {
          logLine(`notes: legacy-title callback failed for ${target.id ?? 'unknown'}: ${error?.message ?? error}`);
        }
      }
      return target;
    });
  }

  async function list(docId, { includeDeleted = false, onMigrated } = {}) {
    const { notesDir } = await docNotesDir(docId);
    const entries = await fsp.readdir(notesDir, { withFileTypes: true }).catch(() => []);
    const roots = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || !NOTE_ID_RE.test(entry.name)) continue;
      if (roots.length >= MAX_ROOTS) break;
      const found = await readRoot(notesDir, entry.name);
      if (!found) continue;
      // PT-20: a purged record is permanently gone and never listed again (not
      // even with includeDeleted); physical purges normally delete the file, this
      // also covers the non-physical fallback flag.
      if (found.root.purged === true) continue;
      // PT-11 §3: tombstones are hidden from the default listing (routes 404 the
      // detail) but stay readable with includeDeleted so the graph/UI can offer
      // restore. A tombstoned note is never lazily title-migrated.
      const rootDeleted = found.root.deleted === true;
      if (rootDeleted && !includeDeleted) continue;
      // PT-08 R2: old roots keep their creation-time placeholder title until a
      // read migrates them (see migrateLegacyTitle).
      if (!rootDeleted && needsLegacyTitleMigration(found.root)) {
        const fresh = await migrateLegacyTitle(docId, found.root.id, onMigrated);
        if (fresh) found.root = fresh;
      }
      const nodesDir = path.join(found.dir, 'nodes');
      const nodeFiles = await fsp.readdir(nodesDir, { withFileTypes: true }).catch(() => []);
      const nodes = [];
      for (const nodeFile of nodeFiles) {
        if (!nodeFile.isFile() || !nodeFile.name.endsWith('.json')) continue;
        let node = await readNoteJson(path.join(nodesDir, nodeFile.name));
        if (!node || !NOTE_ID_RE.test(String(node.id ?? ''))) continue;
        // PT-20: purged children are permanently invisible (see the root case).
        if (node.purged === true) continue;
        const nodeDeleted = node.deleted === true;
        if (nodeDeleted && !includeDeleted) continue;
        if (!nodeDeleted && needsLegacyTitleMigration(node)) {
          const fresh = await migrateLegacyTitle(docId, node.id, onMigrated);
          if (fresh) node = fresh;
        }
        nodes.push(publicNode(node));
      }
      nodes.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
      roots.push({
        ...publicRoot(found.root),
        nodes,
        nodeCount: nodes.length,
      });
    }
    roots.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
    return { roots, rootCount: roots.length };
  }

  function publicRoot(root) {
    return {
      id: root.id,
      docId: root.docId,
      kind: 'root',
      title: root.title,
      // PT-08 §H2 additive fields; historical note JSON without them reads as null.
      titleSource: root.titleSource ?? null,
      autoTitleUpdatedAt: root.autoTitleUpdatedAt ?? null,
      sessionId: root.sessionId,
      seed: root.seed ?? null,
      // PT-11 §3: tombstone fields; historical note JSON without them reads as false/null.
      deleted: root.deleted === true,
      deletedAt: root.deletedAt ?? null,
      // PT-13 §3 (G4): additive metadata of the first real `[edge-context]`
      // injection; historical note JSON without it reads as null.
      edgeInjection: root.edgeInjection ?? null,
      createdAt: root.createdAt,
      updatedAt: root.updatedAt,
    };
  }

  function publicNode(node) {
    return {
      id: node.id,
      rootId: node.rootId,
      parentId: node.parentId ?? null,
      kind: 'note',
      title: node.title,
      // PT-08 §H2 additive fields; historical note JSON without them reads as null.
      titleSource: node.titleSource ?? null,
      autoTitleUpdatedAt: node.autoTitleUpdatedAt ?? null,
      sessionId: node.sessionId,
      edge: node.edge ?? null,
      seed: node.seed ?? null,
      // PT-11 §3: tombstone fields; historical note JSON without them reads as false/null.
      deleted: node.deleted === true,
      deletedAt: node.deletedAt ?? null,
      // PT-13 §3 (G4): additive metadata of the first real `[edge-context]`
      // injection; historical note JSON without it reads as null.
      edgeInjection: node.edgeInjection ?? null,
      createdAt: node.createdAt,
      updatedAt: node.updatedAt,
    };
  }

  async function createRoot(docId, input = {}) {
    const { notesDir } = await docNotesDir(docId);
    const existingRoots = (await fsp.readdir(notesDir, { withFileTypes: true }).catch(() => []))
      .filter((entry) => entry.isDirectory() && NOTE_ID_RE.test(entry.name));
    if (existingRoots.length >= MAX_ROOTS) throw httpError(409, 'note root limit reached');
    const id = `root-${crypto.randomUUID()}`;
    const sessionId = safeSessionId(`note-${crypto.randomUUID()}`);
    const now = nowIso();
    const seed = input.seed && typeof input.seed === 'object' ? sanitizeSeed(input.seed) : null;
    // PT-08 §H2: an omitted/blank title is derived deterministically, never a
    // wall-clock timestamp. An explicit title is kept and marked manual.
    const named = createTitle(input, deriveSeedTitle(seed));
    const root = {
      schemaVersion: 2,
      id,
      docId: String(docId),
      title: named.title,
      titleSource: named.titleSource,
      sessionId,
      seed,
      createdAt: now,
      updatedAt: now,
    };
    const dir = rootDir(notesDir, id);
    await fsp.mkdir(path.join(dir, 'nodes'), { recursive: true });
    await writeJsonAtomic(path.join(dir, 'root.json'), root);
    logLine(`notes: created root ${id} (session ${sessionId})`);
    return { ...publicRoot(root), docDir: dir, nodes: [] };
  }

  /**
   * PT-11R §3: creating a child updates the root record too, so the whole
   * root read → child insert → root write runs in that root's transaction (the
   * new node file itself is unique and needs no queue). The root note id is the
   * same key `updateTitle`/`markDeleted` use for the root file.
   */
  async function createNode(docId, input = {}) {
    const rootId = safeNodeId(input.rootId);
    return withNoteTxn(docId, rootId, async () => {
      const { notesDir } = await docNotesDir(docId);
      const found = await readRoot(notesDir, rootId);
      if (!found) throw httpError(404, 'note root not found');
      // PT-11 §3: a tombstoned parent cannot grow a new child (write guard).
      if (found.root.deleted === true) throw httpError(409, 'parent note is deleted');
      const parentId = input.parentId ? safeNodeId(input.parentId) : rootId;
      if (parentId !== rootId) {
        const parent = await readNodeFile(notesDir, rootId, parentId);
        if (!parent) throw httpError(404, 'parent note not found');
        if (parent.node.deleted === true) throw httpError(409, 'parent note is deleted');
      }
      const nodesDir = path.join(found.dir, 'nodes');
      await fsp.mkdir(nodesDir, { recursive: true });
      const existing = await fsp.readdir(nodesDir).catch(() => []);
      if (existing.length >= MAX_NODES_PER_ROOT) throw httpError(409, 'note tree is full for this root');
      const id = `note-${crypto.randomUUID()}`;
      const now = nowIso();
      const edge = input.edge ? sanitizeEdge(input.edge) : null;
      const seed = input.seed && typeof input.seed === 'object' ? sanitizeSeed(input.seed) : null;
      // PT-08 §H2: child titles default to the edge payload quote/text.
      const named = createTitle(input, deriveEdgeTitle(edge));
      const node = {
        schemaVersion: 2,
        id,
        docId: String(docId),
        rootId,
        parentId,
        title: named.title,
        titleSource: named.titleSource,
        sessionId: safeSessionId(`note-${crypto.randomUUID()}`),
        edge,
        seed,
        createdAt: now,
        updatedAt: now,
      };
      await writeJsonAtomic(ensureInside(nodesDir, path.join(nodesDir, `${id}.json`)), node);
      const root = found.root;
      root.updatedAt = now;
      await writeJsonAtomic(path.join(found.dir, 'root.json'), root);
      logLine(`notes: created node ${id} under ${rootId}`);
      return { ...publicNode(node), docDir: found.dir };
    });
  }

  async function get(docId, noteId, { includeDeleted = false, onMigrated } = {}) {
    const found = await findNote(docId, noteId);
    if (!found) return null;
    if (found.kind === 'root') {
      // PT-20: a purged record reads as missing regardless of includeDeleted.
      if (found.root.purged === true) return null;
      const rootDeleted = found.root.deleted === true;
      // PT-11 §3: a tombstone reads as "not found" unless the caller explicitly
      // asks for tombstones (routes map the default null to 404).
      if (rootDeleted && !includeDeleted) return null;
      // PT-08 R2: migrate the root and every child note read through the detail
      // response (idempotent; a normal read never writes).
      if (!rootDeleted && needsLegacyTitleMigration(found.root)) {
        const fresh = await migrateLegacyTitle(docId, found.root.id, onMigrated);
        if (fresh) found.root = fresh;
      }
      const nodesDir = path.join(found.dir, 'nodes');
      const files = await fsp.readdir(nodesDir, { withFileTypes: true }).catch(() => []);
      const nodes = [];
      for (const file of files) {
        if (!file.isFile() || !file.name.endsWith('.json')) continue;
        let node = await readNoteJson(path.join(nodesDir, file.name));
        if (!node || node.rootId !== found.root.id) continue;
        // PT-20: purged children read as missing even for includeDeleted.
        if (node.purged === true) continue;
        const nodeDeleted = node.deleted === true;
        if (nodeDeleted && !includeDeleted) continue;
        if (!nodeDeleted && needsLegacyTitleMigration(node)) {
          const fresh = await migrateLegacyTitle(docId, node.id, onMigrated);
          if (fresh) node = fresh;
        }
        nodes.push(publicNode(node));
      }
      nodes.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
      return { ...publicRoot(found.root), kind: 'root', nodes, nodesCount: nodes.length };
    }
    if (found.node.purged === true) return null;
    if (found.node.deleted === true && !includeDeleted) return null;
    if (needsLegacyTitleMigration(found.node)) {
      const fresh = await migrateLegacyTitle(docId, found.node.id, onMigrated);
      if (fresh) found.node = fresh;
    }
    return publicNode(found.node);
  }

  /** Resolve a note's root folder (session cwd) and/or raw metadata. */
  async function locate(docId, noteId) {
    const found = await findNote(docId, noteId);
    if (!found) return null;
    const target = found.kind === 'root' ? found.root : found.node;
    // PT-20: a purged note cannot be located anymore (no session/cwd handoff).
    if (target.purged === true) return null;
    return {
      kind: found.kind,
      rootId: found.rootId,
      rootDir: found.dir,
      noteId: target.id,
      sessionId: String(target.sessionId),
      title: target.title,
      // PT-08 §H2 additive field (historical note JSON has none).
      titleSource: target.titleSource ?? null,
      // PT-11 §3 additive field; historical note JSON has no tombstone.
      deleted: target.deleted === true,
      root: found.kind === 'root' ? publicRoot(found.root) : null,
      node: found.kind === 'root' ? null : publicNode(found.node),
    };
  }

  /** PT-11R §3: the whole updatedAt rewrite is one note transaction. */
  async function touch(docId, noteId) {
    return withNoteTxn(docId, noteId, async () => {
      const found = await findNote(docId, noteId);
      if (!found) return;
      const target = found.kind === 'root' ? found.root : found.node;
      target.updatedAt = nowIso();
      await writeJsonAtomic(targetFile(found, target.id), target);
    });
  }

  /**
   * PT-08 §H2: host-internal title update used by the auto-naming on the first
   * real user message and by the GraphPatch `updateNode` note sync (G11).
   * Writes the note JSON title/titleSource (and, for message naming, the
   * additive `autoTitleUpdatedAt` guard) and returns the public note object, or
   * null when the note id does not exist.
   *
   * PT-11R §3: read + mutate + write run as one serialised note transaction, so
   * concurrent writers never lose each other's fields and never race a replace.
   */
  async function updateTitle(docId, noteId, title, { source = 'manual', autoTitleUpdatedAt = null } = {}) {
    if (!TITLE_SOURCES.has(source)) throw httpError(400, 'invalid title source');
    return withNoteTxn(docId, noteId, async () => {
      const found = await findNote(docId, noteId);
      if (!found) return null;
      const target = found.kind === 'root' ? found.root : found.node;
      target.title = clipTitle(title);
      target.titleSource = source;
      target.updatedAt = nowIso();
      if (autoTitleUpdatedAt) target.autoTitleUpdatedAt = String(autoTitleUpdatedAt);
      await writeJsonAtomic(targetFile(found, target.id), target);
      logLine(`notes: title of ${target.id} updated (${source})`);
      return found.kind === 'root' ? publicRoot(found.root) : publicNode(found.node);
    });
  }

  /** Absolute path of the JSON file backing a found note (root or child). */
  function targetFile(found, noteId) {
    if (found.kind === 'root') return path.join(found.dir, 'root.json');
    const file = ensureInside(path.join(found.dir, 'nodes'), path.join(found.dir, 'nodes', `${safeNodeId(noteId)}.json`));
    if (!file) throw httpError(400, 'note path escapes the workspace');
    return file;
  }

  /**
   * PT-13 §3 (G4): record the metadata of the **first real** `[edge-context]`
   * injection (the creation-time seed / edge payload) in the note JSON.
   *
   * Additive and idempotent: once `edgeInjection` exists it is never
   * overwritten, so the stored numbers always describe the first turn that
   * actually injected the block (later turns inject the same block but must not
   * rewrite the provenance). The write is atomic (temp + rename) and serialised
   * by the same per-note transaction as every other note write. A missing or
   * tombstoned note — or an invalid payload — returns `false`, never throws;
   * callers treat this as best-effort bookkeeping.
   *
   * Shape: `{ at, bytes, truncated, chars, source: 'seed'|'edge' }`, where
   * `bytes`/`chars` describe the injected `[edge-context]` block itself and
   * `truncated` reports whether its 4000-byte budget clipped it.
   *
   * @returns {Promise<boolean>} true only when this call persisted the field.
   */
  async function recordEdgeInjection(docId, noteId, { at = null, bytes = 0, truncated = false, chars = 0, source = 'seed' } = {}) {
    const sourceKind = source === 'edge' || source === 'seed' ? source : null;
    if (!sourceKind) {
      logLine(`notes: ignored edge injection for ${noteId ?? 'unknown'} (invalid source ${JSON.stringify(source)})`);
      return false;
    }
    const payload = {
      at: at ? clip(String(at), 40) : nowIso(),
      bytes: Number.isFinite(Number(bytes)) ? Math.max(0, Math.round(Number(bytes))) : 0,
      truncated: truncated === true,
      chars: Number.isFinite(Number(chars)) ? Math.max(0, Math.round(Number(chars))) : 0,
      source: sourceKind,
    };
    try {
      return await withNoteTxn(docId, noteId, async () => {
        const found = await findNote(docId, noteId);
        if (!found) return false;
        const target = found.kind === 'root' ? found.root : found.node;
        if (target.deleted === true) return false;
        if (target.edgeInjection && typeof target.edgeInjection === 'object') return false;
        target.edgeInjection = payload;
        await writeJsonAtomic(targetFile(found, target.id), target);
        logLine(`notes: recorded the first edge injection for ${target.id} (${payload.source}, ${payload.bytes} bytes${payload.truncated ? ', truncated' : ''})`);
        return true;
      });
    } catch (error) {
      logLine(`notes: could not record the edge injection for ${noteId ?? 'unknown'}: ${error?.message ?? error}`);
      return false;
    }
  }

  /**
   * PT-11 §3: tombstone one note (no physical delete, no session hard-delete).
   * Atomic write; idempotent for an already-tombstoned note; `false` when the
   * note id does not exist. PT-11R §3: one serialised read-modify-write txn.
   */
  async function markDeleted(docId, noteId, { at = null, by = null, reason = null } = {}) {
    return withNoteTxn(docId, noteId, async () => {
      const found = await findNote(docId, noteId);
      if (!found) return false;
      const target = found.kind === 'root' ? found.root : found.node;
      if (target.deleted === true) return true;
      const stamp = at ? String(at) : nowIso();
      target.deleted = true;
      target.deletedAt = stamp;
      const byText = clip(by ?? '', 120);
      if (byText) target.deletedBy = byText;
      const reasonText = clip(reason ?? '', 500);
      if (reasonText) target.deletedReason = reasonText;
      target.updatedAt = stamp;
      await writeJsonAtomic(targetFile(found, target.id), target);
      logLine(`notes: tombstoned ${target.id}${reasonText ? ` (${reasonText})` : ''}`);
      return true;
    });
  }

  /** PT-11 §3: clear the tombstone of one note. Idempotent; `false` when missing. */
  async function markRestored(docId, noteId) {
    return withNoteTxn(docId, noteId, async () => {
      const found = await findNote(docId, noteId);
      if (!found) return false;
      const target = found.kind === 'root' ? found.root : found.node;
      // PT-20: a purged note is not recoverable (only the non-physical fallback
      // leaves a record behind, and it must never be resurrected either).
      if (target.purged === true) return false;
      if (target.deleted !== true) return true;
      delete target.deleted;
      delete target.deletedAt;
      delete target.deletedBy;
      delete target.deletedReason;
      target.updatedAt = nowIso();
      await writeJsonAtomic(targetFile(found, target.id), target);
      logLine(`notes: restored ${target.id}`);
      return true;
    });
  }

  /**
   * PT-20: permanently remove one note (the backend of the graph `purgeNode` op).
   *
   * The default is a **physical delete** of `nodes/<noteId>.json`, which is what
   * keeps the read-driven graph backfill from resurrecting a purged tombstone
   * (`list({includeDeleted:true})` is what feeds it). Root notes are refused
   * because their folder hosts the note sessions/attachments of the whole tree.
   * `physical:false` writes an explicit `purged:true` record instead (fallback
   * seam for a read-only file system); `list`/`get`/`locate` hide either form
   * even when `includeDeleted` is set.
   *
   * One serialised read-then-delete transaction, matching markDeleted/markRestored.
   * Returns `true` when the note was removed (or already purged) and `false` when
   * the note id has no backing file.
   */
  async function markPurged(docId, noteId, { physical = true, at = null } = {}) {
    return withNoteTxn(docId, noteId, async () => {
      const found = await findNote(docId, noteId);
      if (!found) return false;
      if (found.kind === 'root') throw httpError(400, 'root notes cannot be purged');
      const target = found.node;
      const file = targetFile(found, target.id);
      if (physical !== false) {
        const removed = await unlinkNoteFile(file);
        if (!removed) return false;
        logLine(`notes: purged ${target.id} (physical delete)`);
        return true;
      }
      if (target.purged === true) return true;
      const stamp = at ? String(at) : nowIso();
      target.purged = true;
      target.purgedAt = stamp;
      target.updatedAt = stamp;
      await writeJsonAtomic(file, target);
      logLine(`notes: purged ${target.id} (purged flag; the file was kept)`);
      return true;
    });
  }

  /**
   * PT-11 §3: move one note under another parent inside the same root
   * (`reparentNode` / prune-keep boundary rewrite). Root records have no parent
   * and need no write; a missing target, a cross-root parent or a tombstoned
   * parent/node returns `false` (the graph layer reports the failed hook count).
   *
   * PT-11R §3: one serialised txn for the target; the parent file is only read
   * (never rewritten) so no second queue is taken (no lock-order deadlock).
   */
  async function updateParent(docId, noteId, parentId) {
    return withNoteTxn(docId, noteId, async () => {
      const found = await findNote(docId, noteId);
      if (!found) return false;
      if (found.kind === 'root') return true;
      const target = found.node;
      if (target.deleted === true) return false;
      const nextParentId = safeNodeId(parentId);
      const rootId = found.rootId;
      if (nextParentId !== rootId) {
        const parentFile = ensureInside(path.join(found.dir, 'nodes'), path.join(found.dir, 'nodes', `${nextParentId}.json`));
        const parent = parentFile ? await readNoteJson(parentFile) : null;
        if (!parent || parent.id !== nextParentId || parent.rootId !== rootId) return false;
        if (parent.deleted === true) return false;
      }
      if (target.parentId === nextParentId) return true;
      target.parentId = nextParentId;
      target.updatedAt = nowIso();
      await writeJsonAtomic(targetFile(found, target.id), target);
      logLine(`notes: reparented ${target.id} under ${nextParentId}`);
      return true;
    });
  }

  return {
    list,
    createRoot,
    createNode,
    get,
    locate,
    touch,
    updateTitle,
    recordEdgeInjection,
    markDeleted,
    markRestored,
    // PT-20: permanent (physical) note removal behind the graph `purgeNode` op.
    markPurged,
    updateParent,
    findNote,
    maxRoots: MAX_ROOTS,
    maxNodesPerRoot: MAX_NODES_PER_ROOT,
  };
}

function sanitizeSeed(seed) {
  const out = {};
  if (typeof seed.text === 'string') out.text = clip(seed.text, MAX_SEED);
  if (typeof seed.quote === 'string') out.quote = clip(seed.quote, MAX_EDGE);
  if (typeof seed.mode === 'string') out.mode = clip(seed.mode, 40);
  if (typeof seed.sentenceId === 'string') out.sentenceId = clip(seed.sentenceId, 80);
  if (typeof seed.pairId === 'string') out.pairId = clip(seed.pairId, 80);
  // PT-15: explicit block references (graph-node creation from the paper, or a
  // REST seed) must survive sanitisation so the article tools can resolve the
  // node's exact source slice instead of falling back to the whole page.
  if (typeof seed.blockId === 'string') out.blockId = clip(seed.blockId, 80);
  if (Array.isArray(seed.blockIds)) out.blockIds = seed.blockIds.slice(0, 40).map((id) => clip(id, 80));
  if (seed.page !== undefined && Number.isFinite(Number(seed.page))) out.page = Number(seed.page);
  if (Array.isArray(seed.sentenceIds)) out.sentenceIds = seed.sentenceIds.slice(0, 40).map((id) => clip(id, 80));
  return out;
}

function sanitizeEdge(edge) {
  const type = clip(String(edge.type ?? 'reference'), 40);
  let payload = {};
  try {
    const json = JSON.stringify(edge.payload ?? {});
    if (json.length <= MAX_EDGE) payload = JSON.parse(json);
    else payload = { truncated: true, preview: clip(json, MAX_EDGE) };
  } catch {
    payload = {};
  }
  // PT-15: an optional one-line relationship label supplied when the node is
  // created from the graph console ("自然语言描述的关系"). Sanitised here so the
  // backing note JSON can carry it; the graph edge is patched separately.
  const label = typeof edge.label === 'string' ? clip(edge.label.replace(/\s+/g, ' ').trim(), 200) : '';
  const out = { type, payload };
  if (label) out.label = label;
  return out;
}
