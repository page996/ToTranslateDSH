#!/usr/bin/env node
/**
 * PT-15 npm tarball audit.
 *
 * Reads the JSON emitted by `npm pack --dry-run --json` and fails when the
 * tarball would ship private state, machine artifacts, CI internals or files the
 * package manifest should not expose.  Also asserts the runtime files the DSH
 * bundle needs are actually present.
 *
 * Usage:
 *   npm pack --dry-run --json > pack.json
 *   node tools/ci/check-pack-contents.mjs pack.json
 *   node tools/ci/check-pack-contents.mjs pack.json --tarball <file.tgz>
 *
 * With `--tarball`, the real archive is extracted to a temporary directory and
 * every text file is scanned for captured credentials (plugin tokens, launch
 * nonces, workbench session cookies, DSH cookies, provider/npm/GitHub keys,
 * private keys); the archive's file list must also equal the dry-run list.
 *
 * Exit code 0 = PASS, 1 = at least one problem (each one is printed).
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const FORBIDDEN = [
  { id: 'ci-internals', pattern: /^\.github\//, message: 'CI workflow files must not be published' },
  { id: 'private-state', pattern: /(^|\/)\.dsh-paper-translator(\/|$)/, message: 'private plugin state directory' },
  { id: 'review-output', pattern: /(^|\/)\.review(\/|$)/, message: 'local review output' },
  { id: 'test-workspace', pattern: /(^|\/)tools-test-workspace(\/|$)/, message: 'local test workspace' },
  { id: 'batch-tmp', pattern: /^tmp(\/|$)/, message: 'unshipped batch working directory' },
  { id: 'papers-dir', pattern: /(^|\/)papers(\/|$)/, message: 'user paper storage' },
  { id: 'python-cache', pattern: /(^|\/)__pycache__(\/|$)/, message: 'Python bytecode cache' },
  { id: 'python-bytecode', pattern: /\.py[cod]$/i, message: 'Python bytecode file' },
  { id: 'node-modules', pattern: /(^|\/)node_modules(\/|$)/, message: 'installed dependencies' },
  { id: 'archive', pattern: /\.(?:tgz|tar|zip|7z)$/i, message: 'packed archive' },
  { id: 'log-file', pattern: /\.log$/i, message: 'log file' },
  { id: 'git-internals', pattern: /^\.git\//, message: 'Git internals' },
  { id: 'env-file', pattern: /(^|\/)\.env(?:\.|$)/, message: 'environment file' },
  { id: 'machine-path-config', pattern: /(^|\/)\.dsh\/?$/, message: 'host profile directory' },
  // Captured browser/host state (release audit 2026-12-28).
  { id: 'tmp-file', pattern: /(^|\/)\.tmp-/, message: 'local scratch file' },
  { id: 'har-capture', pattern: /\.har$/i, message: 'HTTP archive capture' },
  { id: 'cookie-file', pattern: /cookie/i, message: 'cookie store or capture' },
  { id: 'browser-state', pattern: /(^|\/)(?:Local State|[^/]*\.ldb)$/i, message: 'browser profile state' },
  { id: 'browser-profile', pattern: /(^|\/)\.(?:chrome|edge)[^/]*\//i, message: 'browser profile directory' },
  { id: 'ipc-file', pattern: /(^|\/)ipc\.json$/i, message: 'local IPC credential file' },
  { id: 'credentials-file', pattern: /(^|\/)credentials[^/]*\.json$/i, message: 'credentials file' },
];

/* Captured-credential content rules for the extracted tarball (kept in sync
 * with the secret rules of check-repo-hygiene.mjs). */
