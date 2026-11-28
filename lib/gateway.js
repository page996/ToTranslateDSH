/**
 * PT-11 file gateway: in-memory, one-shot approvals for mutations of the
 * plugin-managed bookkeeping trees (`notes/`, `graph/`, `evidence/`).
 *
 * The workspace store refuses writes/deletes/mkdirs inside those trees with
 * `409 approval-required` unless the caller passes `approvedReserved: true`.
 * That flag is only set by the index file routes after this gateway approved and
 * consumed a matching approval:
 *
 *   1. client -> POST file-approvals {op, path, recursive, bytes}  (mint)
 *   2. user   -> approve / deny                                     (decide)
 *   3. client -> replay the original file request with the approval
 *   4. route  -> consume(docId, approvalId, {op, path, recursive})
 *   5. route  -> workspace.<writeFile|deleteEntry|makeDirectory>(..., {approvedReserved:true})
 *
 * `decide()` never executes anything; execution stays in the index routes so
 * this module has no Host/DSH dependency and owns no file content. Pending
 * approvals live in this process only: a plugin reload drops them (re-approving
 * is cheap and safer than persisting a stale grant).
 *
 * Impact statistics are computed at mint time with plain `fsp` under the
 * document folder resolved by the injected `resolveDocDir`; without a resolver
 * the summary degrades to `exists: null` instead of failing the mint.
 */
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { isBookkeepingPath, normalizeRelative } from './workspace.js';

const DEFAULT_TTL_MS = 5 * 60 * 1000; // pending approval lifetime
const DEFAULT_APPROVED_TTL_MS = 60 * 1000; // approve -> consume window
const MAX_PENDING_PER_DOC = 20;
const DEFAULT_MAX_IMPACT_FILES = 10000;
const RECORD_GRACE_MS = 60 * 1000; // keep decided records around for status queries
const OPS = new Set(['write', 'delete', 'mkdir']);

function gatewayError(status, code, message, details) {
  const error = new Error(message);
  error.status = status;
  error.code = code;
  if (details !== undefined) error.details = details;
  return error;
}

function isoTime(ms) {
  return new Date(ms).toISOString();
}

function positiveInt(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.trunc(number) : fallback;
}

function clip(value, max) {
  const text = String(value ?? '');
  return text.length > max ? text.slice(0, max) : text;
}

/** Accept the boolean and the query-string spellings the file routes use. */
function toFlag(value) {
  return value === true || value === 1 || value === '1' || value === 'true';
}

function normalizeActor(actor) {
  if (actor && typeof actor === 'object') {
    const kind = actor.kind === 'agent' ? 'agent' : (actor.kind === 'system' ? 'system' : 'user');
    const out = { kind };
    if (typeof actor.noteId === 'string' && actor.noteId.trim()) out.noteId = clip(actor.noteId.trim(), 120);
    return out;
  }
  return { kind: 'user' };
}

async function lstatOrNull(target) {
  try {
    return await fsp.lstat(target);
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return null;
    throw error;
  }
}

/**
 * Walk a directory without following links and count regular files/bytes.
 * Stops once `limit` files (or 2x that many filesystem entries) were visited;
 * the result reports `truncated: true` in that case.
 */
async function walkImpact(target, limit) {
  let files = 0;
  let bytes = 0;
  let visited = 0;
  let truncated = false;
  const stack = [target];
  while (stack.length > 0) {
    const current = stack.pop();
    const info = await lstatOrNull(current);
    if (!info) continue;
    visited += 1;
    if (visited > limit * 2) {
      truncated = true;
      break;
    }
    if (info.isSymbolicLink()) {
      // Deletion refuses links; count it but never follow it.
      files += 1;
    } else if (info.isDirectory()) {
      const entries = await fsp.readdir(current, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) stack.push(path.join(current, entry.name));
      continue;
    } else {
      files += 1;
      if (info.isFile()) bytes += info.size;
    }
    if (files >= limit) {
      truncated = true;
      break;
    }
  }
  return { files, bytes, truncated };
}

/**
 * Impact of one planned operation, relative to the document folder.
 * `exists` is null only when no document folder resolver was injected.
 */
