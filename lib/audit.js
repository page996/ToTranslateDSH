/**
 * PT-11 append-only graph mutation audit log.
 *
 * Every user/agent-initiated graph mutation (GraphPatch op), file-gateway
 * decision and session archive/unarchive is recorded here so the host can
 * answer "who changed what, when and why" without trusting mutable graph.json
 * metadata. The log is plain JSONL and is only ever appended to; ageing data
 * moves to rotated segments, never to a rewritten file.
 *
 *   <doc>/graph/audit.jsonl              live append-only journal (one JSON/line)
 *   <doc>/graph/audit-<stamp>.jsonl      rotated segments (newest 3 kept)
 *
 * Pure Node (fs/promises + crypto): no Host dependency, no note/graph coupling.
 * Appends are serialized per document so concurrent GraphPatches cannot
 * interleave partial lines or race the rotation rename.
 */
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { ensureInside, nowIso } from './util.js';

const AUDIT_FILE = 'audit.jsonl';
const ROTATED_PREFIX = 'audit-';
const ROTATED_SUFFIX = '.jsonl';
/** Contract §1: rotate the live journal once it grows past 2 MiB. */
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_ROTATED = 3;
const MAX_REASON = 1000;
const MAX_DETAIL_BYTES = 4000;
const MAX_TARGET_ITEMS = 200;
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;
const ACTOR_KINDS = new Set(['user', 'agent', 'system']);

function httpError(status, message, options = {}) {
  const error = new Error(message);
  error.status = status;
  if (options.code) error.code = options.code;
  return error;
}

/** Hard length bound (characters); audits record clipped text without ellipsis. */
function truncate(value, max) {
  const text = String(value == null ? '' : value);
  return text.length > max ? text.slice(0, max) : text;
}

/** Hard byte bound for UTF-8 text (avoids splitting a multi-byte code point). */
function truncateBytes(value, maxBytes) {
  const text = String(value == null ? '' : value);
  const buffer = Buffer.from(text, 'utf8');
  if (buffer.length <= maxBytes) return text;
  const slice = buffer.subarray(0, maxBytes).toString('utf8');
  return slice.endsWith('\uFFFD') ? slice.slice(0, -1) : slice;
}

function auditFileName(stamp) {
  // Windows file names cannot contain ':' — the ISO instant is flattened while
  // staying lexicographically sortable.
  return `${ROTATED_PREFIX}${String(stamp).replace(/[:.]/g, '-')}${ROTATED_SUFFIX}`;
}

function sanitizeJsonObject(raw, maxBytes) {
  if (raw === undefined || raw === null) return undefined;
  let json;
  try {
    json = JSON.stringify(raw);
  } catch {
    return { truncated: true, preview: '"[unserializable]"' };
  }
  if (typeof json !== 'string') return undefined;
  const bytes = Buffer.byteLength(json, 'utf8');
  if (bytes <= maxBytes) {
    try {
      return JSON.parse(json);
    } catch {
      return { truncated: true, bytes, preview: truncateBytes(json, maxBytes) };
    }
  }
  return { truncated: true, bytes, preview: truncateBytes(json, maxBytes) };
}

function sanitizeTarget(raw) {
  if (!raw || typeof raw !== 'object') return undefined;
  const target = {};
  const list = (value) => (Array.isArray(value)
    ? value.slice(0, MAX_TARGET_ITEMS).map((item) => truncate(item, 80)).filter(Boolean)
    : null);
  const nodeIds = list(raw.nodeIds);
  const edgeIds = list(raw.edgeIds);
  if (nodeIds && nodeIds.length) target.nodeIds = nodeIds;
  if (edgeIds && edgeIds.length) target.edgeIds = edgeIds;
  if (raw.path !== undefined && raw.path !== null) target.path = truncate(raw.path, 500);
  return Object.keys(target).length ? target : undefined;
}

