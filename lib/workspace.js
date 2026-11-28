/**
 * Per-document workspaces (UX-REBUILD-01 / B2).
 *
 * Every library document owns one folder under the configurable docsRoot:
 *
 *   <docsRoot>/<docId>/
 *     doc.json
 *     source/     original upload copy or link.json for workspace imports
 *     work/       user files / editable copies
 *     output/     complete deliverables only (translated.pdf/html/md, preview PDFs)
 *     notes/      margin-note roots (B4)
 *     graph/      note graph (B5)
 *     evidence/   public evidence tree (B6)
 *
 * Safety: every path is resolved with `ensureInside` against the document folder
 * and the workspace root; symlinks are rejected; deletions require explicit
 * recursive confirmation from the route layer; the workspace store never keeps
 * a second copy of library/job truth.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { ensureInside, nowIso, readJson } from './util.js';

const DOC_ID_RE = /^doc-[a-f0-9]{12}$/;
const MAX_UPLOAD_BYTES = 120 * 1024 * 1024;
const MAX_LIST_ENTRIES = 2000;
const MAX_PATH_DEPTH = 12;
const MAX_PATH_LENGTH = 240;
const SETTINGS_VERSION = 1;
const WORKSPACE_SCHEMA = 1;
const RESERVED_DIRS = ['source', 'work', 'output', 'notes', 'graph', 'evidence'];
// PT-11 file gateway: plugin-managed document data trees. They stay readable
// through the file API, but every write/delete/mkdir inside them must carry an
// explicit one-shot approval (see `assertBookkeepingApproved`).
const BOOKKEEPING_DIRS = new Set(['notes', 'graph', 'evidence']);
const VIEWABLE_EXT = new Set(['.pdf', '.docx', '.doc', '.png', '.jpg', '.jpeg', '.webp', '.gif', '.svg']);
const DOWNLOAD_ONLY_EXT = new Set(['.md', '.html', '.htm', '.json', '.txt', '.csv', '.tex', '.bib']);
const OFFICE_EXT = new Set(['.docx', '.doc', '.pptx', '.xlsx', '.odt', '.odp', '.ods']);
const CONTENT_TYPES = {
  '.pdf': 'application/pdf',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.doc': 'application/msword',
  '.md': 'text/markdown; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.tex': 'text/x-tex; charset=utf-8',
  '.bib': 'text/x-bibtex; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
};

function httpError(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function clip(value, max) {
  const text = String(value ?? '');
  return text.length > max ? text.slice(0, max) : text;
}

function sha256Buffer(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function insideOrEqual(root, target) {
  const base = path.resolve(String(root));
  const value = path.resolve(String(target));
  const relative = path.relative(base, value);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

async function realpathOrNull(target) {
  try {
    return await fsp.realpath(target);
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return null;
    throw error;
  }
}

/**
 * Resolve the nearest existing ancestor: the target itself may not exist yet.
 * Returns the lexical ancestor path and its real path.
 */
async function nearestExistingAncestor(target) {
  let cursor = path.resolve(String(target));
  while (true) {
    const real = await realpathOrNull(cursor);
    if (real) return { lexical: cursor, real };
    const parent = path.dirname(cursor);
    if (parent === cursor) return null;
    cursor = parent;
  }
}

/**
 * Lexical containment is not enough: a directory junction/symlink in any path
 * component can point outside the document workspace. Every filesystem entry
 * point resolves the real path and verifies it stays under the real workspace.
 */
async function assertRealInside(rootReal, target, { allowMissing = false } = {}) {
  const root = path.resolve(String(rootReal));
  const targetReal = await realpathOrNull(target);
  if (targetReal) {
    if (!insideOrEqual(root, targetReal)) throw httpError(400, 'the path resolves outside the document workspace');
    return targetReal;
  }
  if (!allowMissing) throw httpError(404, 'file or folder not found');
  const ancestor = await nearestExistingAncestor(path.dirname(String(target)));
  if (!ancestor || !insideOrEqual(root, ancestor.real)) {
    throw httpError(400, 'the path resolves outside the document workspace');
  }
  return path.join(ancestor.real, path.relative(ancestor.lexical, path.resolve(String(target))));
}

/** Recursive delete that never follows links: any link inside aborts the delete. */
async function removeTreeNoFollow(target) {
  let stat;
  try {
    stat = await fsp.lstat(target);
  } catch (error) {
    if (error && error.code === 'ENOENT') return;
    throw error;
  }
  if (stat.isSymbolicLink()) throw httpError(400, 'symbolic links cannot be deleted through this API');
  if (stat.isDirectory()) {
    const entries = await fsp.readdir(target);
    for (const name of entries) {
      const child = path.join(target, name);
      const childStat = await fsp.lstat(child);
      if (childStat.isSymbolicLink()) throw httpError(409, 'the folder contains a symbolic link; refusing a recursive delete');
      await removeTreeNoFollow(child);
    }
    await fsp.rmdir(target);
    return;
  }
  await fsp.unlink(target);
}