async function computeImpact({ docDir, op, relative, recursive, requestedBytes, limit, logLine }) {
  const summary = {
    op,
    path: relative,
    recursive,
    bookkeeping: true,
    exists: null,
    kind: null,
    files: 0,
    bytes: op === 'write' ? requestedBytes : 0,
    truncated: false,
  };
  if (!docDir) {
    logLine('gateway: no resolveDocDir injected; approval impact statistics are unavailable');
    return { ...summary, degraded: true };
  }
  const base = path.resolve(String(docDir));
  const target = path.resolve(base, relative);
  const inside = path.relative(base, target);
  if (inside.startsWith('..') || path.isAbsolute(inside)) {
    throw gatewayError(400, 'invalid-path', 'the file path escapes the document workspace', { path: relative });
  }
  const stat = await lstatOrNull(target);
  if (op === 'write') {
    return {
      ...summary,
      exists: Boolean(stat),
      kind: stat ? (stat.isDirectory() ? 'dir' : 'file') : null,
      files: stat && stat.isFile() ? 1 : 0,
      existingBytes: stat && stat.isFile() ? stat.size : null,
    };
  }
  if (op === 'mkdir') {
    return {
      ...summary,
      exists: Boolean(stat && stat.isDirectory()),
      kind: stat ? (stat.isDirectory() ? 'dir' : 'file') : null,
    };
  }
  // delete
  if (!stat) return { ...summary, exists: false };
  if (stat.isFile()) return { ...summary, exists: true, kind: 'file', files: 1, bytes: stat.size };
  if (!stat.isDirectory()) return { ...summary, exists: true, kind: 'other' };
  if (!recursive) {
    // A folder delete without recursive=1 is refused when non-empty; report the
    // immediate entries so the approval dialog can explain that.
    const entries = await fsp.readdir(target, { withFileTypes: true }).catch(() => []);
    let files = 0;
    let bytes = 0;
    for (const entry of entries) {
      files += 1;
      if (!entry.isFile()) continue;
      const child = await lstatOrNull(path.join(target, entry.name));
      if (child && child.isFile()) bytes += child.size;
    }
    return { ...summary, exists: true, kind: 'dir', files, bytes };
  }
  const walked = await walkImpact(target, limit);
  return { ...summary, exists: true, kind: 'dir', ...walked };
}

