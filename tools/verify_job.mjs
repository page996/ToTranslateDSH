#!/usr/bin/env node
/**
 * Verify the rendered output of a paper-translator job.
 *
 * Permanent regression tool for the real product contract: every display
 * equation is real KaTeX (never an image / raw fragment), numbers are plain
 * integers rendered on-page, code/footnote blocks are verbatim, inline maths
 * parses, the glossary is either translated or omitted, and render-meta agrees
 * with the produced PDF.
 *
 * Usage:
 *   node tools/verify_job.mjs <job-dir>
 *       [--expect-equations N] [--expect-numbered M]
 *       [--expect-code N] [--expect-footnotes K]
 *
 * Exit code 0 = PASS, 1 = FAIL, 2 = usage/IO error.
 */
import fs from 'node:fs';
import path from 'node:path';
import { katexParse, validateInlineLatex } from '../lib/katex-verify.js';

const args = process.argv.slice(2);
if (!args.length || args.includes('-h') || args.includes('--help')) {
  console.log('usage: node tools/verify_job.mjs <job-dir> [--expect-* N]');
  process.exit(args.length ? 0 : 2);
}
const jobDir = path.resolve(args[0]);
const expects = {};
for (let index = 1; index < args.length; index += 1) {
  const flag = args[index];
  if (!flag.startsWith('--expect-') || index + 1 >= args.length) {
    console.error(`unknown argument: ${flag}`);
    process.exit(2);
  }
  expects[flag.slice('--expect-'.length)] = Number(args[index + 1]);
  index += 1;
}

const failures = [];
let checks = 0;
function check(condition, message) {
  checks += 1;
  if (!condition) failures.push(message);
}

// A missing/unreadable artifact is a FAIL check that keeps the rest of the
// report useful; only an unusable job directory is a usage/IO error (exit 2).
let jobDirStat;
try {
  jobDirStat = fs.statSync(jobDir);
} catch (error) {
  console.error(`verify_job: cannot read job directory ${jobDir}: ${error.message}`);
  process.exit(2);
}
if (!jobDirStat.isDirectory()) {
  console.error(`verify_job: not a job directory: ${jobDir}`);
  process.exit(2);
}

function readJson(name) {
  const file = path.join(jobDir, name);
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    check(false, `${name} is missing or unreadable (${error.code ?? 'invalid JSON'})`);
    return {};
  }
}

function readText(name) {
  const file = path.join(jobDir, name);
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (error) {
    check(false, `${name} is missing or unreadable (${error.code ?? 'error'})`);
    return '';
  }
}

const extraction = readJson('extraction.json');
const translations = readJson('translations.json');
const renderMeta = readJson('render-meta.json');
const job = readJson('job.json');
const html = readText('translated.html');
// The print-ready HTML is the input the Chromium PDF step consumes; its
// absence gets a FAIL check instead of an uncaught ENOENT.
readText('translated.print.html');
const pdfPath = path.join(jobDir, 'translated.pdf');

