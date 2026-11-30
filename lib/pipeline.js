/**
 * Python execution and job-directory plumbing for the Paper PDF Translator.
 *
 * The extraction and final rendering are intentionally Python/PyMuPDF work:
 * the host JS owns orchestration, LLM calls, terminology verification, HTTP,
 * and the UI, while Python owns layout geometry and raster crops.
 */
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { katexParse } from './katex-verify.js';
// Shared "must translate" predicate (P1 revise): the QA coverage denominator
// and the translation-integrity audit use exactly the same block filter.
import { isProseTranslatableBlock } from './llm.js';
import { inspectPagesVision, probeVisionCapability } from './visual.js';
// Platform install-location candidates live in one place (lib/env.js) and are
// shared with the environment probe, so the two resolvers cannot drift.
import {
  CHROMIUM_COMMANDS,
  chromiumExecutableFrom,
  commonChromiumCandidates,
  commonPythonCandidates,
  dshRuntimePythonCandidates,
} from './env.js';
import {
  escapeHtml,
  ensureInside,
  nowIso,
  readJson,
  safeName,
  withTimeout,
  writeJson,
} from './util.js';

export const KATEX_BASE = '/paper-translator/assets/katex/';

/**
 * Interpreter candidates in resolution order for one platform:
 *   1. explicit `config.pythonPath`;
 *   2. the platform's PATH command names (`py`, `python` on Windows;
 *      `python3`, `python` on macOS/Linux);
 *   3. the shared common install locations from lib/env.js
 *      (Homebrew / Framework paths on macOS, `/usr/bin` and versioned names on
 *      Linux, versioned `Python3xx` directories and Program Files on Windows).
 *
 * Pure function of (platform, config, env): no filesystem access, so tests
 * assert the complete order for every platform from any host.
 *
 * @param {string} [platform] target platform id (default `process.platform`)
 * @param {object} [config] merged plugin config
 * @param {Record<string, string | undefined>} [env] environment map (default `process.env`)
 * @returns {string[]}
 */
export function pythonCandidatesFor(platform = process.platform, config = {}, env = process.env) {
  const candidates = [];
  const push = (value) => {
    const text = typeof value === 'string' ? value.trim() : '';
    if (!text || candidates.includes(text)) return;
    candidates.push(text);
  };
  push(config?.pythonPath);
  if (platform === 'win32') {
    push('py'); // the Windows launcher; lib/env.js probes it with `-3`
    push('python');
  } else {
    push('python3');
    push('python');
  }
  // The Desktop host's own interpreter (detected live from DSH_PRIMARY_RUNTIME /
  // Electron's resources path) is the one interpreter a clean macOS install is
  // guaranteed to have; it ranks after the user's PATH names, before the
  // absolute install locations.
  for (const candidate of dshRuntimePythonCandidates(platform, env)) push(candidate);
  for (const candidate of commonPythonCandidates(platform, env)) push(candidate);
  return candidates;
}

/**
 * Browser candidates in resolution order for one platform:
 *   1. `config.chromePath`;
 *   2. `DSH_CHROME_PATH` / `CHROME_PATH` environment overrides;
 *   3. the shared absolute install locations from lib/env.js
 *      (macOS `.app` bundles, Windows Program Files/LOCALAPPDATA, Linux
 *      `/usr/bin`, `/opt` and snap);
 *   4. PATH command names (`CHROMIUM_COMMANDS`).
 *
 * @param {string} [platform] target platform id (default `process.platform`)
 * @param {object} [config] merged plugin config
 * @param {Record<string, string | undefined>} [env] environment map (default `process.env`)
 * @returns {string[]}
 */
export function chromeCandidatesFor(platform = process.platform, config = {}, env = process.env) {
  const candidates = [];
  const push = (value) => {
    const text = typeof value === 'string' ? value.trim() : '';
    if (!text || candidates.includes(text)) return;
    candidates.push(text);
  };
  push(config?.chromePath);
  push(env.DSH_CHROME_PATH);
  push(env.CHROME_PATH);
  for (const candidate of commonChromiumCandidates(platform, env)) push(candidate);
  for (const command of CHROMIUM_COMMANDS) push(command);
  return candidates;
}

/**
 * Resolve a Python interpreter through the managed subprocess service.
 *
 * `options.platform` / `options.env` (both optional) let tests exercise the
 * macOS/Windows/Linux candidate order on any host; production code keeps the
 * historical three-argument call and gets the real host platform.
 */
export async function resolvePython(ctx, config = {}, signal, options = {}) {
  const { platform = process.platform, env = process.env } = options || {};
  const failures = [];
  for (const candidate of pythonCandidatesFor(platform, config, env)) {
    try {
      return await ctx.subprocess.resolveExecutable(candidate, undefined, signal);
    } catch (error) {
      failures.push(`${candidate}: ${error?.message ?? error}`);
    }
  }
  throw new Error(
    'No usable Python interpreter was found. PyMuPDF is required for PDF layout extraction and rendering. ' +
    `Tried ${failures.join('; ')}. Set the plugin config \`pythonPath\` to a Python executable with PyMuPDF installed.`,
  );
}

/**
 * Run one managed subprocess to completion and return its captured output.
 * The subprocess service owns cancellation; on timeout we terminate explicitly.
 * With `allowFailure: true` a non-zero exit code is returned instead of thrown,
 * which is how contract checkers report PASS/FAIL without failing the job.
 */
export async function runCommand(ctx, { argv, cwd, signal, timeoutMs = 10 * 60 * 1000, log, label = 'python', allowFailure = false }) {
  const handle = ctx.subprocess.spawn({
    argv,
    cwd,
    stdio: {
      stdin: 'ignore',
      stdout: { maxBytes: 64 * 1024 * 1024 },
      stderr: { maxBytes: 8 * 1024 * 1024 },
    },
    graceMs: 3000,
    signal,
  });
  let timedOut = false;
  let outcome;
  try {
    outcome = await withTimeout(handle.done, timeoutMs, label);
  } catch (error) {
    timedOut = true;
    try {
      handle.terminate();
    } catch {
      /* already gone */
    }
    await handle.waitForExit().catch(() => false);
    throw error;
  }
  const stdout = handle.collected.stdout?.readFrom(0).text ?? '';
  const stderr = handle.collected.stderr?.readFrom(0).text ?? '';
  for (const line of stdout.split(/\r?\n/)) {
    if (line.trim()) log?.(line.trim().slice(0, 900));
  }
  if (timedOut) throw new Error(`${label} timed out`);
  if (outcome.exitCode !== 0 && !allowFailure) {
    const detail = (stderr || stdout).trim().split(/\r?\n/).slice(-14).join('\n');
    throw new Error(`${label} exited with code ${outcome.exitCode}${detail ? `:\n${detail}` : ''}`.slice(0, 6000));
  }
  return { stdout, stderr, exitCode: outcome.exitCode };
}

