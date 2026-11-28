/**
 * PT-15 §4.6 — pure helpers for note output references and file cards.
 *
 * The notes chat renders assistant text that may contain
 *   - http(s) links (bare or markdown `[text](url)`),
 *   - evidence citations `[ev:<evidenceId>]` (legacy `[ev_xxx]` accepted),
 *   - article-block references `[[block:<blockId>]]`,
 *   - note output files `[[file:<path>]]`,
 *   - note references `[[note:<noteId>]]`,
 * and `present` tool cards whose paths may be absolute, note-relative or
 * document-workspace relative. Everything needed to turn those strings into
 * safe DOM (links / chips) or into the read-only `/files/content?path=` URL is
 * a pure function, so `tools/test_notes_ui.mjs` can exercise it without a DOM.
 *
 * This module never touches DOM, storage or network. It is intentionally
 * UMD-ish: `window.PTNotesRefs` in the browser, `module.exports` under Node's
 * vm harness in the test.
 */
(function (root) {
  'use strict';

  var VERSION = '1.0.0-pt15';
  var DEFAULT_API_BASE = '/paper-translator/api';
  /* Host MAX_ATTACHMENTS: the composer mirrors the same cap so the UI never
   * offers an upload the host would silently drop. */
  var MAX_ATTACHMENTS = 20;

  /* ------------------------------------------------------------- path utils */

  function basename(filePath) {
    var text = String(filePath == null ? '' : filePath).replace(/[\\/]+$/, '');
    var index = Math.max(text.lastIndexOf('/'), text.lastIndexOf('\\'));
    return index >= 0 ? text.slice(index + 1) : text;
  }

  function extensionOf(filePath) {
    var base = basename(filePath);
    var index = base.lastIndexOf('.');
    if (index <= 0 || index === base.length - 1) return '';
    return base.slice(index + 1).toLowerCase();
  }

  /** POSIX-ified, dot-segment-cleaned display path ('' for empty input). */
  function normalizePath(value) {
    var text = String(value == null ? '' : value).trim();
    if (!text) return '';
    text = text.replace(/\\/g, '/').replace(/\/{2,}/g, '/');
    if (text.length > 1) text = text.replace(/\/+$/, '');
    while (text.indexOf('./') === 0) text = text.slice(2);
    return text;
  }

  function isAbsolutePath(value) {
    var text = String(value == null ? '' : value);
    return text.charAt(0) === '/' || /^[A-Za-z]:\//.test(text);
  }

  /** Drop trailing punctuation a sentence glued to a bare URL. */
  function trimUrl(value) {
    var url = String(value == null ? '' : value);
    while (url.length && /[.,;:!?'"]$/.test(url)) url = url.slice(0, -1);
    while (url.length && /[。，；：！？、]$/.test(url)) url = url.slice(0, -1);
    while (url.length && url.charAt(url.length - 1) === ')') {
      var open = (url.match(/\(/g) || []).length;
      var close = (url.match(/\)/g) || []).length;
      if (close <= open) break;
      url = url.slice(0, -1);
    }
    return url;
  }

  function hasParentTraversal(value) {
    return /(^|\/)\.\.(\/|$)/.test(String(value == null ? '' : value));
  }

  /* -------------------------------------------------------------- references */

  /*
   * Token precedence is deliberate: the bracket references are matched before
   * markdown links / bare URLs, and the legacy `[ev_xxx]` citation stays
   * supported (older jobs persisted it).
   */
  var TOKEN_RE = new RegExp(
    '\\[\\[(block|file|note):([^\\[\\]\\n]{1,400})\\]\\]'
    + '|\\[ev:([A-Za-z0-9_.:-]{1,160})\\]'
    + '|\\[(ev_[A-Za-z0-9_-]{3,80})\\]'
    + '|\\[([^\\[\\]\\n]{1,300})\\]\\((https?:\\/\\/[^\\s)]+)\\)'
    + '|(https?:\\/\\/[^\\s<>"\'`\\u3000-\\u9fff\\uff00-\\uffef]+)',
    'g',
  );

  /**
   * Split assistant text into render tokens.
   *
   * Token shapes:
   *   { type:'text', text }
   *   { type:'link', url, label|null, raw }
   *   { type:'ref', ref:'block'|'file'|'note'|'evidence', value, raw }
   *
   * Concatenating token.raw / token.text / URL reproduces the input, so the
   * renderer can never drop or reorder user-visible characters.
   */
  function parseReferences(value) {
    var source = String(value == null ? '' : value);
    var tokens = [];
    if (!source) return tokens;
    var cursor = 0;
    TOKEN_RE.lastIndex = 0;
    var match = TOKEN_RE.exec(source);
    while (match) {
      if (match.index > cursor) tokens.push({ type: 'text', text: source.slice(cursor, match.index) });
      if (match[1]) {
        var refValue = String(match[2] || '').trim();
        if (refValue) tokens.push({ type: 'ref', ref: match[1], value: refValue, raw: match[0] });
        else tokens.push({ type: 'text', text: match[0] });
      } else if (match[3] !== undefined) {
        tokens.push({ type: 'ref', ref: 'evidence', value: String(match[3]).trim(), raw: match[0] });
      } else if (match[4] !== undefined) {
        tokens.push({ type: 'ref', ref: 'evidence', value: String(match[4]).trim(), raw: match[0] });
      } else if (match[5] !== undefined) {
        tokens.push({ type: 'link', url: String(match[6]), label: String(match[5]), raw: match[0] });
      } else if (match[7] !== undefined) {
        var rawUrl = String(match[7]);
        var trimmed = trimUrl(rawUrl);
        if (!trimmed) {
          tokens.push({ type: 'text', text: match[0] });
        } else {
          tokens.push({ type: 'link', url: trimmed, label: null, raw: trimmed });
          if (trimmed.length < rawUrl.length) tokens.push({ type: 'text', text: rawUrl.slice(trimmed.length) });
        }
      }
      cursor = match.index + match[0].length;
      match = TOKEN_RE.exec(source);
    }
    if (cursor < source.length) tokens.push({ type: 'text', text: source.slice(cursor) });
    return tokens;
  }

  /* --------------------------------------------------------------- file types */

  var MIME_TYPES = {
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    gif: 'image/gif',
    webp: 'image/webp',
    bmp: 'image/bmp',
    svg: 'image/svg+xml',
    avif: 'image/avif',
    ico: 'image/x-icon',
    pdf: 'application/pdf',
    txt: 'text/plain',
    md: 'text/markdown',
    markdown: 'text/markdown',
    json: 'application/json',
    jsonl: 'application/x-ndjson',
    csv: 'text/csv',
    tsv: 'text/tab-separated-values',
    html: 'text/html',
    htm: 'text/html',
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    doc: 'application/msword',
    xls: 'application/vnd.ms-excel',
    ppt: 'application/vnd.ms-powerpoint',
    zip: 'application/zip',
    '7z': 'application/x-7z-compressed',
    rar: 'application/vnd.rar',
    tar: 'application/x-tar',
    gz: 'application/gzip',
    epub: 'application/epub+zip',
    mp3: 'audio/mpeg',
    wav: 'audio/wav',
    mp4: 'video/mp4',
    webm: 'video/webm',
  };

  var IMAGE_EXTENSIONS = {
    png: 1, jpg: 1, jpeg: 1, gif: 1, webp: 1, bmp: 1, svg: 1, avif: 1, ico: 1,
  };

  var TEXT_EXTENSIONS = {
    txt: 1, md: 1, markdown: 1, json: 1, jsonl: 1, csv: 1, tsv: 1, log: 1,
    py: 1, js: 1, mjs: 1, cjs: 1, ts: 1, tsx: 1, jsx: 1, vue: 1, svelte: 1,
    yml: 1, yaml: 1, toml: 1, ini: 1, cfg: 1, conf: 1, tex: 1, bib: 1, sty: 1,
    cls: 1, r: 1, m: 1, sql: 1, sh: 1, bash: 1, zsh: 1, ps1: 1, bat: 1,
    xml: 1, css: 1, scss: 1, less: 1, java: 1, kt: 1, c: 1, h: 1, cc: 1,
    cpp: 1, hpp: 1, go: 1, rs: 1, rb: 1, php: 1, lua: 1, pl: 1, ipynb: 1,
    srt: 1, vtt: 1, diff: 1, patch: 1, gitignore: 1, env: 1,
  };

  /**
   * Decide how a note output/assistant file should be previewed.
   * kind: image | pdf | html | text | download
   */
  function classifyFileType(filePath) {
    var ext = extensionOf(filePath);
    var mime = MIME_TYPES[ext] || '';
    if (IMAGE_EXTENSIONS[ext]) return { kind: 'image', ext: ext, mime: mime, previewable: true };
    if (ext === 'pdf') return { kind: 'pdf', ext: ext, mime: mime, previewable: true };
    if (ext === 'html' || ext === 'htm') return { kind: 'html', ext: ext, mime: mime, previewable: true };
    if (TEXT_EXTENSIONS[ext]) return { kind: 'text', ext: ext, mime: mime || 'text/plain', previewable: true };
    return { kind: 'download', ext: ext, mime: mime, previewable: false };
  }

  function formatBytes(value) {
    var bytes = Number(value);
    if (!Number.isFinite(bytes) || bytes < 0) return '';
    if (bytes < 1024) return Math.round(bytes) + ' B';
    var kb = bytes / 1024;
    if (kb < 1024) return (kb >= 100 ? String(Math.round(kb)) : String(Math.round(kb * 10) / 10)) + ' KB';
    var mb = kb / 1024;
    return (mb >= 100 ? String(Math.round(mb)) : String(Math.round(mb * 10) / 10)) + ' MB';
  }

  /* --------------------------------------------------------- document paths */

  function ensureRelative(value) {
    var text = normalizePath(value).replace(/^\/+/, '');
    if (!text || hasParentTraversal(text)) return null;
    return text || null;
  }

  /**
   * Suffixes the document-workspace-relative part of an absolute path. The
   * client cannot know the absolute doc workspace, so the stable markers the
   * Host itself produces are probed in priority order:
   *   `<workspace>/...`  → explicit caller-provided workspace prefix
   *   `.../notes/<rootId>/...` → note session cwd (all note outputs)
   *   `.../docs/<docId>/...`   → default document workspace layout
   *   `.../<docId>/...`        → custom docsRoot layout
   *   `.../output/...`         → document deliverables
   */
  function relativizeAbsolutePath(value, options) {
    var opts = options || {};
    var normalized = normalizePath(value).replace(/^[A-Za-z]:\//, '/').replace(/^\/+/, '');
    if (!normalized) return null;
    var workspace = normalizePath(opts.workspace).replace(/^[A-Za-z]:\//, '/').replace(/^\/+/, '');
    if (workspace && (normalized === workspace || normalized.indexOf(workspace + '/') === 0)) {
      return ensureRelative(normalized.slice(workspace.length));
    }
    var notesMarker = '/notes/';
    var notesIndex = normalized.indexOf(notesMarker);
    if (notesIndex >= 0) return ensureRelative(normalized.slice(notesIndex + 1));
    if (normalized.indexOf('notes/') === 0) return ensureRelative(normalized);
    var docId = String(opts.docId || '').trim();
    if (docId) {
      var markers = ['/docs/' + docId + '/', '/' + docId + '/'];
      for (var index = 0; index < markers.length; index += 1) {
        var at = normalized.indexOf(markers[index]);
        if (at >= 0) return ensureRelative(normalized.slice(at + markers[index].length));
      }
    }
    var outputMarker = '/output/';
    var outputIndex = normalized.indexOf(outputMarker);
    if (outputIndex >= 0) return ensureRelative(normalized.slice(outputIndex + 1));
    return null;
  }

  /**
   * A relative path is interpreted from the note root's session cwd: the note
   * agent writes `output/report.md`, so the doc-workspace path is
   * `notes/<rootId>/output/report.md`. Paths already carrying the `notes/`
   * prefix are used verbatim.
   */
  function relativizeRelativePath(value, rootId) {
    var text = normalizePath(value).replace(/^\/+/, '');
    if (!text || hasParentTraversal(text)) return null;
    if (text.indexOf('notes/') === 0) return ensureRelative(text);
    var root = String(rootId || '').trim();
    if (root && !hasParentTraversal(root)) return ensureRelative('notes/' + root + '/' + text);
    return ensureRelative(text);
  }

  /**
   * Resolve an assistant/present file path into a doc-workspace relative path
   * plus the read-only `/files/content?path=` URL.
   *
   * options: { docId, rootId, workspace, apiBase }
   * returns: null | { raw, absolute, relative, url, mode:'preview'|'copy' }
   */
  function resolveDocFilePath(inputPath, options) {
    var opts = options || {};
    var raw = normalizePath(inputPath);
    if (!raw) return null;
    var apiBase = String(opts.apiBase || DEFAULT_API_BASE).replace(/\/+$/, '');
    var docId = String(opts.docId || '').trim();
    var absolute = isAbsolutePath(raw);
    var relative = absolute
      ? relativizeAbsolutePath(raw, opts)
      : relativizeRelativePath(raw, opts.rootId);
    if (!relative) return { raw: raw, absolute: absolute, relative: null, url: '', mode: 'copy' };
    var url = docId
      ? apiBase + '/library/documents/' + encodeURIComponent(docId)
        + '/files/content?path=' + encodeURIComponent(relative)
      : '';
    return {
      raw: raw,
      absolute: absolute,
      relative: relative,
      url: url,
      mode: url ? 'preview' : 'copy',
    };
  }

  /* ------------------------------------------------------------- attachments */

  /**
   * Host-side safe name rules mirrored for the client (`<rootDir>/attachments/
   * <safe-name>`, ≤120 chars, no separators/control characters, no leading
   * dots). Windows-invalid characters are replaced so the host never fails to
   * create the file; the result is ≤120 code points, so the host-side
   * re-sanitization is a no-op and the chip name always round-trips.
   */
  function sanitizeAttachmentName(value) {
    var raw = String(value == null ? '' : value).replace(/\\/g, '/');
    var name = raw.slice(raw.lastIndexOf('/') + 1);
    name = name.replace(/[\u0000-\u001f\u007f]/g, '');
    name = name.replace(/[\\/:*?"<>|]/g, '_');
    name = name.replace(/^[.\s]+/, '').trim();
    if (!name || name === '.' || name === '..') return '';
    if (Array.from(name).length > 120) {
      var chars = Array.from(name);
      var ext = extensionOf(name);
      var tail = ext ? '.' + ext : '';
      var keep = Math.max(1, 120 - tail.length);
      name = chars.slice(0, keep).join('') + tail;
      if (Array.from(name).length > 120) name = Array.from(name).slice(0, 120).join('');
    }
    return name;
  }

  /** Normalize a host attachment list (GET note detail / GET attachments). */
  function normalizeAttachments(value) {
    var list = Array.isArray(value) ? value : [];
    var out = [];
    var seen = Object.create(null);
    for (var index = 0; index < list.length; index += 1) {
      var entry = list[index];
      if (!entry || typeof entry !== 'object') continue;
      var name = sanitizeAttachmentName(entry.name);
      if (!name || seen[name]) continue;
      seen[name] = true;
      out.push({
        name: name,
        bytes: Number(entry.bytes) > 0 ? Number(entry.bytes) : 0,
        type: String(entry.type || ''),
        url: String(entry.url || ''),
        path: String(entry.path || ''),
      });
      if (out.length >= MAX_ATTACHMENTS) break;
    }
    return out;
  }

  var api = {
    version: VERSION,
    MAX_ATTACHMENTS: MAX_ATTACHMENTS,
    DEFAULT_API_BASE: DEFAULT_API_BASE,
    basename: basename,
    extensionOf: extensionOf,
    normalizePath: normalizePath,
    isAbsolutePath: isAbsolutePath,
    trimUrl: trimUrl,
    parseReferences: parseReferences,
    classifyFileType: classifyFileType,
    formatBytes: formatBytes,
    resolveDocFilePath: resolveDocFilePath,
    sanitizeAttachmentName: sanitizeAttachmentName,
    normalizeAttachments: normalizeAttachments,
  };

  if (root && typeof root === 'object') root.PTNotesRefs = api;
  if (typeof module !== 'undefined' && module && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : null));
