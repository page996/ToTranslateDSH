#!/usr/bin/env node
/**
 * Offline unit test for the optional `equationRepair: "auto"` policy.
 *
 * The policy is a time/token saver: a display equation whose deterministic
 * extractor LaTeX is KaTeX-valid and structurally clean AND whose extracted
 * confidence is >= 0.9 skips the model request; everything else still goes
 * through the full reconstruction/retry loop. The default ("all") must keep
 * calling the model for every equation.
 *
 *   node tools/test_equation_policy.mjs
 *
 * Exit code 0 = PASS, 1 = assertion failed.
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const pluginDir = path.resolve(here, '..');
const { repairDisplayEquationsVision, repairEquationLatex } = await import(pathToFileURL(path.join(pluginDir, 'lib', 'llm.js')).href);

const route = { provider: 'mock', model: 'mock-equation-model' };

function makeExtraction() {
  const blocks = [
    {
      id: 'eq-high',
      kind: 'equation',
      page: 3,
      text: 'x = y',
      math: {
        latex: 'x = y',
        confidence: 0.95,
        source_lines: ['x = y'],
        source_text: 'x = y',
        context_before: '',
        context_after: '',
        number: '1',
        katex_safe: true,
        image: '',
      },
    },
    {
      id: 'eq-low',
      kind: 'equation',
      page: 3,
      text: 'a = b',
      math: {
        latex: 'a = b',
        confidence: 0.55,
        source_lines: ['a = b'],
        source_text: 'a = b',
        context_before: '',
        context_after: '',
        number: '2',
        katex_safe: true,
        image: '',
      },
    },
  ];
  return { blocks, source: { page_count: 1 } };
}

/** Mock Host LLM: echoes the candidate LaTeX back for every requested id. */
function makeCtx(requests) {
  return {
    llm: {
      async *stream(options) {
        const user = String(options.messages?.[0]?.content?.[0]?.text ?? '');
        const start = user.indexOf('[');
        const end = user.lastIndexOf(']');
        const items = start >= 0 && end > start ? JSON.parse(user.slice(start, end + 1)) : [];
        requests.push(items.map((item) => item.id));
        const rows = items.map((item) => ({
          id: item.id,
          latex: item.candidate_latex || item.source_text || 'x = y',
          confidence: 0.95,
          unresolved: false,
        }));
        yield { type: 'text-delta', index: 0, text: JSON.stringify(rows) };
        yield { type: 'finish', reason: { kind: 'stop' } };
      },
    },
  };
}

async function runPolicy(mode) {
  const requests = [];
  const ctx = makeCtx(requests);
  const extraction = makeExtraction();
  const stats = await repairEquationLatex(ctx, route, extraction, { mode, signal: new AbortController().signal });
  const byId = new Map(extraction.blocks.map((block) => [block.id, block]));
  return { requests, stats, byId };
}

const failures = [];
function check(condition, message) {
  if (!condition) failures.push(message);
}

// Default policy: every equation is reconstructed with the model.
const all = await runPolicy('all');
check(all.stats.skipped_by_policy === 0, `all: skipped_by_policy=${all.stats.skipped_by_policy} expected 0`);
check(all.stats.reconstructed === 2, `all: reconstructed=${all.stats.reconstructed} expected 2`);
check(all.stats.equations_total === 2, `all: equations_total=${all.stats.equations_total} expected 2`);
const allIds = new Set(all.requests.flat());
check(allIds.has('eq-high') && allIds.has('eq-low'), `all: model did not receive both equations (${[...allIds].join(', ')})`);
check(all.byId.get('eq-high').math.repair?.policy !== 'auto_skip', 'all: eq-high must not be marked auto_skip');
check(all.byId.get('eq-low').math.repair?.policy !== 'auto_skip', 'all: eq-low must not be marked auto_skip');