export async function prepareJobDir(jobsRoot, jobId, sourcePdf) {
  const jobDir = ensureInside(jobsRoot, path.join(jobsRoot, jobId));
  if (!jobDir) throw new Error('job directory escaped its configured root');
  await fsp.mkdir(path.join(jobDir, 'assets'), { recursive: true });
  const target = path.join(jobDir, 'source.pdf');
  await fsp.copyFile(sourcePdf, target);
  return jobDir;
}

export async function loadExtraction(jobDir) {
  const file = path.join(jobDir, 'extraction.json');
  const data = await readJson(file);
  if (!data || typeof data !== 'object') {
    throw new Error('extraction.json is missing or invalid; the PDF may be unreadable');
  }
  const source = data.source ?? {};
  const warnings = Array.isArray(source.warnings) ? [...source.warnings] : [];
  let blocks = Array.isArray(data.blocks) ? data.blocks : [];
  if (blocks.length === 0) {
    // A scanned/image-only PDF has no text layer. OCR/visual transcription is a
    // product boundary, but the job must still finish with an explicit notice
    // instead of failing with an opaque extraction error.
    const notice = '本 PDF 没有可提取的文本层（扫描/纯图片页面需要 OCR，本插件不执行 OCR），因此没有可翻译内容。';
    warnings.push(notice);
    blocks = [{ id: 'b0001', kind: 'other', page: 1, bbox: [0, 0, 0, 0], text: notice }];
  }
  return {
    ...data,
    blocks,
    source: {
      ...source,
      title: source.title ?? '',
      authors: Array.isArray(source.authors) ? source.authors : [],
      abstract: source.abstract ?? '',
      warnings,
    },
  };
}

export async function runExtraction(ctx, { python, pluginDir, jobDir, signal, log }) {
  const script = path.join(pluginDir, 'python', 'extract_paper.py');
  await fsp.access(script).catch(() => {
    throw new Error(`extraction script missing: ${script}`);
  });
  log?.(`extracting PDF layout with PyMuPDF (${path.basename(script)})`);
  await runCommand(ctx, {
    argv: [python, script, path.join(jobDir, 'source.pdf'), jobDir],
    cwd: jobDir,
    signal,
    timeoutMs: 8 * 60 * 1000,
    label: 'PDF extraction',
    log,
  });
  const extraction = await loadExtraction(jobDir);
  log?.(`extracted ${extraction.blocks.length} blocks from ${extraction.source?.page_count ?? '?'} page(s)`);
  return extraction;
}

export async function runRenderer(ctx, { python, pluginDir, jobDir, signal, log }) {
  const script = path.join(pluginDir, 'python', 'render_paper.py');
  await fsp.access(script).catch(() => {
    throw new Error(`renderer script missing: ${script}`);
  });
  log?.('rendering translated HTML / PDF / Markdown');
  await runCommand(ctx, {
    argv: [
      python,
      script,
      jobDir,
      '--katex-base',
      KATEX_BASE,
      '--katex-source',
      path.join(pluginDir, 'assets', 'katex'),
      '--fallback-pdf',
    ],
    cwd: jobDir,
    signal,
    timeoutMs: 6 * 60 * 1000,
    label: 'paper rendering',
    log,
  });
  const meta = (await readJson(path.join(jobDir, 'render-meta.json'))) ?? {};
  if (!(await pathExists(path.join(jobDir, 'translated.html')))) {
    throw new Error('renderer did not produce translated.html');
  }
  return meta;
}

