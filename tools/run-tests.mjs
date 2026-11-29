#!/usr/bin/env node
/**
 * PT-15 test runner.
 *
 * Runs the repository's mocked/offline Node tests serially and reports one
 * aggregate exit code.  The manifest is an explicit allowlist (not a glob) so a
 * new test never starts running in CI before it has been vetted for external
 * dependencies:
 *
 *   - excluded on purpose:
 *       tools/test_pipeline.mjs needs a real local Python interpreter + the
 *       external arxiv paper, so it is exercised by the live smoke test instead.
 *   - included: everything under tools/ that only uses Node built-ins, temp
 *     directories, mocked services and bundled fixtures (test_host falls back to
 *     tools/fixtures/sample-paper.pdf when the workspace paper is absent).
 *
 * Tests that are part of this batch but may not have landed yet
 * (test_article / test_graph_ops / test_note_naming) are listed here too: a
 * missing file is a SKIP locally, but CI sets PT_REQUIRE_ALL_TESTS=1 so the job
 * fails until every listed test exists.
 *
 * Usage:
 *   node tools/run-tests.mjs                 # local run, missing tests skip
 *   PT_REQUIRE_ALL_TESTS=1 node tools/run-tests.mjs   # CI: missing tests fail
 *   node tools/run-tests.mjs test_graph      # optional substring filter
 *
 * Exit code 0 = every present test passed (and, in strict mode, none skipped).
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..');
const STRICT = process.env.PT_REQUIRE_ALL_TESTS === '1';

/** Ordered test manifest. `reason` documents tests that are deliberately absent. */
const TESTS = [
  { file: 'tools/test_compare.mjs' },
  { file: 'tools/test_document.mjs' },
  { file: 'tools/test_equation_policy.mjs' },
  { file: 'tools/test_evidence.mjs' },
  { file: 'tools/test_gateway.mjs' },
  { file: 'tools/test_graph.mjs' },
  { file: 'tools/test_host.mjs' },
  { file: 'tools/test_library.mjs' },
  { file: 'tools/test_note_sessions.mjs' },
  { file: 'tools/test_notes.mjs' },
  { file: 'tools/test_skills.mjs' },
  { file: 'tools/test_workspace.mjs' },
  // PT-15 new tests (owned by other implementers; absent until they land).
  { file: 'tools/test_article.mjs' },
  { file: 'tools/test_graph_ops.mjs' },
  { file: 'tools/test_note_naming.mjs' },
  { file: 'tools/test_notes_ui.mjs' },
  // PT-16: model settings, model GUI and cross-platform candidate logic.
  { file: 'tools/test_model_settings.mjs' },
  { file: 'tools/test_models_ui.mjs' },
  { file: 'tools/test_platform.mjs' },
  // PT-16: vision request routing regression (session id forwarding).
  { file: 'tools/test_vision_session.mjs' },
  // PT-17: reader auto-align + highlight band.
  { file: 'tools/test_reader_align.mjs' },
  // PT-19: workbench file-memory UI (vm/DOM shim over the shipped helpers).
  { file: 'tools/test_workbench_memory.mjs' },
  // PT-19: persistent per-note file memory store (storage/inheritance/limits).
  { file: 'tools/test_file_memory.mjs' },
];

const EXCLUDED = [
  { file: 'tools/test_pipeline.mjs', reason: 'needs a real local Python interpreter + PyMuPDF/Chromium and the external arxiv paper; covered by the live pipeline smoke test' },
];

const filters = process.argv.slice(2).filter(Boolean);
const selected = filters.length
  ? TESTS.filter((entry) => filters.some((filter) => entry.file.includes(filter)))
  : TESTS;

if (selected.length === 0) {
  console.error(`run-tests: no test matches ${JSON.stringify(filters)}`);
  console.error(`excluded on purpose: ${EXCLUDED.map((entry) => `${entry.file} (${entry.reason})`).join('; ')}`);
  process.exit(1);
}

console.log(`run-tests: ${selected.length} test(s), strict=${STRICT ? 'on' : 'off'}, cwd=${REPO_ROOT}`);

const results = [];
let startAll = Date.now();

for (const entry of selected) {
  const absolute = path.join(REPO_ROOT, entry.file);
  if (!fs.existsSync(absolute)) {
    const status = STRICT ? 'FAIL' : 'SKIP';
    console.log(`\n=== ${entry.file} === ${status} (file is not present yet)`);
    results.push({ file: entry.file, status, ms: 0, detail: 'missing' });
    continue;
  }

  console.log(`\n=== ${entry.file} ===`);
  const started = Date.now();
  const child = spawnSync(process.execPath, [absolute], {
    cwd: REPO_ROOT,
    stdio: 'inherit',
    env: process.env,
  });
  const ms = Date.now() - started;
  if (child.error) {
    console.error(`--- ${entry.file}: runner error: ${child.error.message}`);
    results.push({ file: entry.file, status: 'FAIL', ms, detail: child.error.message });
    continue;
  }
  if (child.signal) {
    console.error(`--- ${entry.file}: terminated by ${child.signal}`);
    results.push({ file: entry.file, status: 'FAIL', ms, detail: `signal ${child.signal}` });
    continue;
  }
  const status = child.status === 0 ? 'PASS' : 'FAIL';
  console.log(`--- ${entry.file}: ${status} in ${ms}ms (exit ${child.status})`);
  results.push({ file: entry.file, status, ms, detail: `exit ${child.status}` });
}

const passed = results.filter((item) => item.status === 'PASS').length;
const failed = results.filter((item) => item.status === 'FAIL').length;
const skipped = results.filter((item) => item.status === 'SKIP').length;
const totalMs = Date.now() - startAll;

console.log('\nrun-tests summary');
for (const item of results) {
  console.log(`  ${item.status.padEnd(4)} ${item.file}${item.ms ? ` (${item.ms}ms)` : ''}${item.status === 'SKIP' ? ' — not present yet' : ''}`);
}
if (EXCLUDED.length) {
  console.log('excluded (external fixture dependencies):');
  for (const entry of EXCLUDED) console.log(`  - ${entry.file} — ${entry.reason}`);
}
console.log(`run-tests: ${passed} passed, ${failed} failed, ${skipped} skipped in ${(totalMs / 1000).toFixed(1)}s`);

if (failed > 0 || (STRICT && skipped > 0)) {
  if (STRICT && skipped > 0) console.error('run-tests: strict mode requires every manifest test to be present');
  process.exitCode = 1;
}