const RESERVED_INTERNAL_PATHS = new Set(['doc.json', 'output/preview', 'source/link.json']);
/**
 * Reserved bookkeeping paths are matched case-insensitively.
 *
 * Windows NTFS and the default macOS APFS/HFS+ volumes treat `DOC.JSON` as the
 * same directory entry as `doc.json`, so a case-sensitive guard would let a
 * client overwrite the plugin's own metadata (and `Output/Preview/x.pdf` would
 * land in the preview cache). Lowercasing keeps the guard equal to the
 * filesystem lookup on every supported platform.
 */
function isReservedInternal(relative) {
  const normalized = String(relative ?? '').toLowerCase();
  if (RESERVED_INTERNAL_PATHS.has(normalized)) return true;
  if (normalized.startsWith('output/preview/')) return true;
  if (/^output\/job-[^/]+\.json$/.test(normalized)) return true;
  return false;
}

/**
 * Windows reserves these names in every directory, with or without an
 * extension (`con.txt` is still `CON`). The check is deliberately
 * platform-neutral: a name that cannot be written on Windows is rejected with
 * the same clean 400 on every platform instead of failing later with an
 * OS-specific EPERM/ENOENT inside the file API.
 */
const WINDOWS_RESERVED_DEVICE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;

function isWindowsReservedName(segment) {
  // Windows ignores trailing dots and spaces when it maps a name to a device.
  return WINDOWS_RESERVED_DEVICE.test(String(segment ?? '').replace(/[ .]+$/, ''));
}

export function normalizeRelative(input, { allowEmpty = false } = {}) {
  const raw = typeof input === 'string' ? input.trim() : '';
  if (!raw) {
    if (allowEmpty) return '';
    throw httpError(400, 'a file path is required');
  }
  if (raw.length > MAX_PATH_LENGTH) throw httpError(400, 'the file path is too long');
  if (path.isAbsolute(raw) || raw.includes('\\') || raw.includes('\u0000')) {
    throw httpError(400, 'file paths must be workspace-relative POSIX paths');
  }
  const normalized = path.posix.normalize(raw);
  if (!normalized || normalized === '.' || normalized.startsWith('../') || normalized.includes('/../')) {
    throw httpError(400, 'the file path escapes the document workspace');
  }
  if (normalized.split('/').length > MAX_PATH_DEPTH) throw httpError(400, 'the file path is too deep');
  for (const segment of normalized.split('/')) {
    if (isWindowsReservedName(segment)) {
      throw httpError(400, 'file names may not use Windows reserved device names (CON, PRN, AUX, NUL, COM1-9, LPT1-9)');
    }
  }
  return normalized;
}

/**
 * PT-11: `notes/`, `graph/` and `evidence/` are plugin-managed bookkeeping
 * trees. Reading/listing them through the file API is allowed; writing,
 * deleting and creating directories there requires a gateway approval.
 *
 * Detection mirrors `normalizeRelative` (same POSIX-relative rules) and compares
 * the first segment case-insensitively: Windows NTFS and default macOS APFS/HFS+
 * volumes resolve `Notes/` to the same folder as `notes/`, so a case-sensitive
 * check would be an approval bypass. Malformed input is still recognized
 * leniently so a caller that pre-checks
 * (`workspace.isBookkeepingPath`) cannot be talked into skipping the guard; the
 * mutation itself still rejects malformed paths with a 400 in normalizeRelative.
 */
export function isBookkeepingPath(relative) {
  const raw = typeof relative === 'string' ? relative.trim() : '';
  if (!raw) return false;
  let normalized;
  try {
    normalized = normalizeRelative(raw);
  } catch {
    normalized = path.posix.normalize(raw.replace(/\\/g, '/'));
  }
  if (!normalized || normalized === '.' || normalized === '..') return false;
  if (normalized.startsWith('../') || normalized.includes('/../')) return false;
  const [first] = normalized.split('/');
  return BOOKKEEPING_DIRS.has(String(first).toLowerCase());
}

function viewableFor(ext) {
  if (VIEWABLE_EXT.has(ext)) return true;
  if (DOWNLOAD_ONLY_EXT.has(ext)) return false;
  return OFFICE_EXT.has(ext);
}

function contentTypeFor(ext) {
  return CONTENT_TYPES[ext] || 'application/octet-stream';
}