export async function pathExists(target) {
  try {
    await fsp.access(target);
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolve a Chromium-family browser through the managed subprocess service.
 * Same optional `options.platform` / `options.env` injection as `resolvePython`.
 */
export async function resolveChrome(ctx, config = {}, signal, options = {}) {
  const { platform = process.platform, env = process.env } = options || {};
  const failures = [];
  for (const candidate of chromeCandidatesFor(platform, config, env)) {
    try {
      return await ctx.subprocess.resolveExecutable(chromiumExecutableFrom(candidate, platform), undefined, signal);
    } catch (error) {
      failures.push(`${candidate}: ${error?.message ?? error}`);
    }
  }
  throw new Error(
    `No headless Chrome/Chromium was found for the LaTeX HTML-to-PDF pass. Tried ${failures.join('; ')}. ` +
    'Install Google Chrome, Microsoft Edge or Chromium, or set the plugin config `chromePath` ' +
    '(or the DSH_CHROME_PATH environment variable) to the browser executable.',
  );
}

/**
 * Print the renderer's KaTeX HTML to PDF with headless Chromium. This is the
 * "rebuild -> LaTeX -> render PDF" path: formulas are real KaTeX/LaTeX in the
 * PDF, not look-alike Unicode, and the browser owns line breaking / CJK layout.
 * It runs entirely in the background; the plugin never opens a window or reads
 * the screen.
 */
export async function runChromePdf(ctx, { chrome, jobDir, signal, log, input = 'translated.print.html', output = 'translated.pdf' }) {
  const htmlPath = path.join(jobDir, input);
  await fsp.access(htmlPath).catch(() => {
    throw new Error(`print HTML missing: ${input}`);
  });
  const target = path.join(jobDir, output);
  const tempTarget = path.join(jobDir, `${output}.chrome.pdf`);
  await fsp.rm(tempTarget, { force: true });
  const profile = path.join(jobDir, '.chrome-profile');
  await fsp.rm(profile, { recursive: true, force: true });
  const url = pathToFileURL(htmlPath).href;
  const argv = [
    chrome,
    '--headless=new',
    '--disable-gpu',
    '--no-sandbox',
    '--disable-dev-shm-usage',
    // A background print must never block on first-run / default-browser UI.
    '--no-first-run',
    '--no-default-browser-check',
    '--no-pdf-header-footer',
    '--run-all-compositor-stages-before-draw',
    '--virtual-time-budget=12000',
    `--user-data-dir=${profile}`,
    `--print-to-pdf=${tempTarget}`,
    url,
  ];
  log?.('printing KaTeX HTML to PDF with headless Chromium (background)');
  await runCommand(ctx, {
    argv,
    cwd: jobDir,
    signal,
    timeoutMs: 4 * 60 * 1000,
    label: 'Chromium headless PDF',
    log,
  });
  let head;
  try {
    head = await fsp.readFile(tempTarget);
  } catch {
    throw new Error('Chromium did not produce a PDF');
  }
  if (head.length < 5 || head.toString('ascii', 0, 5) !== '%PDF-') {
    await fsp.rm(tempTarget, { force: true }).catch(() => {});
    throw new Error('Chromium output is not a PDF');
  }
  // Keep the renderer's fallback PDF until the Chrome PDF is known-good, then
  // replace it in place (copy avoids rename restrictions in confined modes).
  await fsp.copyFile(tempTarget, target);
  await fsp.rm(tempTarget, { force: true }).catch(() => {});
  await fsp.rm(profile, { recursive: true, force: true }).catch(() => {});
  return { file: output, bytes: head.length };
}

/** Build a minimal but complete fallback document if the Python renderer fails. */
export async function writeFallbackHtml(jobDir, extraction, translations, reason) {
  const blocks = extraction.blocks ?? [];
  const translated = translations.blocks ?? {};
  const tables = translations.tables ?? {};
  const title = translations.meta?.title || extraction.source?.title || 'Translated paper';
  const authors = translations.meta?.authors || (extraction.source?.authors ?? []).join(', ');
  const abstract = translations.meta?.abstract || translated[(blocks.find((block) => block.kind === 'abstract') ?? {}).id] || '';
  const parts = [];
  parts.push('<!doctype html><html lang="' + escapeHtml(translations.target_lang || 'zh-CN') + '"><head><meta charset="utf-8">');
  parts.push('<meta name="viewport" content="width=device-width,initial-scale=1">');
  parts.push('<title>' + escapeHtml(title) + '</title>');
  parts.push(`<link rel="stylesheet" href="${KATEX_BASE}katex.min.css">`);
  parts.push('<style>body{max-width:860px;margin:40px auto;padding:0 24px;font:17px/1.85 Georgia,serif;color:#17202a;background:#fff}h1{font-size:2em;line-height:1.3;margin:.2em 0}h2{font-size:1.35em;margin-top:1.6em}.authors{color:#555;margin-bottom:1.5em}.abstract{background:#f6f7f9;border-left:4px solid #3b6ea5;padding:14px 18px;margin:20px 0}.equation{margin:18px 0;text-align:center}.equation img{max-width:100%}figure{margin:24px 0;text-align:center}figure img{max-width:100%;height:auto}figcaption{font-size:.9em;color:#555;margin-top:6px}table{border-collapse:collapse;margin:18px auto;font-size:.9em}td,th{border:1px solid #ccc;padding:5px 8px}img.table-image{max-width:100%}.warning{color:#9a4b00;font-size:.85em}</style>');
  parts.push('</head><body>');
  parts.push(`<h1>${escapeHtml(title)}</h1>`);
  if (authors) parts.push(`<p class="authors">${escapeHtml(authors)}</p>`);
  if (abstract) parts.push(`<div class="abstract"><strong>Abstract / 摘要</strong><p>${escapeHtml(abstract)}</p></div>`);
  parts.push(`<p class="warning">Fallback rendering: ${escapeHtml(reason)}</p>`);
  for (const block of blocks) {
    if (block.kind === 'equation' && block.math?.image) {
      const latex = block.math.latex ? ` data-latex="${escapeHtml(block.math.latex)}"` : '';
      parts.push(`<div class="equation"${latex}><img src="${escapeHtml(block.math.image)}" alt="equation"></div>`);
      continue;
    }
    if (block.kind === 'figure' && block.figure?.image) {
      const caption = translated[(block.figure.caption_block_id)] || block.figure.caption || '';
      parts.push(`<figure><img src="${escapeHtml(block.figure.image)}" alt=""><figcaption>${escapeHtml(caption)}</figcaption></figure>`);
      continue;
    }
    if (block.kind === 'table') {
      const rows = tables[block.id];
      if (Array.isArray(rows) && rows.length) {
        parts.push('<table>' + rows.map((row) => '<tr>' + row.map((cell) => `<td>${escapeHtml(cell)}</td>`).join('') + '</tr>').join('') + '</table>');
      } else if (block.table?.image) {
        parts.push(`<figure><img class="table-image" src="${escapeHtml(block.table.image)}" alt=""><figcaption>${escapeHtml(block.table.caption || '')}</figcaption></figure>`);
      }
      continue;
    }
    if (block.kind === 'reference_heading') {
      parts.push('<h2>References / 参考文献</h2>');
      continue;
    }
    if (block.kind === 'reference') {
      parts.push(`<p style="font-size:.85em">${escapeHtml(block.text)}</p>`);
      continue;
    }
    if (block.kind === 'caption') {
      const text = translated[block.id] || block.text;
      parts.push(`<p style="font-size:.9em;color:#555">${escapeHtml(text)}</p>`);
      continue;
    }
    if (block.kind === 'toc_entry') {
      const text = translated[block.id] || block.text;
      const number = String(block.number ?? '').trim();
      const tocPage = String(block.toc_page ?? '').trim();
      const prefix = number ? `${escapeHtml(number)} ` : '';
      const suffix = tocPage ? ` …… ${escapeHtml(tocPage)}` : '';
      parts.push(`<p style="margin:.2em 0">${prefix}${escapeHtml(text)}${suffix}</p>`);
      continue;
    }
    if (!block.text) continue;
    const text = translated[block.id] || block.text;
    const escaped = escapeHtml(text);
    if (block.kind === 'title') parts.push(`<h2>${escaped}</h2>`);
    else if (block.kind === 'heading') parts.push(`<h2>${escaped}</h2>`);
    else parts.push(`<p>${escaped}</p>`);
  }
  parts.push(`<script src="${KATEX_BASE}katex.min.js"></script><script src="${KATEX_BASE}contrib/auto-render.min.js"></script>`);
  parts.push(`<script>try{renderMathInElement(document.body,{delimiters:[{left:'\\\\(',right:'\\\\)',display:false},{left:'\\\\[',right:'\\\\]',display:true}]});}catch(e){}
document.querySelectorAll('.equation[data-latex]').forEach(function(box){try{var span=document.createElement('span');katex.render(box.getAttribute('data-latex'),span,{displayMode:true,throwOnError:true});box.replaceChildren(span);}catch(e){}});</script>`);
  parts.push('</body></html>');
  const file = path.join(jobDir, 'translated.html');
  await fsp.writeFile(file, parts.join('\n'), 'utf8');
  await writeJson(path.join(jobDir, 'render-meta.json'), {
    html: 'translated.html',
    pdf: null,
    md: null,
    katex_base: KATEX_BASE,
    fallback: true,
    reason,
  });
  return { html: 'translated.html', pdf: null, md: null, fallback: true, reason };
}

export function summarizeExtraction(extraction) {
  const counts = {};
  for (const block of extraction.blocks ?? []) counts[block.kind] = (counts[block.kind] ?? 0) + 1;
  return {
    pages: extraction.source?.page_count ?? 0,
    blocks: extraction.blocks?.length ?? 0,
    counts,
    equations: (extraction.blocks ?? []).filter((block) => block.kind === 'equation').length,
    figures: (extraction.blocks ?? []).filter((block) => block.kind === 'figure').length,
    tables: (extraction.blocks ?? []).filter((block) => block.kind === 'table').length,
    title: extraction.source?.title ?? '',
    authors: extraction.source?.authors ?? [],
    warnings: extraction.source?.warnings ?? [],
  };
}

const SECTION_NUMBER = /^\s*(\d+(?:\.\d+){0,4})[.:、]?\s*$/;
const SECTION_PREFIX = /^\s*(\d+(?:\.\d+){0,4})[.:、]?\s+(.+)$/;

/** Read a PNG's intrinsic pixel size from its IHDR chunk. */
function pngSize(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 24) return undefined;
  if (buffer.toString('ascii', 1, 4) !== 'PNG') return undefined;
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

function orientationOf(width, height) {
  if (!width || !height) return 'unknown';
  if (height > width * 1.04) return 'portrait';
  if (width > height * 1.04) return 'landscape';
  return 'square';
}

/**
 * Freeze every figure/table crop into a stable, indexed asset and write
 * assets/manifest.json. The bytes are copied unchanged (sha256 recorded), so the
 * translated document can reference the original visual by index rather than
 * reconstructing it. Orientation is recorded from the intrinsic PNG size and
 * never inferred from the layout that happens to fit.
 */
export async function freezeFigureTableAssets(jobDir, extraction) {
  const assetsRoot = path.join(jobDir, 'assets');
  const lockedRoot = path.join(assetsRoot, 'locked');
  await fsp.mkdir(lockedRoot, { recursive: true });
  const assets = [];
  let cursor = 0;
  for (const block of extraction.blocks ?? []) {
    const container = block.kind === 'figure' ? block.figure : block.kind === 'table' ? block.table : undefined;
    if (!container || typeof container.image !== 'string' || !container.image) continue;
    const source = ensureInside(jobDir, path.join(jobDir, container.image));
    if (!source) continue;
    const sourceImage = container.image;
    let bytes;
    try {
      bytes = await fsp.readFile(source);
    } catch {
      continue;
    }
    if (bytes.length === 0) continue;
    cursor += 1;
    const kind = block.kind === 'figure' ? 'figure' : 'table';
    const id = `${kind === 'figure' ? 'fig' : 'tab'}-${String(cursor).padStart(3, '0')}`;
    const filename = `asset-${String(cursor).padStart(3, '0')}-${id}.png`;
    const lockedRel = `assets/locked/${filename}`;
    await fsp.writeFile(path.join(jobDir, lockedRel), bytes);
    const size = pngSize(bytes) ?? {
      width: Number(container.width) || undefined,
      height: Number(container.height) || undefined,
    };
    const orientation = orientationOf(size.width, size.height);
    const rotation = Number(container.rotation ?? block.rotation ?? 0) || 0;
    container.image = lockedRel;
    container.asset_index = cursor;
    container.asset_id = id;
    container.orientation = orientation;
    container.rotation = rotation;
    container.width = size.width;
    container.height = size.height;
    if (kind === 'table') {
      // The output must show the untouched table crop. Drop any reconstructed
      // cell grid so no renderer can silently replace it with a lossy rebuild.
      container.html = '';
      container.rows = [];
    }
    block.asset_index = cursor;
    block.asset_id = id;
    assets.push({
      index: cursor,
      id,
      kind,
      blockId: block.id,
      page: block.page,
      bbox: block.bbox,
      sourceImage,
      lockedImage: lockedRel,
      width: size.width,
      height: size.height,
      orientation,
      rotation,
      sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
      captionBlockId: container.caption_block_id ?? null,
    });
  }
  const manifest = {
    version: 1,
    generatedAt: nowIso(),
    source: extraction.source?.path ?? '',
    pageCount: extraction.source?.page_count ?? 0,
    policy: 'original-crop-preserved; renderer must insert by index and preserve orientation',
    assets,
  };
  await writeJson(path.join(assetsRoot, 'manifest.json'), manifest);
  return manifest;
}

/**
 * Tidy extractor output before translation/rendering:
 *  - merge section numbers split into their own paragraph/heading block into the
 *    following heading (renderers preserve explicit numbers, and a bare "3.2"
 *    block otherwise becomes a stray heading);
 *  - set heading level from the dotted number;
 *  - drop a paragraph that duplicates an adjacent caption (a common artefact
 *    when the figure/table caption is emitted both as body text and caption).
 * Ids are preserved so translation and assets keep lining up.
 */
export function normalizeExtraction(extraction) {
  const blocks = (extraction.blocks ?? []).map((block) => ({ ...block }));
  const removed = new Set();
  const isHeadingLike = (block) => block && ['heading', 'paragraph', 'other'].includes(block.kind);
  for (let index = 0; index < blocks.length; index += 1) {
    const block = blocks[index];
    if (!block || removed.has(index)) continue;
    if (['figure', 'table', 'equation', 'toc_entry'].includes(block.kind)) continue;
    const bare = String(block.text ?? '').trim();
    const match = SECTION_NUMBER.exec(bare);
    if (!match) continue;
    // Find the immediately following heading, allowing one empty/removed block.
    let nextIndex = index + 1;
    while (nextIndex < blocks.length && (removed.has(nextIndex) || !String(blocks[nextIndex].text ?? '').trim())) nextIndex += 1;
    const next = blocks[nextIndex];
    if (!next || next.kind !== 'heading') continue;
    next.number = next.number || match[1];
    next.level = Math.min(6, match[1].split('.').length);
    removed.add(index);
  }
  for (const block of blocks) {
    if (!block || block.kind !== 'heading') continue;
    const text = String(block.text ?? '').trim();
    const prefixed = SECTION_PREFIX.exec(text);
    if (prefixed) {
      block.number = block.number || prefixed[1];
      block.text = prefixed[2].trim();
      block.level = Math.min(6, prefixed[1].split('.').length);
    } else if (block.number) {
      block.level = block.level || Math.min(6, String(block.number).split('.').length);
    }
  }
  // The abstract region on page 1 sometimes absorbs the author-footnote lines
  // that sit directly below it. Trim them so the abstract card stays an abstract.
  for (const block of blocks) {
    if (!block || block.kind !== 'abstract') continue;
    const text = String(block.text ?? '');
    const marker = text.search(/(?:∗|\*|†|‡)\s*(?:Equal contribution|Work performed|Corresponding author|These authors)/i);
    if (marker > 120) {
      block.text = text.slice(0, marker).trim();
      if (extraction.source?.abstract) {
        const sourceMarker = String(extraction.source.abstract).search(/(?:∗|\*|†|‡)\s*(?:Equal contribution|Work performed)/i);
        if (sourceMarker > 120) extraction.source.abstract = String(extraction.source.abstract).slice(0, sourceMarker).trim();
      }
    }
  }
  // Orphan single-symbol inline-math blocks are layout artefacts: a wrapped
  // projection/subscript is pulled out of the surrounding paragraph as its own
  // block (e.g. two stray "\(i\)" lines). Drop them when they sit between real
  // text blocks; the surrounding paragraph already carries the formula.
  const ORPHAN_MATH = /^\s*\\\([A-Za-z0-9]{1,3}\\\)\s*$/;
  let orphanMath = 0;
  for (let index = 0; index < blocks.length; index += 1) {
    const block = blocks[index];
    if (!block || removed.has(index) || !['paragraph', 'other'].includes(block.kind)) continue;
    if (!ORPHAN_MATH.test(String(block.text ?? ''))) continue;
    const previous = blocks[index - 1];
    const next = blocks[index + 1];
    const hasText = (candidate) => candidate && String(candidate.text ?? '').trim().length > 20;
    if (hasText(previous) && hasText(next)) {
      removed.add(index);
      orphanMath += 1;
    }
  }
  if (orphanMath) extraction.source?.warnings?.push?.(`dropped ${orphanMath} orphan math fragment block(s)`);
  const captionTexts = new Map();
  for (let index = 0; index < blocks.length; index += 1) {
    const block = blocks[index];
    if (block && block.kind === 'caption') captionTexts.set(index, String(block.text ?? '').trim());
  }
  for (let index = 0; index < blocks.length; index += 1) {
    const block = blocks[index];
    if (!block || block.kind !== 'paragraph' || removed.has(index)) continue;
    const text = String(block.text ?? '').trim();
    if (!text) continue;
    for (const [captionIndex, captionText] of captionTexts) {
      if (!captionText || captionText !== text) continue;
      if (Math.abs(captionIndex - index) <= 2) {
        removed.add(index);
        break;
      }
    }
  }
  extraction.blocks = blocks.filter((block, index) => !removed.has(index) && block);
  extraction.source = {
    ...(extraction.source ?? {}),
    warnings: [...(extraction.source?.warnings ?? []), ...(removed.size ? [`normalized ${removed.size} duplicate/number block(s)`] : [])],
  };
  return extraction;
}

export async function collectJobOutputs(jobDir) {
  const names = [
    'translated.html',
    'translated.print.html',
    'translated.pdf',
    'translated.md',
    'translations.json',
    'assets/manifest.json',
    'extraction.json',
    'render-meta.json',
    'vision-equations.json',
    'qa-report.json',
  ];
  const files = {};
  for (const name of names) {
    if (await pathExists(path.join(jobDir, name))) files[name] = name;
  }
  return files;
}

export function sourceDisplayName(sourcePath) {
  return safeName(path.basename(sourcePath), 'paper.pdf');
}

/* --------------------------------------------------------- quality gate (QA) */

/** Kinds that must exist in the target language (mirrors lib/llm.js). */
const QA_TRANSLATABLE_KINDS = new Set(['title', 'abstract', 'heading', 'paragraph', 'caption', 'other', 'toc_entry']);
const QA_PAGE_BATCH_SIZE = 4;
// PT-04 integration tuning: high-reasoning page batches cost ~48 s each; with
// 4 concurrent requests a 92-page paper needs ~23 batches (~6 waves).  The
// wall-clock budget stays below the 300 s stage target; pages not inspected
// before it are skipped with a warning (degraded `warn`, never blocked).
const QA_PAGE_CONCURRENCY = 4;
const QA_VISION_BUDGET_MS = 280000;
const QA_MAX_PDF_PAGES = 400;
const QA_DPI = 120;
// Inline-math sanity patterns (warn level): KaTeX happily parses LaTeX with
// empty groups / missing operands (`\((_{1},_{1}),\cdots\)`), which is exactly
// the unreadable output class the user reported.  These patterns surface that
// regression in qa-report without blocking the reader.
const QA_INLINE_SUSPICIOUS_PATTERNS = [
  { code: 'empty_group', test: /[_^]\s*\{\s*\}/ },
  { code: 'empty_span', test: /^\s*$/ },
  { code: 'leading_separator', test: /^[\s)\]},;:.]/ },
  // A script (`_`/`^`) with no base: at the start of the span or right after an
  // operator/comma/opening delimiter.  `x_{i}^{n}` (chained scripts) and
  // `f(x)^2`/`{ab}^2` (grouped base) are legitimate and must not flag.
  { code: 'script_without_base', test: /(?:^|[(,=+\-*/<>|&:;])\s*[_^]/ },
  { code: 'empty_argument', test: /,\s*,|,\s*$/ },
];

