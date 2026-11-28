/**
 * Paper Library backend.
 *
 * Independent from the translation job queue: this module owns folders,
 * document registrations, library-owned PDF copies (`library/files/`) and the
 * source-PDF file resolution used to stream a paper into the viewer. It never
 * creates or mutates jobs; the document <-> job relationship is a read-only
 * join (`enrich`) against job objects supplied by the caller, so the job store
 * stays the single source of truth for translation state.
 *
 * Storage: `<stateRoot>/library/library.json` (version 1) plus uploaded
 * copies under `<stateRoot>/library/files/`. All document paths are stored
 * workspace-relative POSIX paths and every disk resolution is re-checked with
 * `ensureInside(workspaceRoot, ...)`, so a corrupted manifest can never make
 * the HTTP layer serve an arbitrary file.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { ensureInside, formatBytes, nowIso, readJson, safeName, writeJson } from './util.js';

const LIBRARY_VERSION = 1;
const MAX_FOLDERS = 500;
const MAX_DOCUMENTS = 2000;
const MAX_FOLDER_DEPTH = 8;
const MAX_FOLDER_NAME = 80;
const MAX_DOCUMENT_NAME = 160;
const MAX_UPLOAD_BYTES = 120 * 1024 * 1024;
// B2: the library accepts source papers in these formats. Translation jobs still
// require PDF (resolveForJob enforces it); Word documents are viewable/previewable.
const ACCEPTED_SOURCE_FORMATS = new Set(['.pdf', '.docx']);
const DOC_WORKSPACE_DIR = 'docs';

export const FOLDER_ID_RE = /^fold-[a-f0-9]{12}$/;
export const DOCUMENT_ID_RE = /^doc-[a-f0-9]{12}$/;
export const LIBRARY_ID_RE = /^(?:doc|fold)-[a-f0-9]{12}$/;

const JOB_ACTIVE_STATUSES = new Set(['queued', 'running']);

/** HTTP-shaped error: routes forward `status` for the library error contract. */
function httpError(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function pathKey(value) {
  const resolved = path.resolve(String(value));
  // The Host runs on Windows in this workspace; normalise case so a document
  // imported as `papers/X.pdf` still matches a job created with `Papers/x.pdf`.
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function sha256Buffer(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(file);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

function emptyLibrary() {
  return { version: LIBRARY_VERSION, folders: [], documents: [] };
}

function formatForPath(filePath) {
  const ext = path.extname(String(filePath ?? '')).toLowerCase();
  return ext === '.docx' ? 'docx' : 'pdf';
}

function normalizeWorkspaceRelative(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) return null;
  if (path.isAbsolute(text) || text.includes('\\') || text.includes('\u0000')) return null;
  const normalized = path.posix.normalize(text);
  if (!normalized || normalized === '.' || normalized.startsWith('../') || normalized.includes('/../')) return null;
  return normalized;
}

/**
 * Keep only well-formed records from a manifest written by an older version or
 * damaged on disk: the library must stay usable instead of failing the Host.
 */
export function sanitizeLibrary(raw) {
  const out = emptyLibrary();
  if (!isPlainObject(raw)) return out;
  const folderIds = new Set();
  for (const folder of Array.isArray(raw.folders) ? raw.folders : []) {
    if (!isPlainObject(folder) || typeof folder.id !== 'string' || !FOLDER_ID_RE.test(folder.id)) continue;
    if (folderIds.has(folder.id)) continue;
    const name = typeof folder.name === 'string' ? folder.name.trim() : '';
    if (!name) continue;
    folderIds.add(folder.id);
    out.folders.push({
      id: folder.id,
      name: name.slice(0, MAX_FOLDER_NAME),
      parentId: typeof folder.parentId === 'string' && FOLDER_ID_RE.test(folder.parentId) ? folder.parentId : null,
      createdAt: typeof folder.createdAt === 'string' ? folder.createdAt : nowIso(),
      updatedAt: typeof folder.updatedAt === 'string' ? folder.updatedAt : (typeof folder.createdAt === 'string' ? folder.createdAt : nowIso()),
    });
  }
  for (const folder of out.folders) {
    if (folder.parentId && !folderIds.has(folder.parentId)) folder.parentId = null;
  }
  const documentIds = new Set();
  for (const document of Array.isArray(raw.documents) ? raw.documents : []) {
    if (!isPlainObject(document) || typeof document.id !== 'string' || !DOCUMENT_ID_RE.test(document.id)) continue;
    if (documentIds.has(document.id)) continue;
    const name = typeof document.name === 'string' ? document.name.trim() : '';
    if (!name || typeof document.path !== 'string' || !document.path.trim()) continue;
    documentIds.add(document.id);
    out.documents.push({
      id: document.id,
      name: name.slice(0, MAX_DOCUMENT_NAME),
      folderId: typeof document.folderId === 'string' && folderIds.has(document.folderId) ? document.folderId : null,
      path: document.path,
      origin: document.origin === 'upload' ? 'upload' : 'workspace',
      bytes: Number.isFinite(Number(document.bytes)) ? Math.max(0, Math.trunc(Number(document.bytes))) : 0,
      sha256: typeof document.sha256 === 'string' ? document.sha256 : null,
      format: document.format === 'docx' ? 'docx' : formatForPath(document.path),
      // Older manifests have no workspace; it is derived on the next write by
      // the Host (docsRoot may have been configured since then).
      workspace: normalizeWorkspaceRelative(document.workspace),
      createdAt: typeof document.createdAt === 'string' ? document.createdAt : nowIso(),
      updatedAt: typeof document.updatedAt === 'string' ? document.updatedAt : (typeof document.createdAt === 'string' ? document.createdAt : nowIso()),
    });
  }
  return out;
}

function normalizeName(raw, maxLength, label) {
  if (typeof raw !== 'string') throw httpError(400, `${label} name is required`);
  const name = raw.trim();
  if (!name) throw httpError(400, `${label} name is required`);
  if (name.length > maxLength) throw httpError(409, `${label} name must be at most ${maxLength} characters`);
  if (name === '.' || name === '..' || /[\\/\x00-\x1f]/.test(name)) {
    throw httpError(400, `${label} name contains invalid characters`);
  }
  return name;
}

function normalizeFolderName(raw) {
  return normalizeName(raw, MAX_FOLDER_NAME, 'folder');
}

function normalizeDocumentName(raw) {
  return normalizeName(raw, MAX_DOCUMENT_NAME, 'document');
}

/** `undefined`/`null`/`''` mean "root"; anything else must be a real folder id. */
function normalizeOptionalFolderId(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  const value = String(raw).trim();
  if (!value) return null;
  if (!FOLDER_ID_RE.test(value)) throw httpError(400, 'invalid folder id');
  return value;
}

function requireFolder(folders, folderId) {
  const folder = folders.find((item) => item.id === folderId);
  if (!folder) throw httpError(404, 'folder not found');
  return folder;
}

function nameTakenInParent(folders, parentId, name, excludeId = null) {
  const wanted = name.toLowerCase();
  return folders.some((folder) => folder.id !== excludeId
    && (folder.parentId ?? null) === (parentId ?? null)
    && folder.name.toLowerCase() === wanted);
}

function documentNameTakenInFolder(documents, folderId, name, excludeId = null) {
  const wanted = name.toLowerCase();
  return documents.some((document) => document.id !== excludeId
    && (document.folderId ?? null) === (folderId ?? null)
    && document.name.toLowerCase() === wanted);
}

function folderDepth(folders, folderId) {
  let depth = 0;
  let current = folders.find((folder) => folder.id === folderId);
  const seen = new Set();
  while (current && !seen.has(current.id)) {
    seen.add(current.id);
    depth += 1;
    current = current.parentId ? folders.find((folder) => folder.id === current.parentId) : undefined;
  }
  return depth;
}

function collectSubtreeIds(folders, rootId) {
  const ids = new Set([rootId]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const folder of folders) {
      if (folder.parentId && ids.has(folder.parentId) && !ids.has(folder.id)) {
        ids.add(folder.id);
        changed = true;
      }
    }
  }
  return ids;
}

/** Height of a folder subtree in levels (a leaf is 1). */
function subtreeHeight(folders, folderId) {
  const children = folders.filter((folder) => folder.parentId === folderId);
  if (children.length === 0) return 1;
  return 1 + Math.max(...children.map((child) => subtreeHeight(folders, child.id)));
}

function isDescendantOf(folders, candidateId, ancestorId) {
  let current = folders.find((folder) => folder.id === candidateId);
  const seen = new Set();
  while (current?.parentId && !seen.has(current.parentId)) {
    if (current.parentId === ancestorId) return true;
    seen.add(current.parentId);
    current = folders.find((folder) => folder.id === current.parentId);
  }
  return false;
}

function newId(prefix, collection) {
  const existing = new Set(collection.map((item) => item.id));
  for (;;) {
    const candidate = `${prefix}-${crypto.randomBytes(6).toString('hex')}`;
    if (!existing.has(candidate)) return candidate;
  }
}

function absolutePathFor(workspaceRoot, document) {
  const relative = String(document?.path ?? '');
  if (!relative) return undefined;
  return ensureInside(workspaceRoot, path.resolve(workspaceRoot, relative));
}

function toJobList(jobs) {
  if (!jobs) return [];
  if (jobs instanceof Map) return [...jobs.values()];
  if (Array.isArray(jobs)) return jobs;
  if (typeof jobs[Symbol.iterator] === 'function') return [...jobs];
  return [];
}

function jobTranslationSummary(job) {
  if (!job) return null;
  return {
    jobId: job.id,
    status: job.status,
    phase: job.phase ?? '',
    progress: Number.isFinite(Number(job.progress)) ? Number(job.progress) : 0,
    message: job.message ?? '',
    targetLang: job.targetLang ?? null,
    translationReady: Boolean(job.translationReady ?? job.alignmentReady),
    alignmentReady: Boolean(job.alignmentReady),
    createdAt: job.createdAt ?? null,
    updatedAt: job.updatedAt ?? null,
    finishedAt: job.finishedAt ?? null,
    error: job.error ?? null,
  };
}

/**
 * @param {object} options
 * @param {string} options.stateRoot     `<workspace>/.dsh-paper-translator`
 * @param {string} options.workspaceRoot configured workspace directory
 * @param {(message: string) => void} [options.log]
 * @param {number} [options.maxBytes]    optional upload/import size cap
 *                                       (the Host passes `config.maxUploadBytes`;
 *                                       defaults to the 120 MB library cap)
 */
export function createLibrary({ stateRoot, workspaceRoot, log, maxBytes, resolveDocsRoot } = {}) {
  const logLine = typeof log === 'function' ? log : () => {};
  const configuredMaxBytes = Number(maxBytes);
  const uploadLimit = Number.isFinite(configuredMaxBytes) && configuredMaxBytes > 0
    ? Math.trunc(configuredMaxBytes)
    : MAX_UPLOAD_BYTES;
  const workspace = path.resolve(String(workspaceRoot ?? ''));
  const state = path.resolve(String(stateRoot ?? path.join(workspace, '.dsh-paper-translator')));
  if (!ensureInside(workspace, state)) throw new Error('library: stateRoot must stay inside the workspace');
  const libraryRoot = path.join(state, 'library');
  const filesRoot = path.join(libraryRoot, 'files');
  const manifestFile = path.join(libraryRoot, 'library.json');

  /** Absolute docs root; defaults to `<libraryRoot>/docs` but the Host passes the
   * configurable docsRoot from the workspace settings store. */
  function docsRootAbs() {
    const candidate = typeof resolveDocsRoot === 'function'
      ? path.resolve(String(resolveDocsRoot()))
      : path.join(libraryRoot, DOC_WORKSPACE_DIR);
    const contained = ensureInside(workspace, candidate);
    if (!contained) throw httpError(500, 'the configured document workspace root escapes the workspace');
    return contained;
  }

  function docWorkspaceRelative(documentId) {
    return relativePosix(path.join(docsRootAbs(), String(documentId)));
  }

  /** @type {{version:number, folders:any[], documents:any[]}|null} */
  let data = null;
  let initPromise = null;
  let writeChain = Promise.resolve();

  function relativePosix(absolute) {
    return path.relative(workspace, absolute).split(path.sep).join('/');
  }

  async function loadFromDisk() {
    const raw = await readJson(manifestFile);
    const sanitized = sanitizeLibrary(raw);
    if (raw && !isPlainObject(raw)) {
      logLine(`library: ignoring malformed ${manifestFile}`);
    }
    return sanitized;
  }

  async function initialize() {
    if (!initPromise) {
      initPromise = (async () => {
        await fsp.mkdir(filesRoot, { recursive: true });
        if (!data) data = await loadFromDisk();
        // B2 migration: older manifests predate the per-document workspace and
        // format fields. Derive them once and persist quietly (best effort).
        let migrated = false;
        for (const document of data.documents) {
          if (!document.format) {
            document.format = formatForPath(document.path);
            migrated = true;
          }
          if (!document.workspace) {
            try {
              document.workspace = docWorkspaceRelative(document.id);
              migrated = true;
            } catch (error) {
              logLine(`library: could not derive a workspace for ${document.id}: ${error.message}`);
            }
          }
        }
        if (migrated) {
          await writeJson(manifestFile, data).catch((error) => {
            logLine(`library: could not persist the schema migration: ${error.message}`);
          });
        }
        return data;
      })().catch((error) => {
        initPromise = null;
        throw error;
      });
    }
    return initPromise;
  }

  async function snapshot() {
    await initialize();
    return clone(data);
  }

  async function reload() {
    await initialize();
    data = await loadFromDisk();
    return clone(data);
  }

  /**
   * Serialise every read-modify-write cycle so concurrent HTTP requests cannot
   * interleave and lose a folder/document. The task receives no arguments and
   * runs after the previous one settles (success or failure).
   */
  function enqueueWrite(task) {
    const run = writeChain.then(task, task);
    writeChain = run.then(() => undefined, () => undefined);
    return run;
  }

  async function persist(next) {
    await fsp.mkdir(libraryRoot, { recursive: true });
    await writeJson(manifestFile, next);
  }

  /* --------------------------------------------------------------- folders */

  async function createFolder(input = {}) {
    const name = normalizeFolderName(input?.name);
    const parentId = normalizeOptionalFolderId(input?.parentId);
    return enqueueWrite(async () => {
      await initialize();
      const next = clone(data);
      if (parentId) requireFolder(next.folders, parentId);
      if (next.folders.length >= MAX_FOLDERS) {
        throw httpError(409, `the library supports at most ${MAX_FOLDERS} folders`);
      }
      if (parentId && folderDepth(next.folders, parentId) + 1 > MAX_FOLDER_DEPTH) {
        throw httpError(409, `folder depth cannot exceed ${MAX_FOLDER_DEPTH} levels`);
      }
      if (nameTakenInParent(next.folders, parentId, name)) {
        throw httpError(409, `a folder named "${name}" already exists in this folder`);
      }
      const now = nowIso();
      const folder = {
        id: newId('fold', next.folders),
        name,
        parentId: parentId ?? null,
        createdAt: now,
        updatedAt: now,
      };
      next.folders.push(folder);
      await persist(next);
      data = next;
      return clone(folder);
    });
  }

  async function updateFolder(id, patch = {}) {
    const folderId = String(id ?? '');
    return enqueueWrite(async () => {
      await initialize();
      const next = clone(data);
      const folder = next.folders.find((item) => item.id === folderId);
      if (!folder) throw httpError(404, 'folder not found');
      const nextName = Object.hasOwn(patch ?? {}, 'name') ? normalizeFolderName(patch.name) : folder.name;
      let nextParentId = folder.parentId ?? null;
      if (Object.hasOwn(patch ?? {}, 'parentId')) {
        const candidate = normalizeOptionalFolderId(patch.parentId);
        if (candidate === folderId) throw httpError(409, 'a folder cannot be its own parent');
        if (candidate) {
          requireFolder(next.folders, candidate);
          if (isDescendantOf(next.folders, candidate, folderId)) {
            throw httpError(409, 'a folder cannot be moved into one of its descendants');
          }
          const nextDepth = folderDepth(next.folders, candidate) + 1;
          const height = subtreeHeight(next.folders, folderId);
          if (nextDepth + height - 1 > MAX_FOLDER_DEPTH) {
            throw httpError(409, `folder depth cannot exceed ${MAX_FOLDER_DEPTH} levels`);
          }
        }
        nextParentId = candidate;
      }
      if (nameTakenInParent(next.folders, nextParentId, nextName, folderId)) {
        throw httpError(409, `a folder named "${nextName}" already exists in this folder`);
      }
      folder.name = nextName;
      folder.parentId = nextParentId;
      folder.updatedAt = nowIso();
      await persist(next);
      data = next;
      return clone(folder);
    });
  }

  async function deleteFolder(id, { recursive = false } = {}) {
    const folderId = String(id ?? '');
    let removedDocuments = [];
    const result = await enqueueWrite(async () => {
      await initialize();
      const next = clone(data);
      const folder = next.folders.find((item) => item.id === folderId);
      if (!folder) throw httpError(404, 'folder not found');
      const subtree = collectSubtreeIds(next.folders, folderId);
      const childFolders = next.folders.filter((item) => item.parentId === folderId);
      const documentsInside = next.documents.filter((document) => document.folderId && subtree.has(document.folderId));
      if (!recursive && (childFolders.length > 0 || documentsInside.length > 0)) {
        throw httpError(409, 'folder is not empty; pass recursive=1 to remove it with its contents');
      }
      next.folders = next.folders.filter((item) => !subtree.has(item.id));
      next.documents = next.documents.filter((document) => !(document.folderId && subtree.has(document.folderId)));
      await persist(next);
      data = next;
      removedDocuments = documentsInside;
      return { removed: { folders: subtree.size, documents: documentsInside.length } };
    });
    // Library-owned copies are deleted only after the manifest persisted; the
    // workspace originals never are. Best effort: a failed unlink must not
    // resurrect the (already removed) registration.
    for (const document of removedDocuments) await deleteLibraryCopy(document);
    return result;
  }

  /* ------------------------------------------------------------- documents */

  async function deleteLibraryCopy(document) {
    if (document?.origin !== 'upload') return;
    const absolute = absolutePathFor(workspace, document);
    if (!absolute) return;
    const ownedFile = ensureInside(filesRoot, absolute);
    if (!ownedFile) return;
    try {
      await fsp.unlink(ownedFile);
    } catch (error) {
      if (error?.code !== 'ENOENT') logLine(`library: could not delete library copy ${ownedFile}: ${error.message}`);
    }
  }

  async function addDocumentFromBuffer(input = {}) {
    const name = normalizeDocumentName(input?.name);
    const sourceFormat = path.extname(name).toLowerCase();
    if (!ACCEPTED_SOURCE_FORMATS.has(sourceFormat)) throw httpError(400, 'only .pdf or .docx uploads are accepted');
    const rawBytes = input?.bytes;
    if (!Buffer.isBuffer(rawBytes) && !(rawBytes instanceof Uint8Array)) {
      throw httpError(400, 'upload bytes are required');
    }
    const bytes = Buffer.isBuffer(rawBytes) ? rawBytes : Buffer.from(rawBytes);
    if (bytes.length === 0) throw httpError(400, 'empty upload');
    if (bytes.length > uploadLimit) {
      throw httpError(413, `the source file is larger than the ${formatBytes(uploadLimit)} library limit`);
    }
    const folderId = normalizeOptionalFolderId(input?.folderId);
    return enqueueWrite(async () => {
      await initialize();
      const next = clone(data);
      if (folderId) requireFolder(next.folders, folderId);
      if (next.documents.length >= MAX_DOCUMENTS) {
        throw httpError(409, `the library supports at most ${MAX_DOCUMENTS} documents`);
      }
      if (documentNameTakenInFolder(next.documents, folderId, name)) {
        throw httpError(409, `a document named "${name}" already exists in this folder`);
      }
      const id = newId('doc', next.documents);
      const fileName = `${id}-${safeName(name, 'paper.pdf')}`;
      const absolute = ensureInside(filesRoot, path.join(filesRoot, fileName));
      if (!absolute) throw httpError(400, 'invalid library file name');
      await fsp.mkdir(filesRoot, { recursive: true });
      await fsp.writeFile(absolute, bytes);
      const now = nowIso();
      const document = {
        id,
        name,
        folderId: folderId ?? null,
        path: relativePosix(absolute),
        origin: 'upload',
        bytes: bytes.length,
        sha256: sha256Buffer(bytes),
        format: sourceFormat === '.docx' ? 'docx' : 'pdf',
        workspace: docWorkspaceRelative(id),
        createdAt: now,
        updatedAt: now,
      };
      next.documents.push(document);
      try {
        await persist(next);
      } catch (error) {
        await fsp.unlink(absolute).catch(() => {});
        throw error;
      }
      data = next;
      return clone(document);
    });
  }

  async function importWorkspaceDocument(input = {}) {
    const rawPath = String(input?.path ?? '').trim();
    if (!rawPath) throw httpError(400, 'a workspace source file path is required');
    const absolute = path.resolve(path.isAbsolute(rawPath) ? rawPath : path.resolve(workspace, rawPath));
    const contained = ensureInside(workspace, absolute);
    if (!contained) throw httpError(400, 'the source file must be inside the workspace');
    const sourceFormat = path.extname(contained).toLowerCase();
    if (!ACCEPTED_SOURCE_FORMATS.has(sourceFormat)) throw httpError(400, 'only .pdf or .docx files can be imported');
    const jobsRoot = path.join(state, 'jobs');
    if (ensureInside(jobsRoot, contained)) throw httpError(400, 'job artifacts cannot be imported into the library');
    if (ensureInside(filesRoot, contained)) throw httpError(400, 'library copies cannot be imported into the library');
    if (ensureInside(docsRootAbs(), contained)) throw httpError(400, 'document workspaces cannot be imported into the library');
    let stat;
    try {
      stat = await fsp.stat(contained);
    } catch {
      throw httpError(404, `source file not found: ${rawPath}`);
    }
    if (!stat.isFile()) throw httpError(400, 'the import path is not a file');
    if (stat.size > uploadLimit) {
      throw httpError(413, `the source file is larger than the ${formatBytes(uploadLimit)} library limit`);
    }
    const name = normalizeDocumentName(path.basename(contained));
    const relative = relativePosix(contained);
    const wantedKey = pathKey(contained);
    const folderId = normalizeOptionalFolderId(input?.folderId);
    return enqueueWrite(async () => {
      await initialize();
      const next = clone(data);
      if (folderId) requireFolder(next.folders, folderId);
      const existing = next.documents.find((document) => {
        const documentAbsolute = absolutePathFor(workspace, document);
        return documentAbsolute ? pathKey(documentAbsolute) === wantedKey : false;
      });
      if (existing) {
        const error = httpError(409, `this PDF is already in the library (${existing.id})`);
        error.docId = existing.id;
        throw error;
      }
      if (next.documents.length >= MAX_DOCUMENTS) {
        throw httpError(409, `the library supports at most ${MAX_DOCUMENTS} documents`);
      }
      if (documentNameTakenInFolder(next.documents, folderId, name)) {
        throw httpError(409, `a document named "${name}" already exists in this folder`);
      }
      const sha256 = await sha256File(contained);
      const now = nowIso();
      const id = newId('doc', next.documents);
      const document = {
        id,
        name,
        folderId: folderId ?? null,
        path: relative,
        origin: 'workspace',
        bytes: stat.size,
        sha256,
        format: sourceFormat === '.docx' ? 'docx' : 'pdf',
        workspace: docWorkspaceRelative(id),
        createdAt: now,
        updatedAt: now,
      };
      next.documents.push(document);
      await persist(next);
      data = next;
      return clone(document);
    });
  }

  async function updateDocument(id, patch = {}) {
    const documentId = String(id ?? '');
    return enqueueWrite(async () => {
      await initialize();
      const next = clone(data);
      const document = next.documents.find((item) => item.id === documentId);
      if (!document) throw httpError(404, 'document not found');
      const nextName = Object.hasOwn(patch ?? {}, 'name') ? normalizeDocumentName(patch.name) : document.name;
      let nextFolderId = document.folderId ?? null;
      if (Object.hasOwn(patch ?? {}, 'folderId')) {
        nextFolderId = normalizeOptionalFolderId(patch.folderId);
        if (nextFolderId) requireFolder(next.folders, nextFolderId);
      }
      if (documentNameTakenInFolder(next.documents, nextFolderId, nextName, documentId)) {
        throw httpError(409, `a document named "${nextName}" already exists in this folder`);
      }
      document.name = nextName;
      document.folderId = nextFolderId;
      document.updatedAt = nowIso();
      await persist(next);
      data = next;
      return clone(document);
    });
  }

  async function removeDocument(id) {
    const documentId = String(id ?? '');
    let removed = null;
    const result = await enqueueWrite(async () => {
      await initialize();
      const next = clone(data);
      const document = next.documents.find((item) => item.id === documentId);
      if (!document) throw httpError(404, 'document not found');
      next.documents = next.documents.filter((item) => item.id !== documentId);
      await persist(next);
      data = next;
      removed = document;
      return clone(document);
    });
    await deleteLibraryCopy(removed);
    return result;
  }

  async function getDocument(id) {
    await initialize();
    const documentId = String(id ?? '');
    const document = data.documents.find((item) => item.id === documentId);
    if (!document) return null;
    const absolutePath = absolutePathFor(workspace, document);
    if (!absolutePath) return null;
    return { document: clone(document), absolutePath };
  }

  async function documentFile(id) {
    const resolved = await getDocument(id);
    if (!resolved) return null;
    try {
      const stat = await fsp.stat(resolved.absolutePath);
      if (!stat.isFile()) return null;
    } catch {
      return null;
    }
    return resolved.absolutePath;
  }

  async function findDocumentByPath(inputPath) {
    await initialize();
    const value = String(inputPath ?? '').trim();
    if (!value) return null;
    const absolute = path.resolve(path.isAbsolute(value) ? value : path.resolve(workspace, value));
    if (!ensureInside(workspace, absolute)) return null;
    const wanted = pathKey(absolute);
    const document = data.documents.find((item) => {
      const documentAbsolute = absolutePathFor(workspace, item);
      return documentAbsolute ? pathKey(documentAbsolute) === wanted : false;
    });
    return document ? clone(document) : null;
  }

  /**
   * Resolve a library document into a job source. Returns `null` for an empty
   * docId (path-based job creation); unknown ids are 404 and a registered
   * document whose file disappeared throws instead of silently creating a job.
   */
  async function resolveForJob(request = {}) {
    await initialize();
    const docId = String(request?.docId ?? '').trim();
    if (!docId) return null;
    if (!DOCUMENT_ID_RE.test(docId)) throw httpError(400, 'invalid document id');
    const document = data.documents.find((item) => item.id === docId);
    if (!document) throw httpError(404, 'library document not found');
    const absolutePath = absolutePathFor(workspace, document);
    if (!absolutePath) throw httpError(400, 'the library document path escapes the workspace');
    if (path.extname(absolutePath).toLowerCase() !== '.pdf') throw httpError(400, 'the library document is not a .pdf');
    let stat;
    try {
      stat = await fsp.stat(absolutePath);
    } catch {
      throw httpError(404, 'the library document file is missing');
    }
    if (!stat.isFile()) throw httpError(404, 'the library document path is not a file');
    if (stat.size > uploadLimit) {
      throw httpError(413, `the PDF is larger than the ${formatBytes(uploadLimit)} limit`);
    }
    return { document: clone(document), absolutePath, stat };
  }

  /* ------------------------------------------------------- document <-> job */

  /**
   * Pure read-only join: jobs related to one document, newest first.
   *
   * A job belongs to a document when it carries the same `docId` or when its
   * absolute `sourcePath` is the document's absolute path (this keeps the ~70
   * historical path-based jobs associated without touching their job.json).
   */
  function relatedJobs(document, jobs) {
    const list = toJobList(jobs).filter((job) => job && typeof job === 'object');
    const absolutePath = absolutePathFor(workspace, document);
    const wanted = absolutePath ? pathKey(absolutePath) : null;
    const matched = list.filter((job) => {
      if (job.docId && document?.id && job.docId === document.id) return true;
      if (wanted && typeof job.sourcePath === 'string' && job.sourcePath) {
        try {
          return pathKey(job.sourcePath) === wanted;
        } catch {
          return false;
        }
      }
      return false;
    });
    return matched.sort((a, b) => String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')));
  }

  /**
   * Attach translation status + summary to documents without mutating jobs.
   * Priority: an active (queued/running) job -> "running", otherwise the newest
   * completed -> "translated", otherwise the newest failed -> "failed", else
   * "untranslated".
   */
  function enrich(documents, jobs) {
    const list = toJobList(jobs);
    const source = Array.isArray(documents) ? documents : [];
    return source.map((document) => {
      const related = relatedJobs(document, list);
      const active = related.filter((job) => JOB_ACTIVE_STATUSES.has(job.status));
      const completed = related.filter((job) => job.status === 'completed');
      const failed = related.filter((job) => job.status === 'failed');
      let status = 'untranslated';
      let deciding = null;
      if (active.length > 0) {
        status = 'running';
        deciding = active[0];
      } else if (completed.length > 0) {
        status = 'translated';
        deciding = completed[0];
      } else if (failed.length > 0) {
        status = 'failed';
        deciding = failed[0];
      }
      return { ...clone(document), status, translation: jobTranslationSummary(deciding) };
    });
  }

  return {
    initialize,
    reload,
    snapshot,
    createFolder,
    updateFolder,
    deleteFolder,
    addDocumentFromBuffer,
    importWorkspaceDocument,
    updateDocument,
    removeDocument,
    getDocument,
    documentFile,
    findDocumentByPath,
    resolveForJob,
    relatedJobs,
    enrich,
  };
}