// auto: only the high-confidence deterministic equation is skipped.
const auto = await runPolicy('auto');
check(auto.stats.skipped_by_policy === 1, `auto: skipped_by_policy=${auto.stats.skipped_by_policy} expected 1`);
check(
  JSON.stringify(auto.stats.skipped_by_policy_ids) === JSON.stringify(['eq-high']),
  `auto: skipped_by_policy_ids=${JSON.stringify(auto.stats.skipped_by_policy_ids)} expected ["eq-high"]`,
);
check(auto.stats.reconstructed === 1, `auto: reconstructed=${auto.stats.reconstructed} expected 1`);
check(auto.stats.validation_failed === 0, `auto: validation_failed=${auto.stats.validation_failed} expected 0`);
check(auto.stats.unresolved === 0, `auto: unresolved=${auto.stats.unresolved} expected 0`);
const autoIds = new Set(auto.requests.flat());
check(!autoIds.has('eq-high'), 'auto: eq-high must not be sent to the model');
check(autoIds.has('eq-low'), 'auto: eq-low must still be sent to the model');
const skipped = auto.byId.get('eq-high').math;
check(skipped.katex_safe === true, 'auto: skipped equation must be katex_safe');
check(String(skipped.latex).trim() === 'x = y', `auto: skipped equation latex=${JSON.stringify(skipped.latex)}`);
check(skipped.repair?.policy === 'auto_skip', `auto: skipped equation repair.policy=${skipped.repair?.policy}`);
check(skipped.repair?.model_requests === 0, 'auto: skipped equation must have 0 model requests');
const repairedLow = auto.byId.get('eq-low').math;
check(repairedLow.repair?.source === 'model', `auto: eq-low source=${repairedLow.repair?.source} expected model`);
check(repairedLow.katex_safe === true, 'auto: eq-low must be katex_safe after model repair');

/* ------------------------------------- PT-04 vision display-equation stage */

function visionEquation(id, page = 2) {
  return {
    id,
    kind: 'equation',
    page,
    text: 'x = y',
    math: {
      latex: 'x = y',
      confidence: 0.9,
      source_lines: ['x = y'],
      source_text: 'x = y',
      context_before: '',
      context_after: '',
      number: '',
      katex_safe: true,
      image: '',
    },
  };
}

function visionExtraction(ids) {
  return { blocks: ids.map((id, index) => visionEquation(id, index + 2)), source: { page_count: 3 } };
}

async function makeVisionJobDir(ids) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pt-eqvision-'));
  await fs.mkdir(path.join(dir, 'assets'), { recursive: true });
  for (const id of ids) {
    // The mocked attachments service never decodes the bytes; any non-empty file
    // proves the stage reads crops from the job directory (assets/eq_<id>.png).
    await fs.writeFile(path.join(dir, 'assets', `eq_${id}.png`), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  }
  return dir;
}

/**
 * Mock ctx.llm: yields a single text-delta chunk (the streaming shape the real
 * adapter uses) and records every request.  `handler(ids, imageCount)` returns
 * the JSON payload the vision model would emit.
 */
function makeVisionCtx(handler, { attachments = true } = {}) {
  const calls = [];
  const meter = { requests: 0, emptyOutputs: 0 };
  const ctx = {
    get(name) {
      if (name !== 'attachments') return undefined;
      if (!attachments) return undefined;
      return {
        async saveImage({ data, mediaType, name }) {
          return { bytes: data?.length ?? 0, width: 100, height: 40, mediaType: mediaType ?? 'image/png', name };
        },
      };
    },
    llm: {
      async *stream(options) {
        const content = options.messages?.[0]?.content ?? [];
        const text = content.find((part) => part?.type === 'text')?.text ?? '';
        const imageCount = content.filter((part) => part?.type === 'image').length;
        let ids = [];
        try {
          ids = JSON.parse(text).item_ids_in_image_order ?? [];
        } catch {
          ids = [];
        }
        calls.push({ imageCount, ids, reasoningEffort: options.reasoningEffort ?? null, maxTokens: options.maxTokens ?? null });
        const rows = handler(ids, imageCount);
        yield { type: 'text-delta', index: 0, text: JSON.stringify(rows) };
        yield { type: 'finish', reason: { kind: 'stop' } };
      },
    },
  };
  const route = { provider: 'mock', model: 'mock-vision' };
  route.usage = {
    request() { meter.requests += 1; },
    add() {},
    emptyOutput() { meter.emptyOutputs += 1; },
  };
  return { ctx, route, calls, meter };
}

const VISION_CAPABILITY = { supportsImage: true, inputModalities: ['image'] };