function relPagePath(jobDir, name) {
  return path.join(jobDir, 'page-images', name);
}

function asNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : 0;
}

/** Deterministic check 1: every display equation has KaTeX-parseable LaTeX. */
function checkDisplayEquations(extraction) {
  const blocks = (extraction.blocks ?? []).filter((block) => block && block.kind === 'equation');
  const failures = [];
  const warnings = [];
  let imageFallback = 0;
  for (const block of blocks) {
    const latex = String(block.math?.latex ?? '').trim();
    if (!latex) {
      // P2 revise: an equation kept as its original crop image is a WARN-level
      // defect (the renderer prints the crop), not a blocked empty equation.
      if (String(block.math?.image ?? '').trim()) {
        imageFallback += 1;
        warnings.push({
          blockId: block.id,
          page: block.page ?? null,
          code: 'image_fallback',
          detail: 'display equation has no LaTeX body; the original crop image is used instead',
        });
        continue;
      }
      failures.push({ blockId: block.id, page: block.page ?? null, code: 'empty_latex', detail: 'display equation has no LaTeX body and no crop image' });
      continue;
    }
    const parse = katexParse(latex, { displayMode: true });
    if (!parse.ok) {
      failures.push({ blockId: block.id, page: block.page ?? null, code: 'katex_parse_error', detail: parse.error });
    }
  }
  return { id: 'equations', level: 'blocked', checked: blocks.length, imageFallback, failures, warnings };
}

