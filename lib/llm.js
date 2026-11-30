/**
 * Terminology verification and translation over the Host `llm` and `web` services.
 *
 * Two-stage terminology flow:
 *  1. the model proposes a domain glossary for the paper;
 *  2. every high-value term is checked with real web searches, and a second model
 *     pass finalizes the glossary with the collected evidence attached.
 *
 * Translation then receives the finalized glossary, keeps math/citations behind
 * opaque placeholders, and validates that every placeholder survived before the
 * translation is accepted.
 */
import fs from 'node:fs';
import path from 'node:path';
import { clamp, jsonFromModel, mapLimit, sleep, textFromModel } from './util.js';
import {
  extractEquationNumber,
  hasMultilineStructure,
  inlineSuspicion,
  isProseInlineFragment,
  katexParse,
  sanitizeEquationNumber,
  sanitizeLatex,
  symbolCoverage,
  unresolvedInlineCodes,
  validateEquationLatex,
  validateInlineLatex,
} from './katex-verify.js';
import { probeVisionCapability, reconstructEquationBatchFromImages } from './visual.js';

const LANG_NAMES = {
  'zh-CN': 'Simplified Chinese',
  'zh-TW': 'Traditional Chinese',
  'en': 'English',
  'ja': 'Japanese',
  'ko': 'Korean',
  'de': 'German',
  'fr': 'French',
  'es': 'Spanish',
  'ru': 'Russian',
  'pt': 'Portuguese',
};

const STOP_TERMS = new Set([
  'the', 'this', 'that', 'these', 'those', 'and', 'for', 'with', 'from', 'into', 'using',
  'paper', 'section', 'figure', 'table', 'equation', 'et', 'al', 'we', 'our', 'can', 'may',
  'introduction', 'conclusion', 'abstract', 'references', 'appendix', 'keywords',
]);
// Glossary verification (T5): ONE merged web search per term, bounded concurrency.
const GLOSSARY_SEARCH_CONCURRENCY = 4;

export function languageName(code) {
  return LANG_NAMES[code] ?? code;
}

export function resolveRoute(ctx, config) {
  const effort = String(config.reasoningEffort ?? '').trim().toLowerCase();
  const withEffort = (route) => (effort ? { ...route, reasoningEffort: effort } : route);
  if (config.provider && config.model) return withEffort({ provider: config.provider, model: config.model });
  const selection = ctx.get('agentDefaultModel')?.currentSelection?.();
  if (selection?.provider && selection?.model) return withEffort({ provider: selection.provider, model: selection.model });
  return withEffort({ provider: 'deepseek-official', model: 'deepseek-flash' });
}

/**
 * Derive a route with a stage-specific reasoning budget.
 *
 * The inline-math repair stage is the one that suffers most from a large
 * reasoning budget: with the adapter default the model can spend the whole
 * output allowance on reasoning and return no text ("ran out of output tokens
 * before producing text"), which turns into retry storms and wasted tokens
 * (measured on the Adam paper: 20 empty-output retries in one job).  The display
 * equation stage keeps the job-level budget because dense derivations benefit
 * from it.  An empty effort means "leave the route unchanged".
 */
export function routeForStage(route, effort) {
  const value = String(effort ?? '').trim().toLowerCase();
  if (!['off', 'low', 'high', 'max'].includes(value)) return route;
  if (value === route.reasoningEffort) return route;
  return { ...route, reasoningEffort: value };
}

async function streamOnce(ctx, route, {
  system, user, maxTokens = 2048, temperature = 0.2, signal, onUsage, sessionId,
}) {
  const messages = [{ role: 'user', content: [{ type: 'text', text: user }] }];
  let text = '';
  let finish;
  const request = {
    provider: route.provider,
    model: route.model,
    system,
    messages,
    maxTokens: Math.max(1, Math.round(maxTokens)),
    temperature,
    signal,
  };
  if (!request.sessionId && route.sessionId) request.sessionId = route.sessionId;
  // PT-15: some provider routes (e.g. a gateway that routes per conversation)
  // reject auxiliary requests that carry no session id; forward it when the
  // caller owns one so request-header contributors can attribute the call.
  if (sessionId) request.sessionId = sessionId;
  if (route.reasoningEffort) request.reasoningEffort = route.reasoningEffort;
  for await (const chunk of ctx.llm.stream(request)) {
    if (chunk.type === 'text-delta') text += chunk.text;
    else if (chunk.type === 'usage') onUsage?.(chunk.usage);
    else if (chunk.type === 'finish') finish = chunk.reason;
  }
  if (finish && (finish.kind === 'error' || finish.kind === 'aborted')) {
    const failure = finish.failure ?? {};
    const error = new Error(failure.message ?? `model ${finish.kind}`);
    error.code = failure.code ?? `LLM_${String(finish.kind).toUpperCase()}`;
    error.status = failure.status;
    throw error;
  }
  if (!text.trim()) {
    const error = new Error(
      finish?.kind === 'max-tokens'
        ? 'model ran out of output tokens before producing text (reasoning budget?)'
        : 'model returned no text',
    );
    error.code = 'LLM_EMPTY_OUTPUT';
    throw error;
  }
  return text;
}

/**
 * Run one model request under a hard per-request deadline.
 *
 * A provider stream can stall without emitting text or a finish event, which
 * would otherwise hang the whole job forever.  The deadline aborts only this
 * attempt; `callLlm` retries within its attempt budget, and a persistent
 * timeout degrades to the caller's existing fallback path instead of leaving
 * the job running indefinitely.
 */
async function streamOnceWithDeadline(ctx, route, request, timeoutMs) {
  if (!(Number(timeoutMs) > 0)) return streamOnce(ctx, route, request);
  const controller = new AbortController();
  const outer = request.signal;
  const onAbort = () => controller.abort(outer?.reason ?? new Error('aborted'));
  if (outer) {
    if (outer.aborted) throw outer.reason ?? new Error('aborted');
    outer.addEventListener('abort', onAbort, { once: true });
  }
  let timer;
  try {
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => {
        controller.abort(new Error('model request deadline reached'));
        const error = new Error(`model request timed out after ${Math.round(timeoutMs)}ms`);
        error.code = 'LLM_TIMEOUT';
        reject(error);
      }, timeoutMs);
      timer.unref?.();
    });
    return await Promise.race([
      streamOnce(ctx, route, { ...request, signal: controller.signal }),
      deadline,
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    outer?.removeEventListener('abort', onAbort);
  }
}

export async function callLlm(ctx, route, request, options = {}) {
  const attempts = options.attempts ?? 3;
  // Generous per-request bound: catches a stalled provider stream without
  // cutting off a legitimate reasoning-heavy reconstruction.
  const requestTimeoutMs = Number(options.requestTimeoutMs) > 0
    ? Number(options.requestTimeoutMs)
    : 300000;
  // Per-stage accounting: every request, retry and token-usage event is added
  // to the job's usage meter (stage names are assigned by the call sites).
  const meter = route?.usage;
  const stage = options.stage ?? 'llm';
  const effective = { ...request, onUsage: (usage) => meter?.add?.(stage, usage) };
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      meter?.request?.(stage);
      return await streamOnceWithDeadline(ctx, route, effective, requestTimeoutMs);
    } catch (error) {
      lastError = error;
      if (request.signal?.aborted) throw error;
      if (error?.code === 'LLM_EMPTY_OUTPUT') meter?.emptyOutput?.(stage);
      // A reasoning-heavy model can consume the entire output budget before
      // emitting text; give the retry a larger budget instead of failing a
      // 100-block translation on one batch.
      if (error?.code === 'LLM_EMPTY_OUTPUT' && effective.maxTokens) {
        effective.maxTokens = Math.min(Math.max(effective.maxTokens * 2, 4096), 16384);
      }
      if (attempt === attempts) break;
      await sleep(900 * attempt, request.signal);
    }
  }
  throw lastError;
}

/* ------------------------------------------------------------------ glossary */

function candidateTerms(extraction) {
  const candidates = new Map();
  const add = (term, count = 1, context = '') => {
    const clean = String(term ?? '').replace(/\s+/g, ' ').trim();
    if (clean.length < 2 || clean.length > 68) return;
    if (/^[\d\s.,;:()[\]{}<>/\\|+=*_^$%#@!?`~-]+$/.test(clean)) return;
    if (STOP_TERMS.has(clean.toLowerCase())) return;
    const key = clean.toLowerCase();
    const existing = candidates.get(key);
    if (existing) {
      existing.count += count;
      if (!existing.context && context) existing.context = context;
    } else {
      candidates.set(key, { term: clean, count, context });
    }
  };
  for (const item of extraction.glossary_candidates ?? []) {
    if (item && typeof item.term === 'string') add(item.term, Number(item.count) || 1, String(item.context ?? '').slice(0, 220));
  }
  // Fallback heuristics: acronyms and multi-word capitalised phrases from the
  // title/abstract/headings, in case the extractor's candidates are thin.
  const seedText = [
    extraction.source?.title,
    extraction.source?.abstract,
    ...(extraction.blocks ?? []).filter((block) => ['title', 'abstract', 'heading'].includes(block.kind)).map((block) => block.text),
  ].filter(Boolean).join('\n');
  for (const match of seedText.matchAll(/\b([A-Z]{2,8}(?:-[A-Z0-9]+)?)\b/g)) add(match[1], 1);
  for (const match of seedText.matchAll(/\b([A-Z][a-z]{2,}(?:[ -][A-Za-z][a-z]{2,}){1,4})\b/g)) add(match[1], 1);
  return [...candidates.values()].sort((a, b) => b.count - a.count);
}

/**
 * "Deep read" seed for terminology discovery (T5).
 *
 * Instead of scanning the whole paper's word frequencies, the glossary pass
 * reads the parts that define the paper's concepts: title, abstract, section
 * headings and the opening paragraphs.  Extraction candidate mentions are kept
 * only as hints; the model decides the final count and scope.
 */
function glossaryReadingContext(extraction) {
  const parts = [];
  const title = String(extraction.source?.title ?? '').trim();
  if (title) parts.push(`TITLE: ${title.slice(0, 300)}`);
  const abstract = String(extraction.source?.abstract ?? '').trim();
  if (abstract) parts.push(`ABSTRACT:\n${abstract.slice(0, 3000)}`);
  const headings = [];
  const opening = [];
  for (const block of extraction.blocks ?? []) {
    if (!block) continue;
    const text = String(block.text ?? '').replace(/\s+/g, ' ').trim();
    if (!text) continue;
    if (block.kind === 'heading') {
      if (headings.length < 60) headings.push(`${block.number ? `${block.number} ` : ''}${text.slice(0, 160)}`);
      continue;
    }
    if ((block.kind === 'paragraph' || block.kind === 'other') && text.length > 120 && opening.length < 6) {
      opening.push(text.slice(0, 900));
    }
  }
  if (headings.length) parts.push(`SECTION HEADINGS (the paper's structure):\n${headings.join('\n')}`);
  if (opening.length) parts.push(`OPENING PARAGRAPHS (definition/introduction prose):\n${opening.join('\n\n')}`);
  const candidates = candidateTerms(extraction).slice(0, 20);
  if (candidates.length) {
    parts.push(`MENTION HINTS (possible terms, hints only — select the KEY ones yourself):\n${candidates.map((item) => item.term).join(', ')}`);
  }
  return parts.join('\n\n').slice(0, 14000);
}

/**
 * Normalise the discovery response into glossary items.
 * Accepts `{terms:[...]}`, `{glossary:[...]}` or a bare array; requires a term
 * and a translation.  No `confidence` is read or produced any more (T5).
 */
function coerceGlossaryTerms(value) {
  const rows = Array.isArray(value) ? value : value?.terms ?? value?.glossary ?? [];
  const out = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const term = String(row.term ?? row.source ?? '').trim();
    const translation = String(row.translation ?? row.target ?? row.term_zh ?? '').trim();
    if (!term || !translation) continue;
    out.push({
      term,
      translation,
      domain: String(row.domain ?? row.field ?? '').trim(),
      definition: String(row.definition ?? row.definition_zh ?? '').trim(),
      usage: String(row.usage ?? row.role ?? row.usage_note ?? '').trim(),
      searchQuery: String(row.searchQuery ?? row.search_query ?? '').trim(),
      note: String(row.note ?? '').trim(),
      // Internal bookkeeping only: never exposed as a UI field.
      status: 'unverified',
      evidence: [],
      sources: [],
    });
  }
  return out;
}

/** One merged verification query per term (≤1 ctx.web.search call per term). */
function glossarySearchQuery(item, targetLang) {
  const base = String(targetLang ?? '').toLowerCase();
  const snippetQuery = String(item.searchQuery ?? '').trim().slice(0, 80);
  if (base.startsWith('zh')) {
    const parts = [`"${item.term}"`];
    if (item.translation) parts.push(`"${item.translation}"`);
    if (snippetQuery && !snippetQuery.toLowerCase().includes(item.term.toLowerCase())) parts.push(snippetQuery);
    parts.push('术语 定义');
    return parts.join(' ').slice(0, 220);
  }
  const parts = [`"${item.term}"`];
  if (item.translation) parts.push(`"${item.translation}"`);
  if (snippetQuery) parts.push(snippetQuery);
  parts.push('terminology definition');
  return parts.join(' ').slice(0, 220);
}

/**
 * Clean a web-search result title/snippet before it can reach the public
 * glossary or the rendered appendix (P5 revise): search engines sometimes echo
 * raw LaTeX (`\begin{document}...`, `\frac{..}`), backslash commands or control
 * characters into the title.
 */
function cleanWebSourceText(value, maxChars = 220) {
  let text = String(value ?? '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, ' ')
    .replace(/\\begin\s*\{[^{}]*\}(?:\s*\[[^\]]*\])?/g, ' ')
    .replace(/\\end\s*\{[^{}]*\}/g, ' ')
    .replace(/\$\$[\s\S]*?\$\$/g, ' ')
    .replace(/\\\([\s\S]*?\\\)|\\\[[\s\S]*?\\\]/g, ' ')
    .replace(/\\[A-Za-z]+\s*/g, ' ')
    .replace(/[{}$\\]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) text = String(value ?? '').replace(/\\[A-Za-z]+/g, ' ').replace(/[{}$\\]/g, ' ').replace(/\s+/g, ' ').trim();
  return text.slice(0, maxChars);
}

/**
 * Verify ONE glossary term with at most one web search.  Failure is
 * non-fatal: the term keeps its translation and gets no source.
 */
async function searchGlossaryTerm(ctx, item, targetLang, signal) {
  const query = glossarySearchQuery(item, targetLang);
  const sources = [];
  try {
    const result = await ctx.web.search({ query, maxResults: 5 }, signal);
    for (const source of result?.sources ?? []) {
      if (!source?.url) continue;
      if (sources.some((entry) => entry.url === source.url)) continue;
      sources.push({
        title: cleanWebSourceText(source.title, 220) || cleanWebSourceText(source.url, 220),
        url: String(source.url),
        snippet: cleanWebSourceText(source.snippet, 320),
        query,
      });
      if (sources.length >= 4) break;
    }
    return { sources, query, error: null };
  } catch (error) {
    if (signal?.aborted) throw error;
    return { sources: [], query, error: String(error?.message ?? error).slice(0, 240) };
  }
}

function glossaryDiscoverySystem(targetLang, softCap) {
  return [
    'You are a meticulous scientific-terminology editor reading a research paper to prepare its translation glossary.',
    `Target language: ${languageName(targetLang)}.`,
    'Read the provided title, abstract, section headings and opening paragraphs, and select the KEY subject-specific concepts a domain reader needs to understand and translate consistently: named methods, models, datasets, metrics, core technical concepts and terms of art.',
    'Rules:',
    '- Cover the paper\'s core concepts; typically 8-20 terms for a full paper. You decide the exact number — never pad with filler or repeat near-duplicates.',
    softCap > 0
      ? `- Return at most ${softCap} items (configured soft cap).`
      : '- There is no external limit on the number of terms; choose the set that best represents the paper.',
    '- Never include generic words (the, this, paper, method, approach...), section titles (Introduction, Conclusion, References), author names, single symbols, or citation/reference-list vocabulary.',
    '- For each term return: {"term":"<exact source term>","translation":"<established target-language term>","domain":"<discipline>","definition":"<1-2 sentence definition in the target language: what it is and its defining properties>","usage":"<how this paper uses it / the research direction where it is commonly used>","searchQuery":"<short verification query: term + target-language keyword>"}.',
    '- Prefer the established academic translation used in the target language. Keep acronyms, formulas and person names unchanged.',
    'Return ONLY a JSON object: {"terms":[...]} (no markdown fence, no commentary).',
  ].join('\n');
}

function glossaryRefineSystem(targetLang) {
  return [
    'You are finalizing a scientific glossary using web evidence collected for each term.',
    `Target language: ${languageName(targetLang)}.`,
    'For each item choose the best established translation and keep/improve the definition and usage. Use the web evidence when it clearly supports a translation; otherwise keep the candidate translation.',
    'Return ONLY a JSON array of {"term":"...","translation":"...","domain":"...","definition":"...","usage":"..."} using the exact source terms. Do not invent URLs. Do not drop items.',
    'Do not return a confidence score; no confidence field is accepted.',
  ].join('\n');
}

/**
 * Build and verify the paper glossary (contract §3 / T5).
 *
 * Discovery reads the paper's title/abstract/headings/opening paragraphs and the
 * model decides the term set (no backend cap when `maxTerms` is 0/absent; an
 * explicit 4-64 value is a soft cap for compatibility).  Verification performs
 * exactly ONE `ctx.web.search` per term.  The returned items carry
 * term/translation/domain/definition/usage/sources only; `status`, `evidence`
 * and `note` stay internal (for translation prompt / rendered appendix / logs)
 * and are stripped from public payloads by the host.
 *
 * @returns {Array<object>} glossary items (plus glossary_* statistics fields)
 */
export async function buildGlossary(ctx, route, extraction, options = {}) {
  const { targetLang, signal, log } = options;
  const rawMaxTerms = Number(options.maxTerms);
  const softCap = Number.isFinite(rawMaxTerms) && rawMaxTerms >= 4 ? Math.min(64, Math.round(rawMaxTerms)) : 0;
  const reading = glossaryReadingContext(extraction);
  const discoverySystem = glossaryDiscoverySystem(targetLang, softCap);
  let glossary = [];
  let glossaryRetries = 0;
  let glossaryFallback = false;
  const DISCOVERY_ATTEMPTS = 2;
  for (let attempt = 1; attempt <= DISCOVERY_ATTEMPTS; attempt += 1) {
    const shorter = attempt > 1;
    const candidates = candidateTerms(extraction).slice(0, 16);
    const attemptSystem = shorter
      ? [
        'You are a scientific-terminology editor preparing a translation glossary.',
        `Target language: ${languageName(targetLang)}.`,
        'Return ONLY a JSON object {"terms":[{"term":"...","translation":"...","domain":"...","definition":"...","usage":"..."}]}.',
        'Select the key terms of the paper; keep acronyms/formulas/person names unchanged; no generic words or section titles.',
        softCap > 0 ? `Return at most ${softCap} items.` : 'You decide the number of terms.',
      ].join('\n')
      : discoverySystem;
    const attemptUser = shorter
      ? [
        extraction.source?.title ? `Title: ${extraction.source.title}` : '',
        extraction.source?.abstract ? `Abstract: ${extraction.source.abstract.slice(0, 1500)}` : '',
        candidates.length ? `Candidate terms: ${candidates.map((item) => item.term).join(', ')}` : '',
        'Produce the glossary JSON object now.',
      ].filter(Boolean).join('\n\n')
      : `${reading}\n\nProduce the glossary JSON object now.`;
    if (attempt > 1) {
      glossaryRetries += 1;
      log?.(`glossary: retrying discovery (attempt ${attempt}/${DISCOVERY_ATTEMPTS}) with a shorter read`);
    }
    try {
      const raw = await callLlm(ctx, route, {
        system: attemptSystem,
        user: attemptUser,
        maxTokens: clamp(1200 + (softCap || 20) * 160, 2400, 12288),
        temperature: shorter ? 0 : 0.1,
        signal,
      }, { attempts: 1, stage: 'glossaryGenerate' });
      let parsed = coerceGlossaryTerms(jsonFromModel(raw));
      if (softCap > 0) parsed = parsed.slice(0, softCap);
      if (parsed.length > 0) {
        glossary = parsed;
        break;
      }
      log?.(`glossary: discovery attempt ${attempt}/${DISCOVERY_ATTEMPTS} returned no usable terms; retrying`);
    } catch (error) {
      if (signal?.aborted) throw error;
      log?.(`glossary: discovery attempt ${attempt}/${DISCOVERY_ATTEMPTS} failed (${error.message}); will retry`);
    }
  }
  if (glossary.length === 0) {
    const candidates = candidateTerms(extraction);
    if (candidates.length > 0) {
      glossaryFallback = true;
      glossary = candidates
        .slice(0, softCap > 0 ? softCap : 12)
        .map((item) => ({
          term: item.term,
          translation: item.term,
          domain: '',
          definition: '',
          usage: '',
          searchQuery: '',
          // A proper-noun placeholder keeps the appendix glossary readable even
          // when the model is briefly unavailable; the status marks it internal.
          note: `heuristic fallback: model glossary unavailable after ${DISCOVERY_ATTEMPTS} attempt(s); term kept as placeholder`,
          status: 'unverified',
          evidence: [],
          sources: [],
        }));
      log?.(`glossary: model discovery failed after ${DISCOVERY_ATTEMPTS} attempt(s); continuing with ${glossary.length} heuristic placeholder term(s)`);
    } else {
      log?.('glossary: model discovery failed and no candidate terms exist; glossary stays empty (translation continues)');
    }
  }
  if (glossary.length === 0) {
    const empty = [];
    empty.glossary_retries = glossaryRetries;
    empty.glossary_fallback = glossaryFallback;
    empty.glossary_empty = true;
    empty.glossary_search_count = 0;
    return empty;
  }
  // One merged web search per term (contract §3): no multi-round, no 8-term cap.
  log?.(
    `glossary: deep-read discovery produced ${glossary.length} term(s)` +
    (softCap > 0 ? ` (soft cap ${softCap})` : ' (count decided by the model)') +
    `; verifying each term with ONE web search (concurrency ${GLOSSARY_SEARCH_CONCURRENCY})`,
  );
  let searchCount = 0;
  await mapLimit(glossary, GLOSSARY_SEARCH_CONCURRENCY, async (item) => {
    if (signal?.aborted) throw signal.reason ?? new Error('aborted');
    searchCount += 1;
    const result = await searchGlossaryTerm(ctx, item, targetLang, signal);
    item.evidence = result.sources;
    item.sources = result.sources.map((source) => ({ title: source.title, url: source.url }));
    if (result.error) {
      item.note = [item.note, `web search failed: ${result.error}`].filter(Boolean).join('; ');
    } else if (item.sources.length === 0) {
      item.note = [item.note, 'web search returned no usable source'].filter(Boolean).join('; ');
    }
    const joined = result.sources
      .map((source) => `${source.title} ${source.snippet}`)
      .join(' ')
      .toLowerCase();
    const translationHit = item.translation ? joined.includes(item.translation.toLowerCase()) : false;
    const termHit = joined.includes(item.term.toLowerCase());
    item.status = translationHit && termHit ? 'verified' : (result.sources.length > 0 ? 'probable' : 'unverified');
  });
  // Final model pass: reconcile translations/definitions against the evidence.
  try {
    const evidencePayload = glossary.map((item, index) => ({
      index,
      term: item.term,
      candidate: item.translation,
      domain: item.domain,
      definition: item.definition,
      usage: item.usage,
      evidence: item.evidence.slice(0, 3).map((source) => ({ title: source.title, snippet: source.snippet, url: source.url })),
    }));
    const raw = await callLlm(ctx, route, {
      system: glossaryRefineSystem(targetLang),
      user: `${JSON.stringify(evidencePayload, null, 2)}\n\nReturn the finalized glossary JSON array.`,
      maxTokens: clamp(1800 + glossary.length * 120, 3000, 12288),
      temperature: 0,
      signal,
    }, { attempts: 1, stage: 'glossaryRefine' });
    const refined = coerceGlossaryTerms(jsonFromModel(raw));
    const byTerm = new Map(refined.map((item) => [item.term.toLowerCase(), item]));
    glossary = glossary.map((item) => {
      const update = byTerm.get(item.term.toLowerCase());
      if (!update) return item;
      return {
        ...item,
        translation: update.translation || item.translation,
        domain: update.domain || item.domain,
        definition: update.definition || item.definition,
        usage: update.usage || item.usage,
      };
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    log?.(`glossary refinement failed, keeping discovery terms + web sources: ${error.message}`);
  }
  for (const item of glossary) {
    item.sources = Array.isArray(item.sources) ? item.sources.slice(0, 4) : [];
    item.evidence = Array.isArray(item.evidence) ? item.evidence.slice(0, 4) : [];
    // Contract §3: these fields are no longer part of the glossary item; only
    // the internal status/evidence/note remain (translation prompt + appendix).
    delete item.confidence;
    delete item.searchQuery;
  }
  const verified = glossary.filter((item) => item.status === 'verified').length;
  log?.(
    `glossary ready: ${glossary.length} terms (${verified} verified with web sources, ${searchCount} web search(es), ` +
    `${glossaryFallback ? 'heuristic fallback' : 'deep-read discovery'})`,
  );
  // Statistics travel with the returned array so translatePaper can surface
  // them in translations.stats / the job result.
  glossary.glossary_retries = glossaryRetries;
  glossary.glossary_fallback = glossaryFallback;
  glossary.glossary_empty = glossary.length === 0;
  glossary.glossary_search_count = searchCount;
  glossary.glossary_soft_cap = softCap;
  glossary.glossary_auto_terms = softCap === 0;
  return glossary;
}

/* --------------------------------------------------------------- translation */

function extractMath(text) {
  const tokens = new Map();
  let counter = 0;
  const source = String(text ?? '');
  const replaced = source.replace(/\\\((.*?)\\\)|\\\[(.*?)\\\]|\[\[[A-Za-z]+:[^\]]+\]\]/gs, (match, inline, display) => {
    counter += 1;
    const token = `[[MATH_${counter}]]`;
    if (inline !== undefined) tokens.set(token, `\\(${inline}\\)`);
    else if (display !== undefined) tokens.set(token, `\\[${display}\\]`);
    else tokens.set(token, match);
    return token;
  });
  return { text: replaced, tokens };
}

function restoreMath(text, tokens) {
  let value = String(text ?? '');
  const missing = [];
  for (const [token, math] of tokens) {
    if (!value.includes(token)) missing.push(token);
    else value = value.split(token).join(math);
  }
  return { text: value, missing };
}

// PT-04 speed: bigger translation batches cut the request count roughly in
// half vs the old 4200 chars / 5 blocks defaults.  Placeholder extraction and
// the per-block placeholder-integrity repair stay unchanged.
const TRANSLATE_BATCH_MAX_CHARS = 6000;
const TRANSLATE_BATCH_MAX_BLOCKS = 8;
export const TRANSLATE_CONCURRENCY = 5;

function blockBatches(blocks, maxChars = TRANSLATE_BATCH_MAX_CHARS, maxBlocks = TRANSLATE_BATCH_MAX_BLOCKS) {
  const batches = [];
  let current = [];
  let chars = 0;
  for (const block of blocks) {
    const size = String(block.text ?? '').length + 120;
    if (current.length > 0 && (current.length >= maxBlocks || chars + size > maxChars)) {
      batches.push(current);
      current = [];
      chars = 0;
    }
    current.push(block);
    chars += size;
  }
  if (current.length) batches.push(current);
  return batches;
}

function parseBlockTranslations(raw, expectedIds) {
  const translations = new Map();
  const text = String(raw);
  const pattern = /\[BLOCK\s+([A-Za-z0-9_-]+)\]\s*([\s\S]*?)\s*\[\/BLOCK\s+\1\]/g;
  for (const match of text.matchAll(pattern)) translations.set(match[1], textFromModel(match[2]));
  if (translations.size === 0) {
    // Lenient fallback 1: pair block-id headers with the content up to the next
    // header, tolerating a missing or id-less closing marker.
    const headers = [...text.matchAll(/\[BLOCK\s+([A-Za-z0-9_-]+)\]/g)];
    for (let index = 0; index < headers.length; index += 1) {
      const id = headers[index][1];
      if (!expectedIds.includes(id)) continue;
      const start = headers[index].index + headers[index][0].length;
      const end = index + 1 < headers.length ? headers[index + 1].index : text.length;
      let body = text.slice(start, end).replace(/\[\/BLOCK[^\]]*\]/g, '');
      body = textFromModel(body);
      if (body) translations.set(id, body);
    }
  }
  if (translations.size === 0 && expectedIds.length === 1) {
    // Lenient fallback 2: a single-block batch where the model returned just the
    // translation without markers.
    const body = textFromModel(text).replace(/^\[BLOCK[^\]]*\]\s*/i, '').replace(/\s*\[\/BLOCK[^\]]*\]$/i, '');
    if (body) translations.set(expectedIds[0], body);
  }
  return translations;
}

