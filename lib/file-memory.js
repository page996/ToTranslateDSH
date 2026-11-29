/**
 * PT-19 §5: persistent, per-note-root file memory.
 *
 * A user can upload files to a note node; unlike the per-turn attachments
 * (PT-15), file-memory files are stored once per *root note folder* and survive
 * every turn. Each entry lists the note ids allowed to see it
 * (`noteIds`) — a child note inherits the parent's entries at creation time by
 * joining the same entry, so no file is ever copied.
 *
 * Layout (inside the root note folder, i.e. the note session cwd):
 *
 *   <rootDir>/file-memory.json            { version: 1, entries: [...] }
 *   <rootDir>/file-memory/<id>-<name>     the payload
 *
 * Entry: { id, name, storedName, bytes, mime, sha256, createdAt, updatedAt,
 *          noteIds, preview }
 *
 * Contract rules implemented here:
 *   - same name + same note overwrites the entry (keeps its id, no new entry);
 *     another note uploading the same name with no shared entry gets its own
 *     entry (noteIds are independent);
 *   - at most `maxEntries` (50) entries per root; single-file size is enforced
 *     by the caller (`maxBytes`, the existing config.maxUploadBytes);
 *   - text-like files get a <=5000 character preview, PDFs/images/binaries get
 *     preview '' (the payload is never parsed);
 *   - every write is a read-modify-write transaction serialised per root, with
 *     atomic temp+rename metadata writes and retry on transient Windows sharing
 *     violations (EPERM/EBUSY/EACCES);
 *   - every stored path is validated with `ensureInside`, so a sanitised name or
 *     a corrupted metadata file can never read/write outside the root folder;
 *   - a root without `file-memory.json` reads as empty and no empty file is ever
 *     created just because a note was read.
 *
 * The module is IO-only and knows nothing about HTTP, graph or prompts; the host
 * (index.js) wires it into routes, the `[file-memory]` context block, the note
 * agent tools and the graph workScene artifacts.
 */
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { ensureInside, nowIso } from './util.js';

export const FILE_MEMORY_VERSION = 1;
export const FILE_MEMORY_DIR = 'file-memory';
export const FILE_MEMORY_META_FILE = 'file-memory.json';
export const MAX_FILE_MEMORY_ENTRIES = 100;
export const MAX_FILE_MEMORY_PREVIEW_CHARS = 5000;
export const MAX_FILE_MEMORY_NAME_CHARS = 120;

const PREVIEW_PROBE_BYTES = 32768;
const ENTRY_ID_RE = /^mem-[a-z0-9-]{4,80}$/;
const NOTE_ID_RE = /^(root|note)-[a-z0-9-]{4,80}$/;
const MAX_MIME_CHARS = 120;
const TRANSIENT_FS_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const WRITE_RETRIES = 8;
const WRITE_RETRY_MS = 12;

/** File extensions whose bytes are text; used for previews and tool reads. */
const TEXT_EXTENSIONS = new Set([
  '.txt', '.text', '.md', '.markdown', '.mdx', '.json', '.jsonl', '.ndjson',
  '.csv', '.tsv', '.html', '.htm', '.xml', '.yaml', '.yml', '.log', '.tex',
  '.bib', '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.css', '.py', '.r',
  '.sql', '.ini', '.toml', '.conf', '.cfg', '.sh', '.ps1', '.bat', '.cmd',
  '.c', '.h', '.cc', '.cpp', '.hpp', '.java', '.go', '.rs', '.rb', '.php',
  '.svg', '.srt', '.vtt', '.diff', '.patch',
]);

const TEXT_MIME_TYPES = new Set([
  'application/json',
  'application/ld+json',
  'application/xml',
  'application/xhtml+xml',
  'application/javascript',
  'application/x-javascript',
  'application/typescript',
  'application/x-yaml',
  'application/yaml',
  'application/x-ndjson',
  'application/x-tex',
  'application/x-bibtex',
  'application/sql',
  'application/rtf',
  'image/svg+xml',
]);

