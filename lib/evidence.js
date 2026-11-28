/**
 * B6 public evidence tree (UX-REBUILD-01 / NOTES-EVIDENCE-01).
 *
 * One document = one evidence tree shared by every note session of that document.
 * The host is the only writer; note sessions submit through scope-local tools
 * (evidence_add / evidence_query / evidence_link) or the HTTP API.
 *
 *   <doc>/evidence/tree.json          index: id -> entry (refs/links/source/hash)
 *   <doc>/evidence/tree.json.bak      previous valid copy
 *   <doc>/evidence/blobs/<sha256>     content-addressed payload (text or bytes)
 *
 * Evidence ids are content-addressed (`ev_<sha256-16>`), so adding the same
 * payload twice is idempotent. A corrupt index recovers from `.bak` with an
 * explicit warning; it is never silently discarded.
 */
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { ensureInside, nowIso, readJson } from './util.js';

const TREE_VERSION = 1;
const MAX_ENTRIES = 2000;
const MAX_BLOB_BYTES = 512 * 1024;
const MAX_TITLE = 240;
const MAX_TAGS = 20;
const MAX_REFS = 200;
const MAX_DELTA_BYTES = 4096;
const KINDS = new Set(['quote', 'file', 'web', 'note', 'derived', 'image']);
const BINARY_EXTENSIONS = new Set([
  '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.zip', '.gz', '.7z',
  '.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.ico', '.woff', '.woff2', '.ttf', '.otf', '.mp3', '.mp4',
]);

/** Decide blob encoding from kind/extension/content; binary payloads are base64. */
function blobEncoding(kind, sourcePath, bytes) {
  if (kind === 'image') return 'base64';
  const ext = sourcePath ? path.extname(String(sourcePath)).toLowerCase() : '';
  if (BINARY_EXTENSIONS.has(ext)) return 'base64';
  if (bytes.includes(0)) return 'base64';
  try {
    const text = bytes.toString('utf8');
    const replacements = (text.match(/\uFFFD/g) || []).length;
    if (replacements > 0 && replacements / Math.max(1, text.length) > 0.01) return 'base64';
    return 'utf8';
  } catch {
    return 'base64';
  }
}

