/**
 * Visual reconstruction of display equations and visual QA of rendered pages.
 *
 * The normal extraction path stays text-layer first. This module adds the
 * *vision fast path* used by the PT-04 pipeline:
 *
 *  - `reconstructEquationBatchFromImages` sends up to 4 equation crops per
 *    request with low reasoning and returns a per-crop verdict: a formula
 *    (`kind: "equation"`, LaTeX body) or a prose/text crop (`kind: "text"`,
 *    plain text).  The caller validates with KaTeX and falls back to the
 *    deterministic extractor LaTeX; nothing is retried round after round.
 *  - `inspectPagesVision` sends rendered PDF page images (4 per request) with
 *    high reasoning for the quality gate (text fragments, untranslated prose,
 *    unrendered symbols/formulas, formula readability, figure layout, blanks).
 *
 * The experiment is gated by the exact model route: `probeVisionCapability`
 * returns `supportsImage: false` when the model does not declare the `image`
 * input modality, in which case callers must not attempt image requests.
 *
 * Authorization note (2026-10-21): the user temporarily allowed full visual
 * reconstruction usage for this efficiency/cost experiment. The normal
 * extraction path stays text-layer first; the single-equation probe remains
 * reachable through the explicit `POST /paper-translator/api/vision-probe`
 * diagnostic route.
 */
import { validateEquationLatex } from './katex-verify.js';
import { clamp } from './util.js';

export const VISION_EQUATION_SYSTEM = [
  'You are a LaTeX reconstruction engine for ONE display equation cropped from an academic PDF.',
  'The attached image is the only source of truth for the equation body.',
  'Return exactly one JSON object with this shape:',
  '{"latex":"<reconstructed equation body>","confidence":0.0-1.0,"unresolved":true|false}',
  'Rules:',
  '- Output the equation body only: no surrounding prose, no equation number, no \\tag, no \\label, no $ and no \\[ \\] delimiters.',
  '- Use KaTeX-supported ASCII commands. Non-ASCII characters are allowed only inside \\text{...} labels.',
  '- Preserve every symbol, operator, subscript, superscript, fraction, delimiter, summation/product with limits, underbrace/overbrace annotation and the multi-line layout; use \\begin{aligned} ... \\end{aligned} with "&" alignment and "\\\\" line breaks for multi-line equations.',
  '- Words printed under or over braces are annotations: put them in \\text{...} and do not translate them.',
  '- If a small part is ambiguous, still return your best reconstruction and set unresolved to true; confidence is your own calibrated certainty.',
  '- Never return an empty latex string.',
  '- Output JSON only (no markdown fence, no commentary).',
].join('\n');

/**
 * System prompt for the batched equation stage.  Each request carries an
 * ordered list of crops (images first, then one text block naming the ids in
 * the same order) and must return one verdict per crop.  `kind:"text"` is the
 * repair path for prose that a bad font classification promoted to a display
 * equation: the crop is transcribed instead of being typeset as a formula.
 */
export const VISION_EQUATION_BATCH_SYSTEM = [
  'You are a LaTeX reconstruction and layout-classification engine for display-equation crops taken from an academic PDF.',
  'You receive several crop images in order; the text message lists the item ids in the SAME order.',
  'For EVERY listed id, decide from its image whether the crop is a display formula or plain text.',
  'Return exactly one JSON object with this shape:',
  '{"equations":[{"id":"<id>","kind":"equation"|"text","latex":"<formula body or empty>","text":"<plain text or empty>","confidence":0.0-1.0,"unresolved":false}]}',
  'Rules:',
  '- kind "equation": the crop is a real mathematical display formula. Put the equation BODY in latex: no surrounding prose, no equation number, no \\tag, no \\label, no $ and no \\[ \\] delimiters. Use KaTeX-supported ASCII commands; non-ASCII is allowed only inside \\text{...}. Preserve symbols, operators, sub/superscripts, fractions, delimiters, limits and the multi-line layout (use \\begin{aligned} ... \\end{aligned} with "&" and "\\\\"). Words under/over braces are annotations: keep them inside \\text{...} and do not translate them. Leave text empty.',
  '- kind "text": the crop is NOT a formula (author line, table of contents line, abstract sentence, prose line, table row, caption...). Put its readable plain text in text (keep it in the source language, no math reconstruction) and leave latex empty.',
  '- Never invent content that is not visible in the crop. If a formula part is ambiguous, return your best reconstruction with unresolved true.',
  '- Output one entry per requested id, in the given order, and JSON only (no markdown fence, no commentary).',
].join('\n');