// 1) Batch parsing: 5 equations -> requests of 4 + 1 crops, one pass, no retries.
{
  const ids = ['e1', 'e2', 'e3', 'e4', 'e5'];
  const jobDir = await makeVisionJobDir(ids);
  const extraction = visionExtraction(ids);
  const { ctx, route, calls, meter } = makeVisionCtx((batchIds) => ({
    equations: batchIds.map((id) => ({ id, kind: 'equation', latex: 'x = y', confidence: 0.9, unresolved: false })),
  }));
  const outcome = await repairDisplayEquationsVision(ctx, route, extraction, { jobDir, capability: VISION_CAPABILITY });
  check(outcome.stats.reconstructed === 5, `vision batch: reconstructed=${outcome.stats.reconstructed} expected 5`);
  check(outcome.stats.equations_total === 5, `vision batch: equations_total=${outcome.stats.equations_total}`);
  check(outcome.stats.vision_requests === 2, `vision batch: requests=${outcome.stats.vision_requests} expected 2 (4+1)`);
  check(calls.length === 2, `vision batch: model calls=${calls.length} expected 2 (single pass)`);
  check(
    calls.map((call) => call.imageCount).sort().join(',') === '1,4',
    `vision batch: image counts=${calls.map((call) => call.imageCount).join(',')} expected 4+1`,
  );
  check(calls.every((call) => call.reasoningEffort === 'low'), `vision batch: reasoning=${calls.map((call) => call.reasoningEffort).join(',')} expected low`);
  check(calls.every((call) => call.maxTokens >= 8192), `vision batch: maxTokens=${calls.map((call) => call.maxTokens).join(',')} expected >=8192`);
  check(meter.emptyOutputs === 0, `vision batch: emptyOutputRetries=${meter.emptyOutputs} expected 0`);
  check(outcome.equations.length === 5 && outcome.equations.every((row) => row.source === 'vision' && row.katexOk === true), 'vision batch: equations artefact rows are wrong');
  check(
    extraction.blocks.every((block) => block.math.repair?.source === 'vision' && block.math.katex_safe === true),
    'vision batch: every block must carry the vision LaTeX',
  );
}

// 2) Prose crops are demoted to text blocks, not typeset as formulas.
{
  const ids = ['eq-real', 'eq-prose'];
  const jobDir = await makeVisionJobDir(ids);
  const extraction = visionExtraction(ids);
  const { ctx, route } = makeVisionCtx((batchIds) => ({
    equations: batchIds.map((id) => (id === 'eq-prose'
      ? { id, kind: 'text', latex: '', text: 'Modern software from plugin systems to agent harnesses', confidence: 0.8 }
      : { id, kind: 'equation', latex: 'x = y', confidence: 0.9 })),
  }));
  const outcome = await repairDisplayEquationsVision(ctx, route, extraction, { jobDir, capability: VISION_CAPABILITY });
  check(outcome.stats.demoted === 1, `vision demote: demoted=${outcome.stats.demoted} expected 1`);
  check(outcome.demoted[0]?.id === 'eq-prose', `vision demote: demoted id=${outcome.demoted[0]?.id} expected eq-prose`);
  const proseBlock = extraction.blocks.find((block) => block.id === 'eq-prose');
  check(proseBlock.kind === 'paragraph', `vision demote: kind=${proseBlock.kind} expected paragraph`);
  check(proseBlock.text.startsWith('Modern software'), `vision demote: text=${JSON.stringify(proseBlock.text)}`);
  check(proseBlock.math === undefined, 'vision demote: the demoted block must not keep equation math');
  check(outcome.equations.length === 1 && outcome.equations[0].id === 'eq-real', 'vision demote: equations artefact must only list real formulas');
  // Contract self-consistency: equations_total counts equation blocks AFTER the
  // prose crop was demoted (2 -> 1), and the demotion is counted separately.
  check(outcome.stats.equations_total === 1, `vision demote: equations_total=${outcome.stats.equations_total} expected 1 (post-demotion)`);
  check(outcome.stats.equations_demoted === 1, `vision demote: equations_demoted=${outcome.stats.equations_demoted} expected 1`);
  check(outcome.stats.warnings.some((warning) => warning.includes('demoted')), 'vision demote: a warning must be recorded');
}