function glossaryPrompt(glossary) {
  if (!glossary.length) return 'Glossary: (none)';
  return [
    'Use this verified glossary consistently:',
    ...glossary.map((item) => `- ${item.term} => ${item.translation}${item.status ? ` (${item.status})` : ''}`),
  ].join('\n');
}

// PT-09 D: a failed or incomplete translation batch must be retried by
// splitting it (halve -> ... -> single block) with a larger output budget and a
// short backoff before any block falls back to its source text.  The request
// budget per batch is bounded at 2 * block count (minimum 2) so a persistent
// provider failure (e.g. LLM_EMPTY_OUTPUT) never becomes a retry storm.
const TRANSLATE_SPLIT_MAX_TOKENS = 16384;
const TRANSLATE_SPLIT_BACKOFF_MS = 400;
const TRANSLATE_SPLIT_MAX_DEPTH = 8;

function translateSystemPrompt(targetLang, sourceLang, glossary) {
  return [
    `You are a precise academic translator. Translate ${languageName(sourceLang)} research-paper text into ${languageName(targetLang)}.`,
    'Requirements:',
    '- Translate faithfully and completely, in formal academic register; never summarize or add commentary.',
    '- Preserve each placeholder such as [[MATH_1]] EXACTLY, in the same position. These are formulas; do not translate or reformat them.',
    '- Preserve citation markers ([12], [3, 4]), numeric values, units, section numbers, URLs, and code identifiers.',
    '- For headings, keep the section number prefix and translate only the title text.',
    '- Return ONLY the requested blocks using the exact [BLOCK id] ... [/BLOCK id] markers; no preamble, no code fences.',
    glossaryPrompt(glossary),
  ].join('\n');
}

function translateUserPrompt(prepared) {
  return prepared.map((block) => {
    const context = block.kind === 'heading' && block.section ? ` (section ${block.section})` : '';
    return `[BLOCK ${block.id}]${context}\n${block.promptText}\n[/BLOCK ${block.id}]`;
  }).join('\n\n');
}

function translatePromptChars(prepared) {
  return prepared.reduce((total, block) => total + block.promptText.length, 0);
}

function translateBatchMaxTokens(prepared) {
  return clamp(Math.ceil(translatePromptChars(prepared) * 2.2) + 900, 1600, 16384);
}

function translateSplitMaxTokens(prepared) {
  return clamp(Math.ceil(translatePromptChars(prepared) * 2.8) + 2400, 4096, TRANSLATE_SPLIT_MAX_TOKENS);
}

/**
 * Translate a batch of blocks.
 *
 * The initial request is attempted once; when it throws (typical: the provider
 * exhausted its output budget and returned nothing) or the model omits blocks,
 * the failed subset is split into halves and retried smallest-last with a
 * larger output budget and a short backoff.  Blocks that still fail are kept in
 * the source language and reported in `warnings` (never silently dropped).
 *
 * @returns {Promise<{results:Map<string,{text:string,fallback:boolean,reason?:string}>,
 *   warnings:string[], requests:number, splitRequests:number}>}
 */
export async function translateBatch(ctx, route, blocks, {
  targetLang, sourceLang, glossary, signal, log, splitBackoffMs = TRANSLATE_SPLIT_BACKOFF_MS,
}) {
  const prepared = blocks.map((block) => {
    const math = extractMath(block.text);
    return { ...block, promptText: math.text, tokens: math.tokens };
  });
  const system = translateSystemPrompt(targetLang, sourceLang, glossary);
  const results = new Map();
  const warnings = [];
  const maxRequests = Math.max(2, prepared.length * 2);
  let requests = 0;
  let splitRequests = 0;
  let lastError = null;

  const recordFallback = (block, reason) => {
    if (results.has(block.id)) return;
    results.set(block.id, { text: block.text, fallback: true, reason });
    warnings.push(`block ${block.id}: ${reason}; kept source text`);
  };

  // Restore math placeholders for a parsed response; blocks whose placeholders
  // were lost get one targeted repair request and are returned as unresolved if
  // that repair also fails (the split retry below can then re-ask for them).
  const applyParsed = async (subset, parsed) => {
    const unresolved = [];
    for (const block of subset) {
      const translated = parsed.get(block.id);
      if (!translated) {
        unresolved.push(block);
        continue;
      }
      const restored = restoreMath(translated, block.tokens);
      if (restored.missing.length === 0) {
        results.set(block.id, { text: restored.text, fallback: false });
        continue;
      }
      if (requests < maxRequests) {
        requests += 1;
        try {
          const repairUser = [
            `Translate this block again into ${languageName(targetLang)}.`,
            `Every one of these placeholders MUST appear exact-byte in your output: ${[...block.tokens.keys()].join(', ')}.`,
            `Previous attempt lost: ${restored.missing.join(', ')}.`,
            `[BLOCK ${block.id}]\n${block.promptText}\n[/BLOCK ${block.id}]`,
            'Return only the block with markers.',
          ].join('\n');
          const repairRaw = await callLlm(ctx, route, {
            system,
            user: repairUser,
            maxTokens: clamp(Math.ceil(block.promptText.length * 2.4) + 800, 1200, 16384),
            temperature: 0,
            signal,
          }, { stage: 'translate', attempts: 1 });
          const repaired = parseBlockTranslations(repairRaw, [block.id]).get(block.id);
          if (repaired) {
            const second = restoreMath(repaired, block.tokens);
            if (second.missing.length === 0) {
              results.set(block.id, { text: second.text, fallback: false });
              continue;
            }
          }
        } catch (error) {
          if (signal?.aborted) throw error;
          lastError = error;
          log?.(`repair attempt failed for ${block.id}: ${error.message}`);
        }
      }
      unresolved.push(block);
    }
    return unresolved;
  };

  const attemptSubset = async (subset, depth) => {
    if (subset.length === 0) return;
    if (signal?.aborted) throw signal.reason ?? new Error('aborted');
    if (requests >= maxRequests) {
      const reason = lastError
        ? `translation request failed after split retries (${lastError.message})`
        : 'translation request budget exhausted';
      for (const block of subset) recordFallback(block, reason);
      return;
    }
    if (depth > 0 && splitBackoffMs > 0) await sleep(Math.min(splitBackoffMs * depth, 2400), signal);
    if (depth > 0) splitRequests += 1;
    requests += 1;
    const maxTokens = depth === 0 ? translateBatchMaxTokens(subset) : translateSplitMaxTokens(subset);
    let parsed = null;
    try {
      const raw = await callLlm(ctx, route, {
        system,
        user: translateUserPrompt(subset),
        maxTokens,
        temperature: depth === 0 ? 0.15 : 0.1,
        signal,
      }, { stage: 'translate', attempts: 1 });
      parsed = parseBlockTranslations(raw, subset.map((block) => block.id));
    } catch (error) {
      if (signal?.aborted) throw error;
      lastError = error;
      log?.(`translation request failed for ${subset.map((block) => block.id).join(', ')} (${error.message}); retrying with smaller batches`);
    }
    const unresolved = parsed ? await applyParsed(subset, parsed) : subset.slice();
    if (unresolved.length === 0) return;
    if (depth >= TRANSLATE_SPLIT_MAX_DEPTH) {
      for (const block of unresolved) recordFallback(block, 'translation retry depth limit reached');
      return;
    }
    if (unresolved.length < subset.length) {
      log?.(`translation batch: model omitted ${unresolved.map((block) => block.id).join(', ')}; retrying with smaller batches`);
    }
    const half = Math.ceil(unresolved.length / 2);
    await attemptSubset(unresolved.slice(0, half), depth + 1);
    await attemptSubset(unresolved.slice(half), depth + 1);
  };

  await attemptSubset(prepared, 0);
  for (const block of prepared) {
    if (!results.has(block.id)) {
      recordFallback(block, lastError ? `translation request failed (${lastError.message})` : 'model omitted block');
    }
  }
  const failedCount = [...results.values()].filter((value) => value.fallback).length;
  if (splitRequests > 0) {
    log?.(`translation batch: ${prepared.length} block(s), ${splitRequests} split-retry request(s), ` +
      `${failedCount} block(s) kept the source text`);
  } else if (failedCount > 0) {
    log?.(`translation batch: ${failedCount} block(s) kept the source text`);
  }
  return { results, warnings, requests, splitRequests };
}

async function translateTable(ctx, route, table, { targetLang, signal }) {
  const rows = table.rows;
  if (!Array.isArray(rows) || rows.length === 0) return undefined;
  const system = [
    `Translate the text inside a scientific table into ${languageName(targetLang)}.`,
    'Return ONLY a JSON array of arrays with exactly the same shape. Keep numbers, units, math notation, citations, and symbols unchanged; translate only natural-language cell text.',
    'Empty cells stay empty strings.',
  ].join('\n');
  const raw = await callLlm(ctx, route, {
    system,
    user: JSON.stringify(rows),
    maxTokens: clamp(Math.ceil(JSON.stringify(rows).length * 2.4) + 800, 1200, 12288),
    temperature: 0.1,
    signal,
  }, { stage: 'translate' });
  const parsed = jsonFromModel(raw);
  if (!Array.isArray(parsed) || parsed.length !== rows.length) throw new Error('model returned a differently shaped table');
  return parsed.map((row, rowIndex) => {
    if (!Array.isArray(row)) throw new Error('model returned a non-array table row');
    return rows[rowIndex].map((cell, cellIndex) => String(row[cellIndex] ?? cell ?? ''));
  });
}

export const TRANSLATABLE_KINDS = new Set(['title', 'abstract', 'heading', 'paragraph', 'caption', 'other', 'toc_entry']);
// Verbatim content: never sent to the LLM, never math-extracted, never counted
// as translated blocks.  `code` text may contain newlines (keep them exactly);
// `footnote` text may contain URLs and stays in the source language.
const VERBATIM_KINDS = new Set(['code', 'footnote', 'front_matter']);

/** True when a block must be carried through untouched (verbatim). */
export function isVerbatimBlockKind(kind) {
  return VERBATIM_KINDS.has(String(kind ?? ''));
}

/* ------------------------------------------- translation-integrity audit (C) */

