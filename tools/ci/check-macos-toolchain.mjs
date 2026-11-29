#!/usr/bin/env node
/**
 * macOS toolchain gate.
 *
 * Proves on a real macOS host that the parts the plugin actually depends on work
 * end to end, without shipping or downloading a real paper:
 *
 *   1. an interpreter with PyMuPDF is found (PATH first, then the runtime shipped
 *      with DSH Desktop — the same discovery the plugin itself uses);
 *   2. `python/env_probe.py` reports a healthy interpreter;
 *   3. a synthetic 3-page "paper" (title, prose, a figure box, a display line) is
 *      generated with PyMuPDF and parsed by the plugin's own `extract_paper.py`;
 *   4. `render_paper.py` turns that extraction into the print HTML;
 *   5. headless Chromium prints the HTML to a PDF with the exact argv the plugin
 *      uses (`lib/pipeline.js` `runChromePdf`), including the macOS `.app` bundle
 *      expansion.
 *
 * Run it locally with `npm run ci:macos`; CI runs it on `macos-latest`. On a
 * non-macOS host it prints a skip notice and exits 0, so `npm run ci` stays
 * portable.
 *
 * Usage:
 *   node tools/ci/check-macos-toolchain.mjs [--keep]
 *
 * Exit code 0 = PASS (or skipped), 1 = at least one check failed.
 */
import { spawn } from 'node:child_process';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  CHROMIUM_COMMANDS,
  chromiumExecutableFrom,
  commonChromiumCandidates,
  dshRuntimePythonCandidates,
} from '../../lib/env.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const pluginDir = path.resolve(here, '..', '..');
const keep = process.argv.includes('--keep');

const results = [];
function record(name, detail = '') {
  results.push({ name, detail });
  console.log(`ok   ${name}${detail ? ` — ${detail}` : ''}`);
}
function fail(name, detail = '') {
  results.push({ name, detail, failed: true });
  console.error(`FAIL ${name}${detail ? ` — ${detail}` : ''}`);
}

function run(command, args, options = {}) {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd: options.cwd || pluginDir,
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUNBUFFERED: '1', ...(options.env || {}) },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const out = [];
    const err = [];
    child.stdout.on('data', (chunk) => out.push(chunk));
    child.stderr.on('data', (chunk) => err.push(chunk));
    const timer = setTimeout(() => child.kill('SIGKILL'), options.timeoutMs || 5 * 60 * 1000);
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ code: 127, stdout: '', stderr: String(error?.message ?? error) });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({
        code: code ?? 1,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8'),
      });
    });
  });
}

/** PATH command names, then the Desktop runtime, exactly like lib/env.js. */
async function findPython() {
  const names = process.platform === 'win32' ? ['py', 'python'] : ['python3', 'python'];
  const candidates = [...names, ...dshRuntimePythonCandidates('darwin', process.env)];
  const tried = [];
  for (const candidate of candidates) {
    const probe = await run(candidate, ['-c', 'import sys; print(sys.version.split()[0])'], { timeoutMs: 30_000 });
    if (probe.code !== 0) {
      tried.push(`${candidate} (not runnable)`);
      continue;
    }
    const version = probe.stdout.trim().split('\n').pop();
    const fitz = await run(candidate, ['-c', 'import pymupdf; print(pymupdf.__version__)'], { timeoutMs: 60_000 });
    if (fitz.code === 0) {
      return { command: candidate, version, fitzVersion: fitz.stdout.trim().split('\n').pop(), tried };
    }
    tried.push(`${candidate} (Python ${version}, no PyMuPDF)`);
  }
  return { command: null, tried };
}