/**
 * System prompt for rendered-page QA.  Severity is advisory: the host maps any
 * visual issue to the `warn` quality-gate level (blocking comes only from the
 * deterministic checks), but the report keeps it for the reader status bar.
 */
export const VISION_QA_SYSTEM = [
  'You are a quality inspector for a translated academic paper rendered to PDF pages.',
  'You receive page images in order; the text message lists the page numbers in the SAME order.',
  'Inspect every page for these defect classes:',
  '- "text_fragment": stray text fragments, orphan characters, duplicated or truncated lines, broken layout;',
  '- "untranslated_prose": body prose still in the source language (the References/Bibliography section titles are NOT a defect);',
  '- "unrendered_symbol": visible raw LaTeX/formatting directives, unrendered math, "\\mathrm{...}"-like strings;',
  '- "formula_readability": formulas too small, too dense, broken over lines, clipped, or overlapping;',
  '- "figure_layout": missing/mis-scaled figures or tables, wrong aspect ratio, captions detached;',
  '- "blank_defect": empty region, blank page, or a page with nothing but headers.',
  'Return exactly one JSON object:',
  '{"pages":[{"page":<number>,"issues":[{"code":"<class>","severity":"warn"|"blocked","detail":"<short concrete description and location>"}]}]}',
  'Rules:',
  '- Report a defect only if it is visible in the image; no speculation, no style preferences.',
  '- Use an empty issues array for a clean page.',
  '- Keep detail under 240 characters and in English.',
  '- Output JSON only (no markdown fence, no commentary).',
].join('\n');

/**
 * Lenient JSON parse for vision responses: models sometimes fence the JSON or
 * emit LaTeX backslashes that are invalid JSON escapes.
 */