/**
 * Deterministic check 2: untranslated rate <= 2% and no 2+ consecutive blocks.
 *
 * Only blocks that pass the shared "must translate" predicate count: pseudo-code
 * lines, figure/table label rows and pure math fragments are verbatim-like
 * extraction artefacts, never untranslated prose.  Exported so tests can
 * recompute the same numbers directly.
 */
export function evaluateUntranslatedCoverage(extraction, translations) {
  const rawIds = new Set((translations?.meta?.untranslatedIds ?? []).map(String));
  const blocks = (extraction.blocks ?? []).filter(
    (block) => block && block.id && isProseTranslatableBlock(block.text, block.kind),
  );
  const untranslatedIds = new Set([...rawIds].filter((id) => blocks.some((block) => String(block.id) === id)));
  const failures = [];
  let longestRun = 0;
  let run = 0;
  for (const block of blocks) {
    if (untranslatedIds.has(String(block.id))) {
      run += 1;
      longestRun = Math.max(longestRun, run);
    } else {
      run = 0;
    }
  }
  const count = blocks.filter((block) => untranslatedIds.has(String(block.id))).length;
  const rate = blocks.length ? count / blocks.length : 0;
  if (rate > 0.02) {
    failures.push({ code: 'untranslated_rate', detail: `${count}/${blocks.length} blocks (${(rate * 100).toFixed(1)}%) are untranslated; limit is 2%` });
  }
  if (longestRun >= 2) {
    failures.push({ code: 'untranslated_run', detail: `a run of ${longestRun} consecutive blocks is untranslated` });
  }
  return {
    id: 'untranslated',
    level: 'blocked',
    checked: blocks.length,
    untranslated: count,
    rate,
    longestRun,
    verbatimExcluded: (extraction.blocks ?? []).filter((block) => block && QA_TRANSLATABLE_KINDS.has(String(block.kind)) && String(block.text ?? '').trim() && !isProseTranslatableBlock(block.text, block.kind)).length,
    failures,
    warnings: [],
  };
}

function checkUntranslated(extraction, translations) {
  return evaluateUntranslatedCoverage(extraction, translations);
}