async function findChrome() {
  const tried = [];
  const candidates = [
    process.env.DSH_CHROME_PATH,
    process.env.CHROME_PATH,
    ...commonChromiumCandidates('darwin', process.env),
    ...CHROMIUM_COMMANDS,
  ].filter(Boolean);
  for (const value of candidates) {
    const resolved = chromiumExecutableFrom(value, 'darwin');
    if (path.isAbsolute(resolved)) {
      try {
        const stat = await fsp.stat(resolved);
        if (stat.isFile()) return { command: resolved, tried };
      } catch {
        tried.push(`${resolved} (not found)`);
      }
      continue;
    }
    const which = await run('which', [resolved], { timeoutMs: 15_000 });
    if (which.code === 0) return { command: which.stdout.trim(), tried };
  }
  return { command: null, tried };
}

const SYNTHETIC_PAPER = String.raw`
import sys
import fitz

out = sys.argv[1]
doc = fitz.open()
page = doc.new_page(width=595, height=842)
page.insert_text((72, 96), "A Synthetic Paper for the macOS Toolchain Gate", fontsize=18)
y = 130
for i in range(3):
    body = (
        f"Paragraph {i + 1}. Sequence transduction models bind the position of a symbol to a "
        "computation step, which prevents parallelisation inside a training example. "
        "We study whether attention alone can model the dependency between positions."
    )
    page.insert_textbox(fitz.Rect(72, y, 523, y + 60), body, fontsize=10)
    y += 70
page.draw_rect(fitz.Rect(120, y + 10, 470, y + 150), color=(0.2, 0.2, 0.2), width=1)
page.insert_text((130, y + 40), "Figure 1: a synthetic figure box", fontsize=9)
page.insert_text((150, y + 190), "Equation (1): softmax(QK^T / sqrt(d_k)) V", fontsize=11)
page2 = doc.new_page(width=595, height=842)
page2.insert_text((72, 96), "2 Method", fontsize=15)
page2.insert_textbox(
    fitz.Rect(72, 120, 523, 300),
    "The method section keeps the extraction pipeline busy with headings, prose and a numbered list. "
    "1. Encode the input. 2. Attend to the encoded tokens. 3. Decode the output.",
    fontsize=10,
)
doc.save(out)
print("pages", doc.page_count)
doc.close()
`;