export function parseVisionJson(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return null;
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = (fenced ? fenced[1] : text).trim();
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  const slice = candidate.slice(start, end + 1);
  for (const variant of [slice, slice.replace(/\\(?![\\"/bfnrtu])/g, '\\\\')]) {
    try {
      return JSON.parse(variant);
    } catch {
      /* keep trying */
    }
  }
  return null;
}

/**
 * Normalise model-produced LaTeX before KaTeX validation (P4 revise).
 *
 * Vision models sometimes copy typographic line-spacing arguments that KaTeX
 * rejects (`\\[4pt]`, `\\[2pt]`) or wrap the body in `\begin{document}` / `$$`.
 * Those made literal `[4pt]`/backslash directives leak into the rendered page.
 */
export function normalizeVisionLatex(raw) {
  let latex = String(raw ?? '');
  // "\\[4pt]" / "\\[1.5ex]" -> plain row separator "\\"
  latex = latex.replace(/\\\\\s*\[\s*\d+(?:\.\d+)?\s*(?:pt|em|ex|mm|cm|in|bp|pc)\s*\]/g, '\\\\');
  // Junk wrappers that never belong to an equation body.
  latex = latex.replace(/\\(?:begin|end)\s*\{(?:document|math|displaymath)\}\s*/g, ' ');
  latex = latex.replace(/^\s*\$\$([\s\S]*?)\$\$\s*$/, '$1');
  latex = latex.replace(/\$\$/g, ' ');
  latex = latex.replace(/\\\[/g, ' ').replace(/\\\]/g, ' ');
  latex = latex.replace(/\\\(/g, ' ').replace(/\\\)/g, ' ');
  return latex.trim();
}

/**
 * Resolve whether the configured model route declares image input, and whether
 * the attachments service needed to publish crops is present.
 */
export async function probeVisionCapability(ctx, route) {
  const provider = route?.provider ?? null;
  const model = route?.model ?? null;
  const attachments = ctx.get('attachments');
  let info = null;
  let error = null;
  try {
    info = await ctx.llm.resolveModelInfo(provider, model);
  } catch (failure) {
    error = String(failure?.message ?? failure).slice(0, 1000);
  }
  const modalities = Array.isArray(info?.inputModalities) ? info.inputModalities : [];
  return {
    provider,
    model,
    supportsImage: modalities.includes('image'),
    inputModalities: modalities,
    contextWindow: info?.context?.contextWindow ?? null,
    reasoning: info?.reasoning ?? null,
    attachmentsService: Boolean(attachments),
    error,
  };
}

/**
 * Reconstruct one display equation from its crop image and measure the call.
 * @returns {Promise<object>} structured verdict with latency/usage/validation.
 */
export async function reconstructEquationFromImage(ctx, route, {
  data,
  mediaType = 'image/png',
  name,
  page = null,
  number = '',
  equationId = null,
  signal,
  log,
  pricing = null,
  requestImages = true,
  maxTokens = 2048,
  reasoningEffort = null,
}) {
  const attachments = ctx.get('attachments');
  if (!attachments) throw new Error('attachments service is unavailable; cannot publish the equation crop');
  const startedAt = Date.now();
  const ref = await attachments.saveImage({ data, mediaType, name });
  const uploadMs = Date.now() - startedAt;
  let imagePrice = null;
  if (pricing?.priceImages) {
    try {
      imagePrice = pricing.priceImages([{ type: 'image', attachment: ref }])?.[0] ?? null;
    } catch {
      imagePrice = null;
    }
  }
  const prompt = JSON.stringify({
    id: equationId,
    page,
    equation_number: number || null,
    instruction: 'Reconstruct the display equation in the attached crop. Return the JSON object now.',
  });
  const content = [];
  if (requestImages) content.push({ type: 'image', attachment: ref });
  content.push({ type: 'text', text: prompt });
  const callStartedAt = Date.now();
  let raw = '';
  let usage = null;
  const usageEvents = [];
  let finish = null;
  const callOptions = {
    provider: route.provider,
    model: route.model,
    system: VISION_EQUATION_SYSTEM,
    messages: [{ role: 'user', content }],
    maxTokens,
    temperature: 0,
    signal,
  };
  if (reasoningEffort) callOptions.reasoningEffort = reasoningEffort;
  // PT-16: gateways that route per conversation need the job session id on
  // vision requests too (the same route object carries it).
  if (route.sessionId) callOptions.sessionId = route.sessionId;
  for await (const chunk of ctx.llm.stream(callOptions)) {
    if (chunk.type === 'text-delta') raw += chunk.text;
    else if (chunk.type === 'usage') {
      usage = chunk.usage;
      usageEvents.push(chunk.usage);
    } else if (chunk.type === 'finish') finish = chunk.reason;
  }
  const latencyMs = Date.now() - callStartedAt;
  if (finish && (finish.kind === 'error' || finish.kind === 'aborted')) {
    const failure = finish.failure ?? {};
    const error = new Error(failure.message ?? `vision model ${finish.kind}`);
    error.code = failure.code;
    error.status = failure.status;
    throw error;
  }
  const parsed = parseVisionJson(raw);
  const latex = normalizeVisionLatex(parsed?.latex);
  const confidence = Number.isFinite(Number(parsed?.confidence)) ? clamp(Number(parsed.confidence), 0, 1) : null;
  const unresolved = parsed?.unresolved === true;
  const validation = validateEquationLatex(latex, { number, displayMode: true });
  const verdict = {
    id: equationId,
    page,
    number: number || '',
    latex,
    confidence,
    unresolved,
    latencyMs,
    uploadMs,
    usage: usage ?? null,
    usageEvents: usageEvents.slice(-6),
    imagePrice,
    image: {
      bytes: ref.bytes,
      width: ref.width,
      height: ref.height,
      mediaType: ref.mediaType,
      originalDimensions: ref.originalDimensions ?? null,
      name: ref.name ?? name ?? null,
    },
    rawResponse: raw.slice(0, 4000),
    validation: {
      acceptable: Boolean(validation.acceptable),
      perfect: Boolean(validation.perfect),
      katexSafe: Boolean(validation.ok),
      coverage: validation.coverage ?? null,
      summary: String(validation.summary ?? '').slice(0, 600),
      hard: (validation.hard ?? []).map((issue) => issue.code),
      soft: (validation.soft ?? []).map((issue) => issue.code),
    },
  };
  log?.(
    `visual ${equationId ?? '?'}: ${verdict.latencyMs} ms, ` +
    `${verdict.usage?.inputTokens ?? '?'} in / ${verdict.usage?.outputTokens ?? '?'} out tokens, ` +
    `latex ${verdict.validation.acceptable ? 'valid' : 'INVALID'}` +
    (imagePrice ? `, ~${imagePrice.visualTokens} visual tokens` : ''),
  );
  return verdict;
}

/* --------------------------------------------------- batched vision requests */

const QA_ISSUE_CODES = new Set([
  'text_fragment',
  'untranslated_prose',
  'unrendered_symbol',
  'formula_readability',
  'figure_layout',
  'blank_defect',
]);

/** Run one multimodal streaming request and return raw text + usage + finish. */
async function streamVision(ctx, route, { system, content, maxTokens, temperature = 0, reasoningEffort, signal }) {
  const callOptions = {
    provider: route.provider,
    model: route.model,
    system,
    messages: [{ role: 'user', content }],
    maxTokens,
    temperature,
    signal,
  };
  if (reasoningEffort) callOptions.reasoningEffort = reasoningEffort;
  // PT-16: gateways that route per conversation need the job session id on
  // vision requests too (the same route object carries it).
  if (route.sessionId) callOptions.sessionId = route.sessionId;
  let raw = '';
  let usage = null;
  let finish = null;
  const usageEvents = [];
  for await (const chunk of ctx.llm.stream(callOptions)) {
    if (chunk.type === 'text-delta') raw += chunk.text;
    else if (chunk.type === 'usage') {
      usage = chunk.usage;
      usageEvents.push(chunk.usage);
    } else if (chunk.type === 'finish') finish = chunk.reason;
  }
  if (finish && (finish.kind === 'error' || finish.kind === 'aborted')) {
    const failure = finish.failure ?? {};
    const error = new Error(failure.message ?? `vision model ${finish.kind}`);
    error.code = failure.code;
    error.status = failure.status;
    throw error;
  }
  return { raw, usage, usageEvents, finish };
}

/**
 * Reconstruct/classify a batch of display-equation crops in one vision request.
 *
 * @param {object} ctx Host context (needs `attachments` + `llm`).
 * @param {object} route provider/model route.
 * @param {Array<{id:string,page:?number,number?:string,data:Buffer,mediaType?:string,name?:string}>} items
 * @param {{maxTokens?:number, reasoningEffort?:string, signal?:AbortSignal, log?:Function}} options
 * @returns {Promise<{rows: Array<object>, raw: string, usage: object|null, latencyMs: number, images: Array<object>}>}
 */
export async function reconstructEquationBatchFromImages(ctx, route, items, options = {}) {
  const attachments = ctx.get('attachments');
  if (!attachments) throw new Error('attachments service is unavailable; cannot publish equation crops');
  const { maxTokens = 8192, reasoningEffort = null, signal, log } = options;
  const images = [];
  for (const item of items) {
    const ref = await attachments.saveImage({
      data: item.data,
      mediaType: item.mediaType ?? 'image/png',
      name: item.name ?? `${item.id}.png`,
    });
    images.push(ref);
  }
  const prompt = JSON.stringify({
    item_ids_in_image_order: items.map((item) => item.id),
    pages: items.map((item) => item.page ?? null),
    equation_numbers: items.map((item) => item.number || null),
    instruction: 'Classify and reconstruct every crop above in order and return the JSON object now.',
  });
  const content = [
    ...images.map((ref) => ({ type: 'image', attachment: ref })),
    { type: 'text', text: prompt },
  ];
  const startedAt = Date.now();
  const streamed = await streamVision(ctx, route, {
    system: VISION_EQUATION_BATCH_SYSTEM,
    content,
    maxTokens,
    reasoningEffort,
    signal,
  });
  const latencyMs = Date.now() - startedAt;
  const parsed = parseVisionJson(streamed.raw);
  const rawRows = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.equations) ? parsed.equations : []);
  const rows = [];
  for (const row of rawRows) {
    if (!row || typeof row !== 'object') continue;
    const id = String(row.id ?? '').trim();
    if (!id) continue;
    const rawKind = String(row.kind ?? 'equation').trim().toLowerCase();
    const kind = rawKind === 'text' ? 'text' : 'equation';
    const latex = normalizeVisionLatex(row.latex);
    const text = String(row.text ?? '').trim();
    const confidence = Number.isFinite(Number(row.confidence)) ? clamp(Number(row.confidence), 0, 1) : null;
    let validation = null;
    if (kind === 'equation' && latex) {
      validation = validateEquationLatex(latex, {
        number: String(row.number ?? items.find((item) => item.id === id)?.number ?? ''),
        displayMode: true,
      });
    }
    rows.push({
      id,
      kind,
      latex,
      text,
      confidence,
      unresolved: row.unresolved === true,
      validation: validation
        ? {
          acceptable: Boolean(validation.acceptable),
          perfect: Boolean(validation.perfect),
          katexSafe: Boolean(validation.ok),
          summary: String(validation.summary ?? '').slice(0, 400),
          hard: (validation.hard ?? []).map((issue) => issue.code),
        }
        : null,
    });
  }
  log?.(
    `vision batch: ${items.length} crop(s) (${items.map((item) => item.id).join(', ')}) -> ` +
    `${rows.length} row(s), ${latencyMs} ms, ${streamed.usage?.inputTokens ?? '?'} in / ${streamed.usage?.outputTokens ?? '?'} out tokens`,
  );
  return {
    rows,
    raw: streamed.raw,
    usage: streamed.usage ?? null,
    usageEvents: (streamed.usageEvents ?? []).slice(-6),
    finish: streamed.finish ?? null,
    latencyMs,
    images: images.map((ref) => ({
      bytes: ref.bytes,
      width: ref.width,
      height: ref.height,
      mediaType: ref.mediaType,
      name: ref.name ?? null,
    })),
  };
}

/**
 * Inspect rendered PDF page images for visible defects (visual QA).
 *
 * @param {Array<{page:number,data:Buffer,mediaType?:string,name?:string}>} pages
 * @returns {Promise<{pagesChecked:number, issues:Array<object>, raw:string, usage:object|null, latencyMs:number}>}
 */
export async function inspectPagesVision(ctx, route, pages, options = {}) {
  const attachments = ctx.get('attachments');
  if (!attachments) throw new Error('attachments service is unavailable; cannot publish page images');
  const { maxTokens = 8192, reasoningEffort = 'high', signal, log } = options;
  const images = [];
  for (const page of pages) {
    const ref = await attachments.saveImage({
      data: page.data,
      mediaType: page.mediaType ?? 'image/png',
      name: page.name ?? `page-${page.page}.png`,
    });
    images.push(ref);
  }
  const prompt = JSON.stringify({
    page_numbers_in_image_order: pages.map((page) => page.page),
    instruction: 'Inspect every page image above and return the JSON object now.',
  });
  const content = [
    ...images.map((ref) => ({ type: 'image', attachment: ref })),
    { type: 'text', text: prompt },
  ];
  const startedAt = Date.now();
  const streamed = await streamVision(ctx, route, {
    system: VISION_QA_SYSTEM,
    content,
    maxTokens,
    reasoningEffort,
    signal,
  });
  const latencyMs = Date.now() - startedAt;
  const parsed = parseVisionJson(streamed.raw);
  const pageRows = Array.isArray(parsed?.pages) ? parsed.pages : Array.isArray(parsed) ? parsed : [];
  const issues = [];
  for (const pageRow of pageRows) {
    if (!pageRow || typeof pageRow !== 'object') continue;
    const page = Number(pageRow.page);
    for (const issue of Array.isArray(pageRow.issues) ? pageRow.issues : []) {
      if (!issue || typeof issue !== 'object') continue;
      const rawCode = String(issue.code ?? '').trim().toLowerCase();
      const code = QA_ISSUE_CODES.has(rawCode) ? rawCode : 'text_fragment';
      const detail = String(issue.detail ?? '').replace(/\s+/g, ' ').trim().slice(0, 240);
      if (!detail) continue;
      issues.push({
        page: Number.isFinite(page) ? page : null,
        code,
        // Visual findings are advisory: the host maps them to `warn`; the
        // model's own severity is preserved for the report/UI only.
        severity: String(issue.severity ?? 'warn').trim().toLowerCase() === 'blocked' ? 'blocked' : 'warn',
        detail,
      });
    }
  }
  log?.(
    `vision QA: ${pages.length} page(s) (${pages.map((page) => page.page).join(', ')}) -> ` +
    `${issues.length} issue(s), ${latencyMs} ms`,
  );
  return {
    pagesChecked: pages.length,
    issues,
    raw: streamed.raw,
    usage: streamed.usage ?? null,
    finish: streamed.finish ?? null,
    latencyMs,
  };
}