const MIME_BY_EXTENSION = {
  '.txt': 'text/plain',
  '.text': 'text/plain',
  '.md': 'text/markdown',
  '.markdown': 'text/markdown',
  '.mdx': 'text/markdown',
  '.json': 'application/json',
  '.jsonl': 'application/x-ndjson',
  '.ndjson': 'application/x-ndjson',
  '.csv': 'text/csv',
  '.tsv': 'text/tab-separated-values',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.xml': 'application/xml',
  '.yaml': 'application/x-yaml',
  '.yml': 'application/x-yaml',
  '.log': 'text/plain',
  '.tex': 'application/x-tex',
  '.bib': 'application/x-bibtex',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.cjs': 'text/javascript',
  '.ts': 'text/typescript',
  '.tsx': 'text/typescript',
  '.jsx': 'text/javascript',
  '.css': 'text/css',
  '.py': 'text/x-python',
  '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.zip': 'application/zip',
};

function httpError(status, message, code = null, details = null) {
  const error = new Error(message);
  error.status = status;
  if (code) error.code = code;
  if (details) error.details = details;
  return error;
}

function delay(ms) {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

/** Deterministic one-line, code-point-safe string clip. */
function clipChars(value, maxChars) {
  const text = String(value == null ? '' : value);
  const chars = Array.from(text);
  return chars.length > maxChars ? chars.slice(0, maxChars).join('') : text;
}

/**
 * Sanitise an uploaded file name: strip control characters and path separators,
 * drop leading/trailing dots and spaces (Windows cannot store them) and bound
 * the length. Returns '' when nothing usable is left.
 */
export function sanitizeMemoryName(raw, maxChars = MAX_FILE_MEMORY_NAME_CHARS) {
  let value = String(raw ?? '').trim();
  if (!value) return '';
  value = value
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[\\/]+/g, '-')
    .replace(/^[.\s]+/, '')
    .replace(/[.\s]+$/, '')
    .trim();
  if (!value) return '';
  value = Array.from(value).slice(0, Math.max(1, Number(maxChars) || MAX_FILE_MEMORY_NAME_CHARS)).join('').trim();
  return value;
}

function safeNoteId(value) {
  const id = String(value == null ? '' : value).trim();
  if (!NOTE_ID_RE.test(id)) throw httpError(400, 'invalid note id');
  return id;
}

function safeMemoryId(value) {
  const id = String(value == null ? '' : value).trim();
  if (!ENTRY_ID_RE.test(id)) throw httpError(400, 'invalid memory id');
  return id;
}

function safeRootDir(value) {
  const rootDir = String(value ?? '').trim();
  if (!rootDir) throw new Error('file memory requires a rootDir');
  return path.resolve(rootDir);
}

/** MIME type derived from the file extension (the stored `mime` when omitted). */
export function memoryMimeType(name) {
  const extension = path.extname(String(name ?? '')).toLowerCase();
  return MIME_BY_EXTENSION[extension] ?? 'application/octet-stream';
}

/** True for text-like files (text/* MIME or a known source/document extension). */
export function isTextualFile(name, mime = '') {
  const type = String(mime ?? '').trim().toLowerCase().split(';')[0].trim();
  if (type.startsWith('text/') || TEXT_MIME_TYPES.has(type)) return true;
  return TEXT_EXTENSIONS.has(path.extname(String(name ?? '')).toLowerCase());
}

/** Persisted dir / metadata absolute paths, validated against the root folder. */
function memoryDirFor(rootDir) {
  const dir = ensureInside(rootDir, path.join(rootDir, FILE_MEMORY_DIR));
  if (!dir) throw httpError(400, 'file-memory path escapes the note directory');
  return dir;
}

function metaFileFor(rootDir) {
  const file = ensureInside(rootDir, path.join(rootDir, FILE_MEMORY_META_FILE));
  if (!file) throw httpError(400, 'file-memory path escapes the note directory');
  return file;
}

/** Absolute stored path of one entry, or null when the name would escape. */
function entryFilePath(rootDir, entry) {
  let dir;
  try {
    dir = memoryDirFor(rootDir);
  } catch {
    return null;
  }
  const file = ensureInside(dir, path.join(dir, entry.storedName));
  return file ?? null;
}