async function main() {
  if (process.platform !== 'darwin') {
    console.log(`check-macos-toolchain: skipped on ${process.platform} (macOS-only gate)`);
    return 0;
  }

  const workDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'pt-macos-gate-'));
  console.log(`check-macos-toolchain: work dir ${workDir}${keep ? ' (kept)' : ''}`);
  try {
    // 1. interpreter -------------------------------------------------------
    const python = await findPython();
    if (!python.command) {
      fail('python with PyMuPDF', `no interpreter found; tried ${python.tried.join('; ') || 'nothing'}`);
      return 1;
    }
    record('python with PyMuPDF', `${python.command} (Python ${python.version}, PyMuPDF ${python.fitzVersion})`);

    // 2. env probe ---------------------------------------------------------
    const probe = await run(python.command, [path.join(pluginDir, 'python', 'env_probe.py')]);
    if (probe.code !== 0) {
      fail('env_probe.py', probe.stderr.trim().slice(-400) || `exit ${probe.code}`);
      return 1;
    }
    let probeJson;
    try {
      probeJson = JSON.parse(probe.stdout.trim());
    } catch (error) {
      fail('env_probe.py', `stdout is not JSON: ${error?.message ?? error}`);
      return 1;
    }
    if (!probeJson?.ok || !probeJson?.modules?.fitz?.ok) {
      fail('env_probe.py', `report not ok: ${JSON.stringify(probeJson).slice(0, 400)}`);
      return 1;
    }
    record('env_probe.py', `protocol ${probeJson.protocol}, fitz ${probeJson.modules.fitz.version}`);

    // 3. synthetic paper + real extraction ---------------------------------
    const paper = path.join(workDir, 'synthetic-paper.pdf');
    await fsp.writeFile(path.join(workDir, 'make_paper.py'), SYNTHETIC_PAPER, 'utf8');
    const made = await run(python.command, [path.join(workDir, 'make_paper.py'), paper]);
    if (made.code !== 0 || !(await fsp.stat(paper).catch(() => null))?.isFile()) {
      fail('synthetic paper', made.stderr.trim().slice(-400) || `exit ${made.code}`);
      return 1;
    }
    record('synthetic paper', `${(await fsp.stat(paper)).size} bytes`);

    const jobDir = path.join(workDir, 'job');
    await fsp.mkdir(jobDir, { recursive: true });
    const extract = await run(python.command, [path.join(pluginDir, 'python', 'extract_paper.py'), paper, jobDir], { timeoutMs: 5 * 60_000 });
    const extractionPath = path.join(jobDir, 'extraction.json');
    const extractionStat = await fsp.stat(extractionPath).catch(() => null);
    if (extract.code !== 0 || !extractionStat?.isFile()) {
      fail('extract_paper.py', (extract.stderr || extract.stdout).trim().slice(-600) || `exit ${extract.code}`);
      return 1;
    }
    const extraction = JSON.parse(await fsp.readFile(extractionPath, 'utf8'));
    const blocks = Array.isArray(extraction.blocks) ? extraction.blocks.length : 0;
    const kinds = new Set((extraction.blocks || []).map((block) => block.kind));
    if (blocks < 4 || !kinds.has('paragraph') || !kinds.has('heading')) {
      fail('extract_paper.py', `unexpected extraction: ${blocks} blocks, kinds ${[...kinds].join(',')}`);
      return 1;
    }
    record('extract_paper.py', `${blocks} blocks, kinds ${[...kinds].sort().join(',')}`);

    // 4. renderer ----------------------------------------------------------
    const render = await run(python.command, [path.join(pluginDir, 'python', 'render_paper.py'), jobDir, '--no-pdf', '--quiet'], { timeoutMs: 5 * 60_000 });
    const printHtml = path.join(jobDir, 'translated.print.html');
    const printStat = await fsp.stat(printHtml).catch(() => null);
    if (render.code !== 0 || !printStat?.isFile() || printStat.size < 4096) {
      fail('render_paper.py', (render.stderr || render.stdout).trim().slice(-600) || `exit ${render.code}`);
      return 1;
    }
    record('render_paper.py', `print HTML ${printStat.size} bytes`);

    // 5. headless Chromium, same argv as lib/pipeline.js -------------------
    const chrome = await findChrome();
    if (!chrome.command) {
      fail('headless Chromium', `not found; tried ${chrome.tried.slice(-6).join('; ')}`);
      return 1;
    }
    const target = path.join(jobDir, 'toolchain.pdf');
    const profile = path.join(jobDir, '.chrome-profile');
    const print = await run(chrome.command, [
      '--headless=new',
      '--disable-gpu',
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--no-first-run',
      '--no-default-browser-check',
      '--no-pdf-header-footer',
      '--run-all-compositor-stages-before-draw',
      '--virtual-time-budget=12000',
      `--user-data-dir=${profile}`,
      `--print-to-pdf=${target}`,
      pathToFileURL(printHtml).href,
    ], { timeoutMs: 4 * 60_000 });
    const pdf = await fsp.readFile(target).catch(() => null);
    await fsp.rm(profile, { recursive: true, force: true }).catch(() => {});
    if (print.code !== 0 || !pdf || pdf.length < 5 || pdf.subarray(0, 5).toString('ascii') !== '%PDF-') {
      fail('headless Chromium', (print.stderr || '').trim().slice(-400) || 'no PDF produced');
      return 1;
    }
    record('headless Chromium', `${chrome.command.split('/').pop()} printed ${pdf.length} bytes`);

    console.log(`check-macos-toolchain: PASS (${results.length} checks)`);
    return 0;
  } finally {
    if (!keep) await fsp.rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error) => {
    console.error(`check-macos-toolchain: FAIL (${error?.stack ?? error})`);
    process.exitCode = 1;
  });