// 3) KaTeX-invalid vision LaTeX -> validated extractor fallback (no retry loop).
{
  const ids = ['eq-bad'];
  const jobDir = await makeVisionJobDir(ids);
  const extraction = visionExtraction(ids);
  const { ctx, route, calls } = makeVisionCtx((batchIds) => ({
    equations: batchIds.map((id) => ({ id, kind: 'equation', latex: '\\frac{', confidence: 0.5 })),
  }));
  const outcome = await repairDisplayEquationsVision(ctx, route, extraction, { jobDir, capability: VISION_CAPABILITY });
  check(outcome.stats.reconstructed === 0, `vision katex-fail: reconstructed=${outcome.stats.reconstructed} expected 0`);
  check(outcome.stats.deterministic_fallback === 1, `vision katex-fail: deterministic_fallback=${outcome.stats.deterministic_fallback} expected 1`);
  const block = extraction.blocks[0];
  check(block.math.repair?.source === 'deterministic', `vision katex-fail: source=${block.math.repair?.source} expected deterministic`);
  check(String(block.math.latex).trim() === 'x = y', `vision katex-fail: fallback latex=${JSON.stringify(block.math.latex)}`);
  check(calls.length === 1, `vision katex-fail: calls=${calls.length} expected 1 (no retry storm)`);
}

// 4) Empty batch output -> ONE per-crop degradation retry, then deterministic
// fallback; never more than one retry per crop.
{
  const ids = ['e1', 'e2', 'e3'];
  const jobDir = await makeVisionJobDir(ids);
  const extraction = visionExtraction(ids);
  const { ctx, route, calls, meter } = makeVisionCtx(() => ({ equations: [] }));
  const outcome = await repairDisplayEquationsVision(ctx, route, extraction, { jobDir, capability: VISION_CAPABILITY });
  // 1 batch request + one single-crop retry per equation.
  check(calls.length === 4, `vision empty: calls=${calls.length} expected 4 (1 batch + 3 single retries)`);
  check(outcome.stats.vision_single_retries === 3, `vision empty: single retries=${outcome.stats.vision_single_retries} expected 3`);
  check(outcome.stats.deterministic_fallback === 3, `vision empty: deterministic_fallback=${outcome.stats.deterministic_fallback} expected 3`);
  check(meter.emptyOutputs >= 1, 'vision empty: the empty output must be counted');
}

// 5) A missing verdict inside a batch is retried once per crop (no re-scan of
// the whole batch); the recovered crops are accepted.
{
  const ids = ['e1', 'e2', 'e3'];
  const jobDir = await makeVisionJobDir(ids);
  const extraction = visionExtraction(ids);
  const { ctx, route, calls } = makeVisionCtx((batchIds) => ({
    equations: batchIds.length > 1
      ? [{ id: batchIds[0], kind: 'equation', latex: 'x = y' }]
      : batchIds.map((id) => ({ id, kind: 'equation', latex: 'x = y' })),
  }));
  const outcome = await repairDisplayEquationsVision(ctx, route, extraction, { jobDir, capability: VISION_CAPABILITY });
  check(outcome.stats.reconstructed === 3, `vision retry: reconstructed=${outcome.stats.reconstructed} expected 3`);
  check(outcome.stats.vision_single_retries === 2, `vision retry: single retries=${outcome.stats.vision_single_retries} expected 2`);
  check(calls.length === 3, `vision retry: calls=${calls.length} expected 3 (1 batch + 2 singles)`);
}

// 6) Multi-image requests are unsupported by the adapter: after two failures the
// stage switches the remaining crops to single-image requests (still one pass).
{
  const ids = ['m1', 'm2', 'm3', 'm4', 'm5', 'm6', 'm7', 'm8', 'm9'];
  const jobDir = await makeVisionJobDir(ids);
  const extraction = visionExtraction(ids);
  const { ctx, route, calls } = makeVisionCtx((batchIds, imageCount) => {
    if (imageCount > 1) throw new Error('adapter does not accept multiple images in one request');
    return { equations: batchIds.map((id) => ({ id, kind: 'equation', latex: 'x = y' })) };
  });
  const outcome = await repairDisplayEquationsVision(ctx, route, extraction, { jobDir, capability: VISION_CAPABILITY });
  check(outcome.stats.vision_adaptive_single === true, 'vision adaptive: the stage must switch to single-image requests');
  check(outcome.stats.vision_multi_image_failures === 2, `vision adaptive: multi_image_failures=${outcome.stats.vision_multi_image_failures} expected 2`);
  check(outcome.stats.reconstructed === ids.length, `vision adaptive: reconstructed=${outcome.stats.reconstructed} expected ${ids.length}`);
  check(outcome.stats.vision_requests <= ids.length + 2, `vision adaptive: requests=${outcome.stats.vision_requests} too many for ${ids.length} equations`);
  check(calls.some((call) => call.imageCount === 1), 'vision adaptive: single-image requests must be used');
}