export function createWorkspace({ stateRoot, workspaceRoot, log, maxBytes, resolveDocument } = {}) {
  const logLine = typeof log === 'function' ? log : () => {};
  const workspace = path.resolve(String(workspaceRoot ?? ''));
  const state = path.resolve(String(stateRoot ?? path.join(workspace, '.dsh-paper-translator')));
  if (!ensureInside(workspace, state)) throw new Error('workspace: stateRoot must stay inside the workspace');
  const settingsFile = path.join(state, 'settings.json');
  const defaultDocsRoot = path.join(state, 'library', 'docs');
  const uploadLimit = (() => {
    const value = Number(maxBytes);
    return Number.isFinite(value) && value > 0 ? Math.trunc(value) : MAX_UPLOAD_BYTES;
  })();

  let settings = null;
  let initPromise = null;
  let writeChain = Promise.resolve();

  function relativePosix(absolute) {
    return path.relative(workspace, absolute).split(path.sep).join('/');
  }

  function normalizeDocsRootInput(input) {
    const raw = typeof input === 'string' ? input.trim() : '';
    if (!raw) throw httpError(400, 'a document workspace root is required');
    return path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(workspace, raw);
  }

  async function loadSettings() {
    if (settings) return settings;
    let data = null;
    try {
      data = await readJson(settingsFile);
    } catch (error) {
      logLine(`workspace: could not read settings: ${error.message}`);
    }
    const candidate = data && typeof data === 'object' ? data : {};
    let docsRoot;
    try {
      docsRoot = candidate.docsRoot ? normalizeDocsRootInput(candidate.docsRoot) : defaultDocsRoot;
    } catch (error) {
      logLine(`workspace: invalid stored docsRoot (${error.message}); using the default`);
      docsRoot = defaultDocsRoot;
    }
    const history = Array.isArray(candidate.docsRootHistory)
      ? candidate.docsRootHistory
        .filter((entry) => typeof entry === 'string' && entry.trim())
        .map((entry) => path.resolve(entry))
        .slice(-20)
      : [];
    settings = { version: SETTINGS_VERSION, docsRoot, docsRootHistory: history };
    return settings;
  }

  async function persistSettings() {
    await fsp.mkdir(state, { recursive: true });
    const body = JSON.stringify({
      version: SETTINGS_VERSION,
      docsRoot: settings.docsRoot,
      docsRootHistory: settings.docsRootHistory || [],
    }, null, 2);
    const tmp = `${settingsFile}.tmp`;
    await fsp.writeFile(tmp, body, 'utf8');
    await fsp.rename(tmp, settingsFile);
  }

  function enqueue(task) {
    const run = writeChain.then(task, task);
    writeChain = run.then(() => undefined, () => undefined);
    return run;
  }

  async function initialize() {
    if (!initPromise) {
      initPromise = (async () => {
        await loadSettings();
        // The workspace root itself may live behind a junction; anchor all real
        // containment checks to its resolved path.
        realWorkspaceRoot = await fsp.realpath(workspace);
        const docsReal = await ensureRealDocsRoot(settings.docsRoot);
        settings = { ...settings, docsRoot: docsReal.lexical, docsRootReal: docsReal.real };
        await fsp.mkdir(docsReal.lexical, { recursive: true });
        return settings;
      })().catch((error) => {
        initPromise = null;
        throw error;
      });
    }
    return initPromise;
  }

  let realWorkspaceRoot = null;

  /**
   * Validate a docs root for real containment: the root (or its nearest existing
   * ancestor) must resolve inside the real workspace, and it must not overlap the
   * plugin-managed job/upload/library directories in either direction.
   */
  async function ensureRealDocsRoot(candidate) {
    const lexical = path.resolve(String(candidate));
    if (!insideOrEqual(workspace, lexical)) {
      throw httpError(400, 'the document workspace root must stay inside the workspace');
    }
    const realWorkspace = realWorkspaceRoot || await fsp.realpath(workspace);
    const existingReal = await realpathOrNull(lexical);
    let realCandidate = existingReal;
    if (!realCandidate) {
      const ancestor = await nearestExistingAncestor(path.dirname(lexical));
      if (!ancestor || !insideOrEqual(realWorkspace, ancestor.real)) {
        throw httpError(400, 'the document workspace root resolves outside the workspace');
      }
      // Anchor a not-yet-created root to the nearest existing ancestor's REAL
      // path (keeping the relative tail). Using the lexical path here breaks
      // when the workspace itself is reached through a junction (for example
      // C:\Users\<user>\Documents -> E:\<user>\Documents): the lexical root is
      // not comparable to the real workspace and a missing docs directory would
      // wrongly fail plugin startup.
      realCandidate = path.join(ancestor.real, path.relative(ancestor.lexical, lexical));
    }
    if (!insideOrEqual(realWorkspace, realCandidate)) {
      throw httpError(400, 'the document workspace root resolves outside the workspace');
    }
    const forbiddenLexical = [
      path.join(state, 'jobs'),
      path.join(state, 'uploads'),
      path.join(state, 'library', 'files'),
    ];
    for (const blocked of forbiddenLexical) {
      // Missing forbidden dirs compare by their intended lexical path; resolving
      // to the nearest existing ancestor would wrongly match every sibling.
      const realBlocked = (await realpathOrNull(blocked)) || path.resolve(blocked);
      const overlap = insideOrEqual(lexical, blocked)
        || insideOrEqual(blocked, lexical)
        || insideOrEqual(realCandidate, realBlocked)
        || insideOrEqual(realBlocked, realCandidate);
      if (overlap) {
        throw httpError(400, 'the document workspace root cannot overlap plugin-managed job/upload directories');
      }
    }
    if (path.resolve(lexical) === path.resolve(workspace)) {
      throw httpError(400, 'the document workspace root cannot be the workspace root itself');
    }
    return { lexical, real: realCandidate };
  }

  async function docsRoot() {
    await initialize();
    return settings.docsRoot;
  }

  async function docsRootReal() {
    await initialize();
    return settings.docsRootReal;
  }

  /** Synchronous docs root for collaborators that need it during construction. */
  function docsRootNow() {
    return (settings && settings.docsRoot) || defaultDocsRoot;
  }

  async function settingsSnapshot() {
    await initialize();
    return {
      docsRoot: settings.docsRoot,
      docsRootRelative: relativePosix(settings.docsRoot),
      defaultDocsRoot,
      defaultDocsRootRelative: relativePosix(defaultDocsRoot),
    };
  }

  async function setDocsRoot(input) {
    const raw = typeof input === 'string' ? input.trim() : '';
    if (!raw) throw httpError(400, 'a document workspace root is required');
    return enqueue(async () => {
      await initialize();
      const previous = settings.docsRoot;
      const previousReal = settings.docsRootReal;
      const lexical = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(workspace, raw);
      const validated = await ensureRealDocsRoot(lexical);
      const history = Array.isArray(settings.docsRootHistory) ? settings.docsRootHistory.slice() : [];
      if (previous && previous !== validated.lexical && !history.includes(previous)) history.push(previous);
      settings = {
        ...settings,
        docsRoot: validated.lexical,
        docsRootReal: validated.real,
        docsRootHistory: history.slice(-20),
      };
      try {
        await persistSettings();
        await fsp.mkdir(validated.lexical, { recursive: true });
      } catch (error) {
        settings = { ...settings, docsRoot: previous, docsRootReal: previousReal };
        throw error;
      }
      return settingsSnapshot();
    });
  }

  /** Real docs roots accepted for an existing document (current / default / history). */
  async function realAllowedRoots() {
    await initialize();
    const roots = new Set();
    if (settings.docsRootReal) roots.add(path.resolve(settings.docsRootReal));
    const currentReal = await realpathOrNull(settings.docsRoot);
    if (currentReal) roots.add(path.resolve(currentReal));
    const defaultReal = (await realpathOrNull(defaultDocsRoot)) || (await nearestExistingAncestor(defaultDocsRoot))?.real;
    if (defaultReal) roots.add(path.resolve(defaultReal));
    for (const old of Array.isArray(settings.docsRootHistory) ? settings.docsRootHistory : []) {
      const real = (await realpathOrNull(old)) || (await nearestExistingAncestor(old))?.real;
      if (real) roots.add(path.resolve(real));
    }
    return [...roots];
  }

  function insideAnyRoot(realTarget, roots) {
    return roots.some((root) => insideOrEqual(root, realTarget));
  }

  /* ----------------------------------------------------------- documents */

  async function requireDocument(docId) {
    const id = String(docId ?? '').trim();
    if (!DOC_ID_RE.test(id)) throw httpError(400, 'invalid document id');
    if (typeof resolveDocument !== 'function') throw new Error('workspace: document resolver is unavailable');
    const resolved = await resolveDocument(id);
    if (!resolved || !resolved.document) throw httpError(404, 'document not found');
    const document = resolved.document;
    if (document.workspace) {
      const absolute = ensureInside(workspace, path.resolve(workspace, document.workspace));
      if (!absolute) throw httpError(400, 'the document workspace escapes the workspace root');
      return { document, dir: absolute };
    }
    const root = await docsRoot();
    const dir = ensureInside(root, path.join(root, id));
    if (!dir) throw httpError(400, 'invalid document workspace path');
    return { document, dir };
  }

  async function ensureDocumentDirectory(docId) {
    const { document, dir } = await requireDocument(docId);
    await fsp.mkdir(dir, { recursive: true });
    const realWorkspace = await fsp.realpath(workspace);
    let realDir;
    try {
      realDir = await fsp.realpath(dir);
    } catch {
      throw httpError(400, 'the document workspace cannot be resolved');
    }
    if (!insideOrEqual(realWorkspace, realDir)) {
      throw httpError(400, 'the document workspace resolves outside the workspace root');
    }
    // A recorded workspace may live under an older docsRoot; the document id must
    // still name the final component and the folder must stay inside the workspace.
    const roots = await realAllowedRoots();
    const allowed = insideAnyRoot(realDir, roots) || path.basename(realDir) === document.id;
    if (!allowed) throw httpError(400, 'the document workspace is outside the configured roots');
    for (const child of RESERVED_DIRS) {
      const childDir = path.join(realDir, child);
      await fsp.mkdir(childDir, { recursive: true });
      const childReal = await fsp.realpath(childDir);
      if (!insideOrEqual(realDir, childReal)) {
        throw httpError(400, 'a reserved document folder resolves outside the workspace');
      }
    }
    const metaFile = path.join(realDir, 'doc.json');
    let meta = null;
    try {
      meta = await readJson(metaFile);
    } catch {
      meta = null;
    }
    const now = nowIso();
    const nextMeta = {
      schemaVersion: WORKSPACE_SCHEMA,
      id: document.id,
      name: document.name,
      format: document.format || (path.extname(document.path).toLowerCase() === '.docx' ? 'docx' : 'pdf'),
      origin: document.origin,
      sourcePath: document.path,
      sha256: document.sha256 ?? null,
      bytes: document.bytes ?? 0,
      createdAt: (meta && meta.createdAt) || document.createdAt || now,
      updatedAt: now,
    };
    await fsp.writeFile(metaFile, JSON.stringify(nextMeta, null, 2), 'utf8');
    await materializeSource(document, realDir, nextMeta);
    return { document, dir, realDir, meta: nextMeta };
  }

  /** Copy the uploaded copy or record a link for a workspace-origin source. */
  async function materializeSource(document, realDir, meta) {
    const sourceDir = path.join(realDir, 'source');
    await fsp.mkdir(sourceDir, { recursive: true });
    const sourceReal = await fsp.realpath(sourceDir);
    if (!insideOrEqual(realDir, sourceReal)) {
      throw httpError(400, 'the source folder resolves outside the document workspace');
    }
    const ext = path.extname(document.path).toLowerCase() || '.pdf';
    if (document.origin === 'upload') {
      const lexicalSource = ensureInside(workspace, path.resolve(workspace, document.path));
      if (!lexicalSource) return;
      const realWorkspace = await fsp.realpath(workspace);
      const realSource = await realpathOrNull(lexicalSource);
      if (!realSource || !insideOrEqual(realWorkspace, realSource)) return;
      const target = path.join(sourceReal, `source${ext}`);
      try {
        const [sourceStat, targetStat] = await Promise.all([
          fsp.stat(realSource),
          fsp.stat(target).catch(() => null),
        ]);
        if (!targetStat || targetStat.size !== sourceStat.size) {
          await fsp.copyFile(realSource, target);
        }
      } catch (error) {
        logLine(`workspace: could not materialize the source for ${document.id}: ${error.message}`);
      }
      const linkFile = path.join(sourceReal, 'link.json');
      await fsp.rm(linkFile, { force: true }).catch(() => {});
      return;
    }
    const link = {
      schemaVersion: WORKSPACE_SCHEMA,
      origin: 'workspace',
      path: document.path,
      sha256: document.sha256 ?? null,
      bytes: document.bytes ?? 0,
      name: document.name,
      format: meta.format,
      createdAt: nowIso(),
    };
    await fsp.writeFile(path.join(sourceReal, 'link.json'), JSON.stringify(link, null, 2), 'utf8');
  }

  function resolveInside(dir, relative) {
    const target = path.resolve(dir, relative);
    const contained = ensureInside(dir, target);
    if (!contained) throw httpError(400, 'the file path escapes the document workspace');
    return contained;
  }

  function assertNotReserved(relative) {
    if (isReservedInternal(relative)) throw httpError(400, 'this path is reserved for plugin-managed bookkeeping');
  }

  /**
   * PT-11 file gateway guard. The raw file API must never mutate a bookkeeping
   * tree unless the caller consumed a user approval first (`approvedReserved`
   * is set by the index file routes only after `gateway.consume` succeeded).
   * Runs before any filesystem work, so a refused call has zero side effects.
   * Error shape for the route layer: status 409, code 'approval-required',
   * details { path, op, recursive }.
   */
  function assertBookkeepingApproved(relative, op, { approvedReserved = false, recursive = false } = {}) {
    if (approvedReserved === true) return;
    if (!isBookkeepingPath(relative)) return;
    const error = httpError(409, 'bookkeeping path requires approval');
    error.code = 'approval-required';
    error.details = { path: relative, op, recursive: Boolean(recursive) };
    throw error;
  }

  /** Resolve an existing path under the real document folder and enforce containment. */
  async function existingReal(realDir, lexicalTarget, label = 'file or folder not found') {
    const real = await realpathOrNull(lexicalTarget);
    if (!real) throw httpError(404, label);
    if (!insideOrEqual(realDir, real)) {
      throw httpError(400, 'the path resolves outside the document workspace');
    }
    return real;
  }

  async function listFiles(docId, relativeInput) {
    const { realDir, dir } = await ensureDocumentDirectory(docId);
    const relative = normalizeRelative(relativeInput, { allowEmpty: true });
    if (relative) assertNotReserved(relative);
    const target = resolveInside(dir, relative);
    const realTarget = await existingReal(realDir, target);
    const stat = await fsp.lstat(realTarget);
    if (stat.isSymbolicLink()) throw httpError(400, 'symbolic links are not exposed');
    if (!stat.isDirectory()) throw httpError(400, 'the requested path is not a folder');
    const entries = await fsp.readdir(realTarget, { withFileTypes: true });
    const out = [];
    for (const entry of entries.slice(0, MAX_LIST_ENTRIES)) {
      if (entry.name.startsWith('.')) continue;
      const entryName = entry.name.toLowerCase();
      // Internal bookkeeping stays out of the user-facing file browser. The
      // comparisons are case-insensitive for the same reason as the write
      // guard: a case-insensitive filesystem resolves both spellings to the
      // same entry.
      if (!relative && entryName === 'doc.json') continue;
      if (relative === 'source' && entryName === 'link.json') continue;
      if (relative === 'output' && entryName === 'preview') continue;
      if (relative === 'output' && /^job-.*\.json$/.test(entryName)) continue;
      const absolute = path.join(realTarget, entry.name);
      const info = await fsp.lstat(absolute).catch(() => null);
      if (!info || info.isSymbolicLink()) continue;
      const entryReal = await realpathOrNull(absolute);
      if (!entryReal || !insideOrEqual(realDir, entryReal)) continue;
      const entryRelative = relative ? `${relative}/${entry.name}` : entry.name;
      const ext = path.extname(entry.name).toLowerCase();
      out.push({
        name: entry.name,
        path: entryRelative,
        type: info.isDirectory() ? 'dir' : 'file',
        bytes: info.isDirectory() ? null : info.size,
        mtime: info.mtime.toISOString(),
        viewable: info.isDirectory() ? false : viewableFor(ext),
        office: info.isDirectory() ? false : OFFICE_EXT.has(ext),
        format: info.isDirectory() ? null : (ext.replace(/^\./, '') || 'file'),
        // PT-11: listing stays open, but the UI badges these entries because
        // mutating them requires an approval.
        bookkeeping: isBookkeepingPath(entryRelative),
      });
    }
    out.sort((a, b) => {
      if (a.type !== b.type) return a.type === 'dir' ? -1 : 1;
      return a.name.localeCompare(b.name, 'zh-CN');
    });
    return {
      docId,
      path: relative,
      parent: relative && relative.includes('/') ? relative.slice(0, relative.lastIndexOf('/')) : '',
      entries: out,
    };
  }

  async function statFile(docId, relativeInput) {
    const { dir, realDir } = await ensureDocumentDirectory(docId);
    const relative = normalizeRelative(relativeInput);
    assertNotReserved(relative);
    const target = resolveInside(dir, relative);
    const realTarget = await existingReal(realDir, target);
    const stat = await fsp.lstat(realTarget);
    if (stat.isSymbolicLink()) throw httpError(400, 'symbolic links are not exposed');
    if (!stat.isFile()) throw httpError(400, 'the requested path is not a file');
    const ext = path.extname(relative).toLowerCase();
    return {
      docId,
      path: relative,
      absolute: realTarget,
      size: stat.size,
      mtime: stat.mtime.toISOString(),
      contentType: contentTypeFor(ext),
      ext,
      office: OFFICE_EXT.has(ext),
      viewable: viewableFor(ext),
    };
  }

  /** Create directories for a not-yet-existing target without traversing links. */
  async function realParentForCreate(realDir, realTarget) {
    const ancestor = await nearestExistingAncestor(path.dirname(realTarget));
    if (!ancestor || !insideOrEqual(realDir, ancestor.real)) {
      throw httpError(400, 'the path resolves outside the document workspace');
    }
    const next = path.join(ancestor.real, path.relative(ancestor.lexical, realTarget));
    if (!insideOrEqual(realDir, next)) throw httpError(400, 'the path resolves outside the document workspace');
    return next;
  }

  async function writeFile(docId, relativeInput, bytes, { approvedReserved = false } = {}) {
    const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes ?? []);
    if (!buffer.length) throw httpError(400, 'empty upload');
    if (buffer.length > uploadLimit) throw httpError(413, 'the uploaded file exceeds the size limit');
    // Validate the path and the approval guard before any filesystem work: a
    // refused bookkeeping write must not create the document layout, rewrite
    // doc.json or leave a partial file behind.
    const relative = normalizeRelative(relativeInput);
    assertNotReserved(relative);
    assertBookkeepingApproved(relative, 'write', { approvedReserved });
    return enqueue(async () => {
      const { dir, realDir } = await ensureDocumentDirectory(docId);
      const target = resolveInside(dir, relative);
      const safeTarget = await realParentForCreate(realDir, target);
      const realParent = path.dirname(safeTarget);
      await fsp.mkdir(realParent, { recursive: true });
      const parentReal = await fsp.realpath(realParent);
      if (!insideOrEqual(realDir, parentReal)) {
        throw httpError(400, 'the file path resolves outside the document workspace');
      }
      await fsp.writeFile(path.join(parentReal, path.basename(safeTarget)), buffer);
      return { docId, path: relative, bytes: buffer.length, sha256: sha256Buffer(buffer) };
    });
  }

  async function makeDirectory(docId, relativeInput, { approvedReserved = false } = {}) {
    const relative = normalizeRelative(relativeInput);
    assertNotReserved(relative);
    assertBookkeepingApproved(relative, 'mkdir', { approvedReserved });
    return enqueue(async () => {
      const { dir, realDir } = await ensureDocumentDirectory(docId);
      const target = resolveInside(dir, relative);
      const safeTarget = await realParentForCreate(realDir, target);
      await fsp.mkdir(safeTarget, { recursive: true });
      const createdReal = await fsp.realpath(safeTarget);
      if (!insideOrEqual(realDir, createdReal)) {
        throw httpError(400, 'the folder resolves outside the document workspace');
      }
      return { docId, path: relative, type: 'dir' };
    });
  }

  async function deleteEntry(docId, relativeInput, { recursive = false, approvedReserved = false } = {}) {
    const relative = normalizeRelative(relativeInput);
    assertNotReserved(relative);
    assertBookkeepingApproved(relative, 'delete', { approvedReserved, recursive });
    return enqueue(async () => {
      const { dir, realDir } = await ensureDocumentDirectory(docId);
      const target = resolveInside(dir, relative);
      const realTarget = await existingReal(realDir, target);
      const stat = await fsp.lstat(realTarget);
      if (stat.isSymbolicLink()) throw httpError(400, 'symbolic links cannot be deleted through this API');
      if (stat.isDirectory()) {
        if (!insideOrEqual(realDir, realTarget)) throw httpError(400, 'the folder resolves outside the document workspace');
        const entries = await fsp.readdir(realTarget);
        if (entries.length > 0 && !recursive) {
          throw httpError(409, 'folder is not empty; pass recursive=1 to delete it');
        }
        await removeTreeNoFollow(realTarget);
        return { docId, path: relative, type: 'dir' };
      }
      if (!insideOrEqual(realDir, realTarget)) throw httpError(400, 'the file resolves outside the document workspace');
      await fsp.unlink(realTarget);
      return { docId, path: relative, type: 'file' };
    });
  }

  async function deleteDocumentWorkspace(docId) {
    return enqueue(async () => {
      const { document, realDir } = await ensureDocumentDirectory(docId);
      const realWorkspace = await fsp.realpath(workspace);
      if (!insideOrEqual(realWorkspace, realDir)) throw httpError(400, 'refusing to delete outside the workspace');
      // Defense in depth: never delete a docs root itself even if library.json was
      // tampered with to point a document at it.
      if (path.basename(realDir) !== document.id) {
        throw httpError(400, 'refusing to delete a folder that is not the document workspace');
      }
      const roots = await realAllowedRoots();
      if (roots.some((root) => path.resolve(root) === path.resolve(realDir))) {
        throw httpError(400, 'refusing to delete a configured document workspace root');
      }
      await removeTreeNoFollow(realDir);
      return { docId: document.id, deletedWorkspace: true };
    });
  }

  /* ------------------------------------------------------------- outputs */

  /**
   * Copy the complete deliverables of a finished job into `<doc>/output/`.
   * Idempotent: files with identical content are skipped. Failures are logged and
   * never change the job status.
   */
  async function aggregateJobOutputs(docId, jobDir, jobId) {
    try {
      const { realDir } = await ensureDocumentDirectory(docId);
      const outputDir = path.join(realDir, 'output');
      await fsp.mkdir(outputDir, { recursive: true });
      const outputReal = await fsp.realpath(outputDir);
      if (!insideOrEqual(realDir, outputReal)) throw new Error('the output folder resolves outside the workspace');
      const copied = [];
      for (const name of ['translated.pdf', 'translated.html', 'translated.md']) {
        const source = path.join(jobDir, name);
        let bytes;
        try {
          bytes = await fsp.readFile(source);
        } catch {
          continue;
        }
        const target = path.join(outputReal, name);
        const digest = sha256Buffer(bytes);
        let existing = null;
        try {
          existing = await fsp.readFile(target);
        } catch {
          existing = null;
        }
        if (existing && sha256Buffer(existing) === digest) {
          copied.push({ name, skipped: true });
          continue;
        }
        await fsp.writeFile(target, bytes);
        copied.push({ name, bytes: bytes.length, sha256: digest });
      }
      const meta = {
        jobId: jobId || path.basename(path.dirname(jobDir)),
        generatedAt: nowIso(),
        files: copied,
      };
      await fsp.writeFile(path.join(outputReal, `job-${meta.jobId}.json`), JSON.stringify(meta, null, 2), 'utf8');
      return meta;
    } catch (error) {
      logLine(`workspace: could not aggregate job outputs for ${docId}: ${error.message}`);
      return null;
    }
  }

  async function outputFiles(docId) {
    const { realDir } = await ensureDocumentDirectory(docId);
    const outputDir = path.join(realDir, 'output');
    const outputReal = await realpathOrNull(outputDir);
    if (!outputReal || !insideOrEqual(realDir, outputReal)) return [];
    const entries = await fsp.readdir(outputReal, { withFileTypes: true }).catch(() => []);
    const files = [];
    for (const entry of entries) {
      if (!entry.isFile() || entry.name.startsWith('.')) continue;
      if (/^job-.*\.json$/.test(entry.name.toLowerCase())) continue;
      const absolute = path.join(outputReal, entry.name);
      const real = await realpathOrNull(absolute);
      if (!real || !insideOrEqual(realDir, real)) continue;
      const info = await fsp.stat(real).catch(() => null);
      if (!info) continue;
      const ext = path.extname(entry.name).toLowerCase();
      files.push({
        name: entry.name,
        path: `output/${entry.name}`,
        bytes: info.size,
        mtime: info.mtime.toISOString(),
        format: ext.replace(/^\./, '') || 'file',
        viewable: viewableFor(ext),
      });
    }
    files.sort((a, b) => a.name.localeCompare(b.name));
    return files;
  }

  async function previewCachePath(docId, key) {
    const { realDir } = await ensureDocumentDirectory(docId);
    const cacheDir = path.join(realDir, 'output', 'preview');
    await fsp.mkdir(cacheDir, { recursive: true });
    const cacheReal = await fsp.realpath(cacheDir);
    if (!insideOrEqual(realDir, cacheReal)) throw httpError(400, 'the preview cache resolves outside the workspace');
    const safeKey = String(key).replace(/[^a-z0-9]/gi, '').slice(0, 40) || 'preview';
    return path.join(cacheReal, `${safeKey}.pdf`);
  }

  async function docWorkspaceRelative(docId) {
    const root = await docsRoot();
    return relativePosix(path.join(root, String(docId)));
  }

  logLine(`workspace: docsRoot default ${relativePosix(defaultDocsRoot)}`);
  return {
    initialize,
    // PT-11: raw file routes pre-check whether a mutation needs a gateway
    // approval; reads of the same paths stay open.
    isBookkeepingPath,
    docsRoot,
    docsRootNow,
    docWorkspaceRelative,
    settingsSnapshot,
    setDocsRoot,
    ensureDocumentDirectory,
    listFiles,
    statFile,
    writeFile,
    makeDirectory,
    deleteEntry,
    deleteDocumentWorkspace,
    aggregateJobOutputs,
    outputFiles,
    previewCachePath,
    settingsFile,
    maxUploadBytes: uploadLimit,
  };
}