const SECRET_RULES = [
  { id: 'secret-npm-token', pattern: /npm_[A-Za-z0-9]{36}/, message: 'npm access token' },
  { id: 'secret-github-token', pattern: /gh[pousr]_[A-Za-z0-9]{36,}/, message: 'GitHub token' },
  { id: 'secret-private-key', pattern: /-----BEGIN (?:RSA |OPENSSH |EC |DSA )?PRIVATE KEY-----/, message: 'private key block' },
  { id: 'secret-plugin-token-url', pattern: /[?&](?:token|launch)=[A-Za-z0-9_-]{32}(?![A-Za-z0-9_-])/, message: 'plugin token or launch nonce in a URL' },
  { id: 'secret-plugin-token-literal', pattern: /(?:__DSH_PAPER_TRANSLATOR_(?:FILE_)?TOKEN__|x-paper-translator-token|pt_(?:auth|wb)_\d+)['"]?\s*[:=]\s*['"]?[A-Za-z0-9_-]{32}(?![A-Za-z0-9_-])/, message: 'plugin token or workbench session value' },
  { id: 'secret-dsh-cookie', pattern: /dsh-auth-[A-Za-z0-9_-]+=[A-Za-z0-9._~%-]{16,}/, message: 'DSH authentication cookie' },
  { id: 'secret-provider-key', pattern: /\bsk-(?:[A-Za-z0-9]+-){0,3}[A-Za-z0-9_-]{32,}/, message: 'model provider API key' },
];

const REQUIRED = [
  'package.json',
  'LICENSE',
  'README.md',
  'index.js',
  'client.js',
  'cordis.patch.yml',
  'icon.svg',
  'locale/en.json',
  'locale/zh.json',
  'assets/reader.html',
  'assets/reader-sample.json',
  'assets/doc-reader.js',
  'assets/workbench.js',
  'assets/katex/katex.min.js',
  'lib/llm.js',
  'python/extract_paper.py',
];

const MAX_UNPACKED_BYTES = 12 * 1024 * 1024;

function fail(message) {
  console.error(`FAIL ${message}`);
  failures += 1;
}

let failures = 0;
const args = process.argv.slice(2);
const tarballFlag = args.indexOf('--tarball');
const tarball = tarballFlag >= 0 ? args[tarballFlag + 1] : '';
if (tarballFlag >= 0) args.splice(tarballFlag, 2);
const file = args[0];
if (!file) {
  console.error('usage: node tools/ci/check-pack-contents.mjs <pack.json> [--tarball <file.tgz>]');
  process.exit(1);
}
if (tarballFlag >= 0 && !tarball) {
  console.error('check-pack-contents: FAIL (--tarball needs a path)');
  process.exit(1);
}

let parsed;
try {
  parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
} catch (error) {
  console.error(`check-pack-contents: FAIL (cannot read ${file}: ${error.message})`);
  process.exit(1);
}

const pack = Array.isArray(parsed) ? parsed[0] : parsed;
if (!pack || !Array.isArray(pack.files)) {
  console.error('check-pack-contents: FAIL (no "files" array in npm pack JSON)');
  process.exit(1);
}

const paths = pack.files.map((entry) => String(entry.path || '')).filter(Boolean);
const pathSet = new Set(paths);

for (const relPath of paths) {
  for (const rule of FORBIDDEN) {
    if (rule.pattern.test(relPath)) fail(`${relPath} [${rule.id}] ${rule.message}`);
  }
}

for (const required of REQUIRED) {
  if (!pathSet.has(required)) fail(`required runtime file missing from the tarball: ${required}`);
}

const unpacked = Number(pack.unpackedSize || 0);
if (unpacked > MAX_UNPACKED_BYTES) {
  fail(`unpacked size ${(unpacked / 1024 / 1024).toFixed(1)} MiB exceeds the ${(MAX_UNPACKED_BYTES / 1024 / 1024).toFixed(0)} MiB budget`);
}

const readerSample = pack.files.find((entry) => entry.path === 'assets/reader-sample.json');
if (readerSample && Number(readerSample.size || 0) > 400 * 1024) {
  fail(`assets/reader-sample.json is ${(readerSample.size / 1024).toFixed(0)} KiB; the demo sample must stay small and synthetic`);
}

function walk(dir, base = dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const absolute = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(absolute, base, out);
    else if (entry.isFile()) out.push(path.relative(base, absolute).split(path.sep).join('/'));
  }
  return out;
}

let scannedFiles = 0;
if (tarball) {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pt-pack-scan-'));
  try {
    const extracted = spawnSync('tar', ['-xzf', path.resolve(tarball), '-C', workDir], { encoding: 'utf8' });
    if (extracted.error || extracted.status !== 0) {
      fail(`cannot extract ${tarball}: ${extracted.error ? extracted.error.message : String(extracted.stderr || '').trim()}`);
    } else {
      const root = path.join(workDir, 'package');
      const archived = fs.existsSync(root) ? walk(root) : [];
      const archivedSet = new Set(archived);
      for (const relPath of archived) {
        if (!pathSet.has(relPath)) fail(`${relPath} is in the tarball but not in the dry-run file list`);
        for (const rule of FORBIDDEN) {
          if (rule.pattern.test(relPath)) fail(`${relPath} [${rule.id}] ${rule.message} (tarball)`);
        }
      }
      for (const relPath of paths) {
        if (!archivedSet.has(relPath)) fail(`${relPath} is in the dry-run file list but missing from the tarball`);
      }
      for (const relPath of archived) {
        const buffer = fs.readFileSync(path.join(root, relPath));
        if (buffer.subarray(0, 8192).includes(0)) continue;
        scannedFiles += 1;
        const text = buffer.toString('utf8');
        for (const rule of SECRET_RULES) {
          const match = text.match(rule.pattern);
          if (match) {
            const line = text.slice(0, match.index).split(/\r?\n/).length;
            fail(`${relPath}:${line} [${rule.id}] ${rule.message} in the tarball`);
          }
        }
      }
    }
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

if (failures > 0) {
  console.error(`check-pack-contents: FAIL (${failures} issue(s), ${paths.length} files, ${(unpacked / 1024).toFixed(0)} KiB unpacked)`);
  process.exitCode = 1;
} else {
  const scanned = tarball ? `, tarball content scan ${scannedFiles} text files` : '';
  console.log(`check-pack-contents: PASS (${paths.length} files, ${(unpacked / 1024).toFixed(0)} KiB unpacked, version ${pack.version || 'unknown'}${scanned})`);
}