// 7) No attachments / image modality unavailable -> explicit unavailable
// signal (caller falls back to the text path), and no vision LLM request.
{
  const ids = ['e1'];
  const jobDir = await makeVisionJobDir(ids);
  const extraction = visionExtraction(ids);
  const { ctx, route, calls } = makeVisionCtx(() => ({ equations: [] }));
  const outcome = await repairDisplayEquationsVision(ctx, route, extraction, { jobDir });
  check(outcome.unavailable === true, 'vision unavailable: the caller must receive unavailable=true for the text fallback');
  check(outcome.stats.vision_available === false, 'vision unavailable: stats.vision_available must be false');
  check(calls.length === 0, `vision unavailable: model calls=${calls.length} expected 0`);
}

// 8) P4 revise: KaTeX-unsupported line-spacing args and document/dollar wrappers
// are normalised before validation/storage (no literal "[4pt]" leaks).
{
  const ids = ['n1', 'n2'];
  const jobDir = await makeVisionJobDir(ids);
  const extraction = visionExtraction(ids);
  const { ctx, route } = makeVisionCtx((batchIds) => ({
    equations: batchIds.map((id, index) => ({
      id,
      kind: 'equation',
      latex: index === 0
        ? 'a = b \\\\[4pt] c = d'
        : '\\begin{document} $$ e = f $$ \\end{document}',
      confidence: 0.9,
    })),
  }));
  const outcome = await repairDisplayEquationsVision(ctx, route, extraction, { jobDir, capability: VISION_CAPABILITY });
  const first = extraction.blocks[0].math;
  check(outcome.stats.reconstructed === 2, `P4: reconstructed=${outcome.stats.reconstructed} expected 2`);
  check(!String(first.latex).includes('[4pt]'), `P4: stored LaTeX still contains [4pt]: ${JSON.stringify(first.latex)}`);
  check(String(first.latex).includes('\\\\'), `P4: row separator was lost: ${JSON.stringify(first.latex)}`);
  const second = extraction.blocks[1].math;
  check(!String(second.latex).includes('begin{document}'), `P4: document wrapper survived: ${JSON.stringify(second.latex)}`);
  check(!String(second.latex).includes('$'), `P4: dollar wrapper survived: ${JSON.stringify(second.latex)}`);
}

// 9) P2 revise: no valid LaTeX from vision OR the extractor, but the crop image
// exists -> explicit image-fallback (warning), never a failed empty equation.
{
  const ids = ['img1'];
  const jobDir = await makeVisionJobDir(ids);
  const extraction = visionExtraction(ids);
  extraction.blocks[0].math.latex = '';
  extraction.blocks[0].math.source_lines = [];
  extraction.blocks[0].math.source_text = '';
  extraction.blocks[0].text = 'effect_{Gamma}^{iter}';
  const { ctx, route } = makeVisionCtx((batchIds) => ({
    equations: batchIds.map((id) => ({ id, kind: 'equation', latex: '', confidence: 0.1 })),
  }));
  const outcome = await repairDisplayEquationsVision(ctx, route, extraction, { jobDir, capability: VISION_CAPABILITY });
  check(outcome.stats.validation_failed === 0, `P2 image fallback: validation_failed=${outcome.stats.validation_failed} expected 0`);
  check(outcome.stats.image_fallback === 1, `P2 image fallback: image_fallback=${outcome.stats.image_fallback} expected 1`);
  const math = extraction.blocks[0].math;
  check(String(math.image).startsWith('assets/eq_'), `P2 image fallback: math.image=${JSON.stringify(math.image)}`);
  check(math.repair?.source === 'image-fallback', `P2 image fallback: repair.source=${math.repair?.source}`);
  check(outcome.equations.length === 1 && outcome.equations[0].source === 'image-fallback', 'P2 image fallback: artefact source is not image-fallback');
}

if (failures.length) {
  console.error(`test_equation_policy: FAIL (${failures.length}/${failures.length})`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log(
  `test_equation_policy: PASS (all mode: reconstructed=${all.stats.reconstructed}; ` +
  `auto mode: reconstructed=${auto.stats.reconstructed}, skipped_by_policy=${auto.stats.skipped_by_policy}; ` +
  'vision mode: batched crops, prose demotion, deterministic fallback)',
);
process.exit(0);

