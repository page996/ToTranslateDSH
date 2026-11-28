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
 *
 * Exit code 0 = PASS, 1 = at least one problem (each one is printed).
 */
import fs from 'node:fs';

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
const file = process.argv[2];
if (!file) {
  console.error('usage: node tools/ci/check-pack-contents.mjs <pack.json>');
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

if (failures > 0) {
  console.error(`check-pack-contents: FAIL (${failures} issue(s), ${paths.length} files, ${(unpacked / 1024).toFixed(0)} KiB unpacked)`);
  process.exitCode = 1;
} else {
  console.log(`check-pack-contents: PASS (${paths.length} files, ${(unpacked / 1024).toFixed(0)} KiB unpacked, version ${pack.version || 'unknown'})`);
}