function httpError(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function clip(value, max) {
  const text = String(value == null ? '' : value);
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function idFor(hash) {
  return `ev_${hash.slice(0, 16)}`;
}

export function createEvidence({ resolveDocDir, log } = {}) {
  const logLine = typeof log === 'function' ? log : () => {};
  const locks = new Map();

  async function paths(docId) {
    if (typeof resolveDocDir !== 'function') throw new Error('evidence: document resolver unavailable');
    const docDir = await resolveDocDir(String(docId ?? ''));
    if (!docDir) throw httpError(404, 'document not found');
    const evidenceDir = path.join(docDir, 'evidence');
    const blobs = path.join(evidenceDir, 'blobs');
    await fsp.mkdir(blobs, { recursive: true });
    return {
      docDir,
      evidenceDir,
      blobs,
      file: path.join(evidenceDir, 'tree.json'),
      backup: path.join(evidenceDir, 'tree.json.bak'),
    };
  }

  function emptyTree(docId) {
    return { version: TREE_VERSION, docId: String(docId), updatedAt: nowIso(), entries: {}, warnings: [] };
  }

  async function load(docId) {
    const p = await paths(docId);
    const warnings = [];
    const isValid = (candidate) => Boolean(candidate && candidate.version === TREE_VERSION
      && candidate.entries && typeof candidate.entries === 'object');
    let tree = null;
    let primary = null;
    try {
      primary = await readJson(p.file);
    } catch (error) {
      if (error && error.code !== 'ENOENT') warnings.push(`evidence tree unreadable: ${error.message}`);
      primary = null;
    }
    if (isValid(primary)) {
      tree = primary;
    } else {
      let backup = null;
      try {
        backup = await readJson(p.backup);
      } catch {
        backup = null;
      }
      if (isValid(backup)) {
        tree = backup;
        warnings.push('evidence tree restored from backup');
      } else {
        if (primary || (await fsp.stat(p.file).then(() => true).catch(() => false))) {
          const quarantine = path.join(p.evidenceDir, `tree.corrupt-${Date.now()}.json`);
          await fsp.rename(p.file, quarantine).catch(() => {});
          warnings.push(`evidence tree was corrupt/unknown; quarantined to ${path.basename(quarantine)}`);
        }
        tree = emptyTree(docId);
      }
    }
    tree.docId = String(docId);
    if (!tree.entries) tree.entries = {};
    if (!Array.isArray(tree.warnings)) tree.warnings = [];
    tree.warnings = tree.warnings.concat(warnings.filter((warning) => !tree.warnings.includes(warning)));
    return { tree, paths: p };
  }

  async function save(p, tree) {
    tree.updatedAt = nowIso();
    const temp = `${p.file}.tmp`;
    await fsp.writeFile(temp, `${JSON.stringify(tree, null, 2)}\n`, 'utf8');
    await fsp.copyFile(p.file, p.backup).catch(() => {});
    await fsp.rename(temp, p.file);
  }

  async function withLock(docId, task) {
    const key = String(docId);
    const previous = locks.get(key) ?? Promise.resolve();
    const run = previous.then(task, task);
    locks.set(key, run.then(() => undefined, () => undefined));
    return run;
  }

  function publicEntry(entry, { includeRefs = true } = {}) {
    const out = {
      id: entry.id,
      hash: entry.hash,
      kind: entry.kind,
      title: entry.title,
      tags: entry.tags,
      bytes: entry.bytes,
      source: entry.source,
      createdAt: entry.createdAt,
      actorNoteId: entry.actorNoteId ?? null,
      refsCount: entry.refs?.length ?? 0,
      linksCount: entry.links?.length ?? 0,
    };
    if (includeRefs) {
      out.refs = entry.refs ?? [];
      out.links = entry.links ?? [];
    }
    return out;
  }

  /** Add a text/binary evidence item (idempotent by content hash). */
  async function add(docId, input = {}) {
    const kind = KINDS.has(input.kind) ? input.kind : (input.kind ? null : 'quote');
    if (!kind) throw httpError(400, 'invalid evidence kind');
    let buffer;
    if (typeof input.text === 'string') {
      buffer = Buffer.from(input.text, 'utf8');
    } else if (input.bytes && (Buffer.isBuffer(input.bytes) || input.bytes instanceof Uint8Array)) {
      buffer = Buffer.isBuffer(input.bytes) ? input.bytes : Buffer.from(input.bytes);
    } else if (typeof input.path === 'string' && input.path.trim()) {
      const p = await paths(docId);
      const relative = input.path.trim();
      if (path.isAbsolute(relative) || relative.includes('..') || relative.includes('\\')) {
        throw httpError(400, 'evidence path must be document-workspace relative');
      }
      const absolute = ensureInside(p.docDir, path.join(p.docDir, relative));
      if (!absolute) throw httpError(400, 'evidence path escapes the document workspace');
      const stat = await fsp.stat(absolute).catch(() => null);
      if (!stat || !stat.isFile()) throw httpError(404, 'evidence source file not found');
      if (stat.size > MAX_BLOB_BYTES) throw httpError(413, 'evidence file is too large');
      buffer = await fsp.readFile(absolute);
    } else {
      throw httpError(400, 'evidence needs text, bytes or a workspace path');
    }
    if (!buffer.length) throw httpError(400, 'empty evidence payload');
    if (buffer.length > MAX_BLOB_BYTES) throw httpError(413, 'evidence payload is too large');
    const hash = sha256(buffer);
    const id = idFor(hash);
    return withLock(docId, async () => {
      const { tree, paths: p } = await load(docId);
      const existing = tree.entries[id];
      const blobFile = ensureInside(p.blobs, path.join(p.blobs, hash));
      if (!blobFile) throw httpError(400, 'invalid evidence blob path');
      if (existing) {
        // Keep the blob present (e.g. after manual cleanup) without duplicating.
        const stat = await fsp.stat(blobFile).catch(() => null);
        if (!stat) await fsp.writeFile(blobFile, buffer).catch(() => {});
        existing.updatedAt = nowIso();
        await save(p, tree);
        return { id: existing.id, hash: existing.hash, kind: existing.kind, title: existing.title, bytes: existing.bytes, deduped: true, entry: publicEntry(existing) };
      }
      if (Object.keys(tree.entries).length >= MAX_ENTRIES) throw httpError(409, 'evidence tree is full');
      await fsp.writeFile(blobFile, buffer).catch(() => {});
      const now = nowIso();
      const entry = {
        schemaVersion: TREE_VERSION,
        id,
        hash,
        kind,
        title: clip(String(input.title ?? '').trim() || `${kind} ${id.slice(3, 11)}`, MAX_TITLE),
        tags: Array.isArray(input.tags) ? input.tags.slice(0, MAX_TAGS).map((tag) => clip(tag, 40)) : [],
        source: input.source && typeof input.source === 'object' ? {
          noteId: clip(input.source.noteId ?? input.noteId ?? '', 80) || null,
          sessionId: clip(input.source.sessionId ?? '', 100) || null,
          path: clip(input.source.path ?? input.path ?? '', 400) || null,
          url: clip(input.source.url ?? input.url ?? '', 800) || null,
          quote: clip(input.source.quote ?? '', 4000) || null,
        } : { noteId: clip(input.noteId ?? '', 80) || null, path: clip(input.path ?? '', 400) || null, url: clip(input.url ?? '', 800) || null, quote: null },
        bytes: buffer.length,
        refs: [],
        links: input.noteId ? [{ noteId: clip(input.noteId, 80), relation: 'created-by' }] : [],
        actorNoteId: clip(input.noteId ?? '', 80) || null,
        createdAt: now,
        updatedAt: now,
      };
      tree.entries[id] = entry;
      await save(p, tree);
      logLine(`evidence: added ${id} (${kind}, ${buffer.length}B) for ${docId}`);
      return { id, hash, kind, title: entry.title, bytes: entry.bytes, deduped: false, entry: publicEntry(entry) };
    });
  }

  async function get(docId, evidenceId, { includeBlob = true } = {}) {
    const { tree, paths: p } = await load(docId);
    const entry = tree.entries[String(evidenceId ?? '')];
    if (!entry) return null;
    const result = { entry: publicEntry(entry), blob: null };
    if (includeBlob) {
      const blobFile = ensureInside(p.blobs, path.join(p.blobs, entry.hash));
      if (blobFile) {
        const bytes = await fsp.readFile(blobFile).catch(() => null);
        if (bytes) {
          const encoding = blobEncoding(entry.kind, entry.source?.path, bytes);
          result.blob = {
            bytes: bytes.length,
            encoding,
            text: encoding === 'utf8' ? clip(bytes.toString('utf8'), 60000) : bytes.toString('base64'),
          };
        }
      }
    }
    return result;
  }

  async function query(docId, options = {}) {
    const { tree } = await load(docId);
    const limit = Math.max(1, Math.min(Number(options.limit) || 100, 500));
    const text = String(options.query ?? '').trim().toLowerCase();
    const tags = Array.isArray(options.tags) ? options.tags.map((tag) => String(tag).toLowerCase()) : [];
    const kind = options.kind ? String(options.kind) : '';
    const noteId = options.noteId ? String(options.noteId) : '';
    const id = options.id ? String(options.id) : '';
    const items = [];
    for (const entry of Object.values(tree.entries)) {
      if (id && entry.id !== id) continue;
      if (kind && entry.kind !== kind) continue;
      if (noteId && !(entry.source?.noteId === noteId || entry.links?.some((link) => link.noteId === noteId))) continue;
      if (tags.length) {
        const entryTags = (entry.tags ?? []).map((tag) => String(tag).toLowerCase());
        if (!tags.every((tag) => entryTags.includes(tag))) continue;
      }
      if (text) {
        let haystack = [entry.id, entry.title, entry.hash, ...(entry.tags ?? []), entry.source?.path ?? '', entry.source?.url ?? '', entry.source?.quote ?? '']
          .join('\n').toLowerCase();
        // Search small text blobs too (bounded): content-level evidence lookup.
        try {
          const blobFile = ensureInside((await paths(docId)).blobs, path.join((await paths(docId)).blobs, entry.hash));
          if (blobFile && ['quote', 'note', 'derived', 'web'].includes(entry.kind)) {
            const bytes = await fsp.readFile(blobFile).catch(() => null);
            if (bytes && bytes.length <= 128 * 1024) haystack += '\n' + bytes.toString('utf8').toLowerCase();
          }
        } catch {
          /* metadata-only match is enough */
        }
        if (!haystack.includes(text)) continue;
      }
      items.push(publicEntry(entry, { includeRefs: false }));
      if (items.length >= limit) break;
    }
    items.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    return {
      docId: String(docId),
      items,
      counts: { total: Object.keys(tree.entries).length, returned: items.length },
      warnings: tree.warnings,
    };
  }

  async function link(docId, input = {}) {
    const relation = clip(String(input.relation ?? 'references'), 40);
    return withLock(docId, async () => {
      const { tree, paths: p } = await load(docId);
      if (input.from && input.to) {
        const from = tree.entries[String(input.from)];
        const to = tree.entries[String(input.to)];
        if (!from || !to) throw httpError(404, 'evidence endpoint not found');
        if (from.refs.length >= MAX_REFS) throw httpError(409, 'evidence refs limit reached');
        if (!from.refs.includes(to.id)) from.refs.push(to.id);
        from.updatedAt = nowIso();
        await save(p, tree);
        return { ok: true, from: from.id, to: to.id, relation };
      }
      if (input.evidenceId && input.noteId) {
        const entry = tree.entries[String(input.evidenceId)];
        if (!entry) throw httpError(404, 'evidence not found');
        if (!Array.isArray(entry.links)) entry.links = [];
        const noteId = clip(String(input.noteId), 80);
        if (!entry.links.some((item) => item.noteId === noteId && item.relation === relation)) {
          if (entry.links.length >= MAX_REFS) throw httpError(409, 'evidence links limit reached');
          entry.links.push({ noteId, relation });
        }
        entry.updatedAt = nowIso();
        await save(p, tree);
        return { ok: true, evidenceId: entry.id, noteId, relation };
      }
      throw httpError(400, 'link needs {from,to} or {evidenceId,noteId}');
    });
  }

  async function summary(docId) {
    const { tree } = await load(docId);
    const entries = Object.values(tree.entries);
    return {
      docId: String(docId),
      version: TREE_VERSION,
      updatedAt: tree.updatedAt,
      counts: {
        entries: entries.length,
        bytes: entries.reduce((sum, entry) => sum + (entry.bytes ?? 0), 0),
        refs: entries.reduce((sum, entry) => sum + (entry.refs?.length ?? 0), 0),
        links: entries.reduce((sum, entry) => sum + (entry.links?.length ?? 0), 0),
      },
      items: entries
        .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
        .slice(0, 500)
        .map((entry) => publicEntry(entry, { includeRefs: false })),
      warnings: tree.warnings,
    };
  }

  async function exportTree(docId) {
    const { tree } = await load(docId);
    return { tree, summary: await summary(docId) };
  }

  /** Prompt context: recent/related evidence ids for this note (small, bounded). */
  async function contextFor(docId, noteId, { limit = 8 } = {}) {
    const { tree } = await load(docId);
    const entries = Object.values(tree.entries);
    const related = entries.filter((entry) => entry.source?.noteId === noteId
      || entry.links?.some((link) => link.noteId === noteId));
    const rest = entries.filter((entry) => !related.includes(entry)).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    const picked = [...related, ...rest].slice(0, limit);
    if (!picked.length) return null;
    const lines = picked.map((entry) => `${entry.id} · ${entry.kind} · ${entry.title} · ${entry.hash}`);
    const text = `[evidence-context]\n可用证据（id · kind · title · sha256）:\n${lines.join('\n')}`;
    return { text, bytes: Buffer.byteLength(text, 'utf8'), ids: picked.map((entry) => entry.id) };
  }

  /** Extract [ev:...] citations from assistant text and verify they exist. */
  async function resolveCitations(docId, text) {
    const { tree } = await load(docId);
    const ids = [];
    const pattern = /\[(?:ev:)?(ev_[a-f0-9]{6,40})\]/g;
    let match;
    while ((match = pattern.exec(String(text ?? '')))) {
      if (!ids.includes(match[1])) ids.push(match[1]);
    }
    return {
      ids,
      known: ids.filter((id) => Boolean(tree.entries[id])),
      unknown: ids.filter((id) => !tree.entries[id]),
    };
  }

  return {
    load,
    add,
    get,
    query,
    link,
    summary,
    exportTree,
    contextFor,
    resolveCitations,
    maxEntries: MAX_ENTRIES,
    maxBlobBytes: MAX_BLOB_BYTES,
    maxDeltaBytes: MAX_DELTA_BYTES,
  };
}