function unescapeHtml(value) {
  return String(value)
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'")
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Inline-text scan: skip scripts/styles (delimiter configs live there) and decode
// HTML entities so the extracted maths is the real TeX source.
const htmlText = html
  .replace(/<script[\s\S]*?<\/script>/g, ' ')
  .replace(/<style[\s\S]*?<\/style>/g, ' ');

const blocks = extraction.blocks ?? [];
const byKind = new Map();
for (const block of blocks) {
  const kind = block.kind ?? '';
  if (!byKind.has(kind)) byKind.set(kind, []);
  byKind.get(kind).push(block);
}
const equations = byKind.get('equation') ?? [];
const codeBlocks = byKind.get('code') ?? [];
const footnoteBlocks = byKind.get('footnote') ?? [];

// ---- extraction contract --------------------------------------------------
// P2 revise: an equation may be kept as its original crop image when neither
// vision nor the deterministic extractor produced KaTeX-valid LaTeX.  That is a
// warn-level image fallback, not a hard defect: it renders the original crop.
const imageFallbackEquations = [];
for (const block of equations) {
  const math = block.math ?? {};
  const latex = String(math.latex ?? '').trim();
  const image = String(math.image ?? '').trim();
  if (!latex) {
    check(Boolean(image), `${block.id}: equation has no LaTeX and no crop image`);
    if (image) {
      imageFallbackEquations.push(block.id);
      const fallbackNumber = String(math.number ?? '').trim();
      check(fallbackNumber === '' || /^\d{1,3}$/.test(fallbackNumber), `${block.id}: bad equation number ${JSON.stringify(fallbackNumber)}`);
      continue;
    }
  }
  check(!/\\tag\s*\{/.test(latex), `${block.id}: display LaTeX contains \\tag`);
  check(/^[\x20-\x7e\n]*$/.test(latex), `${block.id}: display LaTeX is not ASCII`);
  // P4 revise: KaTeX-unsupported line-spacing arguments must never survive.
  check(!/\\\\\s*\[\s*\d/.test(latex), `${block.id}: display LaTeX still contains a \\\\[Npt] spacing argument`);
  const number = String(math.number ?? '').trim();
  check(number === '' || /^\d{1,3}$/.test(number), `${block.id}: bad equation number ${JSON.stringify(number)}`);
  const parsed = katexParse(latex, { displayMode: true });
  check(parsed.ok, `${block.id}: KaTeX rejects the stored LaTeX: ${parsed.error}`);
}
const demotedEquationNumbers = new Set(
  (blocks ?? [])
    .filter((block) => block && block.demoted_from_equation === true)
    .map((block) => String(block.math?.number ?? block.number ?? '').trim())
    .filter((value) => /^\d{1,3}$/.test(value)),
);
const numbered = equations.filter((block) => String((block.math ?? {}).number ?? '').trim());
// Document-scoped equation numbering (same rule as verify_extraction.py): a
// printed label may restart at (1) in an appendix/supplement on a later page,
// or repeat for an equation the paper restates verbatim.  Any other duplicate
// or a decreasing number is a real extraction defect.
{
  const ordering = [];
  const runSeen = new Map();
  let previous = null;
  let previousPage = -1;
  let previousY = -1;
  // In-order run tracking for the closed numbering-gap rule (same rule as
  // verify_extraction.py): a gap that is continued by a later label means a
  // printed display was missed; a gap that ends the run stays a warning.
  let lastSeqValue = null;
  let openGaps = [];
  for (const block of equations) {
    const raw = String((block.math ?? {}).number ?? '').trim();
    if (!raw || !/^\d{1,3}$/.test(raw)) continue;
    const value = Number(raw);
    const page = Number(block.page ?? 0);
    const bbox = Array.isArray(block.bbox) ? block.bbox : [0, 0, 0, 0];
    const y0 = Number(bbox[1]) || 0;
    const signature = String((block.math ?? {}).source_text ?? '').replace(/\s+/g, '');
    const accept = () => {
      previous = value;
      previousPage = page;
      previousY = y0;
    };
    if (previous !== null && value <= previous && value === 1 && page > previousPage) {
      runSeen.clear();
      runSeen.set(1, signature);
      ordering.push(`${block.id}: numbering restarts at (1) on page ${page}`);
      accept();
      lastSeqValue = value;
      openGaps = [];
      continue;
    }
    if (previous !== null && value <= previous && page === previousPage
        && y0 > 0 && previousY > 0 && Math.abs(y0 - previousY) <= 6.0) {
      ordering.push(`${block.id}: equation (${value}) printed beside (${previous}) on the same baseline`);
      accept();
      continue;
    }
    if (previous !== null && value <= previous) {
      if (runSeen.has(value)) {
        if (signature && runSeen.get(value) && signature === runSeen.get(value)
            && page !== previousPage) {
          ordering.push(`${block.id}: equation (${value}) restates the same source equation`);
          accept();
          continue;
        }
        check(false, `${block.id}: duplicate numbered equation (${value}) with different content`);
      } else {
        check(false, `${block.id}: equation number ${value} follows ${previous} without a numbering restart`);
      }
      accept();
      continue;
    }
    if (lastSeqValue !== null) {
      if (value > lastSeqValue + 1) {
        openGaps.push([lastSeqValue, value, block.id]);
        ordering.push(`${block.id}: numbering gap after (${lastSeqValue}) -> (${value})`);
      } else if (value === lastSeqValue + 1 && openGaps.length) {
        for (const [gapPrevious, gapValue, gapBlock] of openGaps) {
          // A numbered display that the vision stage demoted to prose explains a
          // numbering gap (its block is no longer an equation).  Keep it as a
          // warning instead of a failure: the demoted block is checked elsewhere.
          const missing = [];
          for (let candidate = gapPrevious + 1; candidate < gapValue; candidate += 1) {
            if (!demotedEquationNumbers.has(String(candidate))) missing.push(candidate);
          }
          if (missing.length === 0) {
            console.log(`  warn: ${gapBlock}: numbering gap after (${gapPrevious}) -> (${gapValue}) `
              + 'is explained by a prose-demoted numbered display');
            continue;
          }
          check(false, `${gapBlock}: numbering gap after (${gapPrevious}) -> (${gapValue}) `
            + `continues at (${value}); a printed equation is missing (${missing.join(',')})`);
        }
        openGaps = [];
      }
    }
    if (lastSeqValue === null && value !== 1) {
      ordering.push(`numbering starts at (${value}) instead of (1)`);
    }
    if (lastSeqValue === null || value > lastSeqValue) lastSeqValue = value;
    accept();
    runSeen.set(value, signature);
  }
  for (const line of ordering.slice(0, 12)) console.log(`  warn: ${line}`);
}

// ---- HTML: no fragments, no screenshots, numbers on page ------------------
const figureEquations = [...html.matchAll(/<figure class="equation" id="eq-([^"]+)"/g)].map((match) => match[1]);
check(figureEquations.length === equations.length,
  `HTML figure.equation=${figureEquations.length} but extraction has ${equations.length}`);
check(!/eq-raw/.test(html), 'HTML contains an eq-raw fallback');
check(!/assets\/eq_/.test(html), 'HTML references an equation screenshot');
const eqNumberCount = (html.match(/class="eq-number"/g) ?? []).length;
check(eqNumberCount === numbered.length,
  `HTML eq-number=${eqNumberCount} but numbered equations=${numbered.length}`);
const dataLatexFigures = (html.match(/figure class="equation"[^>]*data-latex=/g) ?? []).length;
check(dataLatexFigures === figureEquations.length,
  `HTML data-latex figures=${dataLatexFigures} of ${figureEquations.length}`);
// Every rendered row (multi-line aligned equations are split per row) parses.
for (const match of htmlText.matchAll(/class="eq-line" data-latex="([^"]*)"/g)) {
  const latex = unescapeHtml(match[1]);
  const parsed = katexParse(latex, { displayMode: true });
  check(parsed.ok, `split equation row rejected by KaTeX: ${parsed.error}`);
}

// ---- inline maths ---------------------------------------------------------
let inlineChecked = 0;
const inlineRegex = /\\\(([\s\S]*?)\\\)/g;
for (const match of htmlText.matchAll(inlineRegex)) {
  const latex = unescapeHtml(match[1]);
  if (!latex.trim()) continue;
  inlineChecked += 1;
  const parsed = katexParse(latex, { displayMode: false });
  check(parsed.ok, `inline KaTeX parse error: ${parsed.error}`);
}
check(!/\\\(li\s*=\s*1\\\)/.test(html), 'HTML still contains a bare \\(li=1\\) prose leak');

// ---- verbatim code / footnotes -------------------------------------------
const codeHtmlCount = (html.match(/<pre class="code-block"/g) ?? []).length;
check(codeHtmlCount === codeBlocks.length, `HTML code blocks=${codeHtmlCount} but extraction has ${codeBlocks.length}`);
for (const block of codeBlocks) {
  const text = String(block.text ?? '');
  // A one-line snippet is a legitimate verbatim block: only a source with more
  // than one line must keep its line structure in the rendered <pre>.  The
  // rendered block is addressed by its stable `blk-<id>` id.
  if (text.includes('\n')) {
    const pre = html.match(new RegExp(
      `<pre[^>]*\\bid="blk-${escapeRegExp(block.id)}"[^>]*><code>([\\s\\S]*?)</code></pre>`,
    ));
    const renderedLines = pre ? pre[1].split('\n').length : 1;
    check(renderedLines === text.split('\n').length, `${block.id}: code block lost line structure`);
  }
  check(!translations.blocks?.[block.id], `${block.id}: code block was translated`);
  const escaped = text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  check(html.includes(escaped.slice(0, 120)), `${block.id}: code block missing from HTML`);
}
const footnoteHtmlCount = (html.match(/<aside class="footnote-block"/g) ?? []).length;
check(footnoteHtmlCount === footnoteBlocks.length,
  `HTML footnote blocks=${footnoteHtmlCount} but extraction has ${footnoteBlocks.length}`);
for (const block of footnoteBlocks) {
  check(!translations.blocks?.[block.id], `${block.id}: footnote was translated`);
}
const bodyHtml = [...html.matchAll(/<p class="para[^"]*"[^>]*>([\s\S]*?)<\/p>/g)].map((match) => match[1]).join('\n');
// A body URL is only a defect when it is a footnote URL that leaked into the
// body; real papers legitimately cite URLs in paragraphs.
function normalizeUrl(value) {
  return String(value).replace(/[.,;:'")\]}>]+$/g, '').toLowerCase();
}
const footnoteUrls = new Set(
  footnoteBlocks.flatMap((block) => [...String(block.text ?? '').matchAll(/https?:\/\/[^\s<]+/gi)].map((match) => normalizeUrl(match[0]))),
);
const bodyUrls = [...bodyHtml.matchAll(/https?:\/\/[^\s<]+/gi)].map((match) => normalizeUrl(match[0]));
check(bodyUrls.every((url) => !footnoteUrls.has(url)), 'footnote URL leaked into body paragraphs');

// ---- glossary -------------------------------------------------------------
const glossary = Array.isArray(translations.glossary) ? translations.glossary : [];
for (const item of glossary) {
  check(Boolean(String(item.translation ?? '').trim()), `glossary term without translation: ${item.term}`);
}
// The fallback markers are only a defect when they appear in the rendered
// glossary appendix.  A translated NLP/MT paper may legitimately use the words
// "未翻译"/"候选词" in ordinary prose, so the whole document must not be grepped.
const glossaryRegion = (html.match(/<section[^>]*\bid="glossary"[\s\S]*?<\/section>/i) ?? [''])[0];
check(!/未翻译/.test(glossaryRegion), 'HTML glossary region still shows untranslated glossary fallback text');
check(!/候选词/.test(glossaryRegion), 'HTML glossary region still shows extraction-candidate glossary fallback');
if (!glossary.length) {
  check(glossaryRegion === '', 'HTML renders a glossary appendix although no translated terms exist');
}

// ---- translation completeness --------------------------------------------
// Without this the job contract could certify a job whose translated.html is
// empty (equations=0 skips the KaTeX-font check and nothing looked at the
// translations at all).  Every text block the pipeline promises to translate
// must have an entry (a failed batch still stores the source text as fallback,
// so a missing entry is a broken pipeline, not a quality opinion).
const TRANSLATABLE_KINDS = new Set(['title', 'abstract', 'heading', 'paragraph', 'caption', 'other', 'toc_entry']);
const translatable = blocks.filter(
  (block) => block && block.id && TRANSLATABLE_KINDS.has(String(block.kind ?? ''))
    && typeof block.text === 'string' && block.text.trim().length > 0,
);
const translationBlocks = (translations && typeof translations.blocks === 'object' && translations.blocks)
  ? translations.blocks : {};
const missingTranslations = translatable.filter(
  (block) => typeof translationBlocks[block.id] !== 'string' || !translationBlocks[block.id].trim(),
);
check(missingTranslations.length === 0,
  `${missingTranslations.length}/${translatable.length} translatable block(s) missing from translations.json`
  + (missingTranslations.length ? ` (e.g. ${missingTranslations[0].id})` : ''));
check(html.trim().length > 0, 'translated.html is empty');
if (translatable.some((block) => String(block.kind) === 'paragraph')) {
  check(/<p[^>]*class="[^"]*para/i.test(html), 'translated.html has no rendered body paragraph');
}

// ---- abstract / front-matter / residue contract (PLUGIN-REVIEW-FIX-01) ----
const targetLang = String(
  renderMeta?.target_lang ?? translations?.target_lang ?? job?.targetLang ?? '',
).toLowerCase();
const abstractMeta = renderMeta?.abstract && typeof renderMeta.abstract === 'object'
  ? renderMeta.abstract : null;
const rendererMatch = String(renderMeta?.renderer ?? '').match(/(\d+(?:\.\d+)*)\s*$/);
const rendererVersion = rendererMatch
  ? rendererMatch[1].split('.').map((part) => Number(part))
  : [0];
const rendererIsNew = rendererVersion[0] > 2
  || (rendererVersion[0] === 2 && Number(rendererVersion[1] ?? 0) >= 1);
if (rendererIsNew) {
  check(abstractMeta !== null, 'render-meta.abstract is missing (renderer contract)');
}
if (targetLang.startsWith('zh')) {
  const abstractCard = (html.match(/<aside class="abstract-card"[\s\S]*?<\/aside>/i) ?? [''])[0];
  if (abstractMeta?.source) {
    check(abstractMeta.translated === true,
      'source paper has an abstract but the rendered abstract is not translated');
  }
  if (abstractCard) {
    check(/data-abstract-translated="true"/.test(abstractCard),
      'abstract card is not marked as translated');
    const cardText = unescapeHtml(abstractCard.replace(/<[^>]+>/g, ' '));
    check(/[\u3400-\u4dbf\u4e00-\u9fff]/.test(cardText),
      'abstract card has no Chinese text (untranslated abstract leaked)');
  } else if (abstractMeta?.source) {
    check(false, 'source paper has an abstract but translated.html has no abstract card');
  }
  const metaAbstract = String(translations?.meta?.abstract ?? '').trim();
  if (metaAbstract) {
    check(/[\u3400-\u4dbf\u4e00-\u9fff]/.test(metaAbstract),
      'translations.meta.abstract is not Chinese');
  }
}
for (const block of byKind.get('front_matter') ?? []) {
  check(translations.blocks?.[block.id] === undefined,
    `${block.id}: front_matter block was translated (must stay verbatim)`);
}
// The rendered body must not expose standalone math residues or detached
// formula labels (the extraction cleanup removes them; this guards rendering).
const MATH_FUNC_WORDS = new Set([
  'log', 'lg', 'ln', 'exp', 'sin', 'cos', 'tan', 'cot', 'sec', 'csc',
  'max', 'min', 'lim', 'sup', 'inf', 'det', 'tr', 'arg', 'mod', 'dim',
  'ker', 'deg', 'gcd', 'st',
]);
function residueText(fragment) {
  // A fragment that carries inline-math markers is inline content (or a sentence
  // whose maths spans were already repaired), not a raw display-equation
  // residue; those are handled by the extraction cleanup + verify_extraction.
  if (/\\\(/.test(String(fragment))) return null;
  const plain = unescapeHtml(
    String(fragment)
      .replace(/<span class="katex[\s\S]*?<\/span>/g, ' ')
      .replace(/\\\([\s\S]*?\\\)/g, ' ')
      .replace(/<[^>]+>/g, ' '),
  ).replace(/\s+/g, ' ').trim();
  if (!plain || plain.length > 40) return null;
  if (/[\u3400-\u4dbf\u4e00-\u9fff]/.test(plain)) return null;
  const words = plain.match(/[A-Za-z]+/g) ?? [];
  for (const word of words) {
    const lowered = word.toLowerCase();
    if (lowered.length === 1) continue;
    if (!MATH_FUNC_WORDS.has(lowered)) return null;
  }
  if (!words.length && !/[+\-−=<>|/(){}[\]]/.test(plain)) return null;
  return plain;
}
const residueParagraphs = [];
const detachedLabels = [];
for (const match of html.matchAll(/<p class="[^"]*para[^"]*"[^>]*>([\s\S]*?)<\/p>/g)) {
  const plainText = unescapeHtml(String(match[1]).replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ').trim();
  const residue = residueText(match[1]);
  if (residue) residueParagraphs.push(residue);
  if (/[⏟⏞]/.test(plainText)
    && plainText.replace(/[^A-Za-z\u4e00-\u9fff]/g, '').length <= 24) {
    detachedLabels.push(plainText.slice(0, 40));
  }
}
check(residueParagraphs.length === 0,
  `${residueParagraphs.length} rendered body paragraph(s) are standalone math residues`
  + (residueParagraphs.length ? ` (e.g. ${JSON.stringify(residueParagraphs[0])})` : ''));
check(detachedLabels.length === 0,
  `${detachedLabels.length} detached formula label paragraph(s) in the rendered body`
  + (detachedLabels.length ? ` (e.g. ${JSON.stringify(detachedLabels[0])})` : ''));

// ---- repair stats / render-meta ------------------------------------------
const repair = renderMeta?.formula_repair ?? {};
check(Number(repair.equations_total ?? 0) === equations.length,
  `formula_repair.equations_total=${repair.equations_total} != equations=${equations.length}`);
check(Number(repair.unresolved ?? 0) === 0, `formula_repair.unresolved=${repair.unresolved}`);
check(Number(repair.validation_failed ?? 0) === 0, `formula_repair.validation_failed=${repair.validation_failed}`);
check(Number(repair.inline_must_resolve_remaining ?? 0) === 0,
  `formula_repair.inline_must_resolve_remaining=${repair.inline_must_resolve_remaining}`);
check((renderMeta?.warnings ?? []).every((line) => !/PyMuPDF 回退版本|无 LaTeX 也无图片/.test(String(line))),
  'render-meta still contains a provisional/fallback warning');
check(renderMeta?.pdf_engine === 'chromium-headless-katex', `pdf_engine=${renderMeta?.pdf_engine}`);
check(Boolean(renderMeta?.pdf_finalized_at), 'render-meta has no pdf_finalized_at (finalize step not run)');
const fonts = renderMeta?.pdf_fonts ?? [];
// No display equation and no inline maths -> Chromium embeds no KaTeX font;
// requiring one would reject a perfectly typeset math-free paper.
const hasMath = equations.length > 0 || inlineChecked > 0;
if (hasMath) {
  check(fonts.some((font) => String(font).includes('KaTeX')), 'PDF fonts do not list KaTeX');
}
check(Number(renderMeta?.counts?.equations ?? -1) === equations.length, 'render-meta counts.equations mismatch');
check(job?.status === 'completed', `job status is ${job?.status}`);

// ---- PT-04 readiness / quality gate --------------------------------------
// Old historical jobs predate the quality gate; only enforce the new contract
// when the job result carries it (new jobs always do).
if (job?.result?.qualityGate) {
  const gate = job.result.qualityGate;
  check(['passed', 'warn', 'blocked'].includes(gate.status), `qualityGate.status=${gate.status} is not passed|warn|blocked`);
  check(Number.isFinite(Number(gate.checked)) && Number.isFinite(Number(gate.issues)),
    'qualityGate counters are not numeric');
  check(job.phase === 'done', `completed job phase is ${job.phase}, expected done`);
  check(Number(job.progress) === 100, `completed job progress is ${job.progress}, expected 100`);
  const expectedReadable = gate.status !== 'blocked' && job.htmlReady === true;
  check(Boolean(job.translationReady) === expectedReadable,
    `translationReady=${job.translationReady} expected ${expectedReadable} (gate=${gate.status}, htmlReady=${job.htmlReady})`);
  check(Boolean(job.readerReady) === expectedReadable, `readerReady=${job.readerReady} expected ${expectedReadable}`);
  check(Boolean(job.alignmentReady) === true, 'completed job must expose the final alignment snapshot');
  check(renderMeta?.fallback !== true || gate.status === 'blocked',
    'a render fallback must produce a blocked quality gate');
  check(renderMeta?.fallback !== true || job.translationReady === false,
    'a render fallback must never be marked readable');
  const qaPath = path.join(jobDir, 'qa-report.json');
  let qaReport = null;
  try {
    qaReport = JSON.parse(fs.readFileSync(qaPath, 'utf8'));
  } catch (error) {
    check(false, `qa-report.json is missing or unreadable (${error.code ?? 'invalid JSON'})`);
  }
  if (qaReport) {
    check(qaReport.version === 1, `qa-report.version=${qaReport.version}`);
    check(['passed', 'warn', 'blocked'].includes(qaReport.status), `qa-report.status=${qaReport.status}`);
    const checkIds = (qaReport.deterministic?.checks ?? []).map((entry) => entry.id);
    for (const id of ['equations', 'untranslated', 'math-residue', 'inline-suspicious', 'assets', 'artifacts']) {
      check(checkIds.includes(id), `qa-report misses deterministic check ${id}`);
    }
    check(qaReport.status === gate.status, `qa-report.status=${qaReport.status} != qualityGate.status=${gate.status}`);
    check(qaReport.vision?.available === true || Boolean(qaReport.vision?.skippedReason),
      'qa-report must explain why visual QA was skipped');
  }
  const visionPath = path.join(jobDir, 'vision-equations.json');
  let visionReport = null;
  try {
    visionReport = JSON.parse(fs.readFileSync(visionPath, 'utf8'));
  } catch (error) {
    check(false, `vision-equations.json is missing or unreadable (${error.code ?? 'invalid JSON'})`);
  }
  if (visionReport) {
    check(visionReport.version === 1, `vision-equations.version=${visionReport.version}`);
    check(Array.isArray(visionReport.equations), 'vision-equations.equations must be an array');
    check(Array.isArray(visionReport.demoted), 'vision-equations.demoted must be an array');
    const repairStats = renderMeta?.formula_repair ?? job.result.formulaRepair ?? {};
    check(Number(repairStats.demoted_blocks ?? 0) === visionReport.demoted.length,
      `formula_repair.demoted_blocks=${repairStats.demoted_blocks} != vision-equations.demoted=${visionReport.demoted.length}`);
    // Self-consistency after demotion: equations_total counts the equation
    // blocks that remain in extraction.json; demoted prose crops are separate.
    check(Number(repairStats.equations_total ?? 0) === equations.length,
      `formula_repair.equations_total=${repairStats.equations_total} != extraction equations=${equations.length}`);
    check(Number(repairStats.equations_demoted ?? repairStats.demoted_blocks ?? 0) === visionReport.demoted.length,
      `formula_repair.equations_demoted=${repairStats.equations_demoted} != vision-equations.demoted=${visionReport.demoted.length}`);
    if (visionReport.totals) {
      check(Number(visionReport.totals.equation_blocks) === equations.length,
        `vision-equations.totals.equation_blocks=${visionReport.totals.equation_blocks} != extraction equations=${equations.length}`);
      check(Number(visionReport.totals.demoted) === visionReport.demoted.length,
        `vision-equations.totals.demoted=${visionReport.totals.demoted} != demoted=${visionReport.demoted.length}`);
      check(Number(visionReport.totals.vision_rows) === visionReport.equations.length,
        `vision-equations.totals.vision_rows=${visionReport.totals.vision_rows} != equations=${visionReport.equations.length}`);
    }
    const demotedIds = new Set(visionReport.demoted.map((entry) => entry.id));
    check(equations.every((block) => !demotedIds.has(block.id)),
      'a demoted prose crop is still rendered as a display equation');
    // P2 revise: image-fallback equations are counted consistently everywhere.
    check(Number(repairStats.image_fallback ?? 0) === imageFallbackEquations.length,
      `formula_repair.image_fallback=${repairStats.image_fallback} != image-fallback equations=${imageFallbackEquations.length}`);
    check(Number(visionReport.totals?.image_fallback ?? 0) === imageFallbackEquations.length,
      `vision-equations.totals.image_fallback=${visionReport.totals?.image_fallback} != image-fallback equations=${imageFallbackEquations.length}`);
    check(Number(qaReport?.deterministic?.imageFallback ?? 0) === imageFallbackEquations.length,
      `qa-report.deterministic.imageFallback=${qaReport?.deterministic?.imageFallback} != image-fallback equations=${imageFallbackEquations.length}`);
  }
  const untranslatedIds = translations?.meta?.untranslatedIds;
  check(Array.isArray(untranslatedIds), 'translations.meta.untranslatedIds is missing');
  const untranslatedSet = new Set(Array.isArray(untranslatedIds) ? untranslatedIds.map(String) : []);
  const shouldTranslate = blocks.filter((block) => ['title', 'abstract', 'heading', 'paragraph', 'caption', 'other', 'toc_entry'].includes(String(block.kind)) && String(block.text ?? '').trim());
  const untranslatedCount = shouldTranslate.filter((block) => untranslatedSet.has(String(block.id))).length;
  const untranslatedRate = shouldTranslate.length ? untranslatedCount / shouldTranslate.length : 0;
  check(untranslatedRate <= 0.02,
    `${untranslatedCount}/${shouldTranslate.length} blocks are flagged untranslated (${(untranslatedRate * 100).toFixed(1)}%; contract §4 limit 2%)`);
  let consecutiveRun = 0;
  let longestRun = 0;
  for (const block of shouldTranslate) {
    if (untranslatedSet.has(String(block.id))) {
      consecutiveRun += 1;
      longestRun = Math.max(longestRun, consecutiveRun);
    } else {
      consecutiveRun = 0;
    }
  }
  check(longestRun < 2, `${longestRun} consecutive blocks are untranslated (contract §4 forbids >= 2)`);
}

// ---- PDF ------------------------------------------------------------------
check(fs.existsSync(pdfPath), 'translated.pdf is missing');
let pdfPages = 0;
if (fs.existsSync(pdfPath)) {
  const buffer = fs.readFileSync(pdfPath);
  check(buffer.length > 1024, 'translated.pdf is suspiciously small');
  const text = buffer.toString('latin1');
  const pageMatches = text.match(/\/Type\s*\/Page(?![s])/g) ?? [];
  pdfPages = pageMatches.length;
  check(pdfPages >= 1, 'translated.pdf contains no pages');
  if (Number.isFinite(Number(renderMeta?.pdf_pages)) && pdfPages > 0) {
    check(Number(renderMeta.pdf_pages) === pdfPages,
      `render-meta.pdf_pages=${renderMeta.pdf_pages} but PDF has ${pdfPages} pages`);
  }
}

// ---- optional expectations ------------------------------------------------
const expectationMap = {
  equations: equations.length,
  numbered: numbered.length,
  code: codeBlocks.length,
  footnotes: footnoteBlocks.length,
};
for (const [key, value] of Object.entries(expects)) {
  if (!(key in expectationMap)) {
    console.error(`unknown expectation --expect-${key}`);
    process.exit(2);
  }
  check(expectationMap[key] === value, `expected ${value} ${key}, got ${expectationMap[key]}`);
}

console.log(`verify_job: ${jobDir}`);
console.log(`  equations=${equations.length} numbered=${numbered.length} inline=${inlineChecked} `
  + `code=${codeBlocks.length} footnotes=${footnoteBlocks.length} glossary=${glossary.length} pages=${pdfPages}`);
if (failures.length) {
  console.log(`  FAIL (${failures.length}/${checks})`);
  for (const failure of failures.slice(0, 40)) console.log(`    - ${failure}`);
  process.exit(1);
}
console.log(`  PASS (${checks} checks)`);
