#!/usr/bin/env node
/**
 * PT-15 GitHub Actions workflow lint.
 *
 * Dependency-free structural check for `.github/workflows/*.yml`: this is not a
 * full YAML parser, but it catches the mistakes that actually break a workflow
 * (tabs, broken indentation, malformed mapping/list lines, unterminated block
 * scalars, missing `on`/`jobs`/`runs-on`, unpinned `uses:` refs and duplicate
 * sibling keys).  GitHub itself parses the YAML when the workflow runs; CI runs
 * this first so a syntax slip fails fast without network access.
 *
 * It also enforces the release-line policies that cannot be expressed in YAML:
 * the tag triggers stay platform-scoped (`v*` excluding `v*-macos`, never a bare
 * `tags-ignore`), a manual release dispatch checks out the tag it names instead
 * of a branch HEAD, the dispatch input is passed through `ref:`/env instead of
 * being interpolated into a shell body, and a new release is created with
 * `--verify-tag`.  The `release-macos.yml` policy runs only when that file is
 * present (the macOS line usually lives on its own branch).
 *
 * Usage:
 *   node tools/ci/check-workflows.mjs
 *
 * Exit code 0 = PASS, 1 = at least one problem (each one is printed).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');
const WORKFLOW_DIR = path.join(REPO_ROOT, '.github', 'workflows');

const PINNED_USES = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)?@v\d+(?:\.\d+){0,2}$/;
const KEY_LINE = /^([A-Za-z0-9_.$/-]+):(?:\s+(.*))?$/;
const LIST_ITEM = /^-(?:\s+(.*))?$/;

let failures = 0;
const fail = (file, line, message) => {
  failures += 1;
  console.error(`FAIL ${file}:${line} ${message}`);
};

function lintWorkflow(relPath, text) {
  const lines = text.split(/\r?\n/);
  const topLevelKeys = new Set();
  const keysByIndent = new Map(); // indent -> Set(keys)
  let blockScalar = null; // { indent, lines }
  let usesLines = 0;

  lines.forEach((raw, index) => {
    const lineNo = index + 1;

    if (blockScalar) {
      if (raw.trim() === '') return;
      const indent = raw.match(/^ */)[0].length;
      if (indent > blockScalar.indent) { blockScalar.lines += 1; return; } // still inside the scalar
      blockScalar = null;
    }

    if (raw.trim() === '' || raw.trimStart().startsWith('#')) return;
    if (/^ *\t/.test(raw) || raw.includes('\t')) {
      fail(relPath, lineNo, 'tab character (YAML forbids tabs for indentation)');
      return;
    }

    const indent = raw.match(/^ */)[0].length;
    if (indent % 2 !== 0) fail(relPath, lineNo, `indentation ${indent} is not a multiple of 2`);
    const trimmed = raw.slice(indent).trimEnd();

    // Block scalar: `key: |`, `key: >`, also `- |`.
    if (/(?:^|:\s*)[|>][-+]?$/.test(trimmed)) {
      blockScalar = { indent, lines: 0 };
      return;
    }

    let value = trimmed;
    let isItem = false;
    const itemMatch = trimmed.match(LIST_ITEM);
    if (itemMatch) {
      isItem = true;
      value = (itemMatch[1] || '').trim();
      // A new list item starts a new sibling scope: keys of the previous item
      // deeper than this dash are not siblings anymore.
      for (const existingIndent of [...keysByIndent.keys()]) {
        if (existingIndent > indent) keysByIndent.delete(existingIndent);
      }
      if (!value) return; // nested block introduced by a bare dash
    }

    const keyMatch = value.match(KEY_LINE);
    if (!keyMatch) {
      if (isItem) return; // scalar list item such as "- 'v*'"
      fail(relPath, lineNo, `expected "key: value" or a "- " list item, got ${JSON.stringify(trimmed.slice(0, 60))}`);
      return;
    }
    const key = keyMatch[1];
    const rest = (keyMatch[2] || '').trim();

    if (key === 'uses') {
      usesLines += 1;
      if (!PINNED_USES.test(rest)) {
        fail(relPath, lineNo, `action "${rest}" is not pinned to a major version tag (owner/repo@vN)`);
      }
    }

    if (isItem) {
      // A step/entry mapping starts on the dash line; its keys live one level in.
      return;
    }

    if (indent === 0) topLevelKeys.add(key);
    for (const existingIndent of [...keysByIndent.keys()]) {
      if (existingIndent > indent) keysByIndent.delete(existingIndent);
    }
    const siblings = keysByIndent.get(indent) || new Set();
    if (siblings.has(key)) fail(relPath, lineNo, `duplicate key "${key}" at the same indentation level`);
    siblings.add(key);
    keysByIndent.set(indent, siblings);
  });

  if (blockScalar && blockScalar.lines === 0) fail(relPath, lines.length, 'empty "|" block scalar');

  for (const required of ['name', 'on', 'jobs']) {
    if (!topLevelKeys.has(required)) fail(relPath, 1, `missing required top-level key "${required}"`);
  }
  if (!/^ *runs-on:/m.test(text)) fail(relPath, 1, 'no job declares "runs-on"');
  if (usesLines === 0) fail(relPath, 1, 'workflow declares no action steps');
}