/** Read one JSON file, tolerating a missing/malformed file (returns null). */
async function readJsonRetry(file) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return JSON.parse(await fsp.readFile(file, 'utf8'));
    } catch (error) {
      if (error?.code === 'ENOENT') return null;
      if (error?.name === 'SyntaxError') return null;
      if (TRANSIENT_FS_CODES.has(error?.code) && attempt < WRITE_RETRIES) {
        await delay(WRITE_RETRY_MS * (attempt + 1));
        continue;
      }
      return null;
    }
  }
}

/** Atomic temp+rename write of the metadata JSON (retried on sharing errors). */
async function writeMetaAtomic(target, payload) {
  const line = `${JSON.stringify(payload, null, 2)}\n`;
  const temp = `${target}.tmp`;
  for (let attempt = 0; ; attempt += 1) {
    try {
      await fsp.mkdir(path.dirname(target), { recursive: true });
      await fsp.writeFile(temp, line, 'utf8');
      await fsp.rename(temp, target);
      return;
    } catch (error) {
      if (!TRANSIENT_FS_CODES.has(error?.code) || attempt >= WRITE_RETRIES) {
        await fsp.rm(temp, { force: true }).catch(() => {});
        throw error;
      }
      await delay(WRITE_RETRY_MS * (attempt + 1));
    }
  }
}