const LATIN_WORD_RE = /[A-Za-z][A-Za-z'-]{1,}/g;
const CJK_CHAR_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/;
const PROSE_MATH_RE = /\\mathrm\s*\{/g;

/** Number of natural-language Latin words (math/citations stripped first). */
function latinWordCount(text, { stripMath = false } = {}) {
  let value = String(text ?? '');
  if (stripMath) value = value.replace(/\\\([\s\S]*?\\\)|\\\[[\s\S]*?\\\]/g, ' ');
  return (value.match(LATIN_WORD_RE) ?? []).length;
}

function hasCjk(text) {
  return CJK_CHAR_RE.test(String(text ?? ''));
}

function targetScriptRequiresCjk(targetLang) {
  const base = String(targetLang ?? '').toLowerCase().split('-')[0];
  return ['zh', 'ja', 'ko'].includes(base);
}

function isProseMathWrapped(text) {
  const wraps = (String(text ?? '').match(PROSE_MATH_RE) ?? []).length;
  // A paragraph that is one big \(...\) run of \mathrm{word} chains is prose
  // that the extractor (or an old translation) mis-classified as maths.
  return wraps >= 3 && hasCjk(text) === false;
}

/* ------------------------------------ "must translate" predicate (P1, revise) */

// Strong pseudo-code signals (matched AFTER stripping maths, so prose about
// formulas is unaffected): arrow/assignment glyphs and set notation.
const CODE_STRONG_SIGNALS = ['@@', '←', '\\leftarrow', '▷', '↦', ':=', '∅', '⟶', '⟼'];
// Property access on the runtime objects is a code signal only when an actual
// identifier follows the dot ("fiber.target", "ctx.use"); a prose sentence that
// merely ends with "the fiber." must stay translatable.
const CODE_PROPERTY_ACCESS_RE = /\b(?:ctx|fiber)\.[A-Za-z_$]|\b(?:ctx|fiber)\[/;
const CODE_DOM_RE = /\bdom\(/;
// Statement keywords that mostly appear in pseudo-code / code lines (two
// distinct hits => code).  "for/if/while/else" are deliberately NOT counted
// here: normal academic prose uses them and must stay translatable.
const CODE_STATEMENT_RES = [
  /\bfunction\b/, /\breturn\b/, /\basync\b/, /\bawait\b/, /\bconst\b/,
  /\bthrow\b/, /\bdelete\b/, /\bimport\b/,
];
const CODE_FOR_DO_RE = /\bfor\b[\s\S]{0,100}\bdo\b/;
const CODE_IF_THEN_RE = /\bif\b[\s\S]{0,120}\bthen\b/;
// Line-numbered pseudo-code: "3 iter", "10 armed", "6 for", ...
const CODE_LINE_NUMBER_RE = /(?:^|[\s;])\d{1,3}\s+(?:async\s+)?(?:function|if|for|while|return|let|const|await|iter|entry|value|deps|url|armed|pending|inverse|task|recover|fiber|ctx|notify|refresh|unload|execute|progress)\b/g;
const CODE_CALL_RE = /[A-Za-z_]\w*\(/g;
// Figure/table state labels: "L-Begin", "O-Insert", "L-Unload", ...
const LABEL_TOKEN_RE = /\b[A-Z]-[A-Z][a-z]+(?:-[A-Z][a-z]+)*\b/g;
const MATH_FULL_RE = /\\\([\s\S]*?\\\)|\\\[[\s\S]*?\\\]/g;
const MATH_STRIP_ARGS_RE = /\\mathrm\s*\{[^{}]*\}/g;

/** Remove inline/display maths and math-font words before code detection. */
function stripMathForBlockDetection(text) {
  return String(text ?? '').replace(MATH_FULL_RE, ' ').replace(MATH_STRIP_ARGS_RE, ' ');
}

/** Length of the inline/display math spans (used for math-dominant fragments). */
function mathSpanChars(text) {
  let total = 0;
  for (const match of String(text ?? '').matchAll(MATH_FULL_RE)) total += match[0].length;
  return total;
}

/* ---------------------- non-prose extraction artefacts (PT-09 root cause B) */

// The extractor can leave non-prose material inside translatable block kinds: a
// reference section misclassified as paragraphs (root cause A), table cells
// leaking out of their table block, front-page author/affiliation lines and
// URL/DOI residues.  The translation audit and the QA gate share this predicate,
// so those artefacts must not be counted as untranslated prose.  Every rule
// below is deliberately conservative: a normal English paragraph, a TOC
// dot-leader line and a short section heading (e.g. "5.4 GPT-2 MEDIUM/LARGE")
// always stay countable.  Reference/code/verbatim *kinds* are excluded earlier
// by their kind; these rules are the defence-in-depth layer for misclassified
// reference paragraphs and table leaks.
const LINK_IDENTIFIER_RES = [
  /\b(?:https?:\/\/|www\.)\S+/i,
  /[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}/,
  /\b(?:doi\s*[:.]?\s*)?10\.\d{4,9}\/[-._;()/:A-Za-z0-9]+/i,
  /\b(?:arXiv|ArXiv|CoRR)\s*[:.,]?\s*(?:abs\/)?\d{4}\.\d{4,5}(?:v\d+)?/,
  /\b(?:abs|pdf)\/\d{4}\.\d{4,5}(?:v\d+)?\b/,
];
const LINK_IDENTIFIER_STRIP_RE = new RegExp(LINK_IDENTIFIER_RES.map((re) => re.source).join('|'), 'gi');
const CATEGORY_TAG_RE = /^\[[A-Za-z]{2}(?:\.[A-Za-z]{2})?\]\.?$/;
const AUTHOR_MARKER_RE = /\\(?:ast|dagger|ddagger|star|mathsection|natural)\b/;
const AUTHOR_CORNER_SYMBOL_RE = /[A-Za-z][*∗†‡]/;
const TOC_DOT_LEADER_RE = /(?:\.\s*){5,}\d+\s*$/;
const BIB_BRACKET_RE = /^\[(?:\d{1,3}|[A-Za-z][A-Za-z+.-]*\d*)\]\s+/;
const NAME_PARTICLES = new Set([
  'van', 'von', 'der', 'den', 'de', 'da', 'di', 'du', 'del', 'della', 'dos', 'das',
  'la', 'le', 'ter', 'ten', 'bin', 'al', 'el', 'st', 'saint',
]);
const NAME_LINK_WORDS = new Set([...NAME_PARTICLES, 'and']);
const NAME_INITIALS_RE = /^(?:[A-Z]\.){1,3}(?:-[A-Z]\.)*$/;
const NAME_CAPITALIZED_RE = /^\p{Lu}[\p{L}'’]+(?:[-'’][\p{L}]+)*$/u;
const NAME_ALLCAPS_RE = /^\p{Lu}{2,}(?:-\p{Lu}{2,})*$/u;
const NAME_MARKER_RE = /[*∗†‡★☆✦✧✩✪✫✬✭✮✯✰]+/g;
const NAME_HYPHEN_BREAK_RE = /^[A-Za-z][A-Za-z'’]*-$/;
const PROSE_WORD_RE = /^[A-Za-z][a-z]{1,}$/;
const SENTENCE_END_RE = /[.!?][)"'’\]]*\s*$/;
// Reference-section residue that the extractor may still misclassify as
// paragraphs: venue/publisher markers, ISBN/ISSN and page/volume ranges.
const REFERENCE_VENUE_RE = /\b(?:In\s+(?:Advances|Proceedings|Proc\.?|the\s+\d{4})|Proceedings\s+of|Association\s+for|Computational\s+Linguistics|Learning\s+Representations|Neural\s+Information|Machine\s+Learning|pages?\s+\d|pp\.\s*\d|vol\.\s*\d|no\.\s*\d|doi\s*:\s*10\.|arXiv\s+preprint|CoRR|MIT\s+Press|Springer|Elsevier|PMLR|JMLR)\b/i;
const REFERENCE_AUXILIARY_RE = /\b(?:we|our|us|was|were|can|could|will|would|should|may|might|must|do|does|did|this|these|those)\b/i;

/** A word shape that appears inside a person name (initial, capitalised, particle). */
function isNameWord(rawWord, previousWord) {
  let word = String(rawWord ?? '')
    .replace(NAME_MARKER_RE, '')
    .replace(/^[([{]+/, '')
    .replace(/[;,]+$/, '')
    .trim();
  if (!word) return false;
  if (NAME_INITIALS_RE.test(word)) return true;
  const core = word.replace(/[.)\]}]+$/, '');
  if (core && NAME_INITIALS_RE.test(core)) return true;
  // Single-letter names/initials without the dot ("Lalit R Bahl").
  if (/^[A-Z]$/.test(core)) return true;
  if (core && NAME_CAPITALIZED_RE.test(core)) return true;
  if (core && NAME_ALLCAPS_RE.test(core)) return true;
  if (NAME_HYPHEN_BREAK_RE.test(word)) return true;
  if (previousWord && NAME_HYPHEN_BREAK_RE.test(String(previousWord))) {
    if (/^[a-z]{1,5}$/.test(word)) return true;
  }
  if (/^[a-z]{1,2}\.$/.test(word)) return true;
  // Apostrophe particles glued to the name: "d’Autume", "d'Autume".
  if (/^[a-z]{1,3}['’]\p{Lu}/u.test(word)) return true;
  if (NAME_LINK_WORDS.has(word.toLowerCase()) && /^[a-z]/.test(word)) return true;
  return false;
}

/**
 * True when a block is a persons-only list: the wrapped author list of a
 * reference entry or a front-matter contributor line.  The whole text must
 * consist of name words (initials, capitalised names, particles) plus years,
 * so a real sentence that merely names a few authors stays translatable.
 */
function looksLikeAuthorList(text, kind) {
  // A title-case heading can list words that look like names
  // ("Language Modeling, Cloze, and Completion Tasks", "Fairness, Bias, and
  // Representation").  A heading carrying lowercase function words is prose,
  // not a reference author list; non-heading kind author lists are unchanged.
  if (String(kind ?? '') === 'heading' && PROSE_FUNCTION_WORDS_RE.test(String(text ?? ''))) return false;
  let cleaned = String(text ?? '').replace(BIB_BRACKET_RE, '').replace(NAME_MARKER_RE, ' ');
  // Numbered contributor lines: "4. Kaili Huang 5. Ben Prystawski".
  if (/^\d{1,3}\.\s/.test(cleaned)) cleaned = cleaned.replace(/(?:^|\s)\d{1,3}\.\s/g, ' ');
  const chunks = cleaned.split(/[,;]/).map((chunk) => chunk.trim()).filter(Boolean);
  if (chunks.length < 2) return false;
  let words = 0;
  let nameWords = 0;
  for (const chunk of chunks) {
    const chunkWords = chunk.split(/\s+/).filter(Boolean);
    if (chunkWords.length > 8) return false;
    for (let index = 0; index < chunkWords.length; index += 1) {
      const word = chunkWords[index];
      words += 1;
      if (isNameWord(word, chunkWords[index - 1])) {
        nameWords += 1;
        continue;
      }
      const bare = word.replace(/^[([{]+/, '').replace(/[.,;:)\]}]+$/, '');
      // A publication year or "et al." inside a reference line is expected.
      if (/^(?:19|20)\d{2}[a-z]?$/.test(bare) || /^(?:et|al)$/i.test(bare)) continue;
      return false;
    }
  }
  if (words < 3) return false;
  // At least two name words and a name-word share high enough that the block
  // reads as a pure name list, not as a sentence with a few authors.
  return nameWords >= 3 && nameWords / words >= 0.8;
}

/** True for a numeric/table-cell token from an extracted table row. */
function isNumericToken(token) {
  const value = String(token ?? '').replace(/^[([{]+/, '').replace(/[)\]},;]+$/, '').trim();
  if (!value) return false;
  return /^[-+−–—]?\d+(?:[.,]\d+)*(?:%|×)?$/.test(value)
    || /^[-+]?\d+(?:[.,]\d+)*[eE][-+]?\d+$/.test(value)
    || /^\d+:\d+$/.test(value)
    || /^\d+(?:\.\d+)?[KMBGTPkmbgtp]$/.test(value)
    || /^\d+[-–]\d+$/.test(value)
    || /^\d+\.$/.test(value);
}

/** Digits / (digits + letters), used to recognise a table dump. */
function digitLetterRatio(text) {
  const stripped = String(text ?? '').replace(/\s+/g, '');
  const digits = (stripped.match(/\d/g) ?? []).length;
  const letters = (stripped.match(/[A-Za-z]/g) ?? []).length;
  if (digits + letters === 0) return 0;
  return digits / (digits + letters);
}

/** Number of standalone ALL-CAPS runs ("SCALING", "MEDIUM/LARGE", "GPT"). */
function uppercaseRunCount(text) {
  return (String(text ?? '').match(/(?<![A-Za-z])[A-Z]{2,}(?![A-Za-z])/g) ?? []).length;
}

/** Strip trailing non-alphanumeric punctuation from a token ("Retriever:" -> "Retriever"). */
function stripTrailingPunctuation(token) {
  return String(token ?? '').replace(/[^\p{L}\p{N}]+$/u, '');
}

const HEADING_WORD_TOKEN_RE = /^[\p{L}'’\-–—]+$/u;
// A label token is a compact alphanumeric marker such as "800K", "B.3.3", "v2.0"
// (letters/digits/dots only, at least one digit).
const HEADING_LABEL_TOKEN_RE = /^[\p{L}0-9.]*[0-9][\p{L}0-9.]*$/u;
const PROSE_FUNCTION_WORDS_RE = /\b(?:and|of|for|with|the|to|in|on)\b/;

/**
 * True when a block reads as a real prose section heading even though it has no
 * lowercase words: "RELATED WORKS", "PROBLEM STATEMENT", "OUR METHOD",
 * "INTRODUCTION", "RESULTS", "Pre-training BERT", "B.3.3. 800K Supervised Data",
 * "SQuAD v2.0".  Used to exempt heading-kind blocks from the generic short-label
 * / ALL-CAPS branches of the table-dump heuristic and from the model-label-row
 * heuristic (a model name list is a genuine heading inside a heading block).
 *
 * Conservative: requires heading kind, no bracket/slash glyphs, no sentence
 * punctuation, one real word of >= 5 letters, at most two symbol tokens and no
 * digit-labelled-only rows.  Pure abbreviation clusters ("NSP MNLI NER",
 * "MASK SAME RND MNLI") and single short abbreviations ("NLI") stay artefacts.
 */
function isProseHeading(text, kind) {
  if (String(kind ?? '') !== 'heading') return false;
  const value = String(text ?? '').trim();
  if (!value || SENTENCE_END_RE.test(value)) return false;
  if (/[/{}[\]()]/.test(value)) return false;
  const tokens = whitespaceTokens(value)
    .map((token) => stripTrailingPunctuation(token))
    .filter(Boolean);
  if (tokens.length === 0) return false;
  let wordTokens = 0;
  let labelTokens = 0;
  let symbolTokens = 0;
  let longestWord = 0;
  let firstWord = '';
  for (const token of tokens) {
    if (HEADING_WORD_TOKEN_RE.test(token)) {
      wordTokens += 1;
      if (!firstWord) firstWord = token;
      longestWord = Math.max(longestWord, (token.match(/\p{L}/gu) ?? []).length);
      continue;
    }
    if (HEADING_LABEL_TOKEN_RE.test(token)) {
      labelTokens += 1;
      continue;
    }
    // A token that carries digits but is not a clean version/section label is a
    // model/version label row, not a prose heading.
    if (/\d/.test(token)) return false;
    symbolTokens += 1;
  }
  if (symbolTokens > 2) return false; // glyph soup, e.g. a leaked formula row
  if (wordTokens === 0 || longestWord < 5) return false;
  if (wordTokens >= 2) return true;
  // A single real word plus at most one version/section label: the vowel test
  // separates words ("RESULTS", "FEVER", "Hyper-Parameters") from abbreviation
  // clusters ("NLI", "NSP").
  if (labelTokens <= 1) {
    return (firstWord.match(/[aeiouAEIOU]/g) ?? []).length >= 2;
  }
  return false;
}

/** True for numeric/table-row dumps that the extractor leaked as text blocks. */
function looksLikeTableDump(text, kind) {
  const kindName = String(kind ?? '');
  // A title or abstract is prose by contract; never guess on those.
  if (kindName === 'title' || kindName === 'abstract') return false;
  const stripped = stripMathForBlockDetection(text);
  const tokens = stripped.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return false;
  // Section headings keep their dot-leader TOC lines countable.
  if (TOC_DOT_LEADER_RE.test(stripped)) return false;
  // A heading kind block that reads as words is a real prose section heading and
  // must never be swallowed by the numeric/label heuristics below: TITLE-CASE and
  // ALL-CAPS headings ("RELATED WORKS", "PROBLEM STATEMENT", "INTRODUCTION",
  // "Pre-training BERT", "B.3.3. 800K Supervised Data", "SQuAD v2.0").  Numeric
  // dumps have no >=5-letter word to reach this branch; pure abbreviation
  // clusters ("NSP MNLI NER", "NLI") fail the word/vowel test.
  if (isProseHeading(stripped, kindName)) return false;
  const numeric = tokens.filter(isNumericToken).length;
  const plainWords = tokens.filter((token) => PROSE_WORD_RE.test(stripTrailingPunctuation(token))).length;
  const upperRuns = uppercaseRunCount(stripped);
  const digitRatio = digitLetterRatio(stripped);
  const section = stripped.match(/^(\d+)(?:\.(\d+))?\.?\s+\S/);
  const major = section ? Number(section[1]) : 0;
  const minor = section && section[2] !== undefined ? Number(section[2]) : undefined;
  // A section number is a small positive major, optionally with a small
  // non-zero minor: "5.4 ...", "12.3 ...".  A table score such as "1.0" or
  // "0.182" is NOT a section number.
  const sectionNumbered = Boolean(section) && major >= 1 && major <= 40
    && (minor === undefined || (minor > 0 && minor <= 40));
  // Overwhelmingly numeric content is a table dump regardless of any section
  // number: "4.1 Trillion 175 Billion 4.54e+24 ...".
  if (digitRatio >= 0.32) return true;
  // Real prose section headings that merely start with a section number:
  // "5.5 SCALING UP TO GPT-3 175B", "5.4 GPT-2 MEDIUM/LARGE", "5.1 BASELINES",
  // "5.2 Related Work" -- never swallow those as table leaks.
  if (sectionNumbered && (upperRuns >= 1 || plainWords >= 1)) return false;
  // Mostly numeric tokens: "2.08 2.71 3.09 ...".
  if (tokens.length >= 4 && numeric / tokens.length >= 0.6 && plainWords <= 1) return true;
  // High digit density with no real words at all: "1.0 GPT-3 Small",
  // "216:216 GPT-3 Medium", "83.1 crass_ai", "34.5% GPT-3 5-shot".
  if (digitRatio >= 0.18 && plainWords <= 1) return true;
  // A short run of numeric/identifier tokens with no prose word:
  // "MassiveWeb 1.9 TB", "604M", "216:200 GPT-3 XL", "Date Sports 100".
  if (tokens.length <= 6 && numeric >= 1 && plainWords === 0) return true;
  // A very short label row with a number but no lowercase prose at all
  // ("Date Sports 100", "Table 5 Results"): table/figure axis labels.
  if (tokens.length <= 4 && numeric >= 1 && !SENTENCE_END_RE.test(stripped)
    && (stripped.match(/\b[a-z]{2,}\b/g) ?? []).length === 0) {
    return true;
  }
  // A real prose section heading in title case can look exactly like a label
  // row (ALL-CAPS headings: "RELATED WORKS", "PROBLEM STATEMENT"); those are
  // already exempted at the top of this function.
  // A short all-label line of a table/figure header: "GPT-3 (FT)",
  // "Chinchilla Gopher", "NSP MNLI NER", "Claude-3.5- GPT-4o DeepSeek ..."
  // (only paragraph/heading/other kinds; title-case headings keep their prose
  // words and stay countable, and section-numbered headings are guarded above).
  if (!hasCjk(stripped) && (kindName === 'paragraph' || kindName === 'heading' || kindName === 'other')
    && tokens.length >= 1 && tokens.length <= 8 && plainWords === 0
    && !SENTENCE_END_RE.test(stripped)) {
    return true;
  }
  return false;
}

/** Table-cell marker text: "{news article}", "{list of facts}". */
function looksLikeCellPlaceholder(text) {
  const trimmed = String(text ?? '').trim();
  return /^\{[^{}\n]{1,80}\}$/.test(trimmed) && !SENTENCE_END_RE.test(trimmed);
}

// Model/dataset family names that appear as table axis labels ("Chinchilla
// Gopher", "GPT-3 Gopher Chinchilla", "Chinchilla (70B) Gopher (280B) ...").
const MODEL_LABEL_RE = /^(?:gpt-?[234](?:\.\d)?|gpt-?3\.5|bert|roberta|albert|llama|opt|bloom|gopher|chinchilla|palm|instructgpt|t5|xlnet|deberta|bart|electra|jurassic-?\d*|mt-?nlp|transformer(?:-xl)?|[a-z]+-[a-z0-9]+)$/i;
const MODEL_SIZE_TOKEN_RE = /^\(?\d+(?:\.\d+)?[KMB]\)?$/i;

/** True for a short line that is only model/dataset names and parameter sizes. */
function looksLikeModelLabelRow(text) {
  const tokens = whitespaceTokens(text).map((token) => token.replace(/[,;]/g, ''));
  if (tokens.length < 2 || tokens.length > 8) return false;
  if (SENTENCE_END_RE.test(text)) return false;
  let modelTokens = 0;
  for (const token of tokens) {
    if (MODEL_SIZE_TOKEN_RE.test(token)) continue;
    if (!MODEL_LABEL_RE.test(token)) return false;
    modelTokens += 1;
  }
  return modelTokens >= 2;
}

/** True for citation-only fragments such as "Kaplan et al. (2020)". */
function looksLikeCitationLine(text) {
  const trimmed = String(text ?? '').trim();
  if (/\b[a-z]{3,}\b/.test(trimmed.replace(/\bet\s+al\b/g, ''))) return false;
  return /^(?:[A-Z][\w'’.-]*\s+)*(?:et\s+al\.?|and\s+[A-Z][\w'’.-]+)?\s*\(\s*(?:19|20)\d{2}[a-z]?\s*\)\.?$/.test(trimmed)
    || /^\(\s*[A-Z][\w'’.-]*(?:\s+et\s+al\.?)?,?\s+(?:19|20)\d{2}[a-z]?\s*\)\.?$/.test(trimmed);
}

/**
 * True for a numbered contributor/acknowledgement line where the names are
 * separated by ordinal markers instead of commas:
 * "1. Gordon Chi", "Virginia Adams 3. Max Du", "24. Amelia Hardy 25. Zhengxuan Wu".
 */
function looksLikeNumberedContributorLine(text) {
  if (!/(?:^|\s)\d{1,3}\.\s/.test(text)) return false;
  if (SENTENCE_END_RE.test(text)) return false;
  const tokens = whitespaceTokens(text);
  let nameWords = 0;
  const bareWords = [];
  for (const token of tokens) {
    if (/^\d{1,3}\.$/.test(token)) continue;
    bareWords.push(token);
    if (isNameWord(token)) {
      nameWords += 1;
      continue;
    }
    const bare = token.replace(/^[([{]+/, '').replace(/[.,;:)\]}]+$/, '');
    if (!/^(?:19|20)\d{2}[a-z]?$/.test(bare)) return false;
  }
  return nameWords >= 2 && nameWords >= Math.ceil(bareWords.length * 0.8);
}

/** Whitespace tokens of a block text. */
function whitespaceTokens(text) {
  return String(text ?? '').split(/\s+/).filter(Boolean);
}

/**
 * Classify a block as a known non-prose extraction artefact.
 * @returns {string|null} short reason, or null when the block is prose.
 */
export function nonProseArtifactReason(sourceText, kind) {
  const text = String(sourceText ?? '').trim();
  if (!text) return null;
  const kindName = String(kind ?? '');
  const plain = stripMathForBlockDetection(text);
  const words = plain.match(/[A-Za-z]{2,}/g) ?? [];
  // TOC dot-leader lines are real translatable text (contract fixture): never
  // let a shape rule swallow a line that clearly belongs to a table of contents.
  if (TOC_DOT_LEADER_RE.test(plain)) return null;
  // 1) Pure link / e-mail / DOI / arXiv identifier lines.
  if (LINK_IDENTIFIER_RES.some((re) => re.test(text))) {
    const rest = text.replace(LINK_IDENTIFIER_STRIP_RE, ' ');
    if ((rest.match(/[A-Za-z]{2,}/g) ?? []).length <= 2) return 'link-only line';
  }
  if (CATEGORY_TAG_RE.test(text)) return 'category tag';
  // 2) Author-corner markers on a short name/affiliation line.
  if ((AUTHOR_MARKER_RE.test(text) || AUTHOR_CORNER_SYMBOL_RE.test(plain)) && words.length <= 4) {
    return 'author marker line';
  }
  // 3) Front-matter contributor/affiliation lines: 'other' kind, no lowercase
  // prose whatsoever and not a sentence (link identifiers are already exempt).
  if (kindName === 'other' && !SENTENCE_END_RE.test(plain)) {
    const withoutLinks = plain.replace(LINK_IDENTIFIER_STRIP_RE, ' ');
    const withoutLinkWords = withoutLinks.match(/[A-Za-z]{2,}/g) ?? [];
    if (withoutLinkWords.length >= 1 && withoutLinkWords.length <= 12 && !/\b[a-z]{2,}\b/.test(withoutLinks)) {
      return 'front-matter name line';
    }
  }
  // 4) Author lists / full-name reference entries.
  if (looksLikeAuthorList(plain, kindName)) return 'author list';
  // 4a) Numbered contributor/acknowledgement lists ("1. Gordon Chi",
  // "Virginia Adams 3. Max Du").
  if (looksLikeNumberedContributorLine(plain)) return 'contributor list';
  // 4b) Front-matter contact lines: e-mail/URL residues in an 'other' block
  // that is not a sentence (author affiliation footers).
  if (kindName === 'other' && !SENTENCE_END_RE.test(plain) && /@|\b(?:https?:\/\/|www\.)/i.test(text)) {
    return 'front-matter contact line';
  }
  // 5) Reference-section residue: ISBN/ISSN metadata and venue+year lines that
  // the extractor still emitted as paragraphs (defence layer for root cause A).
  if (/\b(?:ISBN|ISSN)\b/i.test(text)) return 'reference metadata';
  if (REFERENCE_VENUE_RE.test(text) && /(?:19|20)\d{2}/.test(text)
    && !REFERENCE_AUXILIARY_RE.test(text) && text.length <= 400) {
    return 'reference venue line';
  }
  // Wrapped reference continuation: the line starts mid-sentence (lowercase)
  // and ends in a venue marker without repeating the publication year.
  if (/^[a-z]/.test(plain) && REFERENCE_VENUE_RE.test(text) && text.length <= 320) {
    return 'reference continuation';
  }
  // Citation-only fragment ("Kaplan et al. (2020)") left over from a reference
  // list or a table caption.
  if (looksLikeCitationLine(text)) return 'citation fragment';
  // 6) Table leaks, numeric dumps and label-only rows.
  if (looksLikeTableDump(text, kindName)) return 'table leak';
  // A model-name row is an artefact, unless the block is a real prose heading
  // that happens to contain model names ("Pre-training BERT", "Fine-tuning BERT").
  if (!isProseHeading(plain, kindName) && looksLikeModelLabelRow(plain)) return 'model label row';
  if (/^[A-Za-z][\w.-]*(?:\s+[A-Za-z][\w.-]*)?\s+\d{1,2}-shot$/.test(plain.trim())) return 'axis label';
  // 7) Shell/script lines the extractor put into heading/paragraph blocks.
  const compact = text.trim();
  if (compact.length <= 140 && (
    /^(?:\d{1,3}\s+)?(?:import|def|class|return|print|cp|rm|mv|ls|head|cat|echo|cd|mkdir|pip|python|sudo|apt|curl|wget)\s+\S/.test(compact)
    || /^(?:\d{1,3}\s+)?from\s+[\w.]+\s+import\s+[\w.*]+/.test(compact)
  )) {
    return 'code line';
  }
  // 8) A lone identifier token: "pile_cc", "604M", "log/qwen2.5.".
  const singleToken = plain.trim();
  if (singleToken && !/\s/.test(singleToken)) {
    if (/^[A-Za-z0-9_.-]*_[A-Za-z0-9_.-]+$/.test(singleToken)) return 'identifier token';
    if (/^[\w.-]*\/[\w./-]+$/.test(singleToken)) return 'path token';
    if (/^\d+(?:[.,]\d+)*%?$/.test(singleToken)) return 'numeric token';
  }
  // 9) Table-cell placeholder braces.
  if (looksLikeCellPlaceholder(text)) return 'cell placeholder';
  // 10) Agent-trajectory / table fragments: "Finish[REFUTES]", "[CLS] Tok...".
  if (/^[A-Za-z]+\s*\[[A-Za-z_]+\]$/.test(singleToken)) return 'trajectory label';
  if (/^[A-Z][A-Za-z]*\s*\[[^\]\n]{1,80}\]$/.test(text.trim())) return 'trajectory label';
  const specialTokenHits = (text.match(/\[(?:CLS|SEP|MASK|PAD|UNK)\]/g) ?? []).length
    + (text.match(/\bTok(?:M|en)?\b/g) ?? []).length;
  if (specialTokenHits >= 2 && whitespaceTokens(text).length <= 14) return 'trajectory fragment';
  if (/^(?:\[[A-Z]{2,}\]\s*)?(?:[A-Za-z]+\.{2,}\s*)+[A-Za-z]*$/.test(singleToken)) return 'fragment token';
  // 11) Metric table cells: "dev acc 2", "test bleu-sb 12".
  if (kindName !== 'heading' && whitespaceTokens(text).length <= 3 && !/[A-Z]/.test(text)
    && /^(?:dev|test|train|valid|acc|bleu|loss|f1|rouge)/i.test(text.trim())) {
    return 'metric cell';
  }
  return null;
}

/**
 * Decide whether a block is natural-language prose that MUST be translated.
 *
 * A "must translate" block is a normal title/heading/paragraph/caption.  The
 * translation-integrity audit and the QA gate share this predicate so
 * verbatim-like extraction artefacts are never counted as untranslated:
 *  - pseudo-code / code lines (arrows, statement keywords, line-numbered lines,
 *    runtime property access, call syntax);
 *  - figure/table label legend rows (L-Begin/O-Insert/...);
 *  - pure math/symbol fragments with almost no prose left after removing maths;
 *  - non-prose extraction residues: link/DOI/arXiv lines, author/affiliation
 *    lines, reference-entry author lists, table-cell leaks and numeric dumps.
 * Conservative by design: a normal English/Chinese paragraph that merely
 * contains inline maths still counts as translatable.
 *
 * @param {string} sourceText
 * @param {string} kind block kind
 * @returns {boolean} true when the block must be translated
 */
export function isProseTranslatableBlock(sourceText, kind) {
  const text = String(sourceText ?? '').trim();
  if (!text) return false;
  if (!TRANSLATABLE_KINDS.has(String(kind ?? ''))) return false;
  // TOC entry titles are short structural labels ("Introduction", "GPT-4",
  // "NLI").  The body-paragraph artefact rules below would silently drop some
  // of them from the audit/QA denominator (e.g. "GPT-4" reads as a table leak,
  // "Chinchilla 5-shot" as an axis label); a non-empty TOC title always counts
  // as prose that must be translated.
  if (String(kind ?? '') === 'toc_entry') return true;
  const codeText = stripMathForBlockDetection(text);
  const codeWords = codeText.split(/\s+/).filter(Boolean);
  const hasMath = /\\\(|\\\[|\\mathrm\s*\{/.test(text);
  // 1) Pseudo-code / code lines.
  const strongHit = CODE_STRONG_SIGNALS.some((signal) => codeText.includes(signal))
    || CODE_PROPERTY_ACCESS_RE.test(codeText)
    || CODE_DOM_RE.test(codeText);
  const statementHits = CODE_STATEMENT_RES.filter((pattern) => pattern.test(codeText)).length;
  const lineNumberHits = (codeText.match(CODE_LINE_NUMBER_RE) ?? []).length;
  const callCount = (codeText.match(CODE_CALL_RE) ?? []).length;
  const forDoHit = CODE_FOR_DO_RE.test(codeText);
  const ifThenProse = CODE_IF_THEN_RE.test(codeText) && codeText.trim().length < 160;
  // A long prose paragraph can easily contain "function" and "return" once
  // each; the statement-keyword rule only applies to short code-like lines.
  if (
    strongHit
    || (statementHits >= 2 && codeText.length < 320)
    || lineNumberHits >= 2
    || (lineNumberHits >= 1 && statementHits >= 1)
    || (lineNumberHits >= 1 && codeText.trim().length < 260 && /[()]/.test(codeText))
    || (callCount >= 3 && (lineNumberHits >= 1 || statementHits >= 1 || strongHit))
    || forDoHit
    || (ifThenProse && String(kind) === 'heading')
  ) {
    return false;
  }
  // 2) Figure/table label legend rows ("L-Begin", "O-Insert", ...): require a
  // high label density or a state word, so prose that merely mentions a
  // lifecycle label stays translatable.
  const labelTokens = text.match(LABEL_TOKEN_RE) ?? [];
  const stateWord = /\b(?:Active|Inactive|Reloading|Unloading|Unloaded|Idle)\b/.test(codeText);
  if (labelTokens.length >= 1 && stateWord) return false;
  if (labelTokens.length >= 2) {
    const labelDensity = labelTokens.length / Math.max(1, codeWords.length);
    if (codeWords.length <= 14 || labelDensity >= 0.3) return false;
  }
  // 3) Pure math / symbol fragments: only checked when the block contains
  // maths, so short prose headings ("Transformer") stay translatable.
  if (hasMath) {
    const strippedWords = (stripMathForBlockDetection(text).match(/[A-Za-z]{2,}/g) ?? []);
    if (strippedWords.length < 2) return false;
  }
  // 4) Known non-prose extraction artefacts (PT-09): URL/author/reference/
  // table residue never counts as untranslated prose.
  if (nonProseArtifactReason(text, kind)) return false;
  return true;
}

/**
 * Classify one translated block.  A block is NOT translated when the target is
 * empty, byte-identical to an English source, or still a `\(\mathrm{...}\)`
 * prose wrapper.  reference/code/verbatim blocks never reach this check.
 * @returns {string|null} short failure code, or null when the block is fine.
 */
function untranslatedReason(block, targetText, { targetLang, sourceLang }) {
  const sourceText = String(block?.text ?? '').trim();
  if (!sourceText) return null;
  const kindName = String(block?.kind ?? '');
  const target = String(targetText ?? '').trim();
  if (!target) return 'empty target text';
  const targetBase = String(targetLang ?? 'zh-CN').toLowerCase().split('-')[0];
  const sourceBase = String(sourceLang ?? 'en').toLowerCase().split('-')[0];
  const sourceHasProse = latinWordCount(sourceText, { stripMath: true }) >= 2;
  // A short table-of-contents title is often a proper noun or a model/dataset
  // label that legitimately stays identical ("SuperGLUE", "NLI"); the generic
  // "target === source" rule would report it as untranslated and, because TOC
  // entries are consecutive blocks, two such rows would block the whole job.
  // Longer TOC titles are real prose and keep the rule.
  const shortTocTitle = kindName === 'toc_entry' && latinWordCount(sourceText) < 3;
  if (!shortTocTitle && sourceHasProse && sourceBase !== targetBase && target === sourceText.trim()) {
    return 'target is identical to the English source';
  }
  if (isProseMathWrapped(target)) return 'target is still a \\(\\mathrm{...}\\) prose wrapper';
  // Defence in depth for CJK targets: a block with several English words and
  // no CJK at all after removing maths has not really been translated.
  if (targetScriptRequiresCjk(targetLang) && sourceHasProse) {
    const plainTarget = target.replace(/\\\([\s\S]*?\\\)|\\\[[\s\S]*?\\\]/g, ' ');
    if (!hasCjk(plainTarget) && latinWordCount(plainTarget) >= 4) {
      return 'target contains no target-language characters';
    }
  }
  return null;
}

/**
 * Audit every block that should have been translated (contract §2).  Reference,
 * code, footnote, front-matter and equation blocks are excluded by design.
 * @returns {{checked:number, untranslated:Array<{id:string,reason:string}>, ids:string[]}}
 */
export function auditTranslatedBlocks(sourceBlocks, translatedBlocks, { targetLang = 'zh-CN', sourceLang = 'en' } = {}) {
  const untranslated = [];
  let checked = 0;
  for (const block of sourceBlocks ?? []) {
    if (!block?.id) continue;
    if (!TRANSLATABLE_KINDS.has(String(block.kind ?? ''))) continue;
    // Shared "must translate" predicate: verbatim-like extraction artefacts
    // (pseudo-code lines, figure legends, pure math fragments) are not counted
    // as untranslated blocks, so they can never block the quality gate.
    if (!isProseTranslatableBlock(block.text, block.kind)) continue;
    checked += 1;
    const reason = untranslatedReason(block, translatedBlocks?.[block.id], { targetLang, sourceLang });
    if (reason) untranslated.push({ id: block.id, reason });
  }
  return { checked, untranslated, ids: untranslated.map((entry) => entry.id) };
}

/**
 * One retranslation round for audit failures only (low reasoning).  Uses the
 * normal translation batch path, so placeholders and glossary still apply.
 * `repaired` only contains ids that the second audit confirms are no longer
 * untranslated, so callers can publish honest initial/repaired/remaining
 * numbers (repaired + remaining == initial).
 * @returns {Promise<{repaired:string[], remaining:string[], warnings:string[]}>}
 */
async function retranslateUntranslatedBlocks(ctx, route, sourceBlocks, translatedBlocks, ids, {
  targetLang, sourceLang, glossary, signal, log,
}) {
  const wanted = new Set(ids);
  const blocks = (sourceBlocks ?? []).filter((block) => wanted.has(block.id));
  const warnings = [];
  if (blocks.length === 0) return { repaired: [], remaining: [], warnings };
  log?.(`translation audit: retranslating ${blocks.length} block(s) that were not translated`);
  await mapLimit(chunk(blocks, AUDIT_RETRANSLATE_BATCH_SIZE), 2, async (batch) => {
    if (signal?.aborted) throw signal.reason ?? new Error('aborted');
    try {
      const outcome = await translateBatch(ctx, route, batch, { targetLang, sourceLang, glossary, signal, log });
      for (const warning of outcome.warnings ?? []) warnings.push(warning);
      for (const [id, value] of outcome.results) {
        if (value?.fallback) continue; // already reported through outcome.warnings
        translatedBlocks[id] = value.text;
      }
    } catch (error) {
      if (signal?.aborted) throw error;
      log?.(`translation audit retry failed (${error.message}); keeping the previous text for ${batch.length} block(s)`);
      warnings.push(`translation audit retry failed for ${batch.map((block) => block.id).join(', ')}: ${error.message}`);
    }
  });
  const still = auditTranslatedBlocks(
    blocks,
    translatedBlocks,
    { targetLang, sourceLang },
  );
  const stillIds = new Set(still.ids);
  // Contract honesty (PT-09 C): a block only counts as repaired when the second
  // audit confirms it is no longer untranslated.  Writing a retranslation is not
  // enough (the model can return the English source again).
  const repaired = blocks.map((block) => block.id).filter((id) => !stillIds.has(id));
  return { repaired, remaining: still.ids, warnings };
}

/**
 * Make sure an inline-math span never glues two Latin words together
 * ("word\\(x\\)word" renders unreadable).  Only Latin/digit adjacency is
 * touched; CJK typography is left alone.
 */
function protectInlineMathSpacing(translatedBlocks, log) {
  let fixed = 0;
  for (const [blockId, text] of Object.entries(translatedBlocks ?? {})) {
    if (typeof text !== 'string' || !text.includes('\\(')) continue;
    const next = text
      .replace(/([A-Za-z0-9])\\\(/g, '$1 \\(')
      .replace(/\\\)([A-Za-z0-9])/g, '\\) $1');
    if (next !== text) {
      translatedBlocks[blockId] = next;
      fixed += 1;
    }
  }
  if (fixed > 0) log?.(`inline maths: restored word spacing around inline-math spans in ${fixed} block(s)`);
  return fixed;
}

/**
 * Translate the extraction into the renderer's translations.json shape.
 * @param {object} extraction extraction contract v1
 * @param {object} options targetLang, sourceLang, glossary, signal, log, progress, translateReferences
 */
/* -------------------------------------------- formula reconstruction agents */

const EQUATION_CONTEXT_KINDS = new Set(['paragraph', 'heading', 'caption', 'abstract', 'title', 'other', 'reference']);
// A reasoning-heavy model can spend the whole output budget before emitting
// text ("model ran out of output tokens before producing text"); the fix is a
// large per-request budget, small batches and an individual retry whenever a
// batch response is lost.  Round 2 and 3 always use single-formula requests.
const EQUATION_BATCH_SIZE = { 1: 4, 2: 1, 3: 1 };
const EQUATION_MAX_TOKENS = { 1: 8192, 2: 8192, 3: 8192 };
const EQUATION_ATTEMPT_TARGET = 3;
const EQUATION_CONCURRENCY = 2;
// Inline repair: one merged pass over the deterministic suspects, generous
// token budget, low reasoning.  Rounds 2-3 only retry fragments that are still
// suspicious (individually); there is no round-by-round scan of clean maths.
const INLINE_BATCH_SIZE = 40;
const INLINE_BATCH_MAX_TOKENS = 12288;
const INLINE_SINGLE_MAX_TOKENS = 12288;
const INLINE_MAX_ROUNDS = 3;
const INLINE_CONCURRENCY = 3;
// Vision display-equation stage (PT-04): up to 4 crops per request, low
// reasoning, ONE pass.  A failed/lost batch is split into single requests at
// most once and never re-scanned round by round: the deterministic extractor
// LaTeX is the fallback referee.  Budget: 97 equations <= 4 min / <= 40 req.
const VISION_EQUATION_BATCH_SIZE = 4;
const VISION_EQUATION_MAX_TOKENS = 8192;
const VISION_EQUATION_CONCURRENCY = 4;
const VISION_EQUATION_REASONING = 'low';
// Hard request budget for the whole vision equation stage (retries included);
// after it is exhausted the remaining equations use the deterministic fallback.
const VISION_EQUATION_MAX_REQUESTS = 40;
// Translation-integrity audit (contract §2): at most one retranslation round.
const AUDIT_RETRANSLATE_BATCH_SIZE = 4;
// Inline maths are delimited exactly like this in extraction and translations.
const INLINE_MATH_PATTERN = /\\\(([\s\S]*?)\\\)/g;
// Structural risk codes that make a reconstruction / deterministic fallback
// "unresolved but kept".  `low_symbol_coverage` is deliberately NOT in this
// set: coverage is measured against the extracted text layer, which is often
// polluted, so it stays a retry/warning signal instead of an acceptance
// failure (D14).  `symbol_coverage_regression` remains because it compares the
// model output with the extractor/previous attempt, not with raw page text.
const STRUCTURE_RISK_CODES = new Set([
  'garbled_text_label',
  'coefficient_cancellation',
  'exp_fraction_risk',
  'symbol_coverage_regression',
]);

const EQUATION_REPAIR_SYSTEM = [
  'You are a LaTeX equation-reconstruction agent for an academic PDF translator.',
  'You receive evidence extracted from ONE display equation of a PDF: its line-by-line extracted text, the equation number, the page, nearby paragraphs, and a machine-generated candidate LaTeX that may be wrong.',
  'Return a single JSON object with exactly this shape:',
  '{"id":"<the given id>","latex":"<reconstructed display equation>","confidence":0.0-1.0,"unresolved":true|false}',
  'LaTeX rules:',
  '- Reconstruct exactly the display equation as a body: no surrounding prose, no equation number, no \\tag, no \\label, no $ and no \\[ \\] delimiters.',
  '- Use only KaTeX-supported ASCII commands. Non-ASCII characters are allowed only inside \\text{...} labels.',
  '- Preserve every symbol, operator, subscript, superscript, fraction, delimiter, summation/product with limits, underbrace/overbrace annotation and the multi-line layout; use \\begin{aligned} ... \\end{aligned} with "&" alignment and "\\\\" line breaks for multi-line equations.',
  '- Machine-generated candidates often map glyphs wrongly (for example P or Y for \\prod, X for \\sum, missing \\left/\\right). Do not copy their errors.',
  '- Words printed under or over braces are annotations: put them in \\text{...} and do not translate them.',
  '- If the item has "single_line_source": true, the equation occupies ONE visual line: keep the LaTeX on one line, do NOT add aligned/multi-line/array rows, do NOT append the next numbered equation, and keep a trailing operator such as "=" exactly as in the source (do not invent the right-hand side).',
  '- Never return an empty latex. If part of the equation is ambiguous, still return your best reconstruction and set unresolved to true; confidence is your own calibrated certainty.',
  '- Output JSON only (no markdown fence, no commentary).',
].join('\n');

/**
 * System prompt for inline-math repair.  Built per paper: an arbitrary paper
 * must not be described with one paper's notation (the old prompt hard-coded
 * "the DPO paper").  The surrounding source/translated paragraphs are the only
 * notation authority; the title and target language are generic context.
 */
function inlineRepairSystem({ targetLang = '', paperTitle = '' } = {}) {
  const title = cleanEvidenceText(paperTitle, 200).replace(/\s+/g, ' ').trim();
  return [
    'You are a LaTeX repair agent for inline maths in a translated academic paper.',
    `Each item is ONE inline-math fragment from the translated document (target language: ${languageName(targetLang) || 'the target language'}), ` +
      'with the source paragraph that contains it, the translated paragraph, and the structural reason it looks wrong.',
    title ? `The paper title is: "${title}".` : '',
    'The item comes from an academic paper in a scientific field; use the notation defined by the surrounding source and translated paragraphs. ' +
      'Do not assume notation from a different paper.',
    'Return ONLY a JSON array of {"id":"...","latex":"..."} for EVERY input id.',
    '- Reconstruct the mathematically correct LaTeX for the fragment from the surrounding context.',
    '- Return only the expression that belongs INSIDE the existing \\( \\) delimiters: no delimiters, no $, no prose, no equation number.',
    '- Keep it minimal: do not absorb words or symbols that already appear outside the delimiters in the paragraph.',
    '- Use KaTeX-compatible ASCII commands; non-ASCII is allowed only inside \\text{...}.',
    '- If a fragment is already correct, return it unchanged (the exact same string).',
    '- If (and only if) the fragment is not mathematics at all - prose that leaked between the delimiters, e.g. a stray "li=1" - return exactly "DELETE" so the delimiters are removed.',
    '- Never return an empty string; do not translate prose.',
    '- Output JSON only (no markdown fence, no commentary).',
  ].filter(Boolean).join('\n');
}

function chunk(items, size) {
  const out = [];
  for (let index = 0; index < items.length; index += size) out.push(items.slice(index, index + size));
  return out;
}

/** Strip control/private-use glyphs and collapse whitespace in extracted text. */
function cleanEvidenceText(text, maxChars = 1200) {
  return String(text ?? '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\ue000-\uf8ff]/g, ' ')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, maxChars);
}

/**
 * Lenient JSON parse for model output. `jsonFromModel` is strict JSON; a model
 * that forgets to double-escape LaTeX backslashes ("\pi" is an invalid JSON
 * escape) would otherwise lose a whole batch. The retry rounds still validate
 * the result, so a repaired-but-imperfect latex never reaches the document.
 */
function escapeBareBackslashes(jsonText) {
  return String(jsonText).replace(/\\(?![\\"/bfnrtu])/g, '\\\\');
}

function parseModelJson(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return null;
  try {
    return jsonFromModel(text);
  } catch {
    /* fall through to the lenient pass */
  }
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = (fenced ? fenced[1] : text).trim();
  const start = candidate.search(/[[{]/);
  if (start < 0) return null;
  const closer = candidate[start] === '[' ? ']' : '}';
  const end = candidate.lastIndexOf(closer);
  if (end <= start) return null;
  const slice = candidate.slice(start, end + 1);
  for (const variant of [slice, escapeBareBackslashes(slice)]) {
    try {
      return JSON.parse(variant);
    } catch {
      /* keep trying */
    }
  }
  return null;
}

/** Normalise a parsed model response into [{id, latex, confidence, unresolved}]. */
function parseIdLatexRows(raw) {
  const value = parseModelJson(raw);
  const rows = Array.isArray(value) ? value : value && typeof value === 'object' ? [value] : [];
  const out = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const id = String(row.id ?? '').trim();
    if (!id) continue;
    const latexValue = row.latex ?? row.latex_body ?? '';
    out.push({
      id,
      latex: typeof latexValue === 'string' ? latexValue : String(latexValue ?? ''),
      confidence: Number.isFinite(Number(row.confidence)) ? clamp(Number(row.confidence), 0, 1) : 0.7,
      unresolved: row.unresolved === true || row.unresolved === 'true',
    });
  }
  return out;
}

function parseEquationModelResponse(raw) {
  return new Map(parseIdLatexRows(raw).map((row) => [row.id, row]));
}

function parseInlineModelResponse(raw) {
  return new Map(parseIdLatexRows(raw).map((row) => [row.id, row.latex]));
}

/** Nearest text blocks before/after an equation, used when extraction lacks context fields. */
function neighborContext(blocks, index, direction, maxChars = 600) {
  const parts = [];
  let cursor = index + direction;
  let steps = 0;
  while (cursor >= 0 && cursor < blocks.length && steps < 6) {
    const block = blocks[cursor];
    cursor += direction;
    steps += 1;
    if (!block || !EQUATION_CONTEXT_KINDS.has(block.kind)) continue;
    const text = cleanEvidenceText(block.text, maxChars);
    if (!text) continue;
    parts.push(text);
    if (parts.join(' ').length >= maxChars) break;
  }
  const joined = parts.join(' ');
  return direction < 0 ? joined.slice(-maxChars) : joined.slice(0, maxChars);
}

/** Other text on the equation's page, used by the third (widest) retry round. */
function pageContext(blocks, page, maxChars = 1600) {
  if (page === undefined || page === null) return '';
  const parts = [];
  let length = 0;
  for (const block of blocks) {
    if (!block || block.page !== page || block.kind === 'equation') continue;
    const text = cleanEvidenceText(block.text, 500);
    if (!text) continue;
    parts.push(text);
    length += text.length;
    if (length >= maxChars) break;
  }
  return parts.join(' ').slice(0, maxChars);
}

/** One display-equation repair candidate, with all evidence the model needs. */
function buildEquationCandidates(blocks) {
  const candidates = [];
  for (let index = 0; index < blocks.length; index += 1) {
    const block = blocks[index];
    if (!block || block.kind !== 'equation') continue;
    const math = block.math && typeof block.math === 'object' ? block.math : {};
    const sourceLines = Array.isArray(math.source_lines)
      ? math.source_lines.map((line) => cleanEvidenceText(line, 400)).filter(Boolean)
      : [];
    const rawSourceText = math.source_text || block.text || '';
    const sourceText = cleanEvidenceText(rawSourceText, 1600);
    const rawCurrent = typeof math.latex === 'string' ? math.latex : '';
    const current = sanitizeLatex(rawCurrent).latex;
    const number = extractEquationNumber({
      sourceText: rawSourceText,
      sourceLines: Array.isArray(math.source_lines) ? math.source_lines : [],
      latex: rawCurrent,
      number: math.number ?? block.number ?? '',
    });
    const contextBefore = cleanEvidenceText(math.context_before, 600) || neighborContext(blocks, index, -1, 600);
    const contextAfter = cleanEvidenceText(math.context_after, 600) || neighborContext(blocks, index, 1, 600);
    const hasEvidence = sourceText.length > 1 || sourceLines.length > 0 || current.length > 0;
    // F2: one extracted visual line means the equation is a single line; the
    // model must not merge the next numbered equation's row into it.
    const singleLineSource = sourceLines.length === 1;
    candidates.push({
      block,
      math,
      index,
      id: String(block.id),
      page: block.page,
      number,
      sourceLines,
      sourceText,
      current,
      singleLineSource,
      contextBefore,
      contextAfter,
      pageContext: pageContext(blocks, block.page),
      hasEvidence,
      attempts: [],
      best: null,
      done: false,
      modelCalls: 0,
      lastError: null,
    });
  }
  return candidates;
}

function equationPromptItem(candidate, { includePageContext = false, previous = null } = {}) {
  const item = {
    id: candidate.id,
    page: candidate.page ?? null,
    number: candidate.number || null,
    source_lines: candidate.sourceLines.length ? candidate.sourceLines : undefined,
    source_text: candidate.sourceText || undefined,
    candidate_latex: candidate.current || undefined,
    context_before: candidate.contextBefore || undefined,
    context_after: candidate.contextAfter || undefined,
  };
  if (includePageContext) item.page_context = candidate.pageContext || undefined;
  if (candidate.singleLineSource) item.single_line_source = true;
  if (previous) {
    if (previous.latex) {
      item.previous_attempt = previous.latex;
      item.previous_unresolved = previous.unresolved === true;
      item.validation_issues = (previous.result?.issues ?? []).slice(0, 8).map((issue) => issue.message);
    } else {
      item.previous_attempt = '(no latex was returned for this id in the previous round)';
      item.validation_issues = ['return this id with a non-empty latex in this round'];
    }
  }
  return item;
}

function equationAttemptScore(attempt) {
  if (!attempt?.result) return -1000;
  const result = attempt.result;
  let score = result.acceptable ? 100 : 0;
  score -= result.hard.length * 12;
  score -= (result.blockingSoft?.length ?? 0) * 3;
  if (!attempt.unresolved) score += 5;
  score += clamp(Number(attempt.confidence) || 0, 0, 1) * 3;
  score += clamp(Number(result.coverage) || 0, 0, 1) * 2;
  return score;
}

/**
 * Whether the extractor's deterministic LaTeX may serve as the reference for the
 * symbol-coverage regression guard.
 *
 * The guard catches a model reconstruction that silently drops symbols the
 * extractor already matched (DPO/GAN fraction rows, a formula's left-hand side).
 * That inference only holds when the reference itself is sound: when the
 * deterministic candidate has hard validation issues, or when the source text is
 * algorithm pseudo-code whose text layer duplicates TeX arrow/relation glyphs
 * ("←←", "←−"), a correct model reconstruction legitimately "drops" the garbled
 * tokens and must not be flagged as a regression.  The Adam paper's algorithm
 * blocks were marked unresolved (7 equations) by exactly this false positive.
 */
function trustworthyCoverageReference(candidate) {
  if (!candidate.current) return false;
  // The deterministic candidate is the reference only when the extractor itself
  // could encode the formula: a low-confidence normalized LaTeX (garbled glyph
  // runs such as "=√((i)/(α_{t}¯)x_{0}^{=1})") is polluted and a correct model
  // reconstruction then looks like a symbol regression (review_fix: Eq(69) of
  // diffusion_tutorial was marked unresolved for exactly this reason).
  const extractorConfidence = Number(candidate.math?.confidence);
  if (Number.isFinite(extractorConfidence) && extractorConfidence < 0.5) return false;
  const validation = validateEquationLatex(candidate.current, {
    sourceText: candidate.sourceText,
    sourceLines: candidate.sourceLines,
    number: candidate.number,
    displayMode: true,
    requireSingleRow: Boolean(candidate.singleLineSource),
  });
  if (!validation.acceptable || (validation.hard?.length ?? 0) > 0) return false;
  const evidence = candidate.sourceLines.length
    ? candidate.sourceLines.join('\n')
    : (candidate.sourceText ?? '');
  const ARROW_GARBLE = /[←→↦]/;
  if (ARROW_GARBLE.test(evidence) || ARROW_GARBLE.test(String(candidate.current))) return false;
  // A text layer can interleave the rows of a matrix/tabular formula (LayerNorm
  // appendix: "../F¯_{11}...F¯_{HH}F¯_{1H}..."), producing one very long garbled
  // source line whose tokens the extractor reproduces with high "coverage".  A
  // clean model reconstruction then looks like a regression although it is the
  // better formula, so a line beyond the normal formula width marks the
  // reference as untrustworthy.  (True positives such as a dropped left-hand
  // side have normal-length source lines and keep their reference.)
  const LONG_GARBLED_LINE = 150;
  const sourceLines = candidate.sourceLines.length
    ? candidate.sourceLines
    : [candidate.sourceText ?? ''];
  if (sourceLines.some((line) => String(line).length > LONG_GARBLED_LINE)) return false;
  return true;
}

/**
 * Validate and record one model attempt for one equation. A formula is only
 * `done` once it is KaTeX-valid, prose-free and passes the symbol-coverage check
 * with no soft warning left; anything else gets another round.
 */
function recordEquationAttempt(candidate, item, round) {
  if (!item || typeof item.latex !== 'string' || !item.latex.trim()) {
    candidate.attempts.push({ round, latex: '', result: null, confidence: 0, unresolved: true });
    return;
  }
  const result = validateEquationLatex(item.latex, {
    sourceText: candidate.sourceText,
    sourceLines: candidate.sourceLines,
    number: candidate.number,
    displayMode: true,
    requireSingleRow: Boolean(candidate.singleLineSource),
  });
  // A model "fix" that silently drops symbols the extractor / previous best
  // already matched is a regression even when it parses: feed it back as a
  // blocking issue (D2).  Only a sound reference is used for that inference.
  if (result.acceptable) {
    const evidence = candidate.sourceLines.length ? candidate.sourceLines.join('\n') : candidate.sourceText;
    const trustworthy = trustworthyCoverageReference(candidate);
    const deterministicCoverage = trustworthy
      ? symbolCoverage(candidate.current, evidence).coverage
      : null;
    // The previous best attempt is only a reference when the extractor evidence
    // itself is trustworthy; otherwise a garbled attempt with inflated coverage
    // would block the correct reconstruction (see trustworthyCoverageReference).
    const previousBestCoverage = trustworthy
      ? (candidate.best?.result?.coverage ?? null)
      : null;
    const referenceCoverage = deterministicCoverage === null && previousBestCoverage === null
      ? null
      : Math.max(deterministicCoverage ?? 0, previousBestCoverage ?? 0);
    if (referenceCoverage !== null && result.coverage !== null) {
      const drop = referenceCoverage - result.coverage;
      if (drop > 0.2) {
        const issue = {
          code: 'symbol_coverage_regression',
          severity: 'soft',
          message: `symbol coverage dropped from ${(referenceCoverage * 100).toFixed(0)}% (best previous attempt/extractor LaTeX) to ` +
            `${(result.coverage * 100).toFixed(0)}%; re-check every symbol against the source lines`,
        };
        result.soft.push(issue);
        result.blockingSoft.push(issue);
        result.issues.push(issue);
        result.perfect = false;
        result.summary = result.issues.slice(0, 6).map((entry) => entry.message).join('; ');
      }
    }
  }
  const attempt = {
    round,
    latex: result.latex,
    result,
    confidence: item.confidence,
    unresolved: item.unresolved,
  };
  candidate.attempts.push(attempt);
  if (!candidate.best || equationAttemptScore(attempt) > equationAttemptScore(candidate.best)) {
    candidate.best = attempt;
  }
  if (result.perfect && !item.unresolved) candidate.done = true;
}

/**
 * Send one repair request (batch or single) and parse it.  A lost request is
 * logged and recorded on each candidate as `lastError` so the next round can
 * tell the model what happened; it never discards the formula.
 */
async function requestEquationGroup(ctx, route, candidates, round, {
  signal, log, maxTokens, includePageContext, withPrevious,
}) {
  for (const candidate of candidates) candidate.modelCalls = (candidate.modelCalls ?? 0) + 1;
  const items = candidates.map((candidate) => {
    let previous = null;
    if (withPrevious) {
      previous = candidate.best ?? {
        latex: '',
        unresolved: true,
        result: {
          issues: [{
            message: candidate.lastError
              ? `the previous request failed (${candidate.lastError.slice(0, 160)}); return a non-empty latex for this id`
              : 'the previous request returned no LaTeX for this id',
          }],
        },
      };
    }
    return equationPromptItem(candidate, { includePageContext, previous });
  });
  const instruction = round === 1
    ? 'Reconstruct every display equation listed below. Return the JSON array now.'
    : 'Retry: the previous attempt failed validation. Fix the listed validation_issues and return the JSON array now.';
  try {
    const raw = await callLlm(ctx, route, {
      system: EQUATION_REPAIR_SYSTEM,
      user: `${instruction}\n\n${JSON.stringify(items, null, 2)}`,
      maxTokens,
      temperature: 0,
      signal,
    }, { attempts: 2, stage: 'equationRepair' });
    const parsed = parseEquationModelResponse(raw);
    for (const candidate of candidates) candidate.lastError = null;
    return parsed;
  } catch (error) {
    if (signal?.aborted) throw error;
    const message = String(error?.message ?? error);
    log?.(`equation reconstruction round ${round} request failed (${candidates.map((candidate) => candidate.id).join(', ')}): ${message}`);
    for (const candidate of candidates) candidate.lastError = message;
    return new Map();
  }
}

/**
 * Round 1: batch requests, then an immediate individual retry for every formula
 * whose batch result was lost or invalid.  A truncated/lost batch response must
 * never cost a formula its first real model attempt (D1).
 */
async function runEquationRoundOne(ctx, route, candidates, { signal, log, progress, allCandidates }) {
  if (candidates.length === 0) return;
  const batches = chunk(candidates, EQUATION_BATCH_SIZE[1]);
  await mapLimit(batches, EQUATION_CONCURRENCY, async (batch) => {
    if (signal?.aborted) throw signal.reason ?? new Error('aborted');
    const parsed = await requestEquationGroup(ctx, route, batch, 1, {
      signal, log, maxTokens: EQUATION_MAX_TOKENS[1], includePageContext: false, withPrevious: false,
    });
    for (const candidate of batch) recordEquationAttempt(candidate, parsed.get(candidate.id) ?? null, 1);
    const missing = batch.filter((candidate) => !candidate.best?.result?.acceptable);
    if (missing.length > 0) {
      // PER-FORMULA retry (one request each): a batch lost to the reasoning
      // budget must not be re-sent as another batch (D1).
      log?.(`round 1: ${missing.length} equation(s) had no valid batch result; retrying each individually`);
      await mapLimit(missing, EQUATION_CONCURRENCY, async (candidate) => {
        if (signal?.aborted) throw signal.reason ?? new Error('aborted');
        const singleParsed = await requestEquationGroup(ctx, route, [candidate], 1, {
          signal, log, maxTokens: EQUATION_MAX_TOKENS[1], includePageContext: false, withPrevious: true,
        });
        recordEquationAttempt(candidate, singleParsed.get(candidate.id) ?? null, 1);
      });
    }
    const done = allCandidates.filter((candidate) => candidate.done).length;
    progress?.(done, allCandidates.length, 1);
    const valid = batch.filter((candidate) => candidate.best?.result?.acceptable).length;
    log?.(`round 1: ${valid}/${batch.length} equation(s) in this group have valid LaTeX (${done}/${allCandidates.length} total)`);
  });
}

/**
 * Rounds 2/3: every unresolved formula gets its own request (no batching), so a
 * lost batch can never hide a formula.  Round 3 adds the surrounding page text.
 */
async function runEquationSingleRound(ctx, route, candidates, round, { signal, log, progress, allCandidates }) {
  if (candidates.length === 0) return;
  await mapLimit(candidates, EQUATION_CONCURRENCY, async (candidate) => {
    if (signal?.aborted) throw signal.reason ?? new Error('aborted');
    const parsed = await requestEquationGroup(ctx, route, [candidate], round, {
      signal,
      log,
      maxTokens: EQUATION_MAX_TOKENS[round] ?? 8192,
      includePageContext: round >= 3,
      withPrevious: true,
    });
    recordEquationAttempt(candidate, parsed.get(candidate.id) ?? null, round);
    const done = allCandidates.filter((entry) => entry.done).length;
    progress?.(done, allCandidates.length, round);
    log?.(
      `round ${round}: ${candidate.id} ${candidate.best?.result?.acceptable ? 'has valid LaTeX' : 'still unresolved'} ` +
      `(${done}/${allCandidates.length} total)`,
    );
  });
}

/**
 * Collapse an aligned/multi-row reconstruction to its first row (F2 fallback for
 * a single-line source).  Keeps the content of row 1 only, without inventing the
 * right-hand side of a trailing "=".
 */
function collapseToSingleRow(latex) {
  const value = String(latex ?? '')
    .replace(/\\begin\{(?:aligned|align|split|gather|array|cases)\*?\}/g, '')
    .replace(/\\end\{(?:aligned|align|split|gather|array|cases)\*?\}/g, '');
  const first = value.split(/\\\\/).map((row) => row.trim()).filter(Boolean)[0] ?? '';
  return first.replace(/^&+\s*/, '').replace(/\s*&+$/, '').trim();
}

/** Decide the final write-back for every equation and persist it into extraction.math. */
function finalizeEquationRepair(candidates) {
  const stats = {
    equations_total: candidates.length,
    reconstructed: 0,
    deterministic_fallback: 0,
    deterministic_fallback_ids: [],
    structure_risk: 0,
    validation_failed: 0,
    unresolved: 0,
    model_flagged_unresolved: 0,
    failed_ids: [],
    skipped_by_policy: 0,
    skipped_by_policy_ids: [],
    warnings: [],
  };
  for (const candidate of candidates) {
    const math = candidate.math;
    let best = candidate.best;
    let extraRowNote = null;
    // auto policy: a high-confidence, structurally clean deterministic
    // extraction was accepted without a model request. It is written back as a
    // validated KaTeX body (never silently shipped unchecked).
    if (candidate.policyValidation) {
      const verdict = candidate.policyValidation;
      const finalPolicy = {
        latex: verdict.latex,
        confidence: 1,
        modelConfidence: null,
        source: 'deterministic',
        issues: verdict.soft,
        unresolved: false,
        round: 0,
        policy: 'auto_skip',
      };
      math.latex = finalPolicy.latex;
      math.number = sanitizeEquationNumber(candidate.number);
      math.confidence = finalPolicy.confidence;
      math.katex_safe = true;
      math.image = '';
      math._issues = (finalPolicy.issues ?? []).slice(0, 8).map((issue) => issue.message);
      math.repair = {
        source: 'deterministic',
        attempts: 0,
        model_requests: 0,
        round: 0,
        unresolved: false,
        model_confidence: null,
        structure_risk: [],
        policy: 'auto_skip',
      };
      candidate.block.math = math;
      stats.skipped_by_policy += 1;
      stats.skipped_by_policy_ids.push(candidate.id);
      continue;
    }
    // F2: a single-visual-line equation must not absorb the next numbered
    // equation's row.  If the model returned multi-line/aligned structure,
    // prefer the validated deterministic single-line LaTeX, else keep row 1.
    if (best && best.result?.acceptable && candidate.singleLineSource && hasMultilineStructure(best.latex)) {
      const deterministicSingle = candidate.current
        ? validateEquationLatex(candidate.current, {
          sourceText: candidate.sourceText,
          sourceLines: candidate.sourceLines,
          number: candidate.number,
          displayMode: true,
          requireSingleRow: true,
        })
        : null;
      const collapsed = collapseToSingleRow(best.latex);
      const collapsedValidation = collapsed
        ? validateEquationLatex(collapsed, {
          sourceText: candidate.sourceText,
          sourceLines: candidate.sourceLines,
          number: candidate.number,
          displayMode: true,
          requireSingleRow: true,
        })
        : null;
      if (deterministicSingle?.acceptable && !hasMultilineStructure(deterministicSingle.latex)) {
        best = null;
        extraRowNote = 'model merged continuation rows into a single-line source equation; kept the validated extractor single-line LaTeX';
      } else if (collapsedValidation?.acceptable && !hasMultilineStructure(collapsedValidation.latex)) {
        best = { ...best, latex: collapsedValidation.latex, result: collapsedValidation, unresolved: true };
        extraRowNote = 'model added continuation rows that the source does not have; kept the first row only';
      } else {
        best = null;
        extraRowNote = 'model added unexpected continuation rows; discarded the reconstruction';
      }
    }
    let final;
    if (best && best.result?.acceptable) {
      const blockingSoft = best.result.blockingSoft ?? [];
      // D14 semantics: "unresolved" is an acceptance-contract flag, so it must
      // mean "the typeset formula carries a structural defect", not "the model
      // felt unsure" and not any generic soft note (prose-in-mathfont, low
      // symbol coverage against a polluted source, ...).  Only a true structure
      // risk code, or a check that explicitly sets `blocking: true`, blocks.
      // The model's own unresolved flag is recorded separately as
      // `modelUnresolved` and only produces a warning.
      const structuralBlocking = blockingSoft.filter(
        (issue) => STRUCTURE_RISK_CODES.has(issue.code) || issue.blocking === true,
      );
      const modelUnresolved = Boolean(best.unresolved);
      final = {
        latex: best.latex,
        // Contract: a KaTeX-validated reconstruction is safe to typeset, so the
        // renderer must not fall back to a crop/raw fragment for it.
        confidence: 1,
        modelConfidence: clamp(Number(best.confidence) || 0, 0, 1),
        source: 'model',
        issues: best.result.soft,
        unresolved: structuralBlocking.length > 0,
        // Keep the blocking codes on the equation (render-meta diagnostics)
        // even though only `unresolved` gates acceptance.
        structureRisks: structuralBlocking,
        modelUnresolved,
        round: best.round,
      };
      stats.reconstructed += 1;
      if (extraRowNote) {
        final.unresolved = true;
      }
      if (modelUnresolved && !final.unresolved) {
        stats.model_flagged_unresolved += 1;
        stats.warnings.push(
          `equation ${candidate.id} (page ${candidate.page ?? '?'}): model flagged uncertainty ` +
          `(confidence ${final.modelConfidence.toFixed(2)}) but KaTeX/structure validation passed; kept the formula`,
        );
      }
      if (final.unresolved) {
        stats.unresolved += 1;
        const riskDetail = structuralBlocking
          .map((issue) => `${issue.code}${issue.message ? `: ${issue.message}` : ''}`)
          .join('; ')
          .slice(0, 240);
        const reason = [extraRowNote, riskDetail ? `blocking structural risk (${riskDetail})` : '']
          .filter(Boolean)
          .join('; ');
        stats.warnings.push(
          `equation ${candidate.id} (page ${candidate.page ?? '?'}): ` +
          `${reason || `blocking validation issue (${best.result.summary || 'no detail'})`} (marked unresolved)`,
        );
      }
    } else {
      // Last resort: machine-generated extraction LaTeX, but only if it is
      // itself KaTeX-valid/prose-free.  It still receives the structural checks
      // (garbled labels, (1/beta)*beta coefficient swaps, lost exp fraction):
      // a genuine structural risk marks it unresolved and is reported; a
      // validated extraction LaTeX with no structural risk is typeset (D15).
      const deterministic = candidate.current
        ? validateEquationLatex(candidate.current, {
          sourceText: candidate.sourceText,
          sourceLines: candidate.sourceLines,
          number: candidate.number,
          displayMode: true,
          requireSingleRow: Boolean(candidate.singleLineSource),
        })
        : null;
      if (deterministic?.acceptable) {
        const risks = deterministic.soft.filter((issue) => STRUCTURE_RISK_CODES.has(issue.code));
        final = {
          latex: deterministic.latex,
          confidence: 1,
          modelConfidence: null,
          source: 'deterministic',
          issues: deterministic.soft,
          structureRisks: risks,
          unresolved: risks.length > 0,
          round: 0,
        };
        stats.deterministic_fallback += 1;
        stats.deterministic_fallback_ids.push(candidate.id);
        if (extraRowNote) {
          stats.warnings.push(`equation ${candidate.id} (page ${candidate.page ?? '?'}): ${extraRowNote}`);
        }
        if (risks.length > 0) {
          stats.unresolved += 1;
          stats.structure_risk += 1;
          stats.warnings.push(
            `equation ${candidate.id} (page ${candidate.page ?? '?'}): model reconstruction failed after 3 attempts; ` +
            `extractor fallback kept but marked UNRESOLVED — structural risk: ${risks.map((issue) => issue.code).join(', ')} ` +
            `(${risks.map((issue) => issue.message).join('; ').slice(0, 240)})`,
          );
        } else {
          stats.warnings.push(
            `equation ${candidate.id} (page ${candidate.page ?? '?'}): model reconstruction failed after 3 attempts; ` +
            'kept the validated extractor LaTeX (no structural risk)' +
            (deterministic.soft.length ? ` (${deterministic.summary})` : ''),
          );
        }
      } else {
        final = {
          latex: '',
          confidence: 0,
          source: 'failed',
          issues: best?.result?.issues ?? [],
          unresolved: true,
          round: 0,
        };
        stats.validation_failed += 1;
        stats.failed_ids.push(candidate.id);
        const reason = best?.result?.summary
          || (candidate.hasEvidence ? 'the model returned no valid LaTeX' : 'no source evidence was extracted for this block');
        stats.warnings.push(
          `equation ${candidate.id} (page ${candidate.page ?? '?'}): could not reconstruct a KaTeX-valid formula (${reason.slice(0, 240)}); formula left empty`,
        );
      }
    }
    math.latex = final.latex;
    // D2: only a 1-3 digit number may be persisted; a bogus extraction number
    // (e.g. the "x" of "\log Z(x)") is cleared instead of shown as "(x)".
    math.number = sanitizeEquationNumber(candidate.number);
    math.confidence = final.confidence;
    math.katex_safe = final.source === 'model' || final.source === 'deterministic';
    math.image = '';
    math._issues = (final.issues ?? []).slice(0, 8).map((issue) => issue.message);
    math.repair = {
      source: final.source,
      attempts: candidate.attempts.length,
      model_requests: candidate.modelCalls ?? 0,
      round: final.round,
      unresolved: Boolean(final.unresolved),
      model_confidence: final.modelConfidence ?? null,
      model_unresolved: final.modelUnresolved ?? false,
      structure_risk: (final.structureRisks ?? []).map((issue) => issue.code),
    };
    candidate.block.math = math;
  }
  return stats;
}

/**
 * `equationRepair: "auto"` policy: keep the deterministic extractor LaTeX and
 * skip the model when the extractor itself was confident (confidence >= 0.9)
 * AND that LaTeX passes the same structural validation the model output gets
 * (KaTeX-parseable, no hard issue, no structural-risk code). Skipped equations
 * are still written back as validated KaTeX; the option is off by default
 * ("all") because the model reconstruction remains the quality baseline.
 * @returns {object|null} validateEquationLatex result when eligible, else null.
 */
function autoPolicyVerdict(candidate) {
  const confidence = Number(candidate.math?.confidence);
  if (!Number.isFinite(confidence) || confidence < 0.9) return null;
  if (!candidate.current) return null;
  const validation = validateEquationLatex(candidate.current, {
    sourceText: candidate.sourceText,
    sourceLines: candidate.sourceLines,
    number: candidate.number,
    displayMode: true,
    requireSingleRow: Boolean(candidate.singleLineSource),
  });
  if (!validation.acceptable || validation.hard.length > 0) return null;
  // Keep the opt-in auto policy conservative: a weak coverage warning still
  // means the extractor may have lost symbols, so do not skip the model.
  if (validation.soft.some((issue) => STRUCTURE_RISK_CODES.has(issue.code) || issue.code === 'low_symbol_coverage')) return null;
  return validation;
}

/**
 * Reconstruct every display equation with the model, validate it with KaTeX and
 * write the result back into `extraction.math` (latex/confidence/katex_safe,
 * detached number, image='').
 *
 * Robustness contract (revise-1, D1):
 *  - every display equation is reconstructed, high-confidence ones included
 *    (unless the optional `mode: 'auto'` policy accepts a validated
 *    high-confidence deterministic LaTeX and skips it, counted in
 *    `skipped_by_policy`);
 *  - round 1 is batched, but any formula whose batch response was lost/invalid
 *    is immediately retried on its own;
 *  - rounds 2 and 3 are always single-formula requests with the validation
 *    issues (round 3 adds the surrounding page text), maxTokens 8192, so a
 *    reasoning-heavy model cannot starve a whole batch;
 *  - every failing formula gets at least 3 real model requests before falling
 *    back; a deterministic fallback is structurally checked: it is marked
 *    unresolved only when a real structural risk (D14/D15) is present, and is
 *    always warned about, never silently accepted.
 *
 * @returns {{equations_total:number, reconstructed:number, deterministic_fallback:number,
 *   deterministic_fallback_ids:string[], structure_risk:number, validation_failed:number,
 *   unresolved:number, failed_ids:string[], skipped_by_policy:number,
 *   skipped_by_policy_ids:string[], warnings:string[]}}
 */
export async function repairEquationLatex(ctx, route, extraction, { signal, log, progress, mode = 'all' } = {}) {
  const blocks = extraction.blocks ?? [];
  const candidates = buildEquationCandidates(blocks);
  if (candidates.length === 0) {
    return {
      equations_total: 0,
      reconstructed: 0,
      deterministic_fallback: 0,
      deterministic_fallback_ids: [],
      structure_risk: 0,
      validation_failed: 0,
      unresolved: 0,
      model_flagged_unresolved: 0,
      failed_ids: [],
      skipped_by_policy: 0,
      skipped_by_policy_ids: [],
      warnings: [],
    };
  }
  if (mode === 'auto') {
    for (const candidate of candidates) {
      const verdict = autoPolicyVerdict(candidate);
      if (!verdict) continue;
      candidate.policyValidation = verdict;
      candidate.done = true;
    }
    const skipped = candidates.filter((candidate) => candidate.policyValidation);
    if (skipped.length) {
      log?.(
        `equation repair policy=auto: ${skipped.length}/${candidates.length} equation(s) have a validated ` +
        `deterministic LaTeX with confidence>=0.9; skipping the model for them (${skipped.map((candidate) => candidate.id).join(', ')})`,
      );
    }
  }
  const withEvidence = candidates.filter((candidate) => candidate.hasEvidence && !candidate.policyValidation);
  const withoutEvidence = candidates.filter((candidate) => !candidate.hasEvidence);
  if (withoutEvidence.length) {
    log?.(`${withoutEvidence.length} equation(s) have no extracted source evidence; they will be reported as unresolved`);
  }
  log?.(
    `reconstructing ${withEvidence.length} display equation(s) with the model ` +
    `(policy=${mode === 'auto' ? 'auto' : 'all'}; round 1 batches of ${EQUATION_BATCH_SIZE[1]}/${EQUATION_MAX_TOKENS[1]} tokens, ` +
    `rounds 2-3 single requests of ${EQUATION_MAX_TOKENS[2]} tokens, concurrency ${EQUATION_CONCURRENCY})`,
  );
  await runEquationRoundOne(ctx, route, withEvidence, { signal, log, progress, allCandidates: candidates });

  const retry2 = withEvidence.filter((candidate) => !candidate.done);
  if (retry2.length) {
    log?.(`round 2: retrying ${retry2.length} equation(s) individually with their validation issues`);
    await runEquationSingleRound(ctx, route, retry2, 2, { signal, log, progress, allCandidates: candidates });
  }
  const retry3 = withEvidence.filter((candidate) => !candidate.done);
  if (retry3.length) {
    log?.(`round 3: retrying ${retry3.length} equation(s) individually with expanded page context`);
    await runEquationSingleRound(ctx, route, retry3, 3, { signal, log, progress, allCandidates: candidates });
  }
  // Guarantee at least EQUATION_ATTEMPT_TARGET real model requests per formula
  // even when early requests were lost before a response (D1).
  for (let extra = 0; extra < EQUATION_ATTEMPT_TARGET; extra += 1) {
    const starved = withEvidence.filter((candidate) => !candidate.done && (candidate.modelCalls ?? 0) < EQUATION_ATTEMPT_TARGET);
    if (starved.length === 0) break;
    log?.(`top-up: ${starved.length} equation(s) still have <${EQUATION_ATTEMPT_TARGET} model requests; retrying`);
    await runEquationSingleRound(ctx, route, starved, 3, { signal, log, progress, allCandidates: candidates });
  }

  const stats = finalizeEquationRepair(candidates);
  log?.(
    `equation reconstruction: ${stats.reconstructed}/${stats.equations_total} with model, ` +
    `${stats.deterministic_fallback} extractor fallback (${stats.structure_risk} with structural risk), ` +
    `${stats.validation_failed} failed` +
    (stats.failed_ids.length ? ` (${stats.failed_ids.join(', ')})` : ''),
  );
  return stats;
}

/* --------------------------------- display-equation vision fast path (B/PT-04) */

const VISION_DEMOTE_MIN_TEXT = 12;

function emptyVisionEquationStats() {
  return {
    equations_total: 0,
    reconstructed: 0,
    deterministic_fallback: 0,
    deterministic_fallback_ids: [],
    structure_risk: 0,
    validation_failed: 0,
    unresolved: 0,
    model_flagged_unresolved: 0,
    failed_ids: [],
    skipped_by_policy: 0,
    skipped_by_policy_ids: [],
    warnings: [],
    // Vision-stage accounting (also surfaced in result.formulaRepair).
    vision_requests: 0,
    vision_empty_outputs: 0,
    vision_single_retries: 0,
    // P2: equations kept as their original crop image (no valid LaTeX anywhere).
    image_fallback: 0,
    vision_batch_failures: 0,
    vision_missing_rows: 0,
    vision_batches: 0,
    // Multi-image requests can be unsupported by an adapter; after two failures
    // the stage switches the remaining crops to single-image requests (logged).
    vision_multi_image_failures: 0,
    vision_adaptive_single: false,
    vision_latency_ms: 0,
    vision_available: true,
    demoted: 0,
    demoted_ids: [],
    crop_missing: 0,
    reasoning_effort: VISION_EQUATION_REASONING,
    mode: 'vision',
  };
}

/** Absolute crop path for an equation block, or null when it is not readable. */
function equationCropPath(jobDir, block) {
  if (!jobDir) return null;
  const relative = String(block?.math?.image ?? '').trim();
  // The extractor clears math.image after text-layer repair in some runs; the
  // stable convention is assets/eq_<blockId>.png (same fallback as vision-probe).
  const candidates = [];
  if (relative) candidates.push(relative);
  candidates.push(path.join('assets', `eq_${String(block?.id ?? '')}.png`));
  for (const candidate of candidates) {
    if (!candidate || path.isAbsolute(candidate)) continue;
    const resolved = path.resolve(jobDir, candidate);
    const root = path.resolve(jobDir);
    if (resolved !== root && !resolved.startsWith(root + path.sep)) continue;
    try {
      const stat = fs.statSync(resolved);
      if (stat.isFile() && stat.size > 0) return resolved;
    } catch {
      /* try the next convention */
    }
  }
  return null;
}

/** Deterministic fallback for one candidate (KaTeX-valid extractor LaTeX only). */
function applyDeterministicEquationFallback(candidate, stats, extraRowNote = null) {
  const deterministic = candidate.current
    ? validateEquationLatex(candidate.current, {
      sourceText: candidate.sourceText,
      sourceLines: candidate.sourceLines,
      number: candidate.number,
      displayMode: true,
      requireSingleRow: Boolean(candidate.singleLineSource),
    })
    : null;
  let final;
  if (deterministic?.acceptable) {
    const risks = deterministic.soft.filter((issue) => STRUCTURE_RISK_CODES.has(issue.code));
    final = {
      latex: deterministic.latex,
      confidence: 1,
      source: 'deterministic',
      issues: deterministic.soft,
      structureRisks: risks,
      unresolved: risks.length > 0 || Boolean(extraRowNote),
    };
    stats.deterministic_fallback += 1;
    stats.deterministic_fallback_ids.push(candidate.id);
    if (final.unresolved) stats.unresolved += 1;
    stats.warnings.push(
      `equation ${candidate.id} (page ${candidate.page ?? '?'}): vision reconstruction unavailable; ` +
      'kept the validated extractor LaTeX' + (final.unresolved ? ' (marked unresolved: structural risk)' : ''),
    );
  } else {
    // P2 revise: no valid LaTeX from vision nor the extractor.  If the job has
    // the equation crop image, keep it as an explicit image fallback (the
    // renderer already prints the original crop) instead of dropping the
    // formula — this is a WARN-level defect, never a blocked empty equation.
    const jobDir = stats?._jobDir ?? null;
    const crop = jobDir ? equationCropPath(jobDir, candidate.block) : null;
    if (crop) {
      const relative = path.relative(path.resolve(jobDir), crop).split(path.sep).join('/');
      final = {
        latex: '',
        confidence: 0,
        source: 'image-fallback',
        image: relative,
        issues: [],
        structureRisks: [],
        unresolved: false,
      };
      stats.image_fallback = (stats.image_fallback ?? 0) + 1;
      stats.warnings.push(
        `equation ${candidate.id} (page ${candidate.page ?? '?'}): no KaTeX-valid LaTeX from vision or the extractor; ` +
        'inserted the original equation crop image instead (image fallback)',
      );
    } else {
      final = {
        latex: '',
        confidence: 0,
        source: 'failed',
        issues: [],
        structureRisks: [],
        unresolved: true,
      };
      stats.validation_failed += 1;
      stats.failed_ids.push(candidate.id);
      stats.warnings.push(
        `equation ${candidate.id} (page ${candidate.page ?? '?'}): neither the vision model nor the extractor produced a KaTeX-valid formula, and no crop image exists; left without LaTeX`,
      );
    }
  }
  const math = candidate.math;
  math.latex = final.latex;
  math.number = sanitizeEquationNumber(candidate.number);
  math.confidence = final.confidence;
  math.katex_safe = final.source === 'deterministic';
  // An image fallback keeps the crop path so the renderer inserts the original
  // equation image; every other outcome clears the stale crop reference.
  math.image = final.image ?? '';
  math._issues = (final.issues ?? []).slice(0, 8).map((issue) => issue.message);
  math.repair = {
    source: final.source,
    attempts: 1,
    model_requests: 0,
    round: 0,
    unresolved: Boolean(final.unresolved),
    model_confidence: null,
    structure_risk: (final.structureRisks ?? []).map((issue) => issue.code),
    mode: 'vision',
  };
  candidate.block.math = math;
  return final;
}

/** Accept one validated vision verdict for a candidate. */
function applyVisionEquationVerdict(candidate, row, stats, demoted) {
  if (row?.kind === 'text') {
    const text = String(row.text ?? '').replace(/\s+/g, ' ').trim();
    if (text.length >= 1) {
      const block = candidate.block;
      block.kind = 'paragraph';
      block.text = text;
      block.math = undefined;
      block.demoted_from_equation = true;
      if (candidate.number) block.number = sanitizeEquationNumber(candidate.number) || undefined;
      stats.demoted += 1;
      stats.demoted_ids.push(candidate.id);
      demoted.push({ id: candidate.id, page: candidate.page ?? null, text });
      stats.warnings.push(
        `equation ${candidate.id} (page ${candidate.page ?? '?'}): the crop is prose, not a formula; ` +
        'demoted to a text block so it is translated instead of typeset as maths',
      );
      return 'demoted';
    }
    // kind=text with no transcribed text is unusable: the deterministic fallback
    // is the single allowed degradation (no retry loop).
    applyDeterministicEquationFallback(candidate, stats, 'the vision model classified the crop as text but returned no text');
    return 'fallback';
  }
  const latex = String(row?.latex ?? '').trim();
  if (!latex) return 'missing';
  const validation = validateEquationLatex(latex, {
    number: candidate.number,
    displayMode: true,
    requireSingleRow: Boolean(candidate.singleLineSource),
  });
  if (!validation.acceptable) {
    stats.warnings.push(
      `equation ${candidate.id} (page ${candidate.page ?? '?'}): vision LaTeX failed KaTeX validation ` +
      `(${validation.summary.slice(0, 240)}); used the extractor fallback`,
    );
    applyDeterministicEquationFallback(candidate, stats);
    return 'fallback';
  }
  const math = candidate.math;
  math.latex = validation.latex;
  math.number = sanitizeEquationNumber(candidate.number);
  math.confidence = 1;
  math.katex_safe = true;
  math.image = '';
  math._issues = [];
  math.repair = {
    source: 'vision',
    attempts: 1,
    model_requests: 1,
    round: 1,
    unresolved: row.unresolved === true,
    model_confidence: row.confidence ?? null,
    structure_risk: [],
    mode: 'vision',
    vision_ms: Number(row.ms) || 0,
  };
  candidate.block.math = math;
  stats.reconstructed += 1;
  if (row.unresolved === true) {
    stats.model_flagged_unresolved += 1;
    stats.unresolved += 1;
    stats.warnings.push(
      `equation ${candidate.id} (page ${candidate.page ?? '?'}): vision model flagged uncertainty ` +
      `(confidence ${row.confidence ?? '?'}) but the LaTeX is KaTeX-valid; kept the formula (marked unresolved)`,
    );
  }
  return 'vision';
}

/**
 * Rebuild every display equation from its page crop with the vision model.
 *
 * Contract §5 fast path: <=4 crops per request, low reasoning, ONE pass, no
 * round-by-round scan and no empty-output retry storm.  A crop classified as
 * `kind:"text"` demotes the block to a paragraph (returned in `demoted` so the
 * caller can translate it); a KaTeX-invalid reconstruction falls back to the
 * validated deterministic extractor LaTeX; a formula with neither stays
 * unresolved instead of being retried forever.
 *
 * @returns {Promise<{stats:object, equations:Array<object>, demoted:Array<object>, unavailable?:boolean}>}
 */
export async function repairDisplayEquationsVision(ctx, route, extraction, options = {}) {
  const {
    signal,
    log,
    progress,
    jobDir = null,
    capability = null,
    maxTokens = VISION_EQUATION_MAX_TOKENS,
    reasoningEffort = VISION_EQUATION_REASONING,
  } = options;
  const stats = emptyVisionEquationStats();
  const equations = [];
  const demoted = [];
  const candidates = buildEquationCandidates(extraction.blocks ?? []);
  stats.equations_total = candidates.length;
  if (candidates.length === 0) return { stats, equations, demoted };
  let vision = capability;
  if (!vision) {
    try {
      vision = await probeVisionCapability(ctx, route);
    } catch (error) {
      vision = { supportsImage: false, error: String(error?.message ?? error) };
    }
  }
  stats.vision = {
    supportsImage: Boolean(vision?.supportsImage),
    inputModalities: vision?.inputModalities ?? [],
    error: vision?.error ?? null,
  };
  if (!vision?.supportsImage) {
    stats.vision_available = false;
    log?.('display equations: the configured model route does not accept image input; using the deterministic extractor LaTeX path');
    return { stats, equations, demoted, unavailable: true };
  }
  if (!jobDir) {
    stats.vision_available = false;
    log?.('display equations: no job directory was supplied; equation crops cannot be read; using the deterministic path');
    return { stats, equations, demoted, unavailable: true };
  }
  const meter = route?.usage;
  // Used by the deterministic/image fallback: the crop lives in the job dir.
  stats._jobDir = jobDir;
  const startedAt = Date.now();
  const items = [];
  for (const candidate of candidates) {
    const crop = equationCropPath(jobDir, candidate.block);
    if (!crop) {
      stats.crop_missing += 1;
      applyDeterministicEquationFallback(candidate, stats, 'the equation crop image is missing');
      continue;
    }
    let data;
    try {
      data = await fs.promises.readFile(crop);
    } catch (error) {
      stats.crop_missing += 1;
      applyDeterministicEquationFallback(candidate, stats, `the equation crop image is unreadable (${error.message})`);
      continue;
    }
    items.push({ candidate, id: candidate.id, page: candidate.page ?? null, number: candidate.number || '', data, mediaType: 'image/png', name: `${candidate.id}.png` });
  }
  log?.(
    `rebuilding ${items.length}/${candidates.length} display equation(s) from page crops with the vision model ` +
    `(${VISION_EQUATION_BATCH_SIZE} crops/request, reasoning=${reasoningEffort}, maxTokens=${maxTokens}, single pass)`,
  );
  const toVisionItems = (list) => list.map((item) => ({
    id: item.id,
    page: item.page,
    number: item.number,
    data: item.data,
    mediaType: item.mediaType,
    name: item.name,
  }));
  const requestVisionItems = (list) => reconstructEquationBatchFromImages(
    ctx, route, toVisionItems(list), { maxTokens, reasoningEffort, signal, log },
  );
  const pendingRetry = [];
  const batches = chunk(items, VISION_EQUATION_BATCH_SIZE);
  stats.vision_batches = batches.length;
  let completed = 0;
  await mapLimit(batches, VISION_EQUATION_CONCURRENCY, async (batch, batchIndex) => {
    if (signal?.aborted) throw signal.reason ?? new Error('aborted');
    if (stats.vision_requests >= VISION_EQUATION_MAX_REQUESTS) {
      for (const item of batch) applyDeterministicEquationFallback(item.candidate, stats, 'vision request budget exhausted');
      completed += batch.length;
      progress?.(completed, items.length);
      return;
    }
    // Adaptive degradation: the adapter may not accept several images in one
    // request.  After two multi-image failures the remaining crops are requested
    // one image at a time (still ONE pass; never a round-by-round scan).
    if (stats.vision_adaptive_single && batch.length > 1) {
      for (const item of batch) {
        if (stats.vision_requests >= VISION_EQUATION_MAX_REQUESTS) {
          applyDeterministicEquationFallback(item.candidate, stats, 'vision request budget exhausted');
          continue;
        }
        stats.vision_requests += 1;
        meter?.request?.('equationVision');
        try {
          const single = await requestVisionItems([item]);
          if (single.usage) meter?.add?.('equationVision', single.usage);
          const row = (single.rows ?? []).find((entry) => String(entry.id) === item.id) ?? null;
          if (!row) {
            stats.vision_empty_outputs += 1;
            meter?.emptyOutput?.('equationVision');
            applyDeterministicEquationFallback(item.candidate, stats, 'the single-crop request returned no JSON');
            continue;
          }
          row.ms = Number(single.latencyMs) || 0;
          applyVisionEquationVerdict(item.candidate, row, stats, demoted);
        } catch (error) {
          if (signal?.aborted) throw error;
          stats.vision_empty_outputs += 1;
          log?.(`vision single-crop request failed for ${item.id}: ${String(error?.message ?? error).slice(0, 240)}`);
          applyDeterministicEquationFallback(item.candidate, stats, 'the single-crop request failed');
        }
      }
      completed += batch.length;
      progress?.(completed, items.length);
      return;
    }
    stats.vision_requests += 1;
    meter?.request?.('equationVision');
    let result = null;
    try {
      result = await requestVisionItems(batch);
      if (result.usage) meter?.add?.('equationVision', result.usage);
      stats.vision_latency_ms += Number(result.latencyMs) || 0;
    } catch (error) {
      if (signal?.aborted) throw error;
      stats.vision_batch_failures += 1;
      if (batch.length > 1) stats.vision_multi_image_failures += 1;
      if (batch.length > 1 && stats.vision_multi_image_failures >= 2 && !stats.vision_adaptive_single) {
        stats.vision_adaptive_single = true;
        log?.(
          `vision equations: ${stats.vision_multi_image_failures} multi-image request(s) failed; ` +
          'switching the remaining batches to single-crop requests (multi-image may be unsupported)',
        );
      }
      log?.(
        `vision equation batch ${batchIndex + 1}/${batches.length} FAILED ` +
        `(${batch.map((item) => item.id).join(', ')}): ${String(error?.message ?? error).slice(0, 300)}; ` +
        'scheduling ONE single-crop retry per crop in this batch',
      );
      for (const item of batch) pendingRetry.push(item);
      completed += batch.length;
      progress?.(completed, items.length);
      return;
    }
    const byId = new Map((result.rows ?? []).map((row) => [String(row.id), row]));
    const msPerItem = Math.round((Number(result.latencyMs) || 0) / Math.max(1, batch.length));
    let missingInBatch = 0;
    for (const item of batch) {
      const row = byId.get(item.id) ?? null;
      if (!row) {
        missingInBatch += 1;
        pendingRetry.push(item);
        continue;
      }
      row.ms = msPerItem;
      const verdict = applyVisionEquationVerdict(item.candidate, row, stats, demoted);
      if (verdict === 'missing') {
        missingInBatch += 1;
        pendingRetry.push(item);
      }
    }
    stats.vision_missing_rows += missingInBatch;
    if (!byId.size) stats.vision_empty_outputs += 1;
    completed += batch.length;
    progress?.(completed, items.length);
    log?.(
      `vision equation batch ${batchIndex + 1}/${batches.length}: ${batch.length} crop(s), ` +
      `${byId.size} verdict(s), ${missingInBatch} missing, ${Number(result.latencyMs) || 0} ms ` +
      `(totals: ${stats.reconstructed} reconstructed, ${stats.demoted} demoted, ${stats.deterministic_fallback} deterministic fallback)`,
    );
  });
  if (pendingRetry.length) {
    log?.(
      `vision equations: ${pendingRetry.length} crop(s) need the ONE single-crop degradation retry ` +
      `(${pendingRetry.map((item) => item.id).join(', ')})`,
    );
  }
  // ONE degradation retry: only crops whose batch result was lost/incomplete,
  // and only while the request budget allows.  Never a round-by-round scan.
  for (const item of pendingRetry) {
    const math = item.candidate.block.math;
    if (math && (math.repair?.source === 'vision' || item.candidate.block.kind !== 'equation')) continue;
    if (stats.vision_requests >= VISION_EQUATION_MAX_REQUESTS) {
      applyDeterministicEquationFallback(item.candidate, stats, 'vision request budget exhausted');
      continue;
    }
    stats.vision_requests += 1;
    stats.vision_single_retries += 1;
    meter?.request?.('equationVision');
    try {
      const result = await requestVisionItems([item]);
      if (result.usage) meter?.add?.('equationVision', result.usage);
      const row = (result.rows ?? []).find((entry) => String(entry.id) === item.id) ?? null;
      if (!row) {
        stats.vision_empty_outputs += 1;
        meter?.emptyOutput?.('equationVision');
        log?.(`vision single-crop retry ${item.id}: empty output (falling back to the deterministic LaTeX)`);
        applyDeterministicEquationFallback(item.candidate, stats, 'the single-crop vision retry returned no JSON');
        continue;
      }
      row.ms = Number(result.latencyMs) || 0;
      const verdict = applyVisionEquationVerdict(item.candidate, row, stats, demoted);
      log?.(`vision single-crop retry ${item.id}: ${verdict}`);
      if (verdict === 'missing') {
        applyDeterministicEquationFallback(item.candidate, stats, 'the single-crop vision retry returned no usable verdict');
      }
    } catch (error) {
      if (signal?.aborted) throw error;
      stats.vision_empty_outputs += 1;
      log?.(`vision equation single retry FAILED for ${item.id}: ${String(error?.message ?? error).slice(0, 240)}`);
      applyDeterministicEquationFallback(item.candidate, stats, 'the single-crop vision retry failed');
    }
  }
  // Contract self-consistency: `equations_total` is the number of equation
  // blocks that remain in extraction.json AFTER prose crops were demoted to
  // text.  The demoted rows are reported separately (demoted_blocks/ids), so a
  // job cannot claim 23 equations while the renderer sees only 20.
  const demotedSet = new Set(demoted.map((entry) => String(entry.id)));
  stats.equations_total = (extraction.blocks ?? []).filter(
    (block) => block && block.kind === 'equation' && !demotedSet.has(String(block.id)),
  ).length;
  stats.equations_demoted = demoted.length;
  for (const candidate of candidates) {
    if (candidate.block.kind !== 'equation') continue; // demoted
    const math = candidate.block.math ?? {};
    const rawSource = String(math.repair?.source ?? '');
    equations.push({
      id: candidate.id,
      page: candidate.page ?? null,
      latex: String(math.latex ?? ''),
      source: rawSource === 'vision'
        ? 'vision'
        : (rawSource === 'image-fallback' ? 'image-fallback' : 'deterministic'),
      attempts: rawSource === 'vision' ? 1 : 0,
      ms: Number(math.repair?.vision_ms) || 0,
      katexOk: rawSource === 'vision' ? true : Boolean(math.katex_safe),
    });
  }
  delete stats._jobDir;
  stats.vision_latency_ms = stats.vision_latency_ms || (Date.now() - startedAt);
  log?.(
    `display equations (vision): ${stats.reconstructed}/${stats.equations_total} reconstructed from crops, ` +
    `${stats.demoted} demoted to text, ${stats.deterministic_fallback} extractor fallback, ` +
    `${stats.image_fallback ?? 0} image fallback, ` +
    `${stats.validation_failed} failed · requests=${stats.vision_requests} ` +
    `(batches=${stats.vision_batches}, batch_failures=${stats.vision_batch_failures}, ` +
    `multi_image_failures=${stats.vision_multi_image_failures}, adaptive_single=${stats.vision_adaptive_single}, ` +
    `single_crop_retries=${stats.vision_single_retries}, missing_rows=${stats.vision_missing_rows}, ` +
    `empty_outputs=${stats.vision_empty_outputs}) in ${Math.round(stats.vision_latency_ms / 1000)}s`,
  );
  return { stats, equations, demoted };
}


/* --------------------------------------------------- inline-math repair agent */

function collectInlineMathSpans(translatedBlocks) {
  const spans = [];
  for (const [blockId, text] of Object.entries(translatedBlocks ?? {})) {
    const value = typeof text === 'string' ? text : '';
    if (!value.includes('\\(')) continue;
    let ordinal = 0;
    for (const match of value.matchAll(INLINE_MATH_PATTERN)) {
      spans.push({
        blockId,
        ordinal,
        id: `${blockId}#${ordinal}`,
        start: match.index + 2,
        end: match.index + match[0].length - 2,
        fullStart: match.index,
        fullEnd: match.index + match[0].length,
        latex: match[1],
      });
      ordinal += 1;
    }
  }
  return spans;
}

/** Validate one model correction for an inline fragment before accepting it. */
function applyInlineCandidate(suspect, candidateRaw) {
  const candidate = String(candidateRaw ?? '').trim();
  if (/^DELETE(?:_SPAN)?$/i.test(candidate)) {
    if (isProseInlineFragment(suspect.span.latex)) {
      suspect.satisfied = true;
      suspect.fix = { delete: true };
    } else {
      suspect.rejectReason = 'model asked to delete a fragment that is real maths; kept the original';
    }
    return;
  }
  if (!candidate) {
    suspect.rejectReason = 'model returned an empty correction; kept the original';
    return;
  }
  if (candidate === suspect.span.latex) {
    const remaining = unresolvedInlineCodes(candidate);
    if (remaining.length === 0) {
      suspect.satisfied = true;
      suspect.confirmed = true;
    } else {
      suspect.rejectReason = `model returned the fragment unchanged with flagged structure (${remaining.join(', ')})`;
    }
    return;
  }
  const validated = validateInlineLatex(candidate, { displayMode: false, maxLength: 800 });
  if (!validated.acceptable) {
    suspect.rejectReason = `KaTeX/structure rejected: ${validated.summary}`;
    return;
  }
  const remaining = unresolvedInlineCodes(validated.latex);
  if (remaining.length > 0) {
    suspect.rejectReason = `flagged structure remains (${remaining.join(', ')})`;
    return;
  }
  // Do not accept "fixes" that lose the original maths or balloon into prose.
  const coverage = symbolCoverage(validated.latex, suspect.span.latex);
  if (coverage.coverage !== null && coverage.coverage < 0.6) {
    suspect.rejectReason = `symbol coverage vs original fragment ${Math.round(coverage.coverage * 100)}%`;
    return;
  }
  if (validated.latex.length > Math.max(120, suspect.span.latex.length * 3)) {
    suspect.rejectReason = 'correction is much longer than the original fragment (possible prose leak)';
    return;
  }
  suspect.satisfied = true;
  suspect.fix = { latex: validated.latex };
}

/** One inline repair request (batch or single); a lost request never discards items. */
async function requestInlineGroup(ctx, route, suspects, { signal, log, maxTokens, itemFor, system }) {
  for (const suspect of suspects) suspect.modelCalls += 1;
  const items = suspects.map((suspect) => itemFor(suspect));
  try {
    const raw = await callLlm(ctx, route, {
      system,
      user: `Repair every inline-math fragment listed below. Return the JSON array now.\n\n${JSON.stringify(items, null, 2)}`,
      maxTokens,
      temperature: 0,
      signal,
    }, { attempts: 1, stage: 'inlineRepair' });
    const parsed = parseInlineModelResponse(raw);
    for (const suspect of suspects) {
      const candidate = parsed.get(suspect.span.id);
      if (candidate === undefined) {
        suspect.rejectReason = 'model omitted this id in its response';
        continue;
      }
      suspect.lastError = null;
      applyInlineCandidate(suspect, candidate);
    }
  } catch (error) {
    if (signal?.aborted) throw error;
    const message = String(error?.message ?? error);
    log?.(`inline math repair request failed (${suspects.map((suspect) => suspect.span.id).join(', ')}): ${message}`);
    for (const suspect of suspects) suspect.lastError = message;
  }
}

/** Apply accepted corrections/deletions by splicing only the maths spans. */
function applyInlineFixes(translatedBlocks, suspects) {
  const byBlock = new Map();
  for (const suspect of suspects) {
    if (!suspect.fix) continue;
    const blockId = suspect.span.blockId;
    if (!byBlock.has(blockId)) byBlock.set(blockId, []);
    byBlock.get(blockId).push(suspect);
  }
  for (const [blockId, blockFixes] of byBlock) {
    let text = translatedBlocks[blockId];
    if (typeof text !== 'string') continue;
    // Splice from the end so earlier offsets stay valid.
    blockFixes.sort((a, b) => b.span.fullStart - a.span.fullStart);
    let deleted = false;
    for (const suspect of blockFixes) {
      if (suspect.fix.delete) {
        text = text.slice(0, suspect.span.fullStart) + text.slice(suspect.span.fullEnd);
        deleted = true;
      } else {
        text = text.slice(0, suspect.span.start) + suspect.fix.latex + text.slice(suspect.span.end);
      }
    }
    if (deleted) text = text.replace(/ {2,}/g, ' ').replace(/^ +/, '');
    translatedBlocks[blockId] = text;
  }
}

/**
 * Full inline audit after the repair rounds: every remaining fragment is parsed
 * with KaTeX again and linted for known structural-defect patterns, so the
 * result never silently keeps a must-resolve fragment (D3).
 */
function auditInlineMath(translatedBlocks) {
  const spans = collectInlineMathSpans(translatedBlocks);
  const mustResolve = [];
  const katexFailures = [];
  for (const span of spans) {
    const codes = unresolvedInlineCodes(span.latex);
    if (codes.length > 0) mustResolve.push({ id: span.id, codes, latex: span.latex.slice(0, 140) });
    const parse = katexParse(span.latex, { displayMode: false });
    if (!parse.ok) katexFailures.push({ id: span.id, latex: span.latex.slice(0, 140), error: parse.error });
  }
  return { spans: spans.length, mustResolve, katexFailures };
}

/**
 * Move a literal parenthesis into an adjacent inline-math span when the
 * extractor split it across the span boundary.
 *
 * The PDF text layer sometimes exports "\(Z\)(\(x)=\sum_{y}\pi\)ref(...)":
 * the "(" before the second span and the ")" inside it belong to the same
 * formula, so the span itself is flagged as unbalanced by the structural audit
 * and no model correction can satisfy both halves.  Moving the immediately
 * adjacent literal parenthesis across the delimiter is visually identical and
 * makes the span self-contained; the audit then stops flagging it.
 */
function normalizeInlineBoundarySpans(translatedBlocks, log) {
  if (!translatedBlocks || typeof translatedBlocks !== 'object') return 0;
  const balanceOf = (value) => {
    let balance = 0;
    for (const char of String(value ?? '')) {
      if (char === '(') balance += 1;
      else if (char === ')') balance -= 1;
    }
    return balance;
  };
  let moved = 0;
  for (const [blockId, text] of Object.entries(translatedBlocks)) {
    if (typeof text !== 'string' || !text.includes('\\(')) continue;
    let value = text;
    // Tempered inner patterns: never let one match span across multiple
    // \(...\) pairs (lazy [\s\S] would swallow neighbouring spans).
    value = value.replace(/(\()\\\(((?:(?!\\\)).)*)\\\)/g, (match, literal, inner) => {
      if (balanceOf(inner) !== -1) return match;
      moved += 1;
      return `\\(${literal}${inner}\\)`;
    });
    value = value.replace(/\\\(((?:(?!\\\)).)*)\\\)(\))/g, (match, inner, literal) => {
      if (balanceOf(inner) !== 1) return match;
      moved += 1;
      return `\\(${inner}${literal}\\)`;
    });
    if (value !== text) translatedBlocks[blockId] = value;
  }
  if (moved > 0) {
    log?.(`inline maths: moved ${moved} parenthesis(es) into adjacent inline spans to repair split markers`);
  }
  return moved;
}

/**
 * Repair structurally broken inline maths in translations with the model.
 *
 * Rounds: small batches (with an immediate individual retry for any fragment
 * whose batch response was lost), then single-fragment retries carrying the
 * rejection reason, then single-fragment retries with wider context. Prose
 * fragments may be deleted via the DELETE marker. A final full audit re-parses
 * and re-lints every inline fragment; stats + warnings expose anything left.
 */
async function repairInlineMath(ctx, route, extraction, translatedBlocks, { signal, log, progress, targetLang = '' } = {}) {
  const boundaryFixes = normalizeInlineBoundarySpans(translatedBlocks, log);
  const spans = collectInlineMathSpans(translatedBlocks);
  // One prompt for the whole pass: generic to the paper's title/field and the
  // job's target language, never to a specific paper's notation.
  const system = inlineRepairSystem({ targetLang, paperTitle: extraction.source?.title });
  const stats = {
    inline_checked: spans.length,
    inline_boundary_fixed: boundaryFixes,
    inline_suspicious: 0,
    inline_repaired: 0,
    inline_deleted: 0,
    inline_confirmed: 0,
    inline_rejected: 0,
    inline_rejected_samples: [],
    inline_must_resolve_remaining: 0,
    inline_katex_failed: 0,
    inline_samples: [],
    inline_warnings: [],
    inline_model_requests: 0,
  };
  if (spans.length === 0) return stats;
  const blocks = extraction.blocks ?? [];
  const blockById = new Map(blocks.map((block) => [block.id, block]));
  const blockIndexById = new Map(blocks.map((block, index) => [block.id, index]));
  const suspects = [];
  for (const span of spans) {
    const hits = inlineSuspicion(span.latex);
    if (hits.length === 0) continue;
    suspects.push({
      span,
      hits,
      satisfied: false,
      confirmed: false,
      fix: null,
      rejectReason: null,
      lastError: null,
      modelCalls: 0,
    });
  }
  stats.inline_suspicious = suspects.length;
  if (suspects.length === 0) {
    log?.(`inline maths: ${spans.length} fragment(s) checked, no structural errors found`);
    return stats;
  }
  log?.(`inline maths: ${spans.length} fragment(s) checked, ${suspects.length} look structurally wrong; asking the model to repair them`);
  const contextCache = new Map();
  const contextFor = (blockId) => {
    if (contextCache.has(blockId)) return contextCache.get(blockId);
    const sourceBlock = blockById.get(blockId);
    const index = blockIndexById.get(blockId);
    const neighbours = [];
    for (const offset of [-2, -1, 1, 2]) {
      const neighbour = typeof index === 'number' ? blocks[index + offset] : undefined;
      if (!neighbour || !EQUATION_CONTEXT_KINDS.has(neighbour.kind)) continue;
      const text = cleanEvidenceText(neighbour.text, 400);
      if (text) neighbours.push(text);
    }
    const context = {
      source_paragraph: cleanEvidenceText(sourceBlock?.text ?? '', 1000),
      translated_paragraph: cleanEvidenceText(translatedBlocks[blockId] ?? '', 600),
      neighbours: neighbours.join('\n'),
    };
    contextCache.set(blockId, context);
    return context;
  };
  const itemFor = (suspect, expanded = false) => {
    const context = contextFor(suspect.span.blockId);
    const item = {
      id: suspect.span.id,
      latex: suspect.span.latex,
      suspicious: suspect.hits.map((hit) => hit.code),
      hints: suspect.hits.map((hit) => hit.hint),
      source_paragraph: context.source_paragraph,
      translated_paragraph: context.translated_paragraph,
    };
    if (expanded) item.neighbour_paragraphs = context.neighbours;
    if (suspect.lastError) item.previous_request_error = suspect.lastError.slice(0, 240);
    if (suspect.rejectReason) item.previous_rejection = suspect.rejectReason.slice(0, 240);
    return item;
  };
  const pending = () => suspects.filter((suspect) => !suspect.satisfied);
  const reportProgress = () => progress?.(suspects.filter((suspect) => suspect.satisfied).length, suspects.length, 'inline');
  // Round 1: ONE merged request per batch.  Fragments that are still suspicious
  // after it are retried individually by rounds 2-3 (never the whole batch
  // again, which is what produced the old retry storms).
  await mapLimit(chunk(pending(), INLINE_BATCH_SIZE), INLINE_CONCURRENCY, async (group) => {
    if (signal?.aborted) throw signal.reason ?? new Error('aborted');
    await requestInlineGroup(ctx, route, group, {
      signal, log, maxTokens: INLINE_BATCH_MAX_TOKENS, itemFor: (suspect) => itemFor(suspect), system,
    });
    const missing = group.filter((suspect) => !suspect.satisfied);
    if (missing.length > 0) {
      log?.(`inline round 1: ${missing.length}/${group.length} fragment(s) still suspicious; individual retries are handled by rounds 2-3`);
    }
    reportProgress();
  });
  // Rounds 2..N: single-fragment retries; the last round carries wider context.
  for (let round = 2; round <= INLINE_MAX_ROUNDS; round += 1) {
    const remaining = pending();
    if (remaining.length === 0) break;
    log?.(`inline round ${round}: retrying ${remaining.length} fragment(s) individually${round >= 3 ? ' with expanded context' : ''}`);
    await mapLimit(remaining, INLINE_CONCURRENCY, async (suspect) => {
      if (signal?.aborted) throw signal.reason ?? new Error('aborted');
      await requestInlineGroup(ctx, route, [suspect], {
        signal, log, maxTokens: INLINE_SINGLE_MAX_TOKENS, itemFor: (entry) => itemFor(entry, round >= 3), system,
      });
      reportProgress();
    });
  }
  // Apply accepted fixes and report.
  applyInlineFixes(translatedBlocks, suspects);
  stats.inline_repaired = suspects.filter((suspect) => suspect.fix?.latex).length;
  stats.inline_deleted = suspects.filter((suspect) => suspect.fix?.delete).length;
  stats.inline_confirmed = suspects.filter((suspect) => suspect.confirmed).length;
  stats.inline_model_requests = suspects.reduce((total, suspect) => total + suspect.modelCalls, 0);
  stats.inline_samples = suspects
    .filter((suspect) => suspect.fix?.latex)
    .slice(0, 6)
    .map((suspect) => ({
      block: suspect.span.blockId,
      id: suspect.span.id,
      before: suspect.span.latex.slice(0, 160),
      after: suspect.fix.latex.slice(0, 160),
    }));
  for (const sample of stats.inline_samples.slice(0, 3)) log?.(`inline sample ${sample.id}: ${sample.before} => ${sample.after}`);
  for (const suspect of suspects.filter((entry) => entry.fix?.delete)) {
    log?.(`inline deleted prose fragment ${suspect.span.id}: ${suspect.span.latex.slice(0, 120)}`);
  }
  const rejected = suspects.filter((suspect) => !suspect.satisfied);
  stats.inline_rejected = rejected.length;
  stats.inline_rejected_samples = rejected.slice(0, 20).map((suspect) => ({
    id: suspect.span.id,
    latex: suspect.span.latex.slice(0, 140),
    reason: suspect.rejectReason ?? suspect.lastError ?? (suspect.modelCalls ? 'no valid correction in any attempt' : 'not attempted'),
  }));
  for (const sample of stats.inline_rejected_samples) {
    log?.(`inline rejected ${sample.id}: ${sample.reason} (kept original)`);
  }
  // Final full audit: KaTeX + structural lint on EVERY fragment, not only the
  // ones sent to the model.
  const audit = auditInlineMath(translatedBlocks);
  stats.inline_must_resolve_remaining = audit.mustResolve.length;
  stats.inline_katex_failed = audit.katexFailures.length;
  if (audit.mustResolve.length > 0) {
    const ids = audit.mustResolve.slice(0, 20).map((entry) => `${entry.id}(${entry.codes.join(',')})`);
    stats.inline_warnings.push(`inline maths: ${audit.mustResolve.length} fragment(s) still match known structural-defect patterns: ${ids.join(' ')}`);
    log?.(stats.inline_warnings[stats.inline_warnings.length - 1]);
  }
  if (audit.katexFailures.length > 0) {
    stats.inline_warnings.push(`inline maths: ${audit.katexFailures.length} fragment(s) still fail KaTeX parsing (${audit.katexFailures.slice(0, 8).map((entry) => entry.id).join(', ')})`);
    log?.(stats.inline_warnings[stats.inline_warnings.length - 1]);
  }
  log?.(
    `inline maths: checked ${stats.inline_checked}, suspicious ${stats.inline_suspicious}, repaired ${stats.inline_repaired}, ` +
    `deleted ${stats.inline_deleted}, confirmed ${stats.inline_confirmed}, rejected ${stats.inline_rejected}, ` +
    `must-resolve remaining ${stats.inline_must_resolve_remaining}, model requests ${stats.inline_model_requests}`,
  );
  return stats;
}

/** Repair statistics exposed in translations.stats / render-meta / job result. */
function formulaRepairStats(equation, inline) {
  return {
    equations_total: equation.equations_total,
    reconstructed: equation.reconstructed,
    validation_failed: equation.validation_failed,
    deterministic_fallback: equation.deterministic_fallback,
    deterministic_fallback_ids: equation.deterministic_fallback_ids ?? [],
    structure_risk: equation.structure_risk ?? 0,
    unresolved: equation.unresolved,
    model_flagged_unresolved: equation.model_flagged_unresolved ?? 0,
    // Only non-zero for the optional `equationRepair: "auto"` policy.
    skipped_by_policy: equation.skipped_by_policy ?? 0,
    skipped_by_policy_ids: equation.skipped_by_policy_ids ?? [],
    // Vision display-equation fast path accounting (PT-04).
    vision_requests: equation.vision_requests ?? 0,
    vision_batches: equation.vision_batches ?? 0,
    vision_batch_failures: equation.vision_batch_failures ?? 0,
    vision_missing_rows: equation.vision_missing_rows ?? 0,
    vision_multi_image_failures: equation.vision_multi_image_failures ?? 0,
    vision_adaptive_single: equation.vision_adaptive_single === true,
    vision_empty_outputs: equation.vision_empty_outputs ?? 0,
    vision_single_retries: equation.vision_single_retries ?? 0,
    vision_latency_ms: equation.vision_latency_ms ?? 0,
    vision_available: equation.vision_available !== false,
    vision_unavailable_reason: equation.vision_unavailable_reason ?? null,
    crop_missing: equation.crop_missing ?? 0,
    // P2: equations rendered from their original crop image (no valid LaTeX).
    image_fallback: equation.image_fallback ?? 0,
    demoted_blocks: equation.demoted ?? 0,
    // Contract self-consistency: demoted prose crops are counted separately and
    // never inflate equations_total (verify_job compares it with extraction).
    equations_demoted: equation.equations_demoted ?? (equation.demoted ?? 0),
    demoted_ids: equation.demoted_ids ?? [],
    equation_mode: equation.mode ?? 'vision',
    inline_checked: inline.inline_checked,
    inline_boundary_fixed: inline.inline_boundary_fixed ?? 0,
    inline_suspicious: inline.inline_suspicious,
    inline_repaired: inline.inline_repaired,
    inline_deleted: inline.inline_deleted ?? 0,
    inline_confirmed: inline.inline_confirmed ?? 0,
    inline_rejected: inline.inline_rejected ?? 0,
    inline_rejected_samples: (inline.inline_rejected_samples ?? []).slice(0, 20),
    inline_must_resolve_remaining: inline.inline_must_resolve_remaining ?? 0,
    inline_katex_failed: inline.inline_katex_failed ?? 0,
    inline_model_requests: inline.inline_model_requests ?? 0,
    inline_warnings: (inline.inline_warnings ?? []).slice(0, 20),
    inline_samples: inline.inline_samples ?? [],
    failed_equation_ids: equation.failed_ids ?? [],
    equation_warnings: (equation.warnings ?? []).slice(0, 20),
  };
}

/**
 * D6 defence: the PDF text layer can leave an isolated backslash inside
 * translated prose (e.g. "论坛帖子中\\最重要的要点", "解释 \\ 您认为").  Strip
 * backslashes only OUTSIDE valid `\( ... \)` / `\[ ... \]` maths spans; maths is
 * copied byte-for-byte.
 */
function cleanStrayBackslashesInBlocks(translatedBlocks, log) {
  let cleanedBlocks = 0;
  let removed = 0;
  for (const [blockId, text] of Object.entries(translatedBlocks ?? {})) {
    if (typeof text !== 'string' || !text.includes('\\')) continue;
    let out = '';
    let index = 0;
    let changed = false;
    for (;;) {
      const inlineStart = text.indexOf('\\(', index);
      const displayStart = text.indexOf('\\[', index);
      let mathStart = -1;
      let closer = '';
      if (inlineStart >= 0 && (displayStart < 0 || inlineStart < displayStart)) {
        mathStart = inlineStart;
        closer = '\\)';
      } else if (displayStart >= 0) {
        mathStart = displayStart;
        closer = '\\]';
      }
      const plain = mathStart >= 0 ? text.slice(index, mathStart) : text.slice(index);
      const cleanedPlain = plain.replace(/\\+/g, '').replace(/ {2,}/g, ' ');
      if (cleanedPlain !== plain) {
        changed = true;
        removed += (plain.match(/\\/g) ?? []).length;
      }
      out += cleanedPlain;
      if (mathStart < 0) break;
      const mathEnd = text.indexOf(closer, mathStart + 2);
      if (mathEnd < 0) {
        out += text.slice(mathStart);
        break;
      }
      out += text.slice(mathStart, mathEnd + 2);
      index = mathEnd + 2;
    }
    if (changed) {
      translatedBlocks[blockId] = out;
      cleanedBlocks += 1;
    }
  }
  if (cleanedBlocks > 0) {
    log?.(`stray-backslash cleanup: removed ${removed} isolated backslash(es) outside maths in ${cleanedBlocks} block(s)`);
  }
  return { cleanedBlocks, removed };
}

export async function translatePaper(ctx, route, extraction, options) {
  const startedAt = Date.now();
  const timing = {};
  const {
    targetLang,
    sourceLang = 'en',
    glossary = [],
    signal,
    log,
    progress,
    translateReferences = false,
    equationRepair = 'vision',
    inlineReasoningEffort = 'low',
    onTranslationsReady = null,
    jobDir = null,
    equationVisionCapability = null,
    // PT-16/PT-17: operator-tunable batching/concurrency (Model settings panel).
    // 0 (or Infinity) means "no limit": every block goes into one batch. The
    // omitted-option defaults keep the historical 6000/8/5 behavior for direct
    // callers/tests.
    batchChars = TRANSLATE_BATCH_MAX_CHARS,
    batchBlocks = TRANSLATE_BATCH_MAX_BLOCKS,
    concurrency = TRANSLATE_CONCURRENCY,
    // PT-16: an optional stage-specific route for display-equation repair.
    equationRoute = null,
  } = options;
  const rawBatchChars = Number(batchChars);
  const rawBatchBlocks = Number(batchBlocks);
  const rawConcurrency = Number(concurrency);
  const safeBatchChars = batchChars === Infinity || rawBatchChars === 0
    ? Infinity
    : Math.max(500, Math.min(rawBatchChars || TRANSLATE_BATCH_MAX_CHARS, 1000000));
  const safeBatchBlocks = batchBlocks === Infinity || rawBatchBlocks === 0
    ? Infinity
    : Math.max(1, Math.min(rawBatchBlocks || TRANSLATE_BATCH_MAX_BLOCKS, 1000));
  const safeConcurrency = Math.max(1, Math.min(rawConcurrency || TRANSLATE_CONCURRENCY, 32));
  const repairRoute = equationRoute && typeof equationRoute === 'object' ? equationRoute : route;
  // Contract §5: "vision" is the default; legacy "all" maps to the vision fast
  // path; "auto" keeps the time-saving legacy policy; "text" is the explicit
  // experimental switch back to the round-by-round text reconstruction.
  const visionRequested = equationRepair !== 'auto' && equationRepair !== 'text';
  const blocks = (extraction.blocks ?? []).filter((block) => {
    if (!block || !block.id) return false;
    // Verbatim blocks (code / footnote) are rendered as-is: no translation,
    // no math placeholders, no entry in translated/total stats.
    if (VERBATIM_KINDS.has(block.kind)) return false;
    if (block.kind === 'reference' || block.kind === 'reference_heading') return translateReferences ? Boolean(block.text) : false;
    return TRANSLATABLE_KINDS.has(block.kind) && typeof block.text === 'string' && block.text.trim().length > 0;
  });
  // D21: very long blocks (appendix dumps, table-like text) are bounded before
  // the model request.  Raise the old silent 9000-char slice to a 16000-char
  // window AND warn per truncated block; the extraction block itself is not
  // mutated, only the translation copy is clipped.  A tail beyond the window is
  // left untranslated and reported (never silently dropped).
  const MAX_TRANSLATE_CHARS = 200000; // PT-17: generous per-block window (was 16000)
  const warnings = [];
  const sourceBlocks = blocks.map((block) => {
    if (block.text.length <= MAX_TRANSLATE_CHARS) return block;
    const dropped = block.text.length - MAX_TRANSLATE_CHARS;
    warnings.push(
      `block ${block.id}: ${block.text.length} chars exceeds the ${MAX_TRANSLATE_CHARS}-char translation window; ` +
      `the trailing ${dropped} char(s) were left untranslated`,
    );
    return { ...block, text: block.text.slice(0, MAX_TRANSLATE_CHARS) };
  });
  const translatedBlocks = {};
  const batches = blockBatches(sourceBlocks, safeBatchChars, safeBatchBlocks);
  let completed = 0;
  log?.(`translating ${blocks.length} text blocks in ${batches.length} batches with ${route.provider}/${route.model}`);
  await mapLimit(batches, safeConcurrency, async (batch) => {
    if (signal?.aborted) throw signal.reason ?? new Error('aborted');
    try {
      const outcome = await translateBatch(ctx, route, batch, { targetLang, sourceLang, glossary, signal, log });
      for (const [id, value] of outcome.results) translatedBlocks[id] = value.text;
      for (const warning of outcome.warnings ?? []) warnings.push(warning);
    } catch (error) {
      if (signal?.aborted) throw error;
      // A failed batch must not discard the blocks already translated; the
      // split-retry path inside translateBatch already tried smaller batches,
      // so this is the last-resort fallback and it is reported honestly.
      log(`translation batch failed (${error.message}); keeping source text for ${batch.length} block(s)`);
      for (const block of batch) {
        translatedBlocks[block.id] = block.text;
        warnings.push(`block ${block.id}: ${error.message}; kept source text`);
      }
    }
    completed += batch.length;
    progress?.(completed, blocks.length);
    log?.(`translated ${completed}/${blocks.length} text blocks`);
  });
  // Contract §2: audit every should-be-translated block right after the text
  // batches and retranslate only the failures (one round, low reasoning).
  // Reference / code / footnote / front-matter blocks are excluded by design.
  const auditStartedAt = Date.now();
  const audit = auditTranslatedBlocks(sourceBlocks, translatedBlocks, { targetLang, sourceLang });
  const auditRetryRoute = routeForStage(route, inlineReasoningEffort);
  const auditRetry = audit.ids.length
    ? await retranslateUntranslatedBlocks(ctx, auditRetryRoute, sourceBlocks, translatedBlocks, audit.ids, {
      targetLang, sourceLang, glossary, signal, log,
    })
    : { repaired: [], remaining: [], warnings: [] };
  for (const warning of auditRetry.warnings ?? []) warnings.push(warning);
  let untranslatedIds = [...new Set(auditRetry.remaining ?? [])];
  // PT-09 C (honest audit counters): repaired counts only blocks the second
  // audit confirmed as no longer untranslated.  Deriving both counters from the
  // same two audits guarantees initial == repaired + remaining.
  const repairedCount = Math.max(0, audit.ids.length - untranslatedIds.length);
  const auditReport = {
    checked: audit.checked,
    initial: audit.ids.length,
    repaired: repairedCount,
    remaining: untranslatedIds.length,
    ids: untranslatedIds.slice(0, 80),
    reasons: audit.untranslated.slice(0, 40),
    ms: 0,
  };
  log?.(
    `translation audit: ${audit.checked} block(s) checked, ${audit.ids.length} untranslated, ` +
    `${repairedCount} repaired by one retranslation round, ${untranslatedIds.length} remaining`,
  );
  for (const id of untranslatedIds.slice(0, 20)) log?.(`untranslated block ${id}: still not translated after the retry round`);
  timing.translateMs = Date.now() - startedAt;
  timing.translationAuditMs = Date.now() - auditStartedAt;

  // The translate stage is complete but the long display-equation repair has not
  // started yet. Expose the raw text translations so the host can prepare the
  // bilingual sentence alignment for the comparison viewport (and serve the
  // reader while the job keeps repairing formulas). Never fail the job for it.
  if (typeof onTranslationsReady === 'function') {
    try {
      await onTranslationsReady(translatedBlocks);
    } catch (error) {
      log?.(`alignment preparation failed after translate stage: ${String(error?.message ?? error).slice(0, 300)}`);
    }
  }

  const translatedTables = {};
  // Tables are displayed as their original crops (see assets/manifest.json).  // Cell translation is opt-in for future side-by-side appendices, not part of
  // the default rebuild: rebuilding a table loses readability and can alter it.
  const tableBlocks = options.translateTables
    ? (extraction.blocks ?? []).filter((block) => block.kind === 'table' && block.table?.rows?.length)
    : [];
  if (tableBlocks.length) {
    log?.(`translating ${tableBlocks.length} table(s)`);
    for (const block of tableBlocks) {
      try {
        const rows = await translateTable(ctx, route, block.table, { targetLang, signal });
        if (rows) translatedTables[block.id] = rows;
      } catch (error) {
        if (signal?.aborted) throw error;
        warnings.push(`table ${block.id}: ${error.message}; original table kept`);
      }
    }
  }

  // Formula phase. Inline maths are repaired first (deterministic suspects only,
  // one merged pass with low reasoning), then display equations are rebuilt from
  // their page crops with the vision model (single pass, <=4 crops/request) and
  // written back into extraction.math (the single source of truth the renderer
  // consumes).  Blocks whose crop is prose are demoted to text and translated.
  const repairProgress = options.repairProgress;
  const inlineStartedAt = Date.now();
  // The inline stage uses its own (lower) reasoning budget: see routeForStage.
  const inlineRoute = routeForStage(route, inlineReasoningEffort);
  log?.(`inline repair model route: ${inlineRoute.provider}/${inlineRoute.model}` +
    (inlineRoute.reasoningEffort ? ` reasoning=${inlineRoute.reasoningEffort}` : ' reasoning=adapter default'));
  const inlineRepair = await repairInlineMath(ctx, inlineRoute, extraction, translatedBlocks, {
    signal,
    log,
    targetLang,
    progress: repairProgress ? (done, total) => repairProgress('inline', done, total) : undefined,
  });
  timing.inlineRepairMs = Date.now() - inlineStartedAt;
  for (const warning of inlineRepair.inline_warnings ?? []) warnings.push(warning);
  // D6: strip isolated backslashes left by the PDF text layer in translated prose.
  cleanStrayBackslashesInBlocks(translatedBlocks, log);
  // Contract C: never glue a Latin word to an inline formula ("word\(x\)word").
  const inlineSpacingFixed = protectInlineMathSpacing(translatedBlocks, log);
  const equationStartedAt = Date.now();
  let equationResult;
  let visionEquations = null;
  let demotedBlocks = [];
  if (visionRequested) {
    const visionOutcome = await repairDisplayEquationsVision(ctx, repairRoute, extraction, {
      signal,
      log,
      jobDir,
      capability: equationVisionCapability,
      progress: repairProgress ? (done, total) => repairProgress('equations', done, total) : undefined,
    });
    equationResult = visionOutcome.stats;
    demotedBlocks = visionOutcome.demoted ?? [];
    visionEquations = {
      version: 1,
      generatedAt: new Date().toISOString(),
      equations: visionOutcome.equations ?? [],
      demoted: demotedBlocks.map((entry) => ({ id: entry.id, page: entry.page, text: String(entry.text ?? '').slice(0, 4000) })),
      reasoningEffort: 'low',
      vision: equationResult.vision ?? null,
    };
    if (visionOutcome.unavailable) {
      const visionReason = equationResult.vision?.error ?? null;
      log?.('display equations: vision path unavailable; falling back to the legacy text reconstruction (auto policy)');
      equationResult = await repairEquationLatex(ctx, repairRoute, extraction, {
        signal,
        log,
        mode: 'auto',
        progress: repairProgress ? (done, total, round) => repairProgress('equations', done, total, round) : undefined,
      });
      equationResult.vision_unavailable = true;
      equationResult.vision_available = false;
      equationResult.vision_unavailable_reason = visionReason ?? 'image modality unavailable';
      visionEquations.vision = { unavailable: true, supportsImage: false, reason: visionReason ?? 'image modality unavailable' };
    }
  } else {
    equationResult = await repairEquationLatex(ctx, repairRoute, extraction, {
      signal,
      log,
      mode: equationRepair === 'auto' ? 'auto' : 'all',
      progress: repairProgress ? (done, total, round) => repairProgress('equations', done, total, round) : undefined,
    });
    equationResult.vision_available = false;
    // Contract §5: equationRepair "auto"/"text" are still supported.  They never
    // call the vision model, so the artefact is a legal empty vision report (the
    // deterministic LaTeX path still writes the real equation LaTeX into
    // extraction.json).  Never write through a null object here: this branch
    // used to throw and failed the whole job.
    visionEquations = {
      version: 1,
      generatedAt: new Date().toISOString(),
      equations: [],
      demoted: [],
      mode: equationRepair,
      reasoningEffort: null,
      vision: { unavailable: true, supportsImage: false, reason: 'legacy text reconstruction selected' },
    };
  }
  timing.equationRepairMs = Date.now() - equationStartedAt;
  for (const warning of equationResult.warnings ?? []) warnings.push(warning);
  if (equationResult.validation_failed) {
    warnings.push(
      `${equationResult.validation_failed} equation(s) could not be reconstructed with a KaTeX-valid formula ` +
      '(see the per-equation warnings); no equation screenshot is used',
    );
  }
  // Demoted prose crops: the vision model transcribed real text where the
  // extractor saw a display equation.  Translate those blocks through the
  // normal translation path (one batch, low reasoning) and count failures as
  // untranslated instead of silently keeping English inside the document.
  if (demotedBlocks.length) {
    const demotedSourceBlocks = demotedBlocks.map((entry) => ({ id: entry.id, kind: 'paragraph', text: entry.text }));
    const demotedRetry = await retranslateUntranslatedBlocks(
      ctx,
      auditRetryRoute,
      demotedSourceBlocks,
      translatedBlocks,
      demotedBlocks.map((entry) => entry.id),
      { targetLang, sourceLang, glossary, signal, log },
    );
    for (const warning of demotedRetry.warnings ?? []) warnings.push(warning);
    const demotedTranslated = new Set(demotedBlocks.map((entry) => entry.id).filter((id) => !demotedRetry.remaining.includes(id)));
    for (const entry of demotedBlocks) {
      if (demotedTranslated.has(entry.id) && !translatedBlocks[entry.id]) translatedBlocks[entry.id] = entry.text;
      if (!demotedTranslated.has(entry.id)) untranslatedIds.push(entry.id);
    }
    untranslatedIds = [...new Set(untranslatedIds)];
    warnings.push(
      `${demotedBlocks.length} block(s) were classified as prose by the vision model and demoted from display equations ` +
      `(${demotedTranslated.size} translated); their text was restored instead of being typeset as a formula`,
    );
    log?.(
      `display equations: demoted ${demotedBlocks.length} prose crop(s) to text blocks ` +
      `(${demotedTranslated.size} translated, ${demotedBlocks.length - demotedTranslated.size} left untranslated)`,
    );
  }
  const formulaRepair = formulaRepairStats(equationResult, inlineRepair);
  formulaRepair.inline_reasoning_effort = inlineRoute.reasoningEffort || 'adapter-default';
  formulaRepair.equation_reasoning_effort = visionRequested && !equationResult.vision_unavailable ? 'low' : (route.reasoningEffort || 'adapter-default');
  formulaRepair.equation_mode = visionRequested ? (equationResult.vision_unavailable ? 'vision-unavailable-text-fallback' : 'vision') : equationRepair;
  formulaRepair.demoted_blocks = demotedBlocks.length;
  formulaRepair.demoted_ids = demotedBlocks.map((entry) => entry.id);
  formulaRepair.equations_demoted = demotedBlocks.length;
  formulaRepair.inline_spacing_fixed = inlineSpacingFixed;
  formulaRepair.untranslated_ids = untranslatedIds.slice(0, 200);
  formulaRepair.untranslated_remaining = untranslatedIds.length;
  formulaRepair.translation_audit = auditReport;
  auditReport.ms = Date.now() - auditStartedAt;
  // vision-equations.json summary: equation count AFTER demotion, demoted rows
  // reported separately (kept in sync with formula_repair.equations_total).
  if (visionEquations) {
    const equationBlocksAfterDemotion = (extraction.blocks ?? []).filter(
      (block) => block && block.kind === 'equation',
    ).length;
    visionEquations.totals = {
      equation_blocks: equationBlocksAfterDemotion,
      vision_rows: (visionEquations.equations ?? []).length,
      reconstructed: formulaRepair.reconstructed ?? 0,
      deterministic_fallback: formulaRepair.deterministic_fallback ?? 0,
      failed: formulaRepair.validation_failed ?? 0,
      demoted: demotedBlocks.length,
      image_fallback: formulaRepair.image_fallback ?? 0,
      requests: formulaRepair.vision_requests ?? 0,
    };
  }
  const titleBlock = blocks.find((block) => block.kind === 'title');
  const abstractBlock = blocks.find((block) => block.kind === 'abstract');
  const meta = {
    title: (titleBlock && translatedBlocks[titleBlock.id]) || extraction.source?.title || '',
    authors: (extraction.source?.authors ?? []).join(', '),
    abstract: (abstractBlock && translatedBlocks[abstractBlock.id]) || '',
    // Contract §2: untranslated block ids are part of the translations contract
    // so the compare model and the reader can mark them honestly.
    untranslatedIds,
  };
  const verified = glossary.filter((item) => item.status === 'verified').length;
  return {
    translations: {
      target_lang: targetLang,
      source_lang: sourceLang,
      meta,
      blocks: translatedBlocks,
      tables: translatedTables,
      glossary,
      stats: {
        translated_blocks: Object.keys(translatedBlocks).length,
        total_text_blocks: blocks.length,
        translated_tables: Object.keys(translatedTables).length,
        glossary_terms: glossary.length,
        verified_terms: verified,
        // F1: glossary generation retries/fallback surface in the job result too.
        glossary_retries: Number(glossary.glossary_retries ?? 0),
        glossary_fallback: glossary.glossary_fallback === true,
        // T5 contract §3: model-decided count, one search per term, no confidence.
        glossary_search_count: Number(glossary.glossary_search_count ?? 0),
        glossary_auto_terms: glossary.glossary_auto_terms === true,
        glossary_soft_cap: Number(glossary.glossary_soft_cap ?? 0),
        glossary_confidence: false,
        // Formula repair KPI (also surfaced verbatim in render-meta.json and the job result).
        equations_total: formulaRepair.equations_total,
        reconstructed: formulaRepair.reconstructed,
        validation_failed: formulaRepair.validation_failed,
        inline_checked: formulaRepair.inline_checked,
        inline_repaired: formulaRepair.inline_repaired,
        inline_deleted: formulaRepair.inline_deleted,
        inline_rejected: formulaRepair.inline_rejected,
        inline_must_resolve_remaining: formulaRepair.inline_must_resolve_remaining,
        deterministic_fallback: formulaRepair.deterministic_fallback,
        structure_risk: formulaRepair.structure_risk,
        unresolved_equations: formulaRepair.unresolved,
        inline_suspicious: formulaRepair.inline_suspicious,
        formula_repair: formulaRepair,
        // Contract §2: translation-integrity audit KPI.
        untranslated_checked: auditReport.checked,
        untranslated_initial: auditReport.initial,
        untranslated_repaired: auditReport.repaired,
        untranslated_remaining: auditReport.remaining,
        untranslated_ids: auditReport.ids,
        // Contract §5: display-equation vision fast path KPI.
        equation_demoted: formulaRepair.demoted_blocks ?? 0,
        vision_requests: formulaRepair.vision_requests ?? 0,
        vision_empty_outputs: formulaRepair.vision_empty_outputs ?? 0,
      },
    },
    formulaRepair,
    visionEquations,
    warnings,
    // Stage timings for result.timings / render-meta.timings (milliseconds).
    timings: {
      translateMs: timing.translateMs,
      inlineRepairMs: timing.inlineRepairMs ?? 0,
      equationRepairMs: timing.equationRepairMs ?? 0,
      translatePaperMs: Date.now() - startedAt,
    },
  };
}
