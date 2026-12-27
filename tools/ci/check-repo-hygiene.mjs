#!/usr/bin/env node
/**
 * PT-15 repository hygiene gate.
 *
 * Scans the files Git actually tracks (never the untracked private state) and
 * fails on data that must not live in a public repository:
 *   - absolute user/machine paths baked into fixtures or docs;
 *   - real job / document identifiers from the author's local library;
 *   - traces of the real paper that used to sit in the demo assets and fixtures;
 *   - credentials;
 *   - generated or private directories tracked by mistake (`.pyc`, `__pycache__`,
 *     `.dsh-paper-translator/`, review output, archives);
 *   - tracked files above 400 KiB that are not on the explicit vendor/bundle
 *     whitelist below (keeps accidental fixture dumps and binaries out).
 *
 * Generic product strings are intentionally allowed: `.dsh-paper-translator` is
 * the plugin's own state directory name, and `C:\\Python*` / `Program Files`
 * candidates in lib/env.js are cross-machine probe defaults, not this machine's
 * paths.  Only machine-specific paths (a concrete user-profile directory) fail.
 *
 * Usage:
 *   node tools/ci/check-repo-hygiene.mjs
 *
 * Exit code 0 = PASS, 1 = at least one violation (each one is printed).
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');
const MAX_FILE_BYTES = 400 * 1024;

/* ------------------------------------------------------------------ paths */
/* Tracked-path rules: these files/directories must never be committed. */
const PATH_RULES = [
  { id: 'private-state', pattern: /(^|\/)\.dsh-paper-translator(\/|$)/, message: 'private plugin state directory' },
  { id: 'review-output', pattern: /(^|\/)\.review(\/|$)/, message: 'local review output' },
  { id: 'test-workspace', pattern: /(^|\/)tools-test-workspace(\/|$)/, message: 'local test workspace' },
  { id: 'batch-tmp', pattern: /^tmp(\/|$)/, message: 'unshipped batch working directory' },
  { id: 'papers-dir', pattern: /(^|\/)papers(\/|$)/, message: 'user paper storage' },
  { id: 'node-modules', pattern: /(^|\/)node_modules(\/|$)/, message: 'installed dependencies' },
  { id: 'python-cache', pattern: /(^|\/)__pycache__(\/|$)/, message: 'Python bytecode cache' },
  { id: 'python-bytecode', pattern: /\.py[cod]$/i, message: 'Python bytecode file' },
  { id: 'archive', pattern: /\.(?:tgz|tar|zip|7z)$/i, message: 'packed archive' },
  { id: 'log-file', pattern: /\.log$/i, message: 'log file' },
  { id: 'git-internals', pattern: /^\.git\//, message: 'Git internals' },
  // Captured browser/host state (release audit 2026-12-28).
  { id: 'tmp-file', pattern: /(^|\/)\.tmp-/, message: 'local scratch file' },
  { id: 'env-file', pattern: /(^|\/)\.env(?:\.|$)/, message: 'environment file' },
  { id: 'har-capture', pattern: /\.har$/i, message: 'HTTP archive capture' },
  { id: 'cookie-file', pattern: /cookie/i, message: 'cookie store or capture' },
  { id: 'browser-state', pattern: /(^|\/)(?:Local State|[^/]*\.ldb)$/i, message: 'browser profile state' },
  { id: 'browser-profile', pattern: /(^|\/)\.(?:chrome|edge)[^/]*\//i, message: 'browser profile directory' },
  { id: 'ipc-file', pattern: /(^|\/)ipc\.json$/i, message: 'local IPC credential file' },
  { id: 'credentials-file', pattern: /(^|\/)credentials[^/]*\.json$/i, message: 'credentials file' },
];

/* ----------------------------------------------------------------- content */
/* Content rules run on tracked text files.  Keep them specific: generic words
 * such as "Transformers" or `.dsh-paper-translator` are product vocabulary. */
const CONTENT_RULES = [
  {
    id: 'machine-user-path',
    pattern: /C:\\+Users\\+(?!<)[^\s"'`<>]{1,}/i,
    message: 'absolute Windows user-profile path',
  },
  {
    id: 'machine-drive-path',
    pattern: /[A-Za-z]:\\+[^\s"'`<>]*\bSiyu\b/i,
    message: 'absolute Windows path inside a personal profile',
  },
  {
    id: 'machine-user-path-posix',
    pattern: /\/Users\/(?!<)[A-Za-z0-9._-]+/,
    message: 'absolute POSIX user-profile path',
  },
  {
    id: 'real-job-id',
    pattern: /paper-2026(?:11|12)\d{6}-[0-9a-f]{6}/i,
    message: 'real 2026-11/12 batch job id',
  },
  {
    id: 'real-job-suffix',
    pattern: /\b(?:070523|100657|1134\d\d|161053|20261102|20261112)-[0-9a-z]{6}\b/i,
    message: 'real job id suffix',
  },
  {
    id: 'real-doc-id',
    pattern: /doc-c96bc0b23cca/i,
    message: 'real user document id',
  },
  {
    id: 'paper-trace',
    pattern: /coeffect|\brevertible\b|effect and coeffect|attention is all you need/i,
    message: 'trace of the real paper that must stay out of the repository',
  },
  {
    id: 'paper-trace-isolate',
    pattern: /@@isolate/,
    message: 'inline code sample from the real paper',
  },
  {
    id: 'secret-npm-token',
    pattern: /npm_[A-Za-z0-9]{36}/,
    message: 'npm access token',
  },
  {
    id: 'secret-github-token',
    pattern: /gh[pousr]_[A-Za-z0-9]{36,}/,
    message: 'GitHub token',
  },
  {
    id: 'secret-private-key',
    pattern: /-----BEGIN (?:RSA |OPENSSH |EC |DSA )?PRIVATE KEY-----/,
    message: 'private key block',
  },
  // Runtime credentials captured from a live Host/browser session: the plugin's
  // per-instance API/file tokens and workbench launch nonces / session cookies
  // (32 base64url chars), DSH cookie credentials, and model-provider keys. Code
  // may name these credentials, never hold values.
  {
    id: 'secret-plugin-token-url',
    pattern: /[?&](?:token|launch)=[A-Za-z0-9_-]{32}(?![A-Za-z0-9_-])/,
    message: 'captured plugin token or launch nonce in a URL',
  },
  {
    id: 'secret-plugin-token-literal',
    pattern: /(?:__DSH_PAPER_TRANSLATOR_(?:FILE_)?TOKEN__|x-paper-translator-token|pt_(?:auth|wb)_\d+)['"]?\s*[:=]\s*['"]?[A-Za-z0-9_-]{32}(?![A-Za-z0-9_-])/,
    message: 'captured plugin token or workbench session value',
  },
  {
    id: 'secret-dsh-cookie',
    pattern: /dsh-auth-[A-Za-z0-9_-]+=[A-Za-z0-9._~%-]{16,}/,
    message: 'captured DSH authentication cookie',
  },
  {
    id: 'secret-provider-key',
    // Covers plain `sk-<32+>` and segmented keys (`sk-proj-…`, `sk-ant-api03-…`).
    pattern: /\bsk-(?:[A-Za-z0-9]+-){0,3}[A-Za-z0-9_-]{32,}/,
    message: 'model provider API key',
  },
];

/* Large tracked files: only known vendor bundles / self-contained pages may
 * exceed MAX_FILE_BYTES, and every entry documents why.  Everything else that
 * big is almost always an accidental fixture dump. */
const SIZE_WHITELIST = [
  { pattern: /^assets\/katex\//, reason: 'vendored KaTeX distribution (JS + woff2 fonts)' },
  { pattern: /^assets\/workbench\.js$/, reason: 'bundled browser workbench entry script' },
  { pattern: /^assets\/reader\.html$/, reason: 'self-contained bilingual reader page (inline CSS/JS)' },
  { pattern: /^assets\/reader-sample\.json$/, reason: 'synthetic ReaderModelV2 demo fixture served in mock mode' },
  { pattern: /^client\.js$/, reason: 'bundled DSH client plugin entry' },
  { pattern: /^index\.js$/, reason: 'DSH host plugin entry (routes + tools)' },
  { pattern: /^tools\/test_host\.mjs$/, reason: 'mocked host smoke test (large but text)' },
];

/* Known, already-triaged residuals that are outside this repository gate's
 * scope.  Empty since PT-15: the last one (`python/extract_paper.py` docstring)
 * was cleaned up in this batch, so every forbidden pattern now fails hard. */
const KNOWN_RESIDUALS = [];

/* The gate itself encodes the forbidden patterns as regex literals, so its own
 * source must not be scanned for them (path rules still apply). */
const CONTENT_SCAN_EXEMPT = new Set(['tools/ci/check-repo-hygiene.mjs']);

/* --------------------------------------------------------------- helpers */

function computeLineNumbers(text) {
  // Only needed for reporting; build lazily from the first hit position.
  return (offset) => text.slice(0, offset).split(/\r?\n/).length;
}

function isBinary(buffer) {
  const limit = Math.min(buffer.length, 8192);
  for (let index = 0; index < limit; index += 1) {
    if (buffer[index] === 0) return true;
  }
  return false;
}

function listTrackedFiles() {
  const result = spawnSync('git', ['ls-files', '-z'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
  if (result.error || result.status !== 0) {
    const detail = result.error ? result.error.message : String(result.stderr || '').trim();
    throw new Error(`git ls-files failed (${detail || `exit ${result.status}`}); run this gate inside a Git checkout`);
  }
  return result.stdout.split('\0').filter(Boolean);
}

function isSizeWhitelisted(relPath) {
  const entry = SIZE_WHITELIST.find((candidate) => candidate.pattern.test(relPath));
  return entry ? entry.reason : null;
}

/** Iterate matches of a rule even when the pattern was declared without /g. */
function findMatches(text, pattern) {
  const flags = pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`;
  const global = new RegExp(pattern.source, flags);
  const matches = [];
  let match;
  while ((match = global.exec(text)) !== null) {
    matches.push({ index: match.index, value: match[0] });
    if (match[0].length === 0) global.lastIndex += 1;
    if (matches.length >= 50) break; // enough evidence for one file
  }
  return matches;
}

/* ------------------------------------------------------------------- main */

const violations = [];
const warnings = [];

let tracked;
try {
  tracked = listTrackedFiles();
} catch (error) {
  console.error(`check-repo-hygiene: FAIL (${error.message})`);
  process.exit(1);
}

for (const relPath of tracked) {
  for (const rule of PATH_RULES) {
    if (rule.pattern.test(relPath)) {
      violations.push({ file: relPath, line: 0, rule: rule.id, message: `${rule.message} must not be tracked` });
    }
  }

  const absolute = path.join(REPO_ROOT, relPath);
  let stat;
  try {
    stat = fs.statSync(absolute);
  } catch {
    continue; // tracked but deleted in the working tree is a different gate
  }
  if (!stat.isFile()) continue;

  const whitelistReason = isSizeWhitelisted(relPath);
  if (stat.size > MAX_FILE_BYTES && !whitelistReason) {
    violations.push({
      file: relPath,
      line: 0,
      rule: 'large-file',
      message: `${(stat.size / 1024).toFixed(1)} KiB exceeds the ${(MAX_FILE_BYTES / 1024).toFixed(0)} KiB limit and is not on the vendor/bundle whitelist`,
    });
  }

  const buffer = fs.readFileSync(absolute);
  if (isBinary(buffer)) continue;
  if (CONTENT_SCAN_EXEMPT.has(relPath)) continue;
  const text = buffer.toString('utf8');
  const lineOf = computeLineNumbers(text);

  for (const rule of CONTENT_RULES) {
    let reported = 0;
    for (const match of findMatches(text, rule.pattern)) {
      if (reported >= 3) break;
      reported += 1;
      const line = lineOf(match.index);
      const residual = KNOWN_RESIDUALS.find((item) => item.file === relPath && item.ruleId === rule.id);
      const entry = {
        file: relPath,
        line,
        rule: rule.id,
        message: `${rule.message}: ${JSON.stringify(match.value.slice(0, 60))}`,
        reason: residual ? residual.reason : '',
      };
      if (residual) warnings.push(entry);
      else violations.push(entry);
    }
  }
}

/* ---------------------------------------------------------------- report */

for (const warning of warnings) {
  console.warn(`WARN ${warning.file}:${warning.line} [${warning.rule}] ${warning.message} -- ${warning.reason}`);
}
if (violations.length > 0) {
  for (const violation of violations) {
    const location = violation.line ? `${violation.file}:${violation.line}` : violation.file;
    console.error(`FAIL ${location} [${violation.rule}] ${violation.message}`);
  }
  console.error(`check-repo-hygiene: FAIL (${violations.length} issue(s) in ${new Set(violations.map((item) => item.file)).size} file(s), ${tracked.length} tracked files scanned)`);
  process.exitCode = 1;
} else {
  console.log(`check-repo-hygiene: PASS (${tracked.length} files)`);
}