function sanitizeEntry(docId, entry) {
  const input = entry && typeof entry === 'object' ? entry : {};
  const actorInput = input.actor && typeof input.actor === 'object' ? input.actor : {};
  const actor = { kind: ACTOR_KINDS.has(actorInput.kind) ? actorInput.kind : 'system' };
  if (actorInput.noteId !== undefined && actorInput.noteId !== null) {
    actor.noteId = truncate(actorInput.noteId, 80);
  }
  const record = {
    id: `aud-${crypto.randomBytes(8).toString('hex')}`,
    at: nowIso(),
    docId: String(docId ?? ''),
    op: truncate(input.op ?? 'unknown', 120),
    actor,
  };
  if (input.reason !== undefined && input.reason !== null) record.reason = truncate(input.reason, MAX_REASON);
  if (input.policy !== undefined && input.policy !== null) record.policy = truncate(input.policy, 40);
  if (input.requestId !== undefined && input.requestId !== null) record.requestId = truncate(input.requestId, 160);
  const target = sanitizeTarget(input.target);
  if (target) record.target = target;
  const affected = sanitizeJsonObject(input.affected, MAX_DETAIL_BYTES);
  if (affected !== undefined) record.affected = affected;
  const detail = sanitizeJsonObject(input.detail, MAX_DETAIL_BYTES);
  if (detail !== undefined) record.detail = detail;
  return record;
}