export function createGateway({ audit, executors, log, resolveDocDir, now, ttlMs, approvedTtlMs, maxImpactFiles } = {}) {
  const logLine = typeof log === 'function' ? log : () => {};
  const clock = typeof now === 'function' ? now : Date.now;
  const pendingTtlMs = positiveInt(ttlMs, DEFAULT_TTL_MS);
  const approvedWindowMs = positiveInt(approvedTtlMs, DEFAULT_APPROVED_TTL_MS);
  const impactLimit = positiveInt(maxImpactFiles, DEFAULT_MAX_IMPACT_FILES);
  const executorsRef = executors && typeof executors === 'object' ? executors : null;
  if (executors !== undefined && executors !== null && typeof executors !== 'object') {
    logLine('gateway: executors must be an object; ignoring the injected value');
  }
  // Execution is performed by the index routes after consume(); the injected
  // executors are kept for wiring/tests only and are never invoked here.
  const approvals = new Map(); // docId -> Map<approvalId, record>

  function currentTime() {
    const value = Number(clock());
    return Number.isFinite(value) ? value : Date.now();
  }

  function docMap(docId) {
    let map = approvals.get(docId);
    if (!map) {
      map = new Map();
      approvals.set(docId, map);
    }
    return map;
  }

  function requireDocId(docId) {
    const value = typeof docId === 'string' ? docId.trim() : '';
    if (!value) throw gatewayError(400, 'invalid-doc-id', 'a document id is required');
    if (value.length > 200) throw gatewayError(400, 'invalid-doc-id', 'the document id is too long');
    return value;
  }

  async function resolveDirFor(docId) {
    let value = null;
    if (typeof resolveDocDir === 'function') {
      value = await resolveDocDir(docId);
    } else if (executorsRef && typeof executorsRef.resolveDocDir === 'function') {
      value = await executorsRef.resolveDocDir(docId);
    } else if (executorsRef && typeof executorsRef.ensureDocumentDirectory === 'function') {
      const prepared = await executorsRef.ensureDocumentDirectory(docId);
      value = prepared && typeof prepared.dir === 'string' ? prepared.dir : null;
    }
    return typeof value === 'string' && value.trim() ? value : null;
  }

  async function recordAudit(docId, entry) {
    if (!audit || typeof audit.append !== 'function') {
      logLine(`gateway: audit is unavailable, skipping ${entry?.op} for ${docId}`);
      return null;
    }
    try {
      return await audit.append(docId, entry);
    } catch (error) {
      // Approval bookkeeping must never take the file API down; the failure is
      // logged and the caller still gets the structured approval result.
      logLine(`gateway: audit append failed for ${entry?.op} on ${docId}: ${error?.message ?? error}`);
      return null;
    }
  }

  function publicApproval(record) {
    return {
      approvalId: record.approvalId,
      docId: record.docId,
      op: record.op,
      path: record.path,
      recursive: record.recursive,
      bookkeeping: true,
      status: record.status,
      createdAt: isoTime(record.createdAtMs),
      expiresAt: record.expiresAtMs === null ? null : isoTime(record.expiresAtMs),
      decidedAt: record.decidedAtMs === null ? null : isoTime(record.decidedAtMs),
      approvedAt: record.approvedAtMs === null ? null : isoTime(record.approvedAtMs),
      consumedAt: record.consumedAtMs === null ? null : isoTime(record.consumedAtMs),
      actor: { ...record.actor },
      summary: { ...record.summary },
    };
  }

  async function expireRecord(docId, record, time, reason) {
    const previousStatus = record.status;
    record.status = 'expired';
    record.expiredAtMs = time;
    record.expiresAtMs = time;
    await recordAudit(docId, {
      op: 'file.approval.expire',
      actor: { kind: 'system' },
      policy: 'file-gateway',
      reason,
      target: { path: record.path },
      affected: { operation: record.op, path: record.path, recursive: record.recursive, previousStatus },
      detail: { approvalId: record.approvalId },
    });
  }

  /** Lazily expire stale records and drop decided records older than the grace window. */
  async function sweep(docId, map, time) {
    for (const record of [...map.values()]) {
      if (record.status === 'pending' && time >= record.expiresAtMs) {
        await expireRecord(docId, record, time, 'ttl');
        continue;
      }
      if (record.status === 'approved' && time >= record.expiresAtMs) {
        await expireRecord(docId, record, time, 'consume-window');
        continue;
      }
      if (record.status !== 'pending' && record.status !== 'approved' && time >= record.retainUntilMs) {
        map.delete(record.approvalId);
      }
    }
  }

  function countPending(map) {
    let count = 0;
    for (const record of map.values()) if (record.status === 'pending') count += 1;
    return count;
  }

  /**
   * Mint a pending approval for one bookkeeping mutation.
   * Returns { approvalId, expiresAt, status: 'pending', summary }.
   */
  async function mint(docId, input = {}) {
    const id = requireDocId(docId);
    const options = input && typeof input === 'object' ? input : {};
    const op = typeof options.op === 'string' ? options.op.trim() : '';
    if (!OPS.has(op)) {
      throw gatewayError(400, 'invalid-op', `invalid file approval op: ${clip(op, 40) || '(missing)'}`, { op: clip(op, 40) });
    }
    const relative = normalizeRelative(options.path);
    if (!isBookkeepingPath(relative)) {
      throw gatewayError(
        400,
        'not-bookkeeping',
        'file approvals only apply to bookkeeping paths (notes/, graph/, evidence/)',
        { path: relative },
      );
    }
    const recursive = op === 'delete' ? toFlag(options.recursive) : false;
    const numericBytes = Number(options.bytes);
    const requestedBytes = Number.isFinite(numericBytes) && numericBytes > 0
      ? Math.min(Math.trunc(numericBytes), Number.MAX_SAFE_INTEGER)
      : 0;
    const actor = normalizeActor(options.actor);
    const map = docMap(id);
    const before = currentTime();
    await sweep(id, map, before);
    if (countPending(map) >= MAX_PENDING_PER_DOC) {
      throw gatewayError(
        429,
        'approval-limit',
        `too many pending file approvals for this document (max ${MAX_PENDING_PER_DOC})`,
        { limit: MAX_PENDING_PER_DOC },
      );
    }
    const docDir = await resolveDirFor(id);
    const summary = await computeImpact({
      docDir,
      op,
      relative,
      recursive,
      requestedBytes,
      limit: impactLimit,
      logLine,
    });
    const createdMs = currentTime();
    const record = {
      approvalId: `apr-${crypto.randomBytes(8).toString('hex')}`,
      docId: id,
      op,
      path: relative,
      recursive,
      actor,
      status: 'pending',
      createdAtMs: createdMs,
      expiresAtMs: createdMs + pendingTtlMs,
      decidedAtMs: null,
      approvedAtMs: null,
      consumedAtMs: null,
      retainUntilMs: createdMs + pendingTtlMs + approvedWindowMs + RECORD_GRACE_MS,
      summary,
    };
    map.set(record.approvalId, record);
    await recordAudit(id, {
      op: 'file.approval.mint',
      actor: { ...record.actor },
      policy: 'file-gateway',
      target: { path: record.path },
      affected: {
        operation: record.op,
        path: record.path,
        recursive: record.recursive,
        exists: record.summary.exists,
        files: record.summary.files,
        bytes: record.summary.bytes,
        truncated: record.summary.truncated === true,
      },
      detail: { approvalId: record.approvalId, expiresAt: isoTime(record.expiresAtMs) },
    });
    return {
      approvalId: record.approvalId,
      expiresAt: isoTime(record.expiresAtMs),
      status: 'pending',
      summary: { ...record.summary },
    };
  }

  /**
   * Approve or deny a pending approval. Never executes the file operation.
   * Returns { status: 'approved'|'denied'|'expired'|'unknown', approval }.
   */
  async function decide(docId, approvalId, input = {}) {
    const id = requireDocId(docId);
    const map = docMap(id);
    const time = currentTime();
    await sweep(id, map, time);
    const key = typeof approvalId === 'string' ? approvalId.trim() : '';
    const record = key ? map.get(key) : null;
    if (!record) return { status: 'unknown', approval: null };
    if (record.status !== 'pending') {
      const status = record.status === 'denied'
        ? 'denied'
        : (record.status === 'expired' ? 'expired' : 'approved');
      return { status, approval: publicApproval(record) };
    }
    const options = input && typeof input === 'object' ? input : {};
    if (typeof options.approve !== 'boolean') {
      throw gatewayError(400, 'invalid-decision', 'approve must be a boolean', { approvalId: record.approvalId });
    }
    const actor = normalizeActor(options.actor);
    record.decidedAtMs = time;
    record.decidedBy = actor;
    if (options.approve) {
      record.status = 'approved';
      record.approvedAtMs = time;
      // The approval is a one-shot grant: the client must replay the operation
      // within the (short) approved window.
      record.expiresAtMs = time + approvedWindowMs;
      await recordAudit(id, {
        op: 'file.approval.approve',
        actor: { ...actor },
        policy: 'file-gateway',
        target: { path: record.path },
        affected: { operation: record.op, path: record.path, recursive: record.recursive },
        detail: { approvalId: record.approvalId, expiresAt: isoTime(record.expiresAtMs) },
      });
      return { status: 'approved', approval: publicApproval(record) };
    }
    record.status = 'denied';
    await recordAudit(id, {
      op: 'file.approval.deny',
      actor: { ...actor },
      policy: 'file-gateway',
      target: { path: record.path },
      affected: { operation: record.op, path: record.path, recursive: record.recursive },
      detail: { approvalId: record.approvalId },
    });
    return { status: 'denied', approval: publicApproval(record) };
  }

  /**
   * Consume an approved approval exactly once. The replayed operation must match
   * the approved op/path/recursive, otherwise 403 approval-mismatch. State
   * problems throw 409 with an approval-* code; the route then executes the
   * workspace call itself with approvedReserved: true.
   */
  async function consume(docId, approvalId, input = {}) {
    const id = requireDocId(docId);
    const map = docMap(id);
    const time = currentTime();
    await sweep(id, map, time);
    const key = typeof approvalId === 'string' ? approvalId.trim() : '';
    const record = key ? map.get(key) : null;
    if (!record) {
      throw gatewayError(409, 'approval-unknown', 'unknown file approval', { approvalId: key ? clip(key, 200) : null });
    }
    if (record.status === 'pending') {
      throw gatewayError(409, 'approval-not-approved', 'the file approval has not been approved yet', {
        approvalId: record.approvalId,
      });
    }
    if (record.status === 'denied') {
      throw gatewayError(409, 'approval-denied', 'the file approval was denied', { approvalId: record.approvalId });
    }
    if (record.status === 'expired') {
      throw gatewayError(409, 'approval-expired', 'the file approval expired', { approvalId: record.approvalId });
    }
    if (record.status === 'consumed') {
      throw gatewayError(409, 'approval-consumed', 'the file approval was already used', {
        approvalId: record.approvalId,
      });
    }
    const options = input && typeof input === 'object' ? input : {};
    const providedOp = typeof options.op === 'string' ? options.op.trim() : '';
    let providedPath = null;
    if (typeof options.path === 'string' && options.path.trim()) {
      try {
        providedPath = normalizeRelative(options.path);
      } catch {
        providedPath = null;
      }
    }
    const providedRecursive = record.op === 'delete' ? toFlag(options.recursive) : false;
    if (providedOp !== record.op || providedPath !== record.path || providedRecursive !== record.recursive) {
      throw gatewayError(403, 'approval-mismatch', 'the approval does not match this file operation', {
        approvalId: record.approvalId,
        expected: { op: record.op, path: record.path, recursive: record.recursive },
        received: { op: providedOp, path: providedPath, recursive: providedRecursive },
      });
    }
    record.status = 'consumed';
    record.consumedAtMs = time;
    return { ok: true };
  }

  /** Pending approvals for one document, oldest first. */
  async function list(docId) {
    const id = requireDocId(docId);
    const map = docMap(id);
    await sweep(id, map, currentTime());
    return [...map.values()]
      .filter((record) => record.status === 'pending')
      .sort((a, b) => a.createdAtMs - b.createdAtMs)
      .map(publicApproval);
  }

  return { mint, decide, consume, list };
}