function lintReleasePolicies(relPath, text) {
  // PT-19 regression guards for the two release lines: the tag trigger stays
  // platform-scoped, a manual dispatch checks out the tag it names, and a new
  // release is only created for an existing tag. Comments are stripped first so
  // a comment mentioning `--verify-tag` cannot satisfy the check.
  const code = text
    .split(/\r?\n/)
    .filter((line) => !/^\s*#/.test(line))
    .join('\n');
  const dispatchCheckoutRef = "${{ github.event_name == 'workflow_dispatch' && inputs.tag || github.ref }}";
  const tagCheckouts = code.split(dispatchCheckoutRef).length - 1;
  const hasTagsMapping = /^ *tags:\s*$/m.test(code);
  const hasWindowsTag = /^ *- 'v\*'$/m.test(code);
  const hasMacosExclusion = /^ *- '!v\*-macos'$/m.test(code);

  if (relPath.endsWith('publish.yml')) {
    if (/^ *tags-ignore:/m.test(text)) {
      fail(relPath, 1, 'publish.yml must keep the positive "tags: [v*]" whitelist; a bare tags-ignore widens the trigger');
    }
    if (!hasTagsMapping || !hasWindowsTag || !hasMacosExclusion) {
      fail(relPath, 1, "publish.yml must trigger on tags 'v*' and exclude '!v*-macos'");
    }
  }

  if (relPath.endsWith('release-windows.yml')) {
    if (/^ *tags-ignore:/m.test(text)) {
      fail(relPath, 1, 'release-windows.yml must not use tags-ignore; keep the positive "v*" whitelist plus the macOS exclusion');
    }
    if (!hasTagsMapping || !hasWindowsTag || !hasMacosExclusion) {
      fail(relPath, 1, "release-windows.yml must trigger on tags 'v*' and exclude '!v*-macos'");
    }
    if (!/^ *workflow_dispatch:\s*$/m.test(text) || !/^ *tag:\s*$/m.test(text)) {
      fail(relPath, 1, 'release-windows.yml must keep the workflow_dispatch input named "tag"');
    }
    if (tagCheckouts < 2) {
      fail(relPath, 1, 'release-windows.yml must check out the dispatched tag in every job (verify + release): the checkout ref expression is missing');
    }
    if (!code.includes('--clobber')) {
      fail(relPath, 1, 'release-windows.yml must replace the assets of an existing release with `gh release upload --clobber`');
    }
    if (!/^\s*gh release create\b[\s\S]*?--verify-tag/m.test(code)) {
      fail(relPath, 1, 'release-windows.yml must create the release with `gh release create --verify-tag`');
    }
  }

  if (relPath.endsWith('release-macos.yml')) {
    // The macOS line normally lives on `macos-<version>`, not on `main`, so this
    // policy only runs when the file is actually present in this checkout.
    if (tagCheckouts < 2) {
      fail(relPath, 1, 'release-macos.yml must check out the dispatched tag in both jobs (checkout ref is missing)');
    }
    if (!code.includes('--verify-tag')) {
      fail(relPath, 1, 'release-macos.yml must create the release with `gh release create --verify-tag`');
    }
  }

  if (relPath.endsWith('release-windows.yml') || relPath.endsWith('release-macos.yml')) {
    text.split(/\r?\n/).forEach((line, index) => {
      if (!line.includes('${{ inputs.tag }}')) return;
      if (/ref:|INPUT_TAG:|description:/.test(line)) return;
      fail(relPath, index + 1, 'workflow_dispatch input must be passed through ref/env, never interpolated directly into run:');
    });
  }
}

let workflowFiles = [];
try {
  workflowFiles = fs.readdirSync(WORKFLOW_DIR).filter((name) => /\.ya?ml$/i.test(name)).sort();
} catch (error) {
  console.error(`check-workflows: FAIL (cannot read .github/workflows: ${error.message})`);
  process.exit(1);
}

if (workflowFiles.length === 0) {
  console.error('check-workflows: FAIL (no workflow files found)');
  process.exit(1);
}

for (const name of workflowFiles) {
  const relPath = `.github/workflows/${name}`;
  const text = fs.readFileSync(path.join(WORKFLOW_DIR, name), 'utf8');
  lintWorkflow(relPath, text);
  lintReleasePolicies(relPath, text);
}

if (failures > 0) {
  console.error(`check-workflows: FAIL (${failures} issue(s) in ${workflowFiles.length} workflow file(s))`);
  process.exitCode = 1;
} else {
  console.log(`check-workflows: PASS (${workflowFiles.length} workflows: ${workflowFiles.join(', ')})`);
}