/** Deterministic check 3: no raw \\( \\) / \\[ \\] residue in translated prose. */
function checkMathResidue(translations) {
  const blocks = translations?.blocks && typeof translations.blocks === 'object' ? translations.blocks : {};
  const failures = [];
  let checked = 0;
  for (const [blockId, raw] of Object.entries(blocks)) {
    const text = typeof raw === 'string' ? raw : '';
    if (!text) continue;
    checked += 1;
    let malformed = 0;
    const rest = text
      .replace(/\\\(([\s\S]*?)\\\)/g, (match, inner) => {
        const parse = katexParse(inner, { displayMode: false });
        if (!parse.ok) malformed += 1;
        return ' ';
      })
      .replace(/\\\[([\s\S]*?)\\\]/g, (match, inner) => {
        const parse = katexParse(inner, { displayMode: true });
        if (!parse.ok) malformed += 1;
        return ' ';
      });
    if (malformed > 0) {
      failures.push({ blockId, code: 'inline_katex_error', detail: `${malformed} inline math span(s) fail KaTeX parsing` });
    }
    if (/\\\(|\\\[|\\\)|\\\]/.test(rest)) {
      failures.push({ blockId, code: 'unrendered_math_delimiter', detail: 'unpaired/unrendered math delimiters remain in the translated text' });
    } else if (/\\mathrm\s*\{/.test(rest)) {
      failures.push({ blockId, code: 'raw_mathrm', detail: 'raw \\mathrm{...} formatting directives remain outside math delimiters' });
    }
  }
  return { id: 'math-residue', level: 'blocked', checked, failures };
}

/**
 * Deterministic check 3b (WARN level): inline math that KaTeX parses but that
 * renders unreadably (empty groups, missing operands, dangling separators, e.g.
 * `\((_{1},_{1}),\cdots\)`).  This is a regression net for the Unicode
 * math-letter/glyph-mapping class: it never blocks the reader, only warns.
 */
function checkInlineMathSanity(translations) {
  const blocks = translations?.blocks && typeof translations.blocks === 'object' ? translations.blocks : {};
  const failures = [];
  let checked = 0;
  for (const [blockId, raw] of Object.entries(blocks)) {
    const text = typeof raw === 'string' ? raw : '';
    if (!text.includes('\\(') && !text.includes('\\[')) continue;
    const spans = [];
    for (const match of text.matchAll(/\\\(([\s\S]*?)\\\)/g)) spans.push(match[1]);
    for (const match of text.matchAll(/\\\[([\s\S]*?)\\\]/g)) spans.push(match[1]);
    for (const inner of spans) {
      checked += 1;
      const codes = QA_INLINE_SUSPICIOUS_PATTERNS.filter((pattern) => pattern.test.test(inner)).map((pattern) => pattern.code);
      if (codes.length === 0) continue;
      failures.push({
        blockId,
        code: codes[0],
        detail: `inline math looks incomplete (${codes.join(', ')}): ${String(inner).replace(/\s+/g, ' ').trim().slice(0, 120)}`,
      });
      if (failures.length >= 60) break;
    }
    if (failures.length >= 60) break;
  }
  return { id: 'inline-suspicious', level: 'warn', checked, failures };
}

/** Deterministic check 4: manifest figure/table crops are inserted once each. */
async function checkAssetInsertion(jobDir, manifest) {
  const assets = Array.isArray(manifest?.assets) ? manifest.assets : [];
  const printHtml = await readIfExists(path.join(jobDir, 'translated.print.html'));
  const html = printHtml ?? (await readIfExists(path.join(jobDir, 'translated.html'))) ?? '';
  const source = printHtml ? 'translated.print.html' : (html ? 'translated.html' : '');
  const failures = [];
  const missing = [];
  let inserted = 0;
  for (const asset of assets) {
    const reference = String(asset?.lockedImage ?? '');
    if (!reference) continue;
    const occurrences = html.split(reference).length - 1;
    inserted += occurrences;
    if (occurrences === 0) missing.push(reference);
  }
  if (assets.length === 0) {
    // No figures/tables to insert: the check is vacuously satisfied.
  } else if (!source) {
    failures.push({ code: 'render_html_missing', detail: 'no rendered HTML is available to verify figure/table insertion' });
  } else if (missing.length) {
    failures.push({
      code: 'asset_missing',
      detail: `${missing.length}/${assets.length} manifest crop(s) are not inserted (${missing.slice(0, 4).join(', ')}); inserted ${inserted}`,
    });
  } else if (inserted < assets.length) {
    failures.push({ code: 'asset_count', detail: `${inserted} crop reference(s) inserted for ${assets.length} manifest asset(s)` });
  }
  return { id: 'assets', level: 'warn', checked: assets.length, inserted, failures };
}

/** Deterministic check 5: render products (HTML required; print HTML/PDF warn). */
async function checkRenderArtifacts(jobDir, renderMeta) {
  const html = await pathExists(path.join(jobDir, 'translated.html'));
  const printHtml = await pathExists(path.join(jobDir, 'translated.print.html'));
  const pdf = await pathExists(path.join(jobDir, 'translated.pdf'));
  const failures = [];
  if (!html) failures.push({ code: 'html_missing', detail: 'translated.html does not exist; the document is not readable' });
  if (!printHtml) failures.push({ code: 'print_html_missing', detail: 'translated.print.html was not emitted by the renderer' });
  if (!pdf) failures.push({ code: 'pdf_missing', detail: 'translated.pdf does not exist (Chromium PDF step failed)' });
  if (renderMeta?.fallback) {
    failures.push({ code: 'render_fallback', detail: 'the Python renderer failed and the built-in fallback HTML was used; it is not a readable document' });
  }
  return {
    id: 'artifacts',
    // Lead decision (PT-04): a render fallback is NOT readable — the gate is
    // blocked so the reader never auto-opens the fallback page.  Missing
    // translated.html is equally hard; the other failures only warn.
    level: (!html || renderMeta?.fallback) ? 'blocked' : 'warn',
    checked: 3,
    html,
    printHtml,
    pdf,
    fallback: Boolean(renderMeta?.fallback),
    failures,
  };
}

async function readIfExists(file) {
  try {
    return await fsp.readFile(file, 'utf8');
  } catch {
    return null;
  }
}

/** Pages to inspect for the visual QA pass. */
function visionTargetPages(mode, pageCount, deterministicFailures) {
  const all = Array.from({ length: pageCount }, (_, index) => index + 1);
  if (mode === 'full') return all;
  const picked = new Set();
  const add = (page) => {
    const value = Number(page);
    if (Number.isFinite(value) && value >= 1 && value <= pageCount) picked.add(Math.round(value));
  };
  for (const page of [1, 2, 3]) add(page);
  const middle = Math.max(1, Math.floor(pageCount / 2));
  for (const page of [middle - 1, middle, middle + 1]) add(page);
  for (const page of [pageCount - 2, pageCount - 1, pageCount]) add(page);
  for (const failure of deterministicFailures) {
    if (failure?.page) add(failure.page);
    if (failure?.blockId) {
      // Deterministic failures without a page are checked on the first page.
      add(1);
    }
  }
  return [...picked].sort((a, b) => a - b);
}

/** Run `python/pages_to_png.py` and map page -> PNG path (real page renders). */
async function renderPageImages(ctx, { python, pluginDir, jobDir, pages, signal, log, baseDir = 'page-images' }) {
  const script = path.join(pluginDir, 'python', 'pages_to_png.py');
  if (!(await pathExists(script))) {
    return { available: false, reason: 'python/pages_to_png.py is missing', files: new Map() };
  }
  const pdf = path.join(jobDir, 'translated.pdf');
  if (!(await pathExists(pdf))) return { available: false, reason: 'translated.pdf is missing', files: new Map() };
  const files = new Map();
  // The CLI accepts an explicit page list ("1,3,5-7"); chunk it so the command
  // line stays short on a very long paper.  One output directory per invocation
  // keeps earlier results if the CLI ever decides to clean its target.
  const CHUNK = 60;
  const chunks = [];
  for (let index = 0; index < pages.length; index += CHUNK) chunks.push(pages.slice(index, index + CHUNK));
  for (let index = 0; index < chunks.length; index += 1) {
    const chunk = chunks[index];
    const outDir = chunks.length === 1 ? path.join(jobDir, baseDir) : path.join(jobDir, baseDir, `batch-${index + 1}`);
    const argv = [python, script, pdf, outDir, '--pages', chunk.join(','), '--dpi', String(QA_DPI), '--quiet'];
    log?.(`qa: rendering ${chunk.length} page image(s) with ${path.basename(script)} (dpi ${QA_DPI})`);
    try {
      await runCommand(ctx, {
        argv,
        cwd: jobDir,
        signal,
        timeoutMs: 120000,
        label: `page images (${chunk.length} page(s))`,
        log: (line) => log?.(line),
      });
    } catch (error) {
      return { available: false, reason: `pages_to_png failed: ${String(error?.message ?? error).slice(0, 400)}`, files };
    }
    let names = [];
    try {
      names = (await fsp.readdir(outDir)).filter((name) => /\.png$/i.test(name)).sort();
    } catch (error) {
      return { available: false, reason: `page image directory is unreadable: ${String(error?.message ?? error).slice(0, 300)}`, files };
    }
    // The CLI writes <prefix>-<NNN>.png (1-based page number, zero padded).
    const byName = new Map();
    for (const name of names) {
      const match = name.match(/(\d+)(?=\.png$)/i) ?? name.match(/(\d+)/);
      if (!match) continue;
      const page = Number(match[1]);
      if (chunk.includes(page)) byName.set(page, path.join(outDir, name));
    }
    if (byName.size === names.length) {
      for (const [page, file] of byName) if (!files.has(page)) files.set(page, file);
    } else {
      names.forEach((name, nameIndex) => {
        const page = chunk[nameIndex];
        if (page !== undefined && !files.has(page)) files.set(page, path.join(outDir, name));
      });
    }
  }
  return { available: true, reason: '', files };
}

/** Deterministic failure pages, used to add them to the sample QA set. */
function deterministicFailurePages(checks) {
  const pages = [];
  for (const check of checks) {
    for (const failure of check.failures ?? []) {
      if (failure.page) pages.push({ page: failure.page, blockId: failure.blockId });
      else if (failure.blockId) pages.push({ blockId: failure.blockId });
    }
  }
  return pages;
}

/**
 * Run the PT-04 quality gate (contract §4).
 *
 * Deterministic checks 1-4 plus render-product check 5 always run; visual page
 * inspection runs when a PDF, an image-capable route and `python/pages_to_png.py`
 * are all available.  Any QA exception is logged and degrades the gate to
 * `warn`; it never fails the job.  Writes `qa-report.json` into the job dir.
 *
 * @returns {Promise<{report:object, qualityGate:{status:string, checked:number, issues:number}}>}
 */
export async function runQualityGate(ctx, route, options = {}) {
  const {
    python,
    pluginDir,
    jobDir,
    extraction,
    translations,
    manifest,
    renderMeta = null,
    qaMode = 'full',
    signal,
    log,
    pageProgress,
  } = options;
  const startedAt = Date.now();
  const mode = ['full', 'sample', 'off'].includes(String(qaMode)) ? String(qaMode) : 'full';
  const deterministicChecks = [];
  const warnings = [];
  try {
    deterministicChecks.push(checkDisplayEquations(extraction));
    deterministicChecks.push(checkUntranslated(extraction, translations));
    deterministicChecks.push(checkMathResidue(translations));
    deterministicChecks.push(checkInlineMathSanity(translations));
    deterministicChecks.push(await checkAssetInsertion(jobDir, manifest));
    deterministicChecks.push(await checkRenderArtifacts(jobDir, renderMeta));
  } catch (error) {
    warnings.push(`quality gate deterministic checks crashed: ${String(error?.message ?? error).slice(0, 600)}`);
    log?.(warnings[warnings.length - 1]);
  }
  for (const check of deterministicChecks) {
    if (check.failures?.length) {
      log?.(`qa check ${check.id}: ${check.failures.length} problem(s) — ${check.failures[0]?.detail ?? ''}`);
    } else if (check.warnings?.length) {
      log?.(`qa check ${check.id}: ok with ${check.warnings.length} warning(s) — ${check.warnings[0]?.detail ?? ''}`);
    } else {
      log?.(`qa check ${check.id}: ok (${check.checked ?? 0} checked)`);
    }
  }
  const vision = {
    mode,
    available: false,
    pagesChecked: 0,
    requests: 0,
    issues: [],
    skippedReason: null,
    elapsedMs: 0,
  };
  const pageCount = Math.min(
    QA_MAX_PDF_PAGES,
    Math.max(1, asNumber(renderMeta?.pdf_pages ?? renderMeta?.pages ?? renderMeta?.page_count ?? extraction?.source?.page_count ?? 1)),
  );
  if (mode === 'off') {
    vision.skippedReason = 'qaMode=off';
  } else {
    const visionStartedAt = Date.now();
    try {
      const pdf = path.join(jobDir, 'translated.pdf');
      if (!(await pathExists(pdf))) {
        vision.skippedReason = 'translated.pdf is missing; visual QA requires the printed PDF';
      } else {
        const capability = options.visionCapability ?? await probeVisionCapability(ctx, route).catch(() => null);
        if (!capability?.supportsImage) {
          vision.skippedReason = 'the configured model route does not accept image input; deterministic checks only';
        } else if (!(await pathExists(path.join(pluginDir, 'python', 'pages_to_png.py')))) {
          vision.skippedReason = 'python/pages_to_png.py is missing; visual QA skipped (deterministic checks only)';
        } else {
          const deterministicFailures = deterministicFailurePages(deterministicChecks);
          const targets = visionTargetPages(mode, pageCount, deterministicFailures);
          const rendered = await renderPageImages(ctx, {
            python, pluginDir, jobDir, pages: targets, signal, log,
          });
          if (!rendered.available) {
            vision.skippedReason = rendered.reason;
          } else {
            const pageFiles = [...rendered.files.entries()]
              .filter(([page]) => targets.includes(page))
              .sort((a, b) => a[0] - b[0]);
            if (pageFiles.length === 0) {
              vision.skippedReason = 'page image rendering produced no usable PNG';
            } else {
              vision.available = true;
              const batches = [];
              for (let index = 0; index < pageFiles.length; index += QA_PAGE_BATCH_SIZE) {
                batches.push(pageFiles.slice(index, index + QA_PAGE_BATCH_SIZE));
              }
              let pagesDone = 0;
              let aborted = null;
              // The budget clock starts after page rendering so PNG generation
              // cannot steal the inspection window; QA total stays ~render +
              // 280 s < the 300 s stage target.
              const visionLoopStartedAt = Date.now();
              await Promise.all(Array.from({ length: Math.min(QA_PAGE_CONCURRENCY, batches.length) }, async () => {
                while (true) {
                  if (aborted || signal?.aborted) return;
                  const batch = batches.shift();
                  if (!batch) return;
                  if (Date.now() - visionLoopStartedAt > QA_VISION_BUDGET_MS) {
                    aborted = `visual QA budget (${Math.round(QA_VISION_BUDGET_MS / 1000)}s) reached; ${pageFiles.length - vision.pagesChecked} page(s) were not inspected`;
                    return;
                  }
                  const pages = [];
                  for (const [page, file] of batch) {
                    try {
                      pages.push({ page, data: await fsp.readFile(file), mediaType: 'image/png', name: path.basename(file) });
                    } catch (error) {
                      warnings.push(`qa: page ${page} image is unreadable (${String(error?.message ?? error).slice(0, 200)})`);
                    }
                  }
                  if (!pages.length) continue;
                  vision.requests += 1;
                  try {
                    const result = await inspectPagesVision(ctx, route, pages, {
                      maxTokens: 8192,
                      reasoningEffort: 'high',
                      signal,
                      log,
                    });
                    vision.issues.push(...(result.issues ?? []));
                    log?.(
                      `qa vision batch: pages ${pages.map((page) => page.page).join(', ')} -> ` +
                      `${result.issues?.length ?? 0} issue(s), ${Number(result.latencyMs) || 0} ms ` +
                      `(totals: ${vision.pagesChecked} page(s), ${vision.issues.length} issue(s))`,
                    );
                  } catch (error) {
                    if (signal?.aborted) return;
                    warnings.push(`qa: visual inspection failed for pages ${pages.map((page) => page.page).join(', ')}: ${String(error?.message ?? error).slice(0, 400)}`);
                    log?.(warnings[warnings.length - 1]);
                  }
                  pagesDone += batch.length;
                  vision.pagesChecked += pages.length;
                  pageProgress?.(pagesDone, pageFiles.length);
                }
              }));
              if (aborted) {
                warnings.push(aborted);
                vision.skippedReason = aborted;
              }
            }
          }
        }
      }
    } catch (error) {
      vision.skippedReason = `visual QA crashed: ${String(error?.message ?? error).slice(0, 600)}`;
      log?.(vision.skippedReason);
    }
    vision.elapsedMs = Date.now() - visionStartedAt;
  }
  const blockedChecks = deterministicChecks.filter((check) => check.level === 'blocked' && check.failures?.length);
  const warnChecks = deterministicChecks.filter(
    (check) => check.level !== 'blocked' && (check.failures?.length || check.warnings?.length),
  );
  // P2 revise: equations rendered from their original crop image are warnings.
  const imageFallbackCount = deterministicChecks.reduce((sum, check) => sum + (check.imageFallback ?? 0), 0);
  // Contract §4: when the visual pass is unavailable/skipped, the gate degrades
  // to the deterministic checks + a warning — it never blocks, but it is not a
  // clean "passed" either.
  const visionDegraded = mode !== 'off' && vision.available !== true;
  let status = 'passed';
  if (blockedChecks.length) status = 'blocked';
  else if (warnChecks.length || imageFallbackCount > 0 || warnings.length || visionDegraded || (mode !== 'off' && vision.issues.length > 0)) status = 'warn';
  const issues = deterministicChecks.reduce(
    (sum, check) => sum + (check.failures?.length ?? 0) + (check.warnings?.length ?? 0),
    0,
  ) + vision.issues.length;
  const checked = deterministicChecks.reduce((sum, check) => sum + (check.checked ?? 0), 0) + vision.pagesChecked;
  const reasons = [
    ...blockedChecks.flatMap((check) => (check.failures ?? []).map((failure) => `[blocked:${check.id}] ${failure.detail ?? failure.code}`)),
    ...warnChecks.flatMap((check) => (check.failures ?? []).map((failure) => `[warn:${check.id}] ${failure.detail ?? failure.code}`)),
    ...warnChecks.flatMap((check) => (check.warnings ?? []).map((warning) => `[warn:${check.id}] ${warning.detail ?? warning.code}`)),
    ...(mode !== 'off' && vision.issues.length ? [`[warn:vision] ${vision.issues.length} visual issue(s) on ${vision.pagesChecked} inspected page(s)`] : []),
    ...warnings.map((warning) => `[warn:qa] ${warning}`),
  ];
  if (vision.skippedReason && vision.available === false && mode !== 'off') {
    reasons.push(`[warn:qa] visual QA skipped: ${vision.skippedReason}`);
  }
  const report = {
    version: 1,
    generatedAt: nowIso(),
    mode,
    status,
    deterministic: {
      status: blockedChecks.length ? 'blocked' : (warnChecks.length ? 'warn' : 'passed'),
      imageFallback: imageFallbackCount,
      checks: deterministicChecks.map((check) => ({
        id: check.id,
        level: check.level,
        pass: !(check.failures?.length),
        checked: check.checked ?? 0,
        ...(check.imageFallback ? { imageFallback: check.imageFallback } : {}),
        failures: (check.failures ?? []).slice(0, 40),
        ...(check.warnings?.length ? { warnings: check.warnings.slice(0, 40) } : {}),
      })),
    },
    vision: {
      available: vision.available,
      mode,
      pagesChecked: vision.pagesChecked,
      requests: vision.requests,
      issues: vision.issues.slice(0, 200),
      skippedReason: vision.skippedReason,
      elapsedMs: vision.elapsedMs,
    },
    warnings: warnings.slice(0, 40),
    reasons: reasons.slice(0, 80),
    elapsedMs: Date.now() - startedAt,
  };
  await writeJson(path.join(jobDir, 'qa-report.json'), report);
  log?.(
    `quality gate: ${status} (${issues} issue(s), ${checked} check(s); ` +
    `deterministic=${report.deterministic.status}, vision=${vision.available ? `${vision.pagesChecked} page(s)` : 'skipped'})`,
  );
  return {
    report,
    qualityGate: { status, checked, issues },
  };
}

export function now() {
  return nowIso();
}