/** Atomic temp+rename write of one payload file (unique temp name per call). */
async function writeFileAtomic(target, data) {
  const temp = `${target}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  for (let attempt = 0; ; attempt += 1) {
    try {
      await fsp.mkdir(path.dirname(target), { recursive: true });
      await fsp.writeFile(temp, data);
      await fsp.rename(temp, target);
      return;
    } catch (error) {
      if (!TRANSIENT_FS_CODES.has(error?.code) || attempt >= WRITE_RETRIES) {
        await fsp.rm(temp, { force: true }).catch(() => {});
        throw error;
      }
      await delay(WRITE_RETRY_MS * (attempt + 1));
    }
  }
}

function toBuffer(data) {
  if (Buffer.isBuffer(data)) return data;
  if (data instanceof Uint8Array) return Buffer.from(data);
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  throw httpError(400, 'invalid file content');
}

/** Normalise a stored entry; obviously corrupt entries are dropped. */
function normalizeEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = String(raw.id ?? '').trim();
  if (!ENTRY_ID_RE.test(id)) return null;
  const name = sanitizeMemoryName(raw.name);
  if (!name) return null;
  const noteIds = Array.isArray(raw.noteIds)
    ? [...new Set(raw.noteIds.map((noteId) => String(noteId)).filter((noteId) => NOTE_ID_RE.test(noteId)))]
    : [];
  // An entry no note can see is not part of any user's memory.
  if (!noteIds.length) return null;
  // `storedName` must be a plain basename; recompute a safe one otherwise so a
  // hand-edited/corrupt metadata file cannot point outside file-memory/.
  let storedName = String(raw.storedName ?? '').trim();
  if (!storedName || storedName === '.' || storedName === '..' || path.basename(storedName) !== storedName) {
    storedName = `${id}-${name}`;
  }
  const bytes = Number.isFinite(Number(raw.bytes)) && Number(raw.bytes) >= 0 ? Math.round(Number(raw.bytes)) : 0;
  const mime = typeof raw.mime === 'string' && raw.mime.trim()
    ? clipChars(raw.mime.trim(), MAX_MIME_CHARS)
    : memoryMimeType(name);
  const sha256 = /^[a-f0-9]{64}$/i.test(String(raw.sha256 ?? '')) ? String(raw.sha256).toLowerCase() : '';
  const createdAt = typeof raw.createdAt === 'string' && raw.createdAt ? clipChars(raw.createdAt, 40) : nowIso();
  const updatedAt = typeof raw.updatedAt === 'string' && raw.updatedAt ? clipChars(raw.updatedAt, 40) : createdAt;
  const preview = typeof raw.preview === 'string' ? clipChars(raw.preview, MAX_FILE_MEMORY_PREVIEW_CHARS) : '';
  return { id, name, storedName, bytes, mime, sha256, createdAt, updatedAt, noteIds, preview };
}

function publicEntry(entry) {
  return {
    id: entry.id,
    name: entry.name,
    bytes: entry.bytes,
    mime: entry.mime,
    sha256: entry.sha256,
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt,
    preview: entry.preview,
  };
}

function visibleEntries(entries, noteId) {
  return entries.filter((entry) => entry.noteIds.includes(noteId));
}

/** Text preview from the first bytes of the payload ('' for binaries). */
function buildPreview(data, name, mime) {
  if (!isTextualFile(name, mime)) return '';
  const probe = data.subarray(0, PREVIEW_PROBE_BYTES);
  const text = probe.toString('utf8').replace(/^\uFEFF/, '');
  return clipChars(text, MAX_FILE_MEMORY_PREVIEW_CHARS);
}

function normalizeMime(mime, name) {
  if (typeof mime === 'string' && mime.trim()) return clipChars(mime.trim(), MAX_MIME_CHARS);
  return memoryMimeType(name);
}

/**
 * Create the file-memory store.
 *
 * @param {object} [options]
 * @param {(line:string)=>void} [options.log] Host logger (never throws on it).
 * @param {number} [options.maxEntries] Per-root entry cap (default 50).
 * @returns {object} `{ add, list, inherit, detach, read, maxEntries, ... }`.
 */
export function createFileMemory({ log, maxEntries = MAX_FILE_MEMORY_ENTRIES } = {}) {
  const logLine = typeof log === 'function' ? log : () => {};
  const cap = Number.isInteger(Number(maxEntries)) && Number(maxEntries) > 0
    ? Math.trunc(Number(maxEntries))
    : MAX_FILE_MEMORY_ENTRIES;

  /** Write transactions serialised per root folder (read-modify-write safety). */
  const queues = new Map();

  function enqueueWrite(rootDir, task) {
    const key = String(rootDir);
    const previous = queues.get(key) ?? Promise.resolve();
    const run = previous.then(task, task);
    const tracked = run.then(() => undefined, () => undefined);
    queues.set(key, tracked);
    tracked.then(() => {
      if (queues.get(key) === tracked) queues.delete(key);
    });
    return run;
  }

  /**
   * Read the metadata of one root. A missing/malformed file reads as an empty
   * list (old roots predate file memory) and never creates a file.
   */
  async function readMeta(rootDir) {
    const file = metaFileFor(rootDir);
    const payload = await readJsonRetry(file);
    const rawEntries = Array.isArray(payload?.entries) ? payload.entries : [];
    const entries = rawEntries.map((entry) => normalizeEntry(entry)).filter(Boolean);
    // Defensive: two entries must never be visible to one note under the same
    // display name (add()/inherit() uphold this; a hand-edited file might not).
    const seen = new Map();
    const kept = [];
    for (const entry of entries) {
      for (const noteId of entry.noteIds) {
        const key = `${noteId}\u0000${entry.name}`;
        if (seen.has(key)) {
          entry.noteIds = entry.noteIds.filter((id) => id !== noteId);
        } else {
          seen.set(key, entry.id);
        }
      }
      if (entry.noteIds.length) kept.push(entry);
    }
    return { file, entries: kept };
  }

  /** Persist the metadata: an empty list removes the file (and the empty dir). */
  async function persistMeta(rootDir, entries) {
    const file = metaFileFor(rootDir);
    if (!entries.length) {
      await fsp.rm(file, { force: true }).catch(() => {});
      await fsp.rmdir(memoryDirFor(rootDir)).catch(() => {});
      return;
    }
    await writeMetaAtomic(file, { version: FILE_MEMORY_VERSION, entries });
  }

  /**
   * Store one file for a note (upload). Same name + same visible note overwrites
   * the existing entry (kept id, updated bytes/mime/sha/preview/file); otherwise
   * a new entry is appended under the per-root limit.
   *
   * @param {{rootDir:string, noteId:string, name:string, data:Buffer|Uint8Array,
   *   mime?:string, maxBytes?:number}} input
   * @returns {Promise<{entry:object, overwritten:boolean, absolutePath:string}>}
   */
  async function add({ rootDir, noteId, name, data, mime = '', maxBytes = 0 } = {}) {
    const root = safeRootDir(rootDir);
    const note = safeNoteId(noteId);
    const cleanName = sanitizeMemoryName(name);
    if (!cleanName) throw httpError(400, 'a valid file name is required');
    const payload = toBuffer(data);
    if (!payload.length) throw httpError(400, 'the file is empty');
    const sizeLimit = Number(maxBytes);
    if (Number.isFinite(sizeLimit) && sizeLimit > 0 && payload.length > sizeLimit) {
      throw httpError(413, `the file is larger than the ${Math.round(sizeLimit)} byte limit`);
    }
    const cleanMime = normalizeMime(mime, cleanName);
    const sha256 = crypto.createHash('sha256').update(payload).digest('hex');
    const preview = buildPreview(payload, cleanName, cleanMime);

    return enqueueWrite(root, async () => {
      const { entries } = await readMeta(root);
      const index = entries.findIndex((entry) => entry.name === cleanName && entry.noteIds.includes(note));
      const existing = index === -1 ? null : entries[index];
      if (!existing && entries.length >= cap) {
        throw httpError(409, `this note root already has ${cap} file-memory entries`, 'file-memory/limit', { limit: cap });
      }
      const id = existing?.id ?? `mem-${crypto.randomUUID()}`;
      const storedName = `${id}-${cleanName}`;
      const dir = memoryDirFor(root);
      const target = ensureInside(dir, path.join(dir, storedName));
      if (!target) throw httpError(400, 'file-memory path escapes the note directory');
      const previousStored = existing?.storedName ?? null;
      await writeFileAtomic(target, payload);
      const now = nowIso();
      const next = {
        id,
        name: cleanName,
        storedName,
        bytes: payload.length,
        mime: cleanMime,
        sha256,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
        noteIds: existing ? [...existing.noteIds] : [note],
        preview,
      };
      if (existing) entries[index] = next;
      else entries.push(next);
      try {
        await persistMeta(root, entries);
      } catch (error) {
        // A new entry (or a payload at a different path) leaves an unreferenced
        // file behind; an in-place overwrite keeps the previous entry pointing
        // at the same path, so its new content is still usable.
        if (!existing || previousStored !== storedName) {
          await fsp.rm(target, { force: true }).catch(() => {});
        }
        throw error;
      }
      // The display name can change on overwrite (sanitisation is stable, so it
      // usually does not): remove the stale payload, best-effort.
      if (previousStored && previousStored !== storedName) {
        const stale = ensureInside(dir, path.join(dir, previousStored));
        if (stale) await fsp.rm(stale, { force: true }).catch(() => {});
      }
      logLine(`file-memory: ${existing ? 'updated' : 'added'} ${id} (${cleanName}, ${payload.length} B, note ${note})`);
      return { entry: publicEntry(next), overwritten: Boolean(existing), absolutePath: target };
    });
  }

  /**
   * Entries visible to one note (public fields + the host `absolutePath`).
   * Old roots without metadata return `[]` and create nothing.
   */
  async function list({ rootDir, noteId } = {}) {
    const root = safeRootDir(rootDir);
    const note = safeNoteId(noteId);
    const { entries } = await readMeta(root);
    return visibleEntries(entries, note).map((entry) => ({
      ...publicEntry(entry),
      absolutePath: entryFilePath(root, entry) ?? '',
    }));
  }

  /**
   * Let `childNoteId` see every entry `parentNoteId` sees without copying any
   * file. Idempotent; a name the child already sees is skipped (that entry is
   * the child's own). Best-effort by design: callers log a failure.
   *
   * @returns {Promise<{added:number, skipped:number, count:number}>}
   */
  async function inherit({ rootDir, parentNoteId, childNoteId } = {}) {
    const root = safeRootDir(rootDir);
    const parent = safeNoteId(parentNoteId);
    const child = safeNoteId(childNoteId);
    return enqueueWrite(root, async () => {
      const { entries } = await readMeta(root);
      if (parent === child) return { added: 0, skipped: 0, count: visibleEntries(entries, child).length };
      const visibleNames = new Set(visibleEntries(entries, child).map((entry) => entry.name));
      const now = nowIso();
      let added = 0;
      let skipped = 0;
      for (const entry of entries) {
        if (!entry.noteIds.includes(parent) || entry.noteIds.includes(child)) continue;
        if (visibleNames.has(entry.name)) {
          skipped += 1;
          continue;
        }
        entry.noteIds.push(child);
        entry.updatedAt = now;
        visibleNames.add(entry.name);
        added += 1;
      }
      if (added) await persistMeta(root, entries);
      if (added || skipped) {
        logLine(`file-memory: inherited ${added} entr${added === 1 ? 'y' : 'ies'} from ${parent} to ${child}${skipped ? ` (${skipped} name conflict(s) skipped)` : ''}`);
      }
      return { added, skipped, count: visibleEntries(entries, child).length };
    });
  }

  /**
   * Remove one entry from a note. The entry/file are only deleted when no note
   * refers to them any more (reference counting); an inherited entry detaches
   * from the child while the parent keeps it.
   *
   * @returns {Promise<{entry:object|null, deleted:boolean, remainingNotes:number}>}
   */
  async function detach({ rootDir, noteId, memoryId } = {}) {
    const root = safeRootDir(rootDir);
    const note = safeNoteId(noteId);
    const memory = safeMemoryId(memoryId);
    return enqueueWrite(root, async () => {
      const { entries } = await readMeta(root);
      const index = entries.findIndex((entry) => entry.id === memory && entry.noteIds.includes(note));
      if (index === -1) throw httpError(400, 'file memory entry not found');
      const entry = entries[index];
      const remaining = entry.noteIds.filter((entryNoteId) => entryNoteId !== note);
      if (!remaining.length) {
        entries.splice(index, 1);
        await persistMeta(root, entries);
        const file = entryFilePath(root, entry);
        if (file) {
          await fsp.rm(file, { force: true }).catch(() => {});
          // The metadata cleanup ran before the payload existed, so retry the
          // now-empty directory removal (best-effort, never fails the detach).
          await fsp.rmdir(memoryDirFor(root)).catch(() => {});
        }
        logLine(`file-memory: removed ${entry.id} (${entry.name}) from ${note}`);
        return { entry: null, deleted: true, remainingNotes: 0 };
      }
      entry.noteIds = remaining;
      entry.updatedAt = nowIso();
      await persistMeta(root, entries);
      logLine(`file-memory: detached ${entry.id} (${entry.name}) from ${note} (${remaining.length} note(s) keep it)`);
      return { entry: publicEntry(entry), deleted: false, remainingNotes: remaining.length };
    });
  }

  /**
   * Resolve one entry a note can see: `{ entry, absolutePath, exists }`.
   * Unknown/hidden ids are a 400 (routes map it, tools degrade to a reason).
   */
  async function read({ rootDir, noteId, memoryId, absolutePath = null } = {}) {
    const root = safeRootDir(rootDir);
    const note = safeNoteId(noteId);
    const memory = safeMemoryId(memoryId);
    const { entries } = await readMeta(root);
    const entry = entries.find((item) => item.id === memory && item.noteIds.includes(note));
    if (!entry) throw httpError(400, 'file memory entry not found');
    let resolved = entryFilePath(root, entry);
    if (!resolved) throw httpError(400, 'file-memory path escapes the note directory');
    if (typeof absolutePath === 'string' && absolutePath.trim()) {
      const supplied = ensureInside(memoryDirFor(root), path.resolve(absolutePath.trim()));
      if (!supplied) throw httpError(400, 'file-memory path escapes the note directory');
      resolved = supplied;
    }
    const exists = await fsp.stat(resolved).then((stat) => stat.isFile()).catch(() => false);
    return { entry: publicEntry(entry), absolutePath: resolved, exists };
  }

  return {
    add,
    list,
    inherit,
    detach,
    read,
    maxEntries: cap,
    maxPreviewChars: MAX_FILE_MEMORY_PREVIEW_CHARS,
    metaFile: FILE_MEMORY_META_FILE,
    dirName: FILE_MEMORY_DIR,
  };
}