export function createAudit({
  resolveDocDir,
  log,
  // Test/tuning seams (not part of the frozen public contract): a smaller live
  // journal threshold and rotated-segment budget let the rotation path be
  // exercised without writing multi-megabyte fixtures.
  maxBytes = MAX_FILE_BYTES,
  maxRotated = MAX_ROTATED,
} = {}) {
  const logLine = typeof log === 'function' ? log : () => {};
  const queue = new Map();
  const byteLimit = Number.isFinite(Number(maxBytes)) && Number(maxBytes) > 0
    ? Math.trunc(Number(maxBytes))
    : MAX_FILE_BYTES;
  const rotatedLimit = Number.isFinite(Number(maxRotated)) && Number(maxRotated) >= 0
    ? Math.trunc(Number(maxRotated))
    : MAX_ROTATED;

  async function auditPaths(docId) {
    if (typeof resolveDocDir !== 'function') throw new Error('audit: document resolver unavailable');
    const docDir = await resolveDocDir(String(docId ?? ''));
    if (!docDir) throw httpError(404, 'document not found');
    const graphDir = path.join(docDir, 'graph');
    await fsp.mkdir(graphDir, { recursive: true });
    const file = ensureInside(graphDir, path.join(graphDir, AUDIT_FILE));
    if (!file) throw httpError(400, 'invalid audit path');
    return { graphDir, file };
  }

  function withDocLock(docId, task) {
    const key = String(docId ?? '');
    const previous = queue.get(key) ?? Promise.resolve();
    const run = previous.then(task, task);
    const tracked = run.then(() => undefined, () => undefined);
    queue.set(key, tracked);
    tracked.then(() => {
      if (queue.get(key) === tracked) queue.delete(key);
    });
    return run;
  }

  async function listRotated(graphDir) {
    const entries = await fsp.readdir(graphDir, { withFileTypes: true }).catch(() => []);
    const rotated = [];
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      if (!entry.name.startsWith(ROTATED_PREFIX) || !entry.name.endsWith(ROTATED_SUFFIX)) continue;
      if (entry.name === AUDIT_FILE) continue;
      const file = path.join(graphDir, entry.name);
      const stat = await fsp.stat(file).catch(() => null);
      rotated.push({ name: entry.name, bytes: stat ? stat.size : 0, mtimeMs: stat ? stat.mtimeMs : 0 });
    }
    rotated.sort((a, b) => (a.mtimeMs - b.mtimeMs) || a.name.localeCompare(b.name));
    return rotated;
  }

  async function rotate(graphDir, file) {
    const stamp = nowIso();
    let name = auditFileName(stamp);
    let candidate = path.join(graphDir, name);
    for (let index = 1; await fsp.stat(candidate).then(() => true).catch(() => false); index += 1) {
      name = auditFileName(stamp).replace(ROTATED_SUFFIX, `-${index}${ROTATED_SUFFIX}`);
      candidate = path.join(graphDir, name);
    }
    try {
      await fsp.rename(file, candidate);
      logLine(`audit: rotated ${AUDIT_FILE} to ${name}`);
    } catch (error) {
      // A rotation failure must not lose the entry: keep appending to the live
      // file and report the problem instead of pretending the rotation worked.
      logLine(`audit: could not rotate ${AUDIT_FILE}: ${error?.message ?? error}`);
      return;
    }
    if (rotatedLimit <= 0) return;
    const rotated = await listRotated(graphDir);
    const excess = rotated.length - rotatedLimit;
    for (let index = 0; index < excess; index += 1) {
      const victim = path.join(graphDir, rotated[index].name);
      try {
        await fsp.unlink(victim);
        logLine(`audit: deleted old rotated segment ${rotated[index].name}`);
      } catch (error) {
        logLine(`audit: could not delete rotated segment ${rotated[index].name}: ${error?.message ?? error}`);
      }
    }
  }

  async function rotateIfNeeded(graphDir, file, incomingBytes) {
    const stat = await fsp.stat(file).catch(() => null);
    if (!stat || stat.size <= 0) return;
    if (stat.size + incomingBytes <= byteLimit) return;
    await rotate(graphDir, file);
  }

  /** Append one audit entry. Returns the assigned `{ id, at }`. */
  async function append(docId, entry) {
    const record = sanitizeEntry(docId, entry);
    const line = `${JSON.stringify(record)}\n`;
    const bytes = Buffer.byteLength(line, 'utf8');
    return withDocLock(docId, async () => {
      const { graphDir, file } = await auditPaths(docId);
      await rotateIfNeeded(graphDir, file, bytes);
      await fsp.appendFile(file, line, 'utf8');
      return { id: record.id, at: record.at };
    });
  }

  function matchesNodeFilter(entry, nodeId) {
    if (Array.isArray(entry?.target?.nodeIds) && entry.target.nodeIds.includes(nodeId)) return true;
    const detail = entry?.detail;
    if (detail && typeof detail === 'object' && detail.noteId === nodeId) return true;
    return false;
  }

  /**
   * Read the live journal newest→oldest.
   *
   * `before` is the `next` cursor of a previous page (the id of the last entry
   * of that page); entries strictly older than it are returned. Malformed lines
   * are skipped and reported through the additive `warnings` field.
   */
  async function read(docId, { limit = DEFAULT_LIMIT, before = null, nodeId = null } = {}) {
    const numericLimit = Number.isFinite(Number(limit)) ? Math.trunc(Number(limit)) : DEFAULT_LIMIT;
    const capped = Math.max(1, Math.min(numericLimit || DEFAULT_LIMIT, MAX_LIMIT));
    const { file } = await auditPaths(docId);
    let raw = '';
    try {
      raw = await fsp.readFile(file, 'utf8');
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
      raw = '';
    }
    const warnings = [];
    const parsed = [];
    let malformed = 0;
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const entry = JSON.parse(trimmed);
        if (!entry || typeof entry !== 'object' || typeof entry.id !== 'string') {
          malformed += 1;
          continue;
        }
        parsed.push(entry);
      } catch {
        malformed += 1;
      }
    }
    if (malformed > 0) {
      warnings.push(`${AUDIT_FILE}: skipped ${malformed} malformed line(s)`);
      logLine(`audit: skipped ${malformed} malformed audit line(s) for ${docId}`);
    }
    let end = parsed.length - 1;
    if (before) {
      const cursorText = String(before);
      const index = parsed.findIndex((entry) => entry.id === cursorText);
      if (index === -1) {
        warnings.push(`audit cursor not found: ${cursorText}; returning the newest entries`);
      } else {
        end = index - 1;
      }
    }
    const entries = [];
    let hasMore = false;
    for (let index = end; index >= 0; index -= 1) {
      if (nodeId && !matchesNodeFilter(parsed[index], String(nodeId))) continue;
      if (entries.length >= capped) {
        hasMore = true;
        break;
      }
      entries.push(parsed[index]);
    }
    const next = hasMore && entries.length ? entries[entries.length - 1].id : null;
    return { entries, hasMore, next, warnings };
  }

  /** Journal stats for health/UI: valid entry count, bytes and rotated segments. */
  async function summary(docId) {
    return withDocLock(docId, async () => {
      const { graphDir, file } = await auditPaths(docId);
      const stat = await fsp.stat(file).catch(() => null);
      let count = 0;
      let raw = '';
      try {
        raw = await fsp.readFile(file, 'utf8');
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error;
      }
      for (const line of raw.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const entry = JSON.parse(trimmed);
          if (entry && typeof entry === 'object' && typeof entry.id === 'string') count += 1;
        } catch {
          /* malformed lines are not counted; read() reports them */
        }
      }
      const rotated = await listRotated(graphDir);
      return { count, bytes: stat ? stat.size : 0, path: file, rotated: rotated.map((entry) => entry.name) };
    });
  }

  return {
    append,
    read,
    summary,
    // Additive helpers (not required by the contract, useful for tests/health).
    maxBytes: byteLimit,
    maxRotated: rotatedLimit,
    auditFile: AUDIT_FILE,
  };
}
