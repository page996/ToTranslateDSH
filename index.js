/**
 * Paper PDF Translator — Host half.
 *
 * Registers:
 *  - one agent tool `paper_translate`;
 *  - one same-origin HTTP API under `/paper-translator/` used by the Web UI;
 *  - an index-script tap that hands the page a per-process request token;
 *  - a background job queue that extracts the PDF (PyMuPDF), verifies domain
 *    terminology with web search, translates with the Host LLM, and renders a
 *    LaTeX-typeset HTML/PDF/Markdown document with figures, tables and formulas.
 *
 * The Client half only calls this HTTP API; no build-time Remote generation is
 * required, so the bundle works as an ordinary installed plugin.
 */
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  clamp,
  ensureInside,
  formatBytes,
  listFilesRecursive,
  nowIso,
  randomId,
  readJson,
  safeName,
  writeJson,
} from './lib/util.js';
import { buildGlossary, callLlm, resolveRoute, translatePaper } from './lib/llm.js';
import { buildSentenceAlignment, summarizeAlignment } from './lib/alignment.js';
import { ALIGNMENT_V2_GENERATOR, buildAlignmentV2, buildCompareModel, summarizeAlignmentV2 } from './lib/compare.js';
import { buildReaderV2 } from './lib/document.js';
import { assertSkillSelection, buildCodeSystemPrompt, buildSkillContext, loadSkillContext, MAX_SELECTED_SKILLS } from './lib/skills.js';
import { createSkillStore } from './lib/skill-store.js';
import { probeVisionCapability, reconstructEquationFromImage } from './lib/visual.js';
import { createLibrary } from './lib/library.js';
import { createViewerState } from './lib/viewer-state.js';
import { createWorkspace } from './lib/workspace.js';
import { createNoteStore, singleLineTitle } from './lib/notes-store.js';
import { createNoteSessions } from './lib/note-sessions.js';
import { createGraph } from './lib/graph.js';
// PT-19 §5: persistent per-note-root file memory (uploaded files that survive
// every turn and are inherited by child notes at creation).
import {
  createFileMemory,
  FILE_MEMORY_META_FILE,
  isTextualFile,
  MAX_FILE_MEMORY_ENTRIES,
  MAX_FILE_MEMORY_PREVIEW_CHARS,
} from './lib/file-memory.js';
// PT-15: note-scoped article access (original source + translation) and the
// per-turn node naming/edge-label summaries.
import {
  ARTICLE_TOOL_NAMES,
  articleOutline,
  buildArticleContext,
  buildArticleIndex,
  segmentForSeed,
} from './lib/article.js';
import { articleToolDefinitions } from './lib/note-article-tools.js';
import {
  buildEdgeLabelRequest,
  buildTitleRequest,
  fallbackEdgeLabel,
  fallbackNodeTitle,
  parseEdgeLabel,
  parseTitle,
  shouldAutoRename,
} from './lib/note-naming.js';
import { createAudit } from './lib/audit.js';
import { createGateway } from './lib/gateway.js';
import { createEvidence } from './lib/evidence.js';
import { createEnvironment } from './lib/env.js';
// PT-16: operator-configurable translation/note model routes, context budgets
// and the provider API-key management surface exposed by the Model settings tab.
import {
  ModelSettingsError,
  collectCatalogProviders,
  collectConfiguredProfiles,
  collectModelReport,
  createModelSettings,
  resolveApiKeyRef,
} from './lib/model-settings.js';
import {
  KATEX_BASE,
  collectJobOutputs,
  freezeFigureTableAssets,
  normalizeExtraction,
  pathExists,
  prepareJobDir,
  resolveChrome,
  resolvePython,
  runChromePdf,
  runCommand,
  runExtraction,
  runQualityGate,
  runRenderer,
  summarizeExtraction,
  writeFallbackHtml,
} from './lib/pipeline.js';

const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROUTE_PREFIX = '/paper-translator/';
const TOKEN_HEADER = 'x-paper-translator-token';
// Standalone (system-browser) workbench session cookie, minted only when a
// one-time launch nonce is redeemed; suffixed with the listener port because
// cookies ignore ports. Its value is a server-side session id, never a token.
const AUTH_COOKIE_PREFIX = 'pt_wb_';
const WORKBENCH_LAUNCH_PATH = '/paper-translator/api/workbench/launch';
const WORKBENCH_HTML_PATH = '/paper-translator/assets/workbench.html';
const LAUNCH_NONCE_TTL_MS = 60 * 1000;
const LAUNCH_NONCE_LIMIT = 16;
const WORKBENCH_SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const WORKBENCH_SESSION_LIMIT = 32;
// `?token=` is accepted only on file-stream links that cannot carry a header
// (iframe/src/download URLs); every other API route needs a header or Peer.
const QUERY_TOKEN_PATHS = [
  /^\/paper-translator\/api\/file$/,
  /^\/paper-translator\/api\/library\/documents\/[^/]+\/file$/,
];
const HISTORY_LIMIT = 40;
// PT-13 §3 (G4): the explicit creation-time selection/seed block injected into
// a note's prompt is capped at 4000 UTF-8 bytes in total — header, separators
// and truncation marker included. Overflow is clipped by characters and the
// trimmed byte count is reported honestly.
const MAX_EDGE_CONTEXT_BYTES = 4000;
// PT-13 §3 (G7): the post-turn graph sync is a controlled await (2 attempts,
// 50ms backoff) instead of a fire-and-forget setTimeout; the outcome rides the
// `done` frame as `graphSync`.
const GRAPH_SYNC_ATTEMPTS = 2;
const GRAPH_SYNC_BACKOFF_MS = 50;
// PT-13 §3: bounded workScene artifact list for the graph node.
const MAX_WORKSCENE_ARTIFACTS = 40;
const MAX_WORKSCENE_ARTIFACT_NAME_CHARS = 4000;
const EDGE_CONTEXT_TRUNCATION_MARKER = (removedBytes) => `\n…[truncated ${removedBytes} bytes]`;
// PT-15 §4.1: the per-turn article block stays small; the full original text is
// only ever reached through the scope-local article tools.
const ARTICLE_CONTEXT_BUDGET_BYTES = 2200;
// PT-15 §4.6: note attachments live under the note root's session cwd so the
// note agent's own file tools can read them; the prompt only carries a bounded
// pointer list.
const MAX_ATTACHMENTS = 20;
const MAX_ATTACHMENT_NAME_CHARS = 120;
const ATTACHMENTS_CONTEXT_BUDGET_BYTES = 1200;
// PT-19 §5: file-memory files persist per note root; the `[file-memory]` prompt
// block carries a one-line hint per entry (the full text stays behind the
// scope-local `file_memory_read` tool). Its byte budget is the existing
// `notes.context.attachments` setting (0 = unlimited), so operators keep one
// knob for the per-turn file context.
const FILE_MEMORY_CONTEXT_PREVIEW_CHARS = 200;
const FILE_MEMORY_TOOL_PREVIEW_CHARS = 200;
const FILE_MEMORY_READ_MAX_BYTES = 64 * 1024;
// PT-15 §4.7: post-turn auto naming is a bounded, best-effort enrichment; a
// slow or failing model must never delay or fail the user's turn.
const NAMING_TITLE_TIMEOUT_MS = 15000;
const NAMING_EDGE_TIMEOUT_MS = 10000;

export const name = 'paper-translator';
export const inject = ['tools', 'web', 'llm', 'subprocess', 'webServer'];

const DEFAULTS = {
  targetLang: 'zh-CN',
  // Default for new translation jobs; the console/workbench read this from
  // `health.defaults` so both windows start from the same options.
  translateReferences: false,
  // T5 contract §3: 0 = the model decides how many key terms the paper needs.
  // An explicit 4-64 value remains accepted as a soft cap for compatibility.
  maxTerms: 0,
  // PT-04: display equations are rebuilt from their page crops with the vision
  // model ("vision", up to 4 crops/request, low reasoning, single pass) and fall
  // back to the validated deterministic extractor LaTeX.  "all" is accepted as
  // a backward-compatible alias of the same semantics; "auto" keeps the
  // time/token-saving deterministic-only policy; "text" is the explicit
  // experimental switch back to the legacy round-by-round text reconstruction.
  equationRepair: 'vision',
  // Quality gate (contract §4): "full" inspects every rendered page with the
  // vision model (4 pages/request), "sample" inspects first/middle/last pages +
  // deterministic failures, "off" keeps only the deterministic checks.
  qaMode: 'full',
  // Adapter reasoning budget for plugin LLM calls: '' lets the adapter default
  // apply; off/low/high/max are explicit. "low" was ~48% faster with identical
  // formula quality in the 2026-10-21 experiment, but the shipped default stays
  // empty until the user accepts a policy change.
  reasoningEffort: '',
  // Reasoning budget for the inline-math repair stage.  The adapter default is
  // too expensive here: a large reasoning budget can consume the whole output
  // allowance and return no text, producing empty-output retry storms (20 in
  // one Adam job).  Inline fragments are short, so "low" is the shipped default;
  // the display-equation stage keeps the job-level reasoningEffort.
  inlineReasoningEffort: 'low',
  maxUploadBytes: 120 * 1024 * 1024,
  provider: '',
  model: '',
  // Environment overrides are all optional and empty by default: the Host
  // discovers the interpreter, the browser and the workspace for the machine it
  // runs on (see lib/env.js and docs/ENVIRONMENT.md). A non-empty value here is
  // an explicit user choice and wins over discovery.
  pythonPath: '',
  chromePath: '',
  // Directory of the plugin's private Python environment. Empty = the default
  // `<workspace>/.dsh-paper-translator/python-env`. The Environment panel can
  // create it and install only the missing packages.
  pythonEnvDir: '',
  // Optional pip index URL override (for example a mainland China mirror).
  pipMirror: '',
  workspaceDir: '',
  jobsDir: '.dsh-paper-translator',
  keepJobs: 40,
  // Cooperative tool deadline for one paper_translate call.  A 40+ page paper
  // with an equation appendix can exceed the old 30-minute budget (observed
  // jobs already took 505-547 s, and a queued job spends its caller's budget
  // while waiting).  Config override accepted between 1 minute and 6 hours.
  toolTimeoutMs: 60 * 60 * 1000,
};

const TARGET_LANGS = ['zh-CN', 'zh-TW', 'en', 'ja', 'ko', 'de', 'fr', 'es', 'ru', 'pt'];

/**
 * Reasoning budget for plugin LLM calls. Empty means "use the adapter default";
 * explicit values must be one of the model's declared efforts.
 */
function normalizeReasoningEffort(value) {
  const effort = String(value ?? '').trim().toLowerCase();
  return ['off', 'low', 'high', 'max'].includes(effort) ? effort : '';
}

/**
 * Display-equation repair policy:
 *  - "vision" (default): rebuild every display equation from its page crop with
 *    the vision model (batched, low reasoning, single pass) + deterministic
 *    fallback;
 *  - "all": accepted as a backward-compatible alias of the same vision path;
 *  - "auto": legacy time/token saver — skip equations whose deterministic
 *    extraction is already validated and confident;
 *  - "text": explicit experimental fallback to the legacy text reconstruction.
 * Unknown values fall back to the default; an explicitly requested per-job value
 * is validated by `createJob` instead.
 */
function normalizeEquationRepair(value, fallback = 'vision') {
  const mode = String(value ?? '').trim().toLowerCase();
  if (mode === 'vision' || mode === 'all' || mode === 'auto' || mode === 'text') return mode;
  return fallback;
}

/** Quality-gate inspection mode (contract §4): full | sample | off. */
function normalizeQaMode(value, fallback = 'full') {
  const mode = String(value ?? '').trim().toLowerCase();
  if (mode === 'full' || mode === 'sample' || mode === 'off') return mode;
  return fallback;
}

/**
 * Glossary term budget (contract §3 / T5): 0 means "the model decides".
 * Explicit values keep the legacy 4-64 soft-cap semantics; malformed values
 * fall back to the configured default.
 */
function normalizeMaxTerms(value, fallback = 0) {
  const raw = String(value ?? '').trim();
  if (!raw) return fallback;
  const number = Number(raw);
  if (!Number.isFinite(number)) return fallback;
  if (number === 0) return 0;
  return clamp(Math.round(number), 4, 64);
}

/** Clip one string to a UTF-8 byte budget without splitting a code point. */
function clipUtf8Bytes(text, maxBytes) {
  if (maxBytes <= 0) return '';
  let out = '';
  let bytes = 0;
  for (const character of String(text ?? '')) {
    const size = Buffer.byteLength(character, 'utf8');
    if (bytes + size > maxBytes) break;
    out += character;
    bytes += size;
  }
  return out;
}

function edgeContextString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * PT-13 §3 (G4): build the explicit `[edge-context]` block for a note's first
 * (and every later) turn from its creation-time `seed` / `edge.payload`.
 *
 * Honest injection replaces the old claim that an edge delta equalled what the
 * child model actually saw. The block is:
 *
 *   [edge-context]
 *   来源: seed | edge.selection
 *   引用: <quote>
 *   句对: <pairId>/<sentenceIds>        (optional)
 *   页: <page>                          (optional)
 *   文本: <text>                        (optional)
 *
 * Total UTF-8 bytes stay ≤ MAX_EDGE_CONTEXT_BYTES: overflow is clipped by
 * characters (code-point safe) and ends with `…[truncated N bytes]`, where N is
 * the number of content bytes removed. Returns null when the note has no
 * quote/text to inject (a plain node must not get an empty block).
 *
 * @returns {{text:string, bytes:number, chars:number, truncated:boolean, source:'seed'|'edge'}|null}
 */
function buildEdgeContext(note, budgetBytes = MAX_EDGE_CONTEXT_BYTES) {
  const rawBudget = Number(budgetBytes);
  // PT-17: 0 means "no limit"; positive values cap the block; invalid values
  // keep the documented default.
  const budget = rawBudget === 0
    ? Infinity
    : (Number.isFinite(rawBudget) && rawBudget > 0 ? Math.min(Math.trunc(rawBudget), 1000000) : MAX_EDGE_CONTEXT_BYTES);
  const seed = note?.seed && typeof note.seed === 'object' ? note.seed : null;
  const payload = note?.edge?.payload && typeof note.edge.payload === 'object' ? note.edge.payload : null;
  // Contract §3: the creation-time seed wins; otherwise the edge payload is the
  // honest source of the selection the child note was created from.
  const source = seed ?? payload;
  if (!source) return null;
  const quote = edgeContextString(source.quote);
  const text = edgeContextString(source.text);
  if (!quote && !text) return null;
  const sourceLabel = seed ? 'seed' : 'edge.selection';
  const lines = ['[edge-context]', `来源: ${sourceLabel}`];
  if (quote) lines.push(`引用: ${quote.replace(/\r\n?/g, '\n')}`);
  const pairId = edgeContextString(source.pairId);
  const sentenceIds = Array.isArray(source.sentenceIds)
    ? source.sentenceIds.map((id) => edgeContextString(id)).filter(Boolean).slice(0, 40)
    : (edgeContextString(source.sentenceId) ? [edgeContextString(source.sentenceId)] : []);
  const sentenceText = sentenceIds.map((id) => String(id).slice(0, 80)).join(',');
  if (pairId || sentenceText) {
    const pairText = String(pairId).slice(0, 80);
    lines.push(`句对: ${pairText && sentenceText ? `${pairText}/${sentenceText}` : (pairText || sentenceText)}`);
  }
  if (Number.isFinite(Number(source.page))) lines.push(`页: ${Number(source.page)}`);
  if (text) lines.push(`文本: ${text}`);
  const full = lines.join('\n');
  const fullBytes = Buffer.byteLength(full, 'utf8');
  if (fullBytes <= budget) {
    return { text: full, bytes: fullBytes, chars: full.length, truncated: false, source: seed ? 'seed' : 'edge' };
  }
  // Reserve room for the worst-case marker of this block (its digit count can
  // only be ≤ the digit count of the full byte size), then clip by characters.
  const reserve = Buffer.byteLength(EDGE_CONTEXT_TRUNCATION_MARKER(fullBytes), 'utf8');
  const kept = clipUtf8Bytes(full, budget - reserve);
  const removed = fullBytes - Buffer.byteLength(kept, 'utf8');
  const blockText = `${kept}${EDGE_CONTEXT_TRUNCATION_MARKER(removed)}`;
  return {
    text: blockText,
    bytes: Buffer.byteLength(blockText, 'utf8'),
    chars: blockText.length,
    truncated: true,
    source: seed ? 'seed' : 'edge',
  };
}

/**
 * Clean a public-facing string (P5 revise): web-search titles can echo raw
 * LaTeX / backslash commands; the UI and the rendered glossary appendix must
 * never show them.
 */
function cleanPublicText(value, maxChars = 220) {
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
  return text.slice(0, maxChars);
}

/**
 * Public glossary shape (contract §3): only the display fields leave the host.
 * `status`, `evidence`, `note` and the legacy `confidence` stay internal (they
 * are used by the translation prompt / rendered appendix / logs), so the UI can
 * never show a confidence badge again.
 */
function publicGlossary(glossary) {
  return (Array.isArray(glossary) ? glossary : []).map((item) => ({
    term: String(item?.term ?? ''),
    translation: String(item?.translation ?? ''),
    domain: String(item?.domain ?? ''),
    definition: String(item?.definition ?? ''),
    usage: String(item?.usage ?? ''),
    sources: (Array.isArray(item?.sources) ? item.sources : [])
      .filter((source) => source && source.url)
      .slice(0, 4)
      .map((source) => ({ title: cleanPublicText(source.title), url: String(source.url) })),
  }));
}

/**
 * Readiness derived from the completed, readable state only (contract §1):
 * a job is readable when it is `completed`, the FINAL alignment was written,
 * `translated.html` exists (not a render fallback), and the quality gate is not
 * `blocked`.  Running jobs are never "ready" — no more mid-job reader opens.
 */
function jobReadiness(job) {
  const gate = job?.qualityGate ?? null;
  const completed = job?.status === 'completed';
  const alignmentStage = String(job?.alignmentStage ?? '');
  // PT-04 reload compatibility: job.json snapshots written before this fix do
  // not carry the in-memory `alignmentStage`.  For a persisted COMPLETED job
  // with the final-alignment flag, that flag already means the final alignment
  // was written, so infer `final` instead of making every historical job
  // unreadable after a plugin reload/DSH restart.
  const finalAlignment = Boolean(job?.alignmentReady)
    && (alignmentStage === 'final' || (completed && alignmentStage === ''));
  const htmlReady = job?.htmlReady === true;
  const blocked = gate?.status === 'blocked';
  const ready = completed && finalAlignment && htmlReady && !blocked;
  return {
    ready,
    completed,
    finalAlignment,
    htmlReady,
    blocked,
    qualityStatus: gate?.status ?? null,
  };
}

function publicJob(job) {
  // Contract §1: ready means "the reader can actually open a readable document".
  // The translate stage no longer publishes a public ready flag; both flags are
  // derived from completed + final alignment + translated.html + quality gate.
  const readiness = jobReadiness(job);
  const qualityGate = job.qualityGate
    ? {
      status: job.qualityGate.status,
      checked: Number(job.qualityGate.checked) || 0,
      issues: Number(job.qualityGate.issues) || 0,
    }
    : null;
  return {
    id: job.id,
    batchId: job.batchId ?? null,
    // Material-library document this job translates; null for path-based jobs
    // whose source PDF was never imported into the library.
    docId: job.docId ?? null,
    status: job.status,
    phase: job.phase,
    progress: job.progress,
    message: job.message ?? '',
    sourceName: job.sourceName,
    sourceBytes: job.sourceBytes,
    targetLang: job.targetLang,
    maxTerms: job.maxTerms,
    // Bilingual comparison + readable document availability.  Only a completed,
    // rendered, quality-gated job is readable; a running job exposes progress.
    alignmentReady: Boolean(job.alignmentReady),
    alignmentTotals: job.alignmentTotals ?? null,
    alignmentV2: job.alignmentV2Totals ?? null,
    compareReady: readiness.ready,
    translationReady: readiness.ready,
    // Lead decision (PT-04): `readerReady` is the same readable condition; the
    // workbench/client use it while `translationReady` stays for compatibility.
    readerReady: readiness.ready,
    htmlReady: Boolean(job.htmlReady),
    qualityGate,
    equationRepair: job.equationRepair ?? 'vision',
    qaMode: job.qaMode ?? 'full',
    reasoningEffort: job.reasoningEffort || null,
    inlineReasoningEffort: job.inlineReasoningEffort || null,
    translateReferences: job.translateReferences,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    startedAt: job.startedAt ?? null,
    finishedAt: job.finishedAt ?? null,
    logs: job.logs.slice(-80),
    error: job.error ?? null,
    usage: job.usageMeter?.snapshot ? job.usageMeter.snapshot() : (job.usage ?? null),
    extraction: job.extraction ?? null,
    glossary: publicGlossary(job.glossary),
    result: job.result ?? null,
  };
}

/**
 * Per-job LLM usage/cost meter.
 *
 * The adapter reports `usage` stream chunks (input/output tokens); the meter
 * aggregates them per stage (glossaryGenerate/glossaryRefine/translate/
 * equationRepair/inlineRepair) so a job result answers "where did the tokens
 * go?" and "how many requests were wasted on empty-output retries?" without an
 * external harness parsing job logs.
 */
function createUsageMeter() {
  const stages = new Map();
  const totals = { requests: 0, emptyOutputRetries: 0 };
  const bump = (target, usage) => {
    if (!usage || typeof usage !== 'object') return;
    for (const [key, value] of Object.entries(usage)) {
      if (typeof value === 'number' && Number.isFinite(value)) {
        target[key] = (target[key] ?? 0) + value;
      }
    }
  };
  const stageStats = (name) => {
    const key = String(name || 'llm');
    if (!stages.has(key)) stages.set(key, { requests: 0 });
    return stages.get(key);
  };
  return {
    request(name) {
      stageStats(name).requests += 1;
      totals.requests += 1;
    },
    emptyOutput(name) {
      const stats = stageStats(name);
      stats.emptyOutputRetries = (stats.emptyOutputRetries ?? 0) + 1;
      totals.emptyOutputRetries += 1;
    },
    add(name, usage) {
      bump(stageStats(name), usage);
      bump(totals, usage);
    },
    snapshot() {
      const stagesOut = {};
      for (const [name, stats] of stages.entries()) stagesOut[name] = { ...stats };
      return { stages: stagesOut, totals: { ...totals } };
    },
  };
}

export function apply(ctx, rawConfig = {}) {
  const config = { ...DEFAULTS, ...(rawConfig && typeof rawConfig === 'object' ? rawConfig : {}) };
  // T5: 0 = model decides the glossary size; explicit 4-64 is a soft cap.
  const maxTerms = normalizeMaxTerms(config.maxTerms, DEFAULTS.maxTerms);
  const configuredEquationRepair = normalizeEquationRepair(config.equationRepair, 'vision');
  const configuredQaMode = normalizeQaMode(config.qaMode, 'full');
  const configuredReasoningEffort = normalizeReasoningEffort(config.reasoningEffort);
  const configuredInlineReasoning = normalizeReasoningEffort(config.inlineReasoningEffort ?? 'low') || 'low';
  const toolTimeoutMs = clamp(
    Number(config.toolTimeoutMs) || DEFAULTS.toolTimeoutMs,
    60 * 1000,
    6 * 60 * 60 * 1000,
  );
  const workspaceRoot = path.resolve(
    String(config.workspaceDir || '').trim() ||
    ctx.get('workingDirectory')?.defaultDirectory ||
    process.cwd(),
  );
  const stateRoot = ensureInside(workspaceRoot, path.join(workspaceRoot, config.jobsDir || DEFAULTS.jobsDir));
  if (!stateRoot) throw new Error('paper-translator: jobsDir must stay inside the workspace');
  const jobsRoot = path.join(stateRoot, 'jobs');
  const uploadsRoot = path.join(stateRoot, 'uploads');
  const batchesRoot = path.join(stateRoot, 'batches');
  // Per plugin instance, never persisted: rotated by every apply (plugin
  // reload, HMR, DSH restart). Harness pages authenticate through the carrier
  // Peer and do not depend on it; it remains for header-capable callers on old
  // carriers and for file-stream links.
  const token = crypto.randomBytes(24).toString('base64url');
  // Separate per-instance secret for file-stream links (`?token=` on the two
  // file routes only). A leaked iframe/download URL therefore cannot be
  // replayed as the API header credential or used to mint a workbench launch.
  const fileToken = crypto.randomBytes(24).toString('base64url');
  // Standalone workbench credentials (memory only, die with this instance):
  // one-time launch nonces and the server-side sessions they are redeemed for.
  const launchNonces = new Map();
  const workbenchSessions = new Map();
  const pluginVersion = '1.14.3';
  const jobs = new Map();
  const batches = new Map();
  const queue = [];
  const waiters = new Map();
  const saveChains = new Map();
  let active = 0;

  fs.mkdirSync(jobsRoot, { recursive: true });
  fs.mkdirSync(uploadsRoot, { recursive: true });
  fs.mkdirSync(batchesRoot, { recursive: true });

  const log = (message) => {
    console.log(`[paper-translator] ${message}`);
  };

  // Environment discovery and dependency bootstrap. Nothing below is tied to
  // one machine: the interpreter and the browser are discovered per host and the
  // Environment panel installs only the missing Python packages.
  const environment = createEnvironment({
    ctx,
    config,
    pluginDir: PLUGIN_DIR,
    stateRoot,
    log,
  });
  // PT-16: one model-settings instance owns the Model settings tab state
  // (<stateRoot>/model-config.json). Its async load starts here so the first
  // note turn / health read sees the stored values; failures degrade to
  // defaults and never block plugin startup.
  const modelSettings = createModelSettings({ stateRoot, config, log, ctx });
  void modelSettings.load().catch((error) => {
    log(`model settings: initial load failed: ${error?.message ?? error}`);
  });

  // Per-document workspaces (B2): source/work/output/notes/graph/evidence under a
  // configurable docsRoot. The library records the workspace path; this module is
  // the only writer of the document folders.
  let libraryRef = null;
  const workspace = createWorkspace({
    stateRoot,
    workspaceRoot,
    log,
    maxBytes: config.maxUploadBytes,
    resolveDocument: async (documentId) => {
      const resolved = await libraryRef.getDocument(documentId);
      return resolved ? { document: resolved.document } : null;
    },
  });
  // PT-06 startup hardening: a missing/broken document workspace root must not
  // abort plugin load (DSH treats a plugin load rejection as a fatal startup
  // failure and the whole app refuses to start). Initialization is retried by
  // the lazy accessors; the HTTP layer still reports the structured 400.
  void workspace.initialize().catch((error) => {
    log(`workspace: initialization failed: ${error?.message ?? error}`);
  });
  // PT-11: one document-folder resolver shared by every document-scoped store
  // (notes, graph, audit, file gateway). A missing/broken document still
  // surfaces the workspace's structured 400/404 instead of a bare ENOENT.
  const resolveDocumentDir = async (documentId) => {
    const prepared = await workspace.ensureDocumentDirectory(documentId);
    return prepared.dir;
  };
  // PT-11 §1: append-only per-document mutation journal (`graph/audit.jsonl`).
  const audit = createAudit({ resolveDocDir: resolveDocumentDir, log });
  // PT-11 §4: in-memory, one-shot approvals for mutations of the plugin-managed
  // bookkeeping trees. The executors are wired here for completeness; the file
  // routes perform the actual workspace call after consume() (contract §4.2).
  const gateway = createGateway({
    audit,
    resolveDocDir: resolveDocumentDir,
    executors: {
      writeFile: (documentId, relative, bytes) => workspace.writeFile(documentId, relative, bytes, { approvedReserved: true }),
      deleteEntry: (documentId, relative, options = {}) => workspace.deleteEntry(documentId, relative, { ...options, approvedReserved: true }),
      makeDirectory: (documentId, relative) => workspace.makeDirectory(documentId, relative, { approvedReserved: true }),
    },
    log,
  });

  // Material library: an independent viewer backend (folders, documents,
  // library-owned copies) sharing this plugin's state directory.  It never
  // creates or mutates jobs; translation state is derived by a read-only join.
  const library = createLibrary({
    stateRoot,
    workspaceRoot,
    log,
    // Same cap as the job queue / upload route so import cannot register a
    // source file the pipeline would reject later.
    maxBytes: config.maxUploadBytes,
    resolveDocsRoot: () => workspace.docsRootNow(),
  });
  libraryRef = library;
  void library.initialize().catch((error) => {
    log(`library: initialization failed: ${error?.message ?? error}`);
  });

  // B4: document-scoped notes. Each note node owns a real DSH session whose cwd
  // is the root note folder under the document workspace; the session log is the
  // transcript truth, the note JSON only stores metadata/edges/seeds.
  const noteStore = createNoteStore({
    log,
    resolveDocDir: resolveDocumentDir,
  });
  // PT-19 §5: file memory lives in the root note folder (`file-memory.json` +
  // `file-memory/<id>-<name>`) and is shared by every note id listed on an entry,
  // so child notes inherit files without copying them.
  const fileMemory = createFileMemory({ log });
  const noteSessions = createNoteSessions({
    ctx,
    log,
    // PT-16: the Model settings tab may change the note turn timeout and the
    // note-assistant model without reloading the plugin.
    promptTimeoutMs: () => modelSettings.noteTurnTimeoutMs(),
  });
  // B5: host-authoritative note graph. Edges carry the exact delta exchanged with
  // the child; note sessions get scope-local graph tools (never global tools).
  // PT-11 §2.1: the graph owns no note files; the tombstone/reparent hooks write
  // the backing note JSON, and every user/agent mutation lands in the audit.
  const graph = createGraph({
    log,
    resolveDocDir: resolveDocumentDir,
    // PT-16: the graph-context byte budget comes from the Model settings tab
    // (0 disables the block); a getter keeps it live between plugin reloads.
    contextBudgetBytes: () => modelSettings.noteContextBudgets().graph,
    // PT-11 §2.5: tombstones must reach backfill, so deleted notes are listed too.
    // PT-20: a purged note must never reach the read-driven reconstruction again:
    // the store already hides purged records, and this second filter keeps a
    // backfill from resurrecting a tombstone even if a custom store leaks one.
    resolveNotes: async (documentId) => {
      const listed = await noteStore.list(documentId, { includeDeleted: true });
      return {
        ...listed,
        roots: (Array.isArray(listed.roots) ? listed.roots : [])
          .filter((root) => root && root.purged !== true)
          .map((root) => ({
            ...root,
            nodes: (Array.isArray(root.nodes) ? root.nodes : [])
              .filter((node) => node && node.purged !== true),
          })),
      };
    },
    // PT-08 §H2 (G11): GraphPatch `updateNode {title}` is applied atomically by
    // graph.js and then written back into the backing note JSON as a manual
    // title, so `GET .../notes` and the graph always agree.
    syncNodeTitle: async (documentId, noteId, title) => {
      try {
        const updated = await noteStore.updateTitle(documentId, noteId, title, { source: 'manual' });
        if (!updated) log(`graph: updateNode title for ${noteId} has no backing note (graph-only node)`);
        return Boolean(updated);
      } catch (error) {
        log(`graph: could not write the note title for ${noteId}: ${error?.message ?? error}`);
        throw error;
      }
    },
    // PT-11 §2.3: soft-delete/restore are tombstones on the note JSON too; the
    // hooks are best-effort and report their success count honestly.
    noteTombstone: async (documentId, noteId, payload = {}) => {
      if (payload?.deleted === false) return noteStore.markRestored(documentId, noteId);
      return noteStore.markDeleted(documentId, noteId, {
        at: payload?.at ?? null,
        by: payload?.by ?? null,
        reason: payload?.reason ?? null,
      });
    },
    noteReparent: async (documentId, noteId, parentId) => noteStore.updateParent(documentId, noteId, parentId),
    // PT-20: `purgeNode` permanently removes the backing note file (physical
    // delete; root notes are refused by the store) so backfill stays clean.
    notePurge: async (documentId, noteId) => noteStore.markPurged(documentId, noteId),
    audit,
  });
  // B6: document-level public evidence tree shared by every note of the document.
  const evidence = createEvidence({
    log,
    resolveDocDir: resolveDocumentDir,
  });

  /* ------------------------------------------------- article access (PT-15) */

  // The article index is derived from the document's newest *completed* job
  // reader model (translation + alignment). `buildReaderModel` already caches
  // the model on the job; this cache only keeps the derived lookup tables.
  // Completion and deletion invalidate it so a re-translated document is never
  // served from a stale index.
  const articleIndexCache = new Map();

  function invalidateDocumentArticle(docId) {
    const key = String(docId ?? '');
    if (key) articleIndexCache.delete(key);
  }

  /**
   * Resolve a library document to its reader/article model. Returns null when
   * the document is unknown or has no completed job yet (untranslated paper):
   * note turns still work, they just get no `[article-context]` block and the
   * article tools answer `article-not-ready`.
   */
  async function resolveDocumentArticle(docId) {
    const key = String(docId ?? '');
    if (!key) return null;
    try {
      const resolved = await library.getDocument(key);
      if (!resolved) return null;
      const related = library.relatedJobs(resolved.document, [...jobs.values()]);
      const ready = related.find((job) => job && job.status === 'completed'
        && (job.translationReady === true || job.alignmentReady === true))
        ?? related.find((job) => job && job.status === 'completed');
      if (!ready) return null;
      const cached = articleIndexCache.get(key);
      if (cached && cached.jobId === ready.id) return cached;
      const reader = await buildReaderModel(ready);
      const index = buildArticleIndex(reader, { docId: key, jobId: ready.id });
      const entry = { docId: key, jobId: ready.id, reader, index };
      articleIndexCache.set(key, entry);
      if (articleIndexCache.size > 24) {
        const oldest = articleIndexCache.keys().next().value;
        if (oldest !== undefined && oldest !== key) articleIndexCache.delete(oldest);
      }
      return entry;
    } catch (error) {
      log(`article: could not resolve the document article for ${key}: ${error?.message ?? error}`);
      return null;
    }
  }

  /** The creation-time seed that pins a note node to one article slice. */
  async function noteArticleSeed(docId, noteId) {
    const note = await noteStore.get(docId, noteId, { includeDeleted: true }).catch(() => null);
    if (!note) return null;
    if (note.seed && typeof note.seed === 'object') return note.seed;
    const edgePayload = note.edge && note.edge.payload && typeof note.edge.payload === 'object' ? note.edge.payload : null;
    if (edgePayload) return edgePayload;
    // A child created without its own seed still belongs to the root's slice.
    if (note.rootId && note.rootId !== note.id) {
      const root = await noteStore.get(docId, note.rootId, { includeDeleted: true }).catch(() => null);
      if (root && root.seed && typeof root.seed === 'object') return root.seed;
    }
    return null;
  }

  /** Bounded `[article-context]` block for one note turn (null when no article). */
  async function noteArticleContext(docId, noteId) {
    // PT-16/PT-17: the Model settings tab owns the per-turn article budget;
    // 0 means unlimited (the whole node slice is injected), a positive value caps it.
    const rawArticleBudget = Number(modelSettings.noteContextBudgets().article);
    const articleBudget = rawArticleBudget === 0
      ? Infinity
      : (rawArticleBudget > 0 ? rawArticleBudget : ARTICLE_CONTEXT_BUDGET_BYTES);
    const article = await resolveDocumentArticle(docId);
    if (!article) return null;
    const seed = await noteArticleSeed(docId, noteId);
    const segment = segmentForSeed(article.index, seed);
    const built = buildArticleContext(article.index, segment, { budget: articleBudget });
    if (!built || !built.text) return null;
    return built;
  }

  /** Public outline of the article (no block bodies). */
  async function noteArticleOutline(docId) {
    const article = await resolveDocumentArticle(docId);
    if (!article) return null;
    try {
      return articleOutline(article.index);
    } catch (error) {
      log(`article: outline failed for ${docId}: ${error?.message ?? error}`);
      return null;
    }
  }

  /* ---------------------------------------------- note attachments (PT-15) */

  function noteAttachmentsDir(rootDir) {
    return path.join(rootDir, 'attachments');
  }

  function sanitizeAttachmentName(raw) {
    let value = String(raw ?? '').trim();
    if (!value) return null;
    value = value
      .replace(/[\u0000-\u001f\u007f]/g, '')
      .replace(/[\\/]+/g, '-')
      .replace(/^[.\s]+/, '')
      .trim();
    if (!value) return null;
    value = Array.from(value).slice(0, MAX_ATTACHMENT_NAME_CHARS).join('');
    return value || null;
  }

  function attachmentMimeType(name) {
    const extension = path.extname(String(name ?? '')).toLowerCase();
    return {
      '.png': 'image/png',
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.gif': 'image/gif',
      '.webp': 'image/webp',
      '.svg': 'image/svg+xml',
      '.pdf': 'application/pdf',
      '.txt': 'text/plain',
      '.md': 'text/markdown',
      '.json': 'application/json',
      '.csv': 'text/csv',
      '.html': 'text/html',
      '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      '.zip': 'application/zip',
    }[extension] || 'application/octet-stream';
  }

  /**
   * List one note root's attachment files. Files live under the root note's
   * session cwd (`<rootDir>/attachments/`) so the note agent's own file tools can
   * read them; the URL reuses the document workspace read-only file route.
   */
  async function listNoteAttachments(docId, rootId, rootDir) {
    const dir = noteAttachmentsDir(rootDir);
    const entries = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
    const docDir = await resolveDocumentDir(docId).catch(() => null);
    const list = [];
    for (const entry of entries) {
      if (!entry.isFile() || entry.name.startsWith('.')) continue;
      const absolutePath = path.join(dir, entry.name);
      let stat = null;
      try { stat = await fsp.stat(absolutePath); } catch { continue; }
      const relative = docDir ? path.relative(docDir, absolutePath).split(path.sep).join('/') : '';
      list.push({
        name: entry.name,
        bytes: stat.size,
        type: attachmentMimeType(entry.name),
        path: relative,
        absolutePath,
        url: relative
          ? `${ROUTE_PREFIX}api/library/documents/${encodeURIComponent(docId)}/files/content?path=${encodeURIComponent(relative)}`
          : '',
      });
    }
    list.sort((a, b) => a.name.localeCompare(b.name));
    return list.slice(0, MAX_ATTACHMENTS);
  }

  function clipTextToUtf8Bytes(text, maxBytes, marker = '\n…[truncated]') {
    let value = String(text ?? '');
    if (Buffer.byteLength(value, 'utf8') <= maxBytes) return { text: value, truncated: false, bytes: Buffer.byteLength(value, 'utf8') };
    const markerBytes = Buffer.byteLength(marker, 'utf8');
    const budget = Math.max(0, maxBytes - markerBytes);
    let out = '';
    let used = 0;
    for (const char of value) {
      const charBytes = Buffer.byteLength(char, 'utf8');
      if (used + charBytes > budget) break;
      out += char;
      used += charBytes;
    }
    return { text: out + marker, truncated: true, bytes: Buffer.byteLength(out + marker, 'utf8') };
  }

  /** `[attachments-context]` block for one note turn (null when none). */
  async function noteAttachmentsContext(docId, rootId, rootDir) {
    // PT-16/PT-17: 0 means unlimited (all attachments listed), positive caps it.
    const rawAttachmentsBudget = Number(modelSettings.noteContextBudgets().attachments);
    const attachmentsBudget = rawAttachmentsBudget === 0
      ? Infinity
      : (rawAttachmentsBudget > 0 ? rawAttachmentsBudget : ATTACHMENTS_CONTEXT_BUDGET_BYTES);
    const list = await listNoteAttachments(docId, rootId, rootDir);
    if (!list.length) return null;
    const lines = [
      '[attachments-context]',
      `本节点附件 ${list.length} 个（位于会话工作目录内；可用 read/glob/grep/pwsh 工具读取，不要修改原文件）：`,
      ...list.map((item) => `- ${item.name} (${formatBytes(item.bytes)}) → ${item.absolutePath}`),
      '产物请写到本节点目录的 output/ 子目录，并用 present 工具交付（可一次交付多个文件）。',
    ];
    const clipped = clipTextToUtf8Bytes(lines.join('\n'), attachmentsBudget);
    return { text: clipped.text, bytes: clipped.bytes, truncated: clipped.truncated, count: list.length };
  }

  /* ----------------------------------------------- note file memory (PT-19) --- */

  /**
   * `[file-memory]` block for one note turn (null when the note sees no file
   * memory). The per-turn budget is the existing `notes.context.attachments`
   * setting (PT-17: 0 = unlimited) so file memory shares the operator knob with
   * per-turn attachments. Only a single-line hint per entry is injected; full
   * text is reached through the scope-local `file_memory_read` tool.
   *
   * @returns {Promise<{text:string, bytes:number, count:number, truncated:boolean}|null>}
   */
  async function noteFileMemoryContext(noteId, located) {
    const rawBudget = Number(modelSettings.noteContextBudgets().attachments);
    const budget = rawBudget === 0
      ? Infinity
      : (rawBudget > 0 ? rawBudget : ATTACHMENTS_CONTEXT_BUDGET_BYTES);
    const memory = await fileMemory.list({ rootDir: located.rootDir, noteId });
    if (!memory.length) return null;
    const lines = [
      '[file-memory]',
      `本节点文件记忆 ${memory.length} 个（持久保存、跨轮次可用；文本全文用 file_memory_read 工具按 id 读取，二进制文件用文件工具按路径读取）：`,
      ...memory.map((entry) => {
        const preview = String(entry.preview ?? '').replace(/\s+/g, ' ').trim();
        const clipped = preview.length > FILE_MEMORY_CONTEXT_PREVIEW_CHARS
          ? `${preview.slice(0, FILE_MEMORY_CONTEXT_PREVIEW_CHARS)}…`
          : preview;
        const suffix = clipped ? ` | preview: ${clipped}` : '';
        return `- ${entry.id} | ${entry.name} (${formatBytes(entry.bytes)}, ${entry.mime}) → ${entry.absolutePath}${suffix}`;
      }),
    ];
    const block = clipTextToUtf8Bytes(lines.join('\n'), budget);
    return { text: block.text, bytes: block.bytes, count: memory.length, truncated: block.truncated === true };
  }

  /** Read at most `maxBytes` from the head of one file (never loads it whole). */
  async function readFilePrefix(file, maxBytes) {
    let handle = null;
    try {
      handle = await fsp.open(file, 'r');
      const buffer = Buffer.alloc(maxBytes + 1);
      const { bytesRead } = await handle.read(buffer, 0, maxBytes + 1, 0);
      const kept = buffer.subarray(0, Math.min(bytesRead, maxBytes));
      return { text: kept.toString('utf8'), bytes: bytesRead, truncated: bytesRead > maxBytes };
    } finally {
      if (handle) await handle.close().catch(() => {});
    }
  }

  /* ------------------------------------- post-turn naming (PT-15 §4.7) ---- */

  /**
   * One bounded model request used by naming. Returns null on any failure so the
   * caller falls back to the deterministic summary; never throws.
   */
  async function namingModelText(request, timeoutMs, sessionId = null) {
    try {
      // Naming is a tiny single-line extraction. Some providers reject an
      // explicit "off" reasoning effort, so the adapter default is kept; the
      // token budget is generous enough for a short reasoning preamble plus the
      // one-line answer (small budgets produced empty output on reasoning
      // models). `sessionId` lets gateways that route per conversation accept
      // the auxiliary call (e.g. an x-opencode-session header).
      const baseRoute = resolveRoute(ctx, config);
      // PT-16: auxiliary note naming follows the configured note model when set.
      const route = modelSettings.noteRoute() || modelSettings.translationRoute(baseRoute);
      const text = await callLlm(ctx, route, {
        system: request.system,
        user: request.user,
        maxTokens: 1024,
        temperature: 0.2,
        signal: AbortSignal.timeout(Math.max(1000, timeoutMs)),
        sessionId: sessionId || undefined,
      }, {
        attempts: 1,
        requestTimeoutMs: Math.max(1000, timeoutMs),
        stage: 'note-naming',
      });
      return typeof text === 'string' && text.trim() ? text : null;
    } catch (error) {
      log(`notes: naming model call failed: ${error?.message ?? error}`);
      return null;
    }
  }

  /**
   * PT-15 §4.7: after a successful note turn, rename the node with a one-line
   * task summary and, when its parent edge has no label yet, fill the relation
   * label. Manual titles are never overwritten. Bounded and best-effort: a
   * timeout/failure only loses the enrichment, never the turn.
   */
  async function enrichNodeNaming(docId, noteId, { task = '', answer = '' } = {}) {
    const note = await noteStore.get(docId, noteId).catch(() => null);
    if (!note || note.deleted === true) return null;
    const located = await noteStore.locate(docId, noteId).catch(() => null);
    const namingSessionId = located?.sessionId || null;
    const result = { noteId, title: null, titleSource: null, edge: null };
    const rename = shouldAutoRename(note);
    let parent = null;
    if (note.parentId) {
      parent = await noteStore.get(docId, note.parentId, { includeDeleted: true }).catch(() => null);
    }
    if (rename) {
      let title = null;
      let source = null;
      const text = await namingModelText(
        buildTitleRequest({ task, answer, parentTitle: parent?.title ?? null, previousTitle: note.title ?? null }),
        NAMING_TITLE_TIMEOUT_MS,
        namingSessionId,
      );
      if (text) {
        const parsed = parseTitle(text);
        if (parsed && parsed.title) {
          title = parsed.title;
          source = 'llm';
        }
      }
      if (!title) {
        title = fallbackNodeTitle(task || note.title || '');
        source = 'fallback';
      }
      if (title && title !== note.title) {
        try {
          const updated = await noteStore.updateTitle(docId, noteId, title, { source: 'summary' });
          if (updated) {
            result.title = title;
            result.titleSource = source;
            await graph.applyPatch(docId, {
              ops: [{ op: 'updateNode', noteId, title }],
            }, {
              actorKind: 'system',
              requestId: `naming-${crypto.randomBytes(6).toString('hex')}`,
              // The note JSON was already written with titleSource:"summary";
              // the graph's default title sync would flip it to "manual".
              syncNoteTitles: false,
            }).catch((error) => {
              log(`graph: naming title sync failed for ${noteId}: ${error?.message ?? error}`);
            });
          }
        } catch (error) {
          log(`notes: naming title update failed for ${noteId}: ${error?.message ?? error}`);
        }
      } else if (title) {
        result.title = title;
        result.titleSource = 'unchanged';
      }
    }
    // Edge label: only when the node really has a parent and an empty label.
    let edge = null;
    try {
      const exported = await graph.exportGraph(docId);
      const edges = Object.values(exported?.graph?.edges ?? {});
      edge = edges.find((item) => item && item.to === noteId && item.from === note.parentId
        && item.removed !== true)
        ?? edges.find((item) => item && item.to === noteId && item.removed !== true)
        ?? null;
    } catch (error) {
      log(`graph: naming edge lookup failed for ${noteId}: ${error?.message ?? error}`);
    }
    if (edge && !String(edge.label ?? '').trim() && note.parentId) {
      let label = null;
      let source = null;
      const text = await namingModelText(buildEdgeLabelRequest({
        parentTitle: parent?.title ?? null,
        parentObjective: parent?.seed?.text ?? parent?.seed?.quote ?? null,
        childTitle: result.title || note.title || null,
        childTask: task,
        childAnswer: answer,
      }), NAMING_EDGE_TIMEOUT_MS, namingSessionId);
      if (text) {
        const parsed = parseEdgeLabel(text);
        if (parsed && parsed.label) {
          label = parsed.label;
          source = 'llm';
        }
      }
      if (!label) {
        label = fallbackEdgeLabel(parent?.title ?? '', result.title || note.title || '');
        source = label ? 'fallback' : null;
      }
      if (label) {
        try {
          await graph.applyPatch(docId, {
            ops: [{ op: 'updateEdge', edgeId: edge.id, label }],
          }, {
            actorKind: 'system',
            requestId: `edge-label-${crypto.randomBytes(6).toString('hex')}`,
          });
          result.edge = { edgeId: edge.id, label, source };
        } catch (error) {
          log(`graph: edge label update failed for ${edge.id}: ${error?.message ?? error}`);
        }
      }
    }
    if (!result.title && !result.edge) return null;
    return result;
  }

  // Cross-engine viewer preferences for the standalone workbench window
  // (window geometry + reader toggles). UI-preference cache only.
  const viewerState = createViewerState({ stateRoot, log });
  void viewerState.reload().catch(() => {});

  // B8: runtime skill store for the plugin-internal code-writing skills. The
  // bundle `skills/` folder is only the first-run seed; every edit is persisted
  // in `<stateRoot>/skills/skills.json` and never written back to the bundle.
  const skillStore = createSkillStore({
    dir: path.join(stateRoot, 'skills'),
    seedDir: path.join(PLUGIN_DIR, 'skills'),
    log,
  });
  void skillStore.initialize().catch((error) => log(`skills: initialization failed: ${error?.message ?? error}`));

  /* ------------------------------------------------------------- job manager */

  function persist(job) {
    // A deleted job must never recreate its directory from a checkpoint that was
    // queued before the DELETE request won the race (see deleteJobRecord).
    if (job._deleted) return Promise.resolve();
    const snapshot = publicJob(job);
    snapshot.sourcePath = job.sourcePath;
    // `alignmentStage` is internal readiness state (not a publicJob field); it
    // must survive the job.json checkpoint so loadHistory() can restore the
    // final-alignment semantics after a plugin reload.
    snapshot.alignmentStage = job.alignmentStage ?? null;
    // Serialize checkpoints per job: concurrent writeFile calls against the
    // same job.json can interleave and produce invalid JSON.
    const previous = saveChains.get(job.id) ?? Promise.resolve();
    const next = previous
      .catch(() => {})
      .then(() => {
        if (job._deleted) return undefined;
        return writeJson(path.join(job.jobDir, 'job.json'), snapshot);
      })
      .catch((error) => {
        log(`could not persist job ${job.id}: ${error.message}`);
      });
    saveChains.set(job.id, next);
    return next;
  }

  function touch(job, patch) {
    const next = { ...patch };
    // Contract §1: progress is monotonic — a retry or a late progress report
    // must never move the bar backwards, and 100 is only set by the final
    // "done" touch after the QA stage.
    if (typeof next.progress === 'number') {
      next.progress = Math.max(Number(job.progress) || 0, Math.min(100, next.progress));
      // 100 is owned by the final "done" touch (after QA); any other late report
      // is clamped to 99 so a readable document never appears at a running phase.
      if (next.progress >= 100 && next.phase !== 'done') next.progress = 99;
    }
    Object.assign(job, next, { updatedAt: nowIso() });
    void persist(job);
  }

  function addLog(job, text) {
    const line = String(text ?? '').trim();
    if (!line) return;
    job.logs.push({ time: nowIso(), text: line.slice(0, 1200) });
    if (job.logs.length > 260) job.logs.splice(0, job.logs.length - 260);
    touch(job, {});
  }

  /* ---------------------------------------------------------------- batches */
  // A batch groups the serially queued jobs of one acceptance/iteration run and
  // exposes aggregated progress, contract verdicts and token usage.  The host
  // queue is already serial (one paper at a time); the batch layer exists so a
  // caller does not have to poll every job and re-implement the harness.

  function saveBatch(batch) {
    batch.updatedAt = nowIso();
    return writeJson(path.join(batchesRoot, `${batch.id}.json`), batch).catch((error) => {
      log(`could not persist batch ${batch.id}: ${error.message}`);
    });
  }

  async function loadBatches() {
    let entries = [];
    try {
      entries = await fsp.readdir(batchesRoot, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const batch = await readJson(path.join(batchesRoot, entry.name));
      if (batch && typeof batch.id === 'string' && Array.isArray(batch.entries)) batches.set(batch.id, batch);
    }
  }

  function jobOutcome(job) {
    if (!job) return { status: 'missing', terminal: true };
    const verification = job.result?.verification;
    return {
      id: job.id,
      sourceName: job.sourceName,
      status: job.status,
      phase: job.phase,
      progress: job.progress,
      message: job.message ?? '',
      elapsedMs: job.result?.elapsedMs
        ?? (job.startedAt ? Math.max(0, Date.now() - Date.parse(job.startedAt)) : null),
      startedAt: job.startedAt ?? null,
      finishedAt: job.finishedAt ?? null,
      error: job.error ?? null,
      usage: job.usageMeter?.snapshot ? job.usageMeter.snapshot() : (job.usage ?? null),
      verification: verification
        ? { extraction: verification.extraction ?? null, job: verification.job ?? null }
        : null,
      terminal: ['completed', 'failed', 'cancelled'].includes(job.status),
    };
  }

  function batchSummary(batch) {
    const counts = {
      total: batch.entries.length,
      queued: 0,
      running: 0,
      completed: 0,
      failed: 0,
      cancelled: 0,
      passedChecks: 0,
      failedChecks: 0,
    };
    const usage = {
      totals: { requests: 0, emptyOutputRetries: 0, inputTokens: 0, outputTokens: 0 },
      stages: {},
    };
    const jobsOut = [];
    let settled = 0;
    for (const entry of batch.entries) {
      const job = jobs.get(entry.jobId);
      const outcome = jobOutcome(job);
      jobsOut.push({ ...outcome, sourcePath: entry.sourcePath });
      if (!job) {
        counts.failed += 1;
        settled += 1;
        continue;
      }
      if (job.status === 'completed') {
        counts.completed += 1;
        settled += 1;
        const verification = job.result?.verification;
        if (verification?.extraction === 'pass' && verification?.job === 'pass') counts.passedChecks += 1;
        else counts.failedChecks += 1;
      } else if (job.status === 'failed') {
        counts.failed += 1;
        settled += 1;
      } else if (job.status === 'cancelled') {
        counts.cancelled += 1;
        settled += 1;
      } else if (job.status === 'running') {
        counts.running += 1;
      } else {
        counts.queued += 1;
      }
      const snapshot = job.usageMeter?.snapshot ? job.usageMeter.snapshot() : (job.usage ?? null);
      if (snapshot?.totals) {
        for (const key of ['requests', 'emptyOutputRetries', 'inputTokens', 'outputTokens']) {
          usage.totals[key] += Number(snapshot.totals[key]) || 0;
        }
        for (const [name, stats] of Object.entries(snapshot.stages ?? {})) {
          usage.stages[name] ??= { requests: 0, emptyOutputRetries: 0, inputTokens: 0, outputTokens: 0 };
          for (const key of ['requests', 'emptyOutputRetries', 'inputTokens', 'outputTokens']) {
            usage.stages[name][key] += Number(stats[key]) || 0;
          }
        }
      }
    }
    let status = 'queued';
    if (batch.cancelled) {
      status = 'cancelled';
    } else if (batch.entries.length > 0 && settled >= batch.entries.length) {
      status = counts.completed === batch.entries.length && counts.failedChecks === 0 ? 'completed' : 'failed';
    } else if (counts.running > 0 || counts.completed > 0) {
      status = 'running';
    }
    return { status, counts, usage, jobs: jobsOut };
  }

  function batchOptions(request) {
    const options = {};
    for (const key of [
      'targetLang', 'maxTerms', 'equationRepair', 'qaMode', 'reasoningEffort',
      'inlineReasoningEffort', 'translateReferences',
    ]) {
      if (request[key] !== undefined) options[key] = request[key];
    }
    return options;
  }

  async function createBatch(request = {}) {
    const paths = Array.isArray(request.paths)
      ? request.paths.map((item) => String(item ?? '').trim()).filter(Boolean)
      : [];
    if (paths.length === 0) throw new Error('a batch needs a non-empty paths array');
    if (paths.length > 64) throw new Error('a batch supports at most 64 papers');
    const batch = {
      id: randomId('batch'),
      label: sampleText(request.label, 120).trim(),
      createdAt: nowIso(),
      updatedAt: nowIso(),
      cancelled: false,
      options: batchOptions(request),
      entries: [],
    };
    batches.set(batch.id, batch);
    const errors = [];
    for (const sourcePath of paths) {
      try {
        const job = await createJob({ ...batch.options, path: sourcePath, batchId: batch.id });
        batch.entries.push({ sourcePath, jobId: job.id });
      } catch (error) {
        errors.push({ sourcePath, error: String(error?.message ?? error).slice(0, 300) });
      }
    }
    await saveBatch(batch);
    return { batch, errors };
  }

  async function cancelBatch(batch) {
    batch.cancelled = true;
    for (const entry of batch.entries) {
      const job = jobs.get(entry.jobId);
      if (!job || ['completed', 'failed', 'cancelled'].includes(job.status)) continue;
      if (job.status === 'queued') {
        const index = queue.indexOf(job);
        if (index !== -1) queue.splice(index, 1);
        settle(job, 'cancelled', { message: 'Cancelled', error: 'cancelled by user' });
        continue;
      }
      job.controller?.abort(new Error('cancelled by user'));
    }
    await saveBatch(batch);
    return batch;
  }

  async function resumeBatch(batch) {
    batch.cancelled = false;
    const created = [];
    const errors = [];
    for (const entry of batch.entries) {
      const job = jobs.get(entry.jobId);
      if (job && ['completed', 'running', 'queued'].includes(job.status)) continue;
      try {
        const next = await createJob({ ...batch.options, path: entry.sourcePath, batchId: batch.id });
        entry.jobId = next.id;
        created.push(next.id);
      } catch (error) {
        errors.push({ sourcePath: entry.sourcePath, error: String(error?.message ?? error).slice(0, 300) });
      }
    }
    await saveBatch(batch);
    return { batch, created, errors };
  }

  /* -------------------------------------------------- job contract checks */

  function lastOutputLine(text) {
    const lines = String(text ?? '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    // Prefer the checkers' verdict line (PASS/FAIL) over a trailing failure
    // detail line, so result.verification.checks[].summary is the verdict.
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      if (/^(PASS|FAIL)\b/.test(lines[index])) return lines[index].slice(0, 300);
    }
    return lines.length ? lines[lines.length - 1].slice(0, 300) : '';
  }

  function roundMs(value) {
    const number = Number(value);
    return Number.isFinite(number) ? Math.round(number * 10) / 10 : 0;
  }

  /**
   * Run the three permanent contract checkers against the finished job:
   *  - tools/verify_extraction.py --quiet (extracted LaTeX/evidence/structure)
   *  - tools/verify_job.mjs (rendered HTML/PDF/meta contract)
   *  - tools/verify_render.py --quiet (PDF layer: formula size, abstract, fonts)
   * The checks are advisory: their verdict goes into `result.verification` and
   * the job log/warnings, but a failure never changes the job status.
   */
  async function runContractVerification(job, { python, signal }) {
    const toolsDir = path.join(PLUGIN_DIR, 'tools');
    const started = Date.now();
    const checks = [];
    async function runCheck(name, argv, label) {
      const checkStarted = Date.now();
      const entry = { name, pass: false, exitCode: null, summary: '', durationMs: 0 };
      try {
        const outcome = await runCommand(ctx, {
          argv,
          cwd: job.jobDir,
          signal,
          timeoutMs: 120000,
          label,
          allowFailure: true,
          log: (line) => addLog(job, `[contract ${name}] ${line}`),
        });
        entry.exitCode = outcome.exitCode;
        entry.pass = outcome.exitCode === 0;
        entry.summary = lastOutputLine(outcome.stdout) || lastOutputLine(outcome.stderr);
      } catch (error) {
        entry.error = String(error?.message ?? error).slice(0, 2000);
        entry.summary = String(entry.error).split('\n').slice(-1)[0] || 'check crashed';
      }
      entry.durationMs = Date.now() - checkStarted;
      const detail = entry.summary.replace(/^(PASS|FAIL)\s*/, '');
      addLog(
        job,
        `contract check ${name}: ${entry.pass ? 'PASS' : 'FAIL'}${detail ? ` (${detail})` : ''} in ${entry.durationMs} ms`,
      );
      checks.push(entry);
      return entry;
    }
    await runCheck(
      'extraction',
      [python, path.join(toolsDir, 'verify_extraction.py'), job.jobDir, '--quiet'],
      'extraction contract check',
    );
    await runCheck(
      'job',
      [process.execPath, path.join(toolsDir, 'verify_job.mjs'), job.jobDir],
      'job contract check',
    );
    await runCheck(
      'render',
      [python, path.join(toolsDir, 'verify_render.py'), job.jobDir, '--quiet'],
      'render contract check',
    );
    const extraction = checks.find((entry) => entry.name === 'extraction');
    const jobCheck = checks.find((entry) => entry.name === 'job');
    const renderCheck = checks.find((entry) => entry.name === 'render');
    return {
      checkedAt: nowIso(),
      durationMs: Date.now() - started,
      extraction: extraction?.pass ? 'pass' : 'fail',
      job: jobCheck?.pass ? 'pass' : 'fail',
      render: renderCheck?.pass ? 'pass' : 'fail',
      checks,
      failures: checks
        .filter((entry) => !entry.pass)
        .map((entry) => `${entry.name}: ${entry.summary || entry.error || 'failed'}`),
    };
  }

  function settle(job, status, patch = {}) {
    Object.assign(job, patch, { status, updatedAt: nowIso() });
    if (status === 'completed' || status === 'failed' || status === 'cancelled') {
      job.finishedAt = job.finishedAt ?? nowIso();
    }
    // Contract §1: the terminal phases are `done` / `failed`; a settled job must
    // never keep advertising a running phase (the old job reported `extract`
    // while the reader treated it as complete).
    if (status === 'failed' || status === 'cancelled') job.phase = 'failed';
    if (status === 'completed' && job.phase !== 'done') job.phase = 'done';
    // Readiness is published on the live job too: the material library reads
    // `job.translationReady`, and a settled non-completed job is never readable.
    const readiness = status === 'completed' ? jobReadiness(job) : { ready: false };
    job.translationReady = Boolean(readiness.ready);
    job.compareReady = Boolean(readiness.ready);
    void persist(job);
    const pending = waiters.get(job.id);
    if (pending) {
      waiters.delete(job.id);
      for (const resolve of pending) resolve(job);
    }
  }

  function waitForJob(jobId, signal) {
    const job = jobs.get(jobId);
    if (!job) return Promise.reject(new Error(`unknown job ${jobId}`));
    if (['completed', 'failed', 'cancelled'].includes(job.status)) return Promise.resolve(job);
    return new Promise((resolve, reject) => {
      const list = waiters.get(jobId) ?? new Set();
      waiters.set(jobId, list);
      const wrapped = (settled) => {
        signal?.removeEventListener('abort', onAbort);
        resolve(settled);
      };
      const onAbort = () => {
        list.delete(wrapped);
        reject(signal?.reason ?? new Error('aborted'));
      };
      list.add(wrapped);
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  /**
   * Delete one settled job record and its job directory.
   *
   * Only completed/failed/cancelled jobs may be deleted; a queued/running job
   * must be cancelled first (409) so the pipeline cannot keep writing into a
   * directory that is being removed. The document workspace outputs are NOT
   * touched (only the per-job artifact directory goes away). Batch entries keep
   * their sourcePath so the batch can be resumed later, but lose the job id.
   */
  async function deleteJobRecord(job) {
    if (!job || typeof job.id !== 'string' || !job.id) {
      const error = new Error('invalid job');
      error.status = 400;
      throw error;
    }
    if (['queued', 'running'].includes(job.status)) {
      const error = new Error('cancel it before deleting');
      error.status = 409;
      throw error;
    }
    const id = job.id;
    // Tombstone first: from now on every persist()/touch() is a no-op, so a
    // checkpoint queued earlier cannot resurrect the directory we remove below.
    job._deleted = true;
    jobs.delete(id);
    const pending = saveChains.get(id);
    if (pending) await pending.catch(() => {});
    saveChains.delete(id);
    const stray = waiters.get(id);
    if (stray) {
      waiters.delete(id);
      for (const resolve of stray) {
        try {
          resolve({ ...job, error: job.error ?? 'job deleted', deleted: true });
        } catch {
          /* ignore a broken waiter */
        }
      }
    }
    const jobDir = ensureInside(jobsRoot, path.join(jobsRoot, id));
    if (!jobDir) {
      const error = new Error('job directory escapes jobsRoot');
      error.status = 400;
      throw error;
    }
    try {
      const stat = await fsp.lstat(jobDir);
      if (stat.isSymbolicLink()) {
        // Never follow a link inside the jobs root; remove the link itself.
        await fsp.unlink(jobDir);
      } else if (stat.isDirectory()) {
        await fsp.rm(jobDir, { recursive: true, force: true, maxRetries: 3 });
      } else {
        await fsp.unlink(jobDir);
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') log(`job ${id}: could not remove its directory: ${error?.message ?? error}`);
    }
    const batchIds = [];
    for (const batch of batches.values()) {
      let changed = false;
      for (const entry of batch.entries) {
        if (entry && entry.jobId === id) {
          entry.jobId = null; // keep sourcePath so a resume can re-create the job
          changed = true;
        }
      }
      if (changed) {
        batchIds.push(batch.id);
        await saveBatch(batch);
      }
    }
    log(`job ${id}: deleted${batchIds.length ? ` (batch refs cleared: ${batchIds.join(',')})` : ''}`);
    return { id, batchIds };
  }

  function resolveSourcePath(input) {
    const value = String(input ?? '').trim();
    if (!value) throw new Error('a PDF path is required');
    const absolute = path.isAbsolute(value) ? path.resolve(value) : path.resolve(workspaceRoot, value);
    const contained = ensureInside(workspaceRoot, absolute);
    if (!contained) throw new Error('the PDF must be inside the workspace');
    if (path.extname(contained).toLowerCase() !== '.pdf') throw new Error('the source file must be a .pdf');
    let stat;
    try {
      stat = fs.statSync(contained);
    } catch {
      throw new Error(`PDF not found: ${value}`);
    }
    if (!stat.isFile()) throw new Error('the PDF path is not a file');
    if (stat.size > config.maxUploadBytes) throw new Error(`the PDF is larger than the ${formatBytes(config.maxUploadBytes)} limit`);
    return { absolute: contained, stat };
  }

  /**
   * WORKBENCH-UX-03: find a queued/running job for the same library document or
   * the same resolved source file. Completed/failed/cancelled jobs are ignored so
   * a retry and a batch resume are always allowed.
   */
  function findActiveJobForSource({ docId = null, sourcePath = null } = {}) {
    const normalizePath = (value) => {
      const resolved = path.resolve(String(value));
      return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    };
    const wantedPath = sourcePath ? normalizePath(sourcePath) : null;
    for (const job of jobs.values()) {
      if (!job || !['queued', 'running'].includes(job.status)) continue;
      if (docId && job.docId === docId) return job;
      if (wantedPath && job.sourcePath && normalizePath(job.sourcePath) === wantedPath) return job;
    }
    return null;
  }

  async function createJob(request = {}) {
    // Environment gate: a translation cannot start before the local runtime is
    // ready. The report is cached, so this costs nothing after the first check.
    await environment.requirePython();
    // A job is created either from a material-library document (`docId`) or,
    // for backward compatibility, from a plain workspace-relative/absolute
    // path.  `docId` wins when both are present.
    const requestedDocId = typeof request.docId === 'string' ? request.docId.trim() : '';
    let source;
    let docId = null;
    if (requestedDocId) {
      const resolved = await library.resolveForJob({ docId: requestedDocId });
      if (!resolved) throw new Error(`unknown library document: ${requestedDocId}`);
      source = { absolute: resolved.absolutePath, stat: resolved.stat };
      docId = resolved.document.id;
    } else {
      source = resolveSourcePath(request.path);
      // Path-based creation stays compatible; if the path already belongs to a
      // library document, record the link so the viewer can associate the job.
      const matched = await library.findDocumentByPath(source.absolute).catch(() => null);
      docId = matched?.id ?? null;
    }
    const targetLang = TARGET_LANGS.includes(request.targetLang) ? request.targetLang : config.targetLang;
    const terms = normalizeMaxTerms(request.maxTerms, maxTerms);
    // Per-job policy override for A/B evaluation; the config default ("vision")
    // stays authoritative unless the caller explicitly opts in.
    let equationRepair = configuredEquationRepair;
    const requestedEquationRepair = request.equationRepair;
    if (requestedEquationRepair !== undefined && requestedEquationRepair !== null && String(requestedEquationRepair).trim() !== '') {
      const mode = String(requestedEquationRepair).trim().toLowerCase();
      if (!['vision', 'all', 'auto', 'text'].includes(mode)) {
        throw new Error('equationRepair must be "vision", "all", "auto" or "text"');
      }
      equationRepair = mode;
    }
    let qaMode = configuredQaMode;
    const requestedQaMode = request.qaMode;
    if (requestedQaMode !== undefined && requestedQaMode !== null && String(requestedQaMode).trim() !== '') {
      const mode = String(requestedQaMode).trim().toLowerCase();
      if (!['full', 'sample', 'off'].includes(mode)) throw new Error('qaMode must be "full", "sample" or "off"');
      qaMode = mode;
    }
    let reasoningEffort = configuredReasoningEffort;
    const requestedReasoning = request.reasoningEffort;
    if (requestedReasoning !== undefined && requestedReasoning !== null && String(requestedReasoning).trim() !== '') {
      const effort = String(requestedReasoning).trim().toLowerCase();
      if (!['off', 'low', 'high', 'max'].includes(effort)) {
        throw new Error('reasoningEffort must be one of "off", "low", "high", "max"');
      }
      reasoningEffort = effort;
    }
    let inlineReasoningEffort = configuredInlineReasoning;
    const requestedInlineReasoning = request.inlineReasoningEffort;
    if (requestedInlineReasoning !== undefined && requestedInlineReasoning !== null && String(requestedInlineReasoning).trim() !== '') {
      const effort = String(requestedInlineReasoning).trim().toLowerCase();
      if (!['off', 'low', 'high', 'max'].includes(effort)) {
        throw new Error('inlineReasoningEffort must be one of "off", "low", "high", "max"');
      }
      inlineReasoningEffort = effort;
    }
    const batchId = request.batchId ? sampleText(request.batchId, 80) : null;
    // WORKBENCH-UX-03: one live translation per document/source file. The
    // console and the workbench may press "translate" at the same moment; the
    // host is the single source of truth, so the duplicate is rejected with a
    // 409 naming the job that is already queued/running. Settled jobs never
    // block a new attempt (retry, cancel-then-restart and batch resume work).
    const active = findActiveJobForSource({ docId, sourcePath: source.absolute });
    if (active) {
      const error = new Error('a translation for this document is already running');
      error.status = 409;
      error.existingJobId = active.id;
      throw error;
    }
    const id = randomId('paper');
    const jobDir = ensureInside(jobsRoot, path.join(jobsRoot, id));
    if (!jobDir) throw new Error('job directory escaped its configured root');
    const job = {
      id,
      batchId,
      docId,
      jobDir,
      sourcePath: source.absolute,
      sourceName: path.basename(source.absolute),
      sourceBytes: source.stat.size,
      targetLang,
      maxTerms: terms,
      equationRepair,
      qaMode,
      reasoningEffort,
      inlineReasoningEffort,
      usageMeter: createUsageMeter(),
      // Per-request value wins; otherwise the plugin config default applies so
      // `health.defaults.translateReferences` is the real default, not a guess.
      translateReferences: request.translateReferences === undefined || request.translateReferences === null
        ? Boolean(config.translateReferences)
        : Boolean(request.translateReferences),
      status: 'queued',
      phase: 'queued',
      progress: 0,
      message: 'Queued',
      // Readiness flags are false until the final rendered+QA'd document exists
      // (contract §1).  They are persisted through publicJob().
      translationReady: false,
      compareReady: false,
      htmlReady: false,
      qualityGate: null,
      createdAt: nowIso(),
      updatedAt: nowIso(),
      logs: [],
      error: null,
      extraction: null,
      glossary: [],
      result: null,
      controller: new AbortController(),
    };
    // Reserve the slot synchronously (before the first await inside prepareJobDir)
    // so two concurrent createJob calls cannot both pass the guard above.
    jobs.set(id, job);
    try {
      await prepareJobDir(jobsRoot, id, source.absolute);
    } catch (error) {
      jobs.delete(id);
      saveChains.delete(id);
      throw error;
    }
    await persist(job);
    addLog(job, `queued ${job.sourceName} (${formatBytes(job.sourceBytes)}) -> ${targetLang}`);
    addLog(
      job,
      `glossary term budget: ${terms === 0 ? 'auto (the model decides the count)' : `${terms} (soft cap)`}`,
    );
    addLog(
      job,
      `equation repair policy: ${equationRepair}` +
      (equationRepair === configuredEquationRepair ? ' (config default)' : ' (per-job override)'),
    );
    addLog(
      job,
      `quality gate mode: ${qaMode}` +
      (qaMode === configuredQaMode ? ' (config default)' : ' (per-job override)'),
    );
    addLog(
      job,
      `reasoning effort: ${reasoningEffort || 'adapter default'}` +
      (reasoningEffort === configuredReasoningEffort ? ' (config default)' : ' (per-job override)'),
    );
    addLog(
      job,
      `inline reasoning effort: ${inlineReasoningEffort}` +
      (inlineReasoningEffort === configuredInlineReasoning ? ' (config default)' : ' (per-job override)'),
    );
    if (batchId) addLog(job, `batch: ${batchId}`);
    if (docId) addLog(job, `library document: ${docId}`);
    queue.push(job);
    pump();
    return job;
  }

  function pump() {
    while (active < 1 && queue.length > 0) {
      const job = queue.shift();
      if (job.status !== 'queued') continue;
      active += 1;
      runJob(job)
        .catch((error) => {
          log(`job ${job.id} crashed: ${error?.stack ?? error}`);
          if (!['completed', 'failed', 'cancelled'].includes(job.status)) {
            settle(job, 'failed', { error: String(error?.message ?? error).slice(0, 4000) });
          }
        })
        .finally(() => {
          active -= 1;
          pump();
        });
    }
  }

  /**
   * Persist the bilingual sentence alignment for the reader viewport.
   *
   * Runs twice: an internal PREVIEW right after the translate stage (the long
   * display-equation/QA stages have not run yet) and the FINAL write at
   * settlement.  Only the final write publishes the public alignment readiness
   * signal (contract §1): the preview files stay on disk for tooling but a
   * running job is never reported as readable/ready.
   */
  async function writeJobAlignment(job, extraction, translationBlocks, stage, translationsMeta = null) {
    try {
      const finalStage = stage === 'final';
      const alignment = buildSentenceAlignment(extraction, {
        blocks: translationBlocks,
        target_lang: job.targetLang,
        source_lang: extraction.source?.language ?? 'en',
      }, { targetLang: job.targetLang });
      await writeJson(path.join(job.jobDir, 'alignment.json'), alignment);
      // B3: alignment v2 drives the continuous dual-pane comparison view. It is
      // deterministic and rebuilt from the final translations at settlement.
      let alignmentV2 = null;
      try {
        const built = buildAlignmentV2(extraction, {
          blocks: translationBlocks,
          meta: translationsMeta ?? job.translationsPreview?.meta ?? null,
          target_lang: job.targetLang,
          source_lang: extraction.source?.language ?? 'en',
        }, { targetLang: job.targetLang });
        alignmentV2 = built.alignment;
        await writeJson(path.join(job.jobDir, 'alignment-v2.json'), alignmentV2);
        job.alignmentV2Totals = summarizeAlignmentV2(alignmentV2);
      } catch (error) {
        addLog(job, `alignment v2 preparation failed (${stage}): ${String(error?.message ?? error).slice(0, 300)}`);
      }
      if (finalStage) {
        job.alignmentReady = true;
        job.alignmentStage = 'final';
      }
      job.alignmentTotals = summarizeAlignment(alignment);
      job._reader = null;
      job._compare = null;
      if (finalStage) {
        addLog(job, `bilingual alignment final: ${alignment.totals.alignedBlocks}/${alignment.totals.blocks} blocks sentence-aligned, ${alignment.totals.sourceSentences} sentences`);
      } else {
        // Internal preview only: never exposed as a public ready flag.
        addLog(job, `bilingual alignment preview (${stage}): ${alignment.totals.alignedBlocks}/${alignment.totals.blocks} blocks; job stays not-ready until render + QA complete`);
      }
      return alignment;
    } catch (error) {
      addLog(job, `alignment preparation failed (${stage}): ${String(error?.message ?? error).slice(0, 300)}`);
      return null;
    }
  }

  async function runJob(job) {
    const signal = job.controller.signal;
    const started = Date.now();
    const timings = {};
    touch(job, { status: 'running', phase: 'extract', progress: 3, message: 'Starting PDF extraction', startedAt: nowIso() });
    addLog(job, 'starting pipeline: extract -> verify terminology -> translate -> vision equations -> LaTeX render -> quality gate');
    try {
      // Environment gate: no machine-specific paths are configured any more, so
      // the interpreter (and its packages) is resolved here from what the host
      // actually has. A missing dependency fails with an actionable message
      // instead of a opaque subprocess error.
      const python = await environment.requirePython();
      addLog(job, `python: ${python}`);
      touch(job, { phase: 'extract', progress: 6, message: 'Extracting text, formulas, figures and tables (PyMuPDF)' });
      const extraction = await runExtraction(ctx, { python, pluginDir: PLUGIN_DIR, jobDir: job.jobDir, signal, log: (line) => addLog(job, line) });
      normalizeExtraction(extraction);
      const assetManifest = await freezeFigureTableAssets(job.jobDir, extraction);
      addLog(job, `locked ${assetManifest.assets.length} original figure/table asset(s) with stable indices`);
      await writeJson(path.join(job.jobDir, 'extraction.json'), extraction);
      timings.extractMs = Date.now() - started;
      const summary = summarizeExtraction(extraction);
      touch(job, {
        phase: 'extract',
        progress: 25,
        message: `Extracted ${summary.blocks} blocks, ${summary.figures} figures, ${summary.tables} tables, ${summary.equations} equations`,
        extraction: summary,
      });
      if (signal.aborted) throw signal.reason ?? new Error('aborted');

      touch(job, { phase: 'glossary', progress: 29, message: 'Building and verifying domain terminology with web search' });
      const baseRoute = resolveRoute(ctx, {
        ...config,
        reasoningEffort: job.reasoningEffort || configuredReasoningEffort,
      });
      // PT-16: some provider gateways (e.g. opencode-go) route each request by a
      // session id; every translation-stage call inherits this stable job id so
      // glossary/translation/equation/QA requests are accepted. (The note
      // assistant already forwards its own DSH session id.)
      baseRoute.sessionId = `pt-job-${job.id}`;
      // PT-16: the Model settings tab overrides the base route and may set a
      // per-stage reasoning effort without touching the plugin YAML config.
      const route = modelSettings.translationRoute(baseRoute);
      const glossaryRoute = modelSettings.stageRoute(route, 'glossary');
      const translateRoute = modelSettings.stageRoute(route, 'translate');
      const equationRoute = modelSettings.stageRoute(route, 'equation');
      const qaRoute = modelSettings.stageRoute(route, 'qa');
      // Token/request accounting sink for every LLM stage of this job.
      route.usage = job.usageMeter;
      addLog(job, `translation model: ${route.provider}/${route.model}` + (route.reasoningEffort ? ` reasoning=${route.reasoningEffort}` : ''));
      const tunables = modelSettings.translationOptions();
      addLog(job, `translation batching: ${tunables.batchBlocks === 0 ? 'unlimited' : tunables.batchBlocks} blocks / ${tunables.batchChars === 0 ? 'unlimited' : tunables.batchChars} chars, concurrency ${tunables.concurrency}`);
      // Vision capability is probed once: the display-equation rebuild and the
      // visual quality gate both depend on image input.  Unavailable => explicit
      // degradation (deterministic fallback / deterministic-only QA), never a
      // failed job.
      let visionCapability = null;
      try {
        visionCapability = await probeVisionCapability(ctx, route);
      } catch (error) {
        visionCapability = { supportsImage: false, error: String(error?.message ?? error).slice(0, 400) };
      }
      job.visionCapability = visionCapability;
      addLog(
        job,
        `vision capability: image input ${visionCapability?.supportsImage ? 'available' : 'UNAVAILABLE'}` +
        (visionCapability?.supportsImage ? '' : ` (${visionCapability?.error ?? 'the model route does not declare image input'})`),
      );
      const glossaryStartedAt = Date.now();
      const glossary = await buildGlossary(ctx, glossaryRoute, extraction, {
        targetLang: job.targetLang,
        maxTerms: job.maxTerms,
        signal,
        log: (line) => addLog(job, line),
      });
      timings.glossaryMs = Date.now() - glossaryStartedAt;
      job.glossary = glossary;
      touch(job, { phase: 'glossary', progress: 40, message: `Glossary ready: ${glossary.length} terms`, glossary });
      if (signal.aborted) throw signal.reason ?? new Error('aborted');

      touch(job, { phase: 'translate', progress: 40, message: 'Translating the paper with the verified glossary' });
      const translation = await translatePaper(ctx, translateRoute, extraction, {
        targetLang: job.targetLang,
        sourceLang: extraction.source?.language ?? 'en',
        glossary,
        signal,
        translateReferences: job.translateReferences,
        equationRepair: job.equationRepair ?? configuredEquationRepair,
        inlineReasoningEffort: job.inlineReasoningEffort ?? configuredInlineReasoning,
        jobDir: job.jobDir,
        equationVisionCapability: visionCapability,
        equationRoute,
        batchChars: tunables.batchChars,
        batchBlocks: tunables.batchBlocks,
        concurrency: tunables.concurrency,
        log: (line) => addLog(job, line),
        progress: (done, total) => {
          // Contract §1: translate owns 40-70%.
          const pct = total > 0 ? 40 + Math.round((done / total) * 30) : 55;
          touch(job, { phase: 'translate', progress: pct, message: `Translated ${done}/${total} text blocks` });
        },
        // Internal preview only: the host snapshots the text translations and a
        // sentence alignment so tooling can inspect them, but no public ready
        // flag is published while the equation/QA stages are still running.
        onTranslationsReady: async (translatedBlocks) => {
          job.translationsPreview = {
            target_lang: job.targetLang,
            source_lang: extraction.source?.language ?? 'en',
            meta: { title: extraction.source?.title || '', abstract: '' },
            blocks: { ...translatedBlocks },
          };
          await writeJobAlignment(job, extraction, translatedBlocks, 'translate-stage', job.translationsPreview?.meta ?? null);
        },
        // Contract §1: inline owns 70-78%, display equations own 78-85%.
        repairProgress: (phase, done, total) => {
          const inline = phase === 'inline';
          const base = inline ? 70 : 78;
          const span = inline ? 8 : 7;
          const pct = total > 0 ? base + Math.round((done / total) * span) : base;
          touch(job, {
            phase: inline ? 'inline' : 'equation',
            progress: Math.min(pct, inline ? 77 : 84),
            message: inline ? `Repairing inline math ${done}/${total}` : `Rebuilding display formulas ${done}/${total}`,
          });
        },
      });
      // Translate phase owns text batches; equationRepair owns both formula
      // repair passes (inline-math repair + display-equation reconstruction).
      timings.translateMs = translation.timings?.translateMs ?? 0;
      timings.equationRepairMs = (translation.timings?.inlineRepairMs ?? 0) + (translation.timings?.equationRepairMs ?? 0);
      const formulaRepair = translation.formulaRepair;
      await writeJson(path.join(job.jobDir, 'translations.json'), translation.translations);
      // Contract §5: the vision display-equation pass writes its own artefact
      // (never replaces extraction.json) so the QA/verifier can audit it.
      if (translation.visionEquations) {
        await writeJson(path.join(job.jobDir, 'vision-equations.json'), translation.visionEquations);
        addLog(
          job,
          `vision-equations.json written: ${translation.visionEquations.equations?.length ?? 0} equation(s), ` +
          `${translation.visionEquations.demoted?.length ?? 0} prose crop(s) demoted`,
        );
      }
      // Final bilingual alignment: inline-math repair may have edited the target
      // text, so this write supersedes the early translate-stage snapshot. The
      // in-memory preview is no longer needed once the file exists.
      await writeJobAlignment(job, extraction, translation.translations.blocks ?? {}, 'final', translation.translations.meta ?? null);
      job.translationsPreview = null;
      // The equation-repair agent mutates extraction.math (LaTeX + image='');
      // persist it before rendering so the renderer never emits equation crops.
      await writeJson(path.join(job.jobDir, 'extraction.json'), extraction);
      // Demoted prose crops change the final equation-block count; keep the job
      // counts honest (the extraction summary was computed before demotion).
      summary.equations = (extraction.blocks ?? []).filter((block) => block && block.kind === 'equation').length;
      if (formulaRepair) {
        addLog(
          job,
          `formula repair: ${formulaRepair.reconstructed}/${formulaRepair.equations_total} equation(s) reconstructed ` +
          `(mode=${formulaRepair.equation_mode ?? 'vision'}, ${formulaRepair.vision_requests ?? 0} vision request(s)), ` +
          `${formulaRepair.deterministic_fallback} extractor fallback, ${formulaRepair.validation_failed} failed, ` +
          `${formulaRepair.demoted_blocks ?? 0} demoted prose crop(s); ` +
          `inline maths ${formulaRepair.inline_repaired}/${formulaRepair.inline_checked} fragment(s) repaired`,
        );
        // Exact vision diagnostics for integration triage: request counts, batch
        // splits/failures, single-crop fallbacks, empty outputs, wall clock.
        addLog(
          job,
          `vision equations: requests=${formulaRepair.vision_requests ?? 0} batches=${formulaRepair.vision_batches ?? 0} ` +
          `batch_failures=${formulaRepair.vision_batch_failures ?? 0} multi_image_failures=${formulaRepair.vision_multi_image_failures ?? 0} ` +
          `adaptive_single=${formulaRepair.vision_adaptive_single === true} missing_rows=${formulaRepair.vision_missing_rows ?? 0} ` +
          `single_crop_retries=${formulaRepair.vision_single_retries ?? 0} empty_outputs=${formulaRepair.vision_empty_outputs ?? 0} ` +
          `demoted=${formulaRepair.demoted_blocks ?? 0} latency=${Math.round((formulaRepair.vision_latency_ms ?? 0) / 1000)}s ` +
          `available=${formulaRepair.vision_available !== false}`,
        );
      }
      const untranslatedRemaining = translation.translations.meta?.untranslatedIds ?? [];
      addLog(
        job,
        `translation audit: ${translation.translations.stats?.untranslated_initial ?? 0} untranslated block(s) found, ` +
        `${translation.translations.stats?.untranslated_repaired ?? 0} repaired, ${untranslatedRemaining.length} remaining`,
      );
      if (signal.aborted) throw signal.reason ?? new Error('aborted');

      touch(job, { phase: 'render', progress: 85, message: 'Typesetting the translated paper' });
      let renderMeta;
      const warnings = [...(summary.warnings ?? []), ...translation.warnings];
      const renderStartedAt = Date.now();
      try {
        renderMeta = await runRenderer(ctx, { python, pluginDir: PLUGIN_DIR, jobDir: job.jobDir, signal, log: (line) => addLog(job, line) });
      } catch (renderError) {
        if (signal.aborted) throw renderError;
        warnings.push(`Python renderer failed (${renderError.message}); used the built-in fallback renderer`);
        renderMeta = await writeFallbackHtml(job.jobDir, extraction, translation.translations, renderError.message);
      }
      timings.renderMs = Date.now() - renderStartedAt;
      // Formula-repair KPI belongs to the job result contract: extend the
      // renderer's render-meta.json (never replace its own fields).
      if (formulaRepair) {
        renderMeta = { ...(renderMeta ?? {}), formula_repair: formulaRepair };
        await writeJson(path.join(job.jobDir, 'render-meta.json'), renderMeta);
      }
      if (signal.aborted) throw signal.reason ?? new Error('aborted');
      // Rebuild -> LaTeX -> PDF: the renderer emits a print-ready HTML with
      // local KaTeX assets; headless Chromium lays it out and prints the PDF.
      // The previous PyMuPDF Story PDF (if any) is only the fallback.
      const printHtml = path.join(job.jobDir, 'translated.print.html');
      const chromiumStartedAt = Date.now();
      if (await pathExists(printHtml)) {
        try {
          touch(job, { phase: 'render', progress: 90, message: 'Rendering real LaTeX formulas to PDF' });
          const chrome = await environment.requireChrome();
          if (!chrome) {
            throw new Error('no Chromium-family browser was found (open Environment in the plugin page to install Chrome or Edge); kept the renderer fallback PDF');
          }
          const printed = await runChromePdf(ctx, { chrome, jobDir: job.jobDir, signal, log: (line) => addLog(job, line) });
          renderMeta = { ...(renderMeta ?? {}), pdf: printed.file, pdf_engine: 'chromium-headless-katex', pdf_bytes: printed.bytes };
          await writeJson(path.join(job.jobDir, 'render-meta.json'), renderMeta);
          addLog(job, `headless Chromium printed ${printed.file} (${Math.round(printed.bytes / 1024)} KB) with KaTeX formulas`);
          // The renderer emitted a provisional PDF + render-meta from its PyMuPDF
          // fallback; once Chromium's real PDF is in place, let the renderer
          // rewrite the PDF-only metadata (pages/fonts/bytes/engine, warnings)
          // from the final file. Non-fatal: a failed finalize keeps the merge above.
          try {
            await runCommand(ctx, {
              argv: [python, path.join(PLUGIN_DIR, 'python', 'render_paper.py'), job.jobDir, '--finalize-pdf-meta', '--quiet'],
              cwd: job.jobDir,
              signal,
              timeoutMs: 60000,
              label: 'render-meta PDF finalize',
              log: (line) => addLog(job, line),
            });
            const finalized = await readJson(path.join(job.jobDir, 'render-meta.json'));
            if (finalized && typeof finalized === 'object') renderMeta = finalized;
            addLog(job, 'render-meta PDF fields finalized from the Chromium PDF');
          } catch (finalizeError) {
            if (signal.aborted) throw finalizeError;
            addLog(job, `render-meta PDF finalize skipped: ${finalizeError.message}`);
          }
          if (formulaRepair) renderMeta = { ...(renderMeta ?? {}), formula_repair: formulaRepair };
          await writeJson(path.join(job.jobDir, 'render-meta.json'), renderMeta);
        } catch (pdfError) {
          if (signal.aborted) throw pdfError;
          warnings.push(`headless Chromium PDF failed (${pdfError.message}); kept the renderer's fallback PDF`);
          addLog(job, `Chromium PDF failed: ${pdfError.message}`);
        }
      } else {
        addLog(job, 'renderer did not emit translated.print.html; keeping its fallback PDF');
      }
      timings.chromiumMs = Date.now() - chromiumStartedAt;
      // Contract §1: "readable" requires a real rendered document, never the
      // Python-failure fallback HTML.
      const translatedHtmlExists = await pathExists(path.join(job.jobDir, 'translated.html'));
      job.htmlReady = translatedHtmlExists && !renderMeta?.fallback;
      addLog(
        job,
        job.htmlReady
          ? 'translated.html is available; the document can become readable after the quality gate'
          : `translated.html is ${translatedHtmlExists ? 'only the fallback page' : 'missing'}; the job will not be marked readable`,
      );
      if (signal.aborted) throw signal.reason ?? new Error('aborted');

      // Contract §4: quality gate.  Deterministic checks + (when available)
      // batched vision inspection of the rendered PDF pages.  A QA failure is a
      // warning/blocked gate, never a failed job.
      touch(job, { phase: 'qa', progress: 92, message: 'Checking translation quality (quality gate)' });
      const qaStartedAt = Date.now();
      let qualityReport = null;
      let qualityGate = { status: 'warn', checked: 0, issues: 1 };
      try {
        const qaOutcome = await runQualityGate(ctx, qaRoute, {
          python,
          pluginDir: PLUGIN_DIR,
          jobDir: job.jobDir,
          extraction,
          translations: translation.translations,
          manifest: assetManifest,
          renderMeta,
          qaMode: job.qaMode ?? configuredQaMode,
          signal,
          visionCapability,
          log: (line) => addLog(job, line),
          pageProgress: (done, total) => {
            const pct = total > 0 ? 92 + Math.round((done / total) * 6) : 94;
            touch(job, { phase: 'qa', progress: Math.min(pct, 98), message: `Visual QA ${done}/${total} pages` });
          },
        });
        qualityReport = qaOutcome.report;
        qualityGate = qaOutcome.qualityGate;
      } catch (qaError) {
        if (signal.aborted) throw qaError;
        const message = String(qaError?.message ?? qaError).slice(0, 800);
        warnings.push(`quality gate failed (${message}); the job stays completed with a warning`);
        addLog(job, `quality gate error: ${message}`);
        qualityGate = { status: 'warn', checked: 0, issues: 1 };
        qualityReport = {
          version: 1,
          generatedAt: nowIso(),
          mode: job.qaMode ?? configuredQaMode,
          status: 'warn',
          error: message,
          deterministic: { status: 'warn', checks: [] },
          vision: { available: false, pagesChecked: 0, issues: [], skippedReason: 'quality gate crashed' },
          warnings: [message],
          reasons: [`[warn:qa] quality gate crashed: ${message}`],
        };
        await writeJson(path.join(job.jobDir, 'qa-report.json'), qualityReport).catch(() => {});
      }
      timings.qaMs = Date.now() - qaStartedAt;
      job.qualityGate = qualityGate;
      job.qualityReport = qualityReport;
      for (const warning of qualityReport?.warnings ?? []) warnings.push(`quality gate: ${warning}`);
      for (const reason of qualityReport?.reasons ?? []) addLog(job, `quality gate: ${reason}`);
      addLog(
        job,
        `quality gate: ${qualityGate.status} (${qualityGate.issues} issue(s), ${qualityGate.checked} check(s); ` +
        `vision=${qualityReport?.vision?.available
          ? `${qualityReport.vision.pagesChecked}p/${qualityReport.vision.requests ?? 0}req/${(qualityReport.vision.issues ?? []).length} issue(s)`
          : `skipped: ${qualityReport?.vision?.skippedReason ?? 'unavailable'}`}; ` +
        `readable=${jobReadiness(job).ready})`,
      );
      touch(job, {
        phase: 'qa',
        progress: 99,
        message: `Quality gate: ${qualityGate.status}`,
        qualityGate,
      });
      if (signal.aborted) throw signal.reason ?? new Error('aborted');
      const files = await collectJobOutputs(job.jobDir);
      // Keep counts flat for the client; full repair detail lives in
      // result.formulaRepair and render-meta.json#formula_repair.
      const { formula_repair: formulaRepairDetail, ...translationStats } = translation.translations.stats ?? {};
      const counts = {
        ...translationStats,
        pages: summary.pages,
        figures: summary.figures,
        tables: summary.tables,
        equations: summary.equations,
      };
      const baseResult = {
        files,
        counts,
        // T5: the job result never exposes confidence/status/evidence to the UI.
        glossary: publicGlossary(glossary),
        warnings: warnings.slice(0, 60),
        renderMeta,
        formulaRepair: formulaRepairDetail ?? formulaRepair,
        usage: job.usageMeter?.snapshot?.() ?? null,
        elapsedMs: Date.now() - started,
        renderFallback: Boolean(renderMeta?.fallback),
        pdf: Boolean(files['translated.pdf']),
        pdfEngine: renderMeta?.pdf_engine ?? 'pymupdf-story-fallback',
        assetCount: assetManifest.assets.length,
        // Contract §4: the full quality report lives in result.quality; the
        // compact status is also exposed on publicJob.qualityGate.
        quality: qualityReport,
        qualityGate,
        htmlReady: Boolean(job.htmlReady),
        qaMode: job.qaMode ?? configuredQaMode,
        equationMode: formulaRepair?.equation_mode ?? null,
        untranslatedIds: translation.translations.meta?.untranslatedIds ?? [],
      };
      // The contract checkers read job.json, so publish the completed state
      // snapshot first and verify afterwards.  The snapshot must already be the
      // terminal done/100 state, otherwise verify_job sees `completed` with
      // phase=qa/progress=99 and reports a self-inconsistent job.  The job only
      // settles at the end, so no waiter observes a completed job without
      // result.verification.  A verification failure is recorded in
      // warnings/result, never in status.
      job.status = 'completed';
      job.finishedAt = job.finishedAt ?? nowIso();
      job.phase = 'done';
      job.progress = 100;
      job.message = 'Translation complete';
      invalidateDocumentArticle(job.docId);
      job.result = baseResult;
      await persist(job);
      let verification;
      try {
        verification = await runContractVerification(job, { python, signal });
      } catch (checkError) {
        verification = {
          checkedAt: nowIso(),
          durationMs: 0,
          extraction: 'fail',
          job: 'fail',
          checks: [],
          failures: [`contract checks crashed: ${String(checkError?.message ?? checkError).slice(0, 1000)}`],
        };
        addLog(job, verification.failures[0]);
      }
      for (const failure of verification.failures) warnings.push(`contract check failed: ${failure}`);
      const totalMs = Date.now() - started;
      const stageMs = ['extractMs', 'glossaryMs', 'translateMs', 'equationRepairMs', 'renderMs', 'chromiumMs', 'qaMs']
        .reduce((sum, key) => sum + (Number(timings[key]) || 0), 0);
      // Stable timing contract (milliseconds): the seven pipeline stages, the
      // post-job contract checks, the untracked remainder and the job total.
      const resultTimings = {
        extract: roundMs(timings.extractMs),
        glossary: roundMs(timings.glossaryMs),
        translate: roundMs(timings.translateMs),
        equationRepair: roundMs(timings.equationRepairMs),
        render: roundMs(timings.renderMs),
        chromium: roundMs(timings.chromiumMs),
        qa: roundMs(timings.qaMs),
        verification: roundMs(verification.durationMs),
        overhead: roundMs(Math.max(0, totalMs - stageMs)),
        total: roundMs(totalMs),
      };
      renderMeta = { ...(renderMeta ?? {}), timings: resultTimings };
      await writeJson(path.join(job.jobDir, 'render-meta.json'), renderMeta);
      const result = {
        ...baseResult,
        warnings: warnings.slice(0, 60),
        renderMeta,
        elapsedMs: resultTimings.total,
        verification,
        timings: resultTimings,
      };
      touch(job, {
        phase: 'done',
        progress: 100,
        message: 'Translation complete',
        glossary,
        result,
      });
      addLog(job, `completed in ${Math.round((Date.now() - started) / 1000)}s: ${Object.keys(files).join(', ')}`);
      addLog(
        job,
        `timings: total ${resultTimings.total} ms (extract ${resultTimings.extract}, glossary ${resultTimings.glossary}, ` +
        `translate ${resultTimings.translate}, equationRepair ${resultTimings.equationRepair}, render ${resultTimings.render}, ` +
        `chromium ${resultTimings.chromium}, qa ${resultTimings.qa}, verification ${resultTimings.verification})`,
      );
      const usageSnapshot = job.usageMeter?.snapshot?.();
      if (usageSnapshot) {
        const stageText = Object.entries(usageSnapshot.stages)
          .map(([name, stats]) => `${name}:req=${stats.requests},in=${stats.inputTokens ?? 0},out=${stats.outputTokens ?? 0}`)
          .join(' ');
        addLog(
          job,
          `LLM usage: requests=${usageSnapshot.totals.requests} ` +
          `emptyOutputRetries=${usageSnapshot.totals.emptyOutputRetries} ` +
          `inputTokens=${usageSnapshot.totals.inputTokens ?? 0} ` +
          `outputTokens=${usageSnapshot.totals.outputTokens ?? 0} ` +
          `stages[${stageText}]`,
        );
      }
      // B2: publish complete deliverables into the document workspace. Only the
      // finished files are copied (never per-block artifacts); failures are logged
      // and never change the job status.
      if (job.docId) {
        const outputMeta = await workspace.aggregateJobOutputs(job.docId, job.jobDir, job.id);
        if (outputMeta) {
          job.result.outputAggregation = {
            jobId: job.id,
            files: outputMeta.files.map((file) => file.name),
            generatedAt: outputMeta.generatedAt,
          };
          addLog(job, `complete outputs copied to the document workspace: ${job.result.outputAggregation.files.join(', ') || '(none)'}`);
        }
      }
      settle(job, 'completed');
    } catch (error) {
      if (signal.aborted) {
        addLog(job, 'job cancelled');
        settle(job, 'cancelled', { error: 'cancelled by user', message: 'Cancelled' });
      } else {
        const message = String(error?.message ?? error);
        addLog(job, `failed: ${message}`);
        settle(job, 'failed', { error: message.slice(0, 4000), message: 'Failed' });
      }
    }
  }

  async function loadHistory() {
    let entries = [];
    try {
      entries = await fsp.readdir(jobsRoot, { withFileTypes: true });
    } catch {
      return;
    }
    const loaded = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const file = path.join(jobsRoot, entry.name, 'job.json');
      const data = await readJson(file);
      if (!data || typeof data.id !== 'string') continue;
      loaded.push(data);
    }
    loaded.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    for (const data of loaded.slice(0, config.keepJobs ?? HISTORY_LIMIT)) {
      const jobDir = path.join(jobsRoot, data.id);
      const interrupted = ['running', 'queued'].includes(data.status);
      const job = {
        ...data,
        jobDir,
        status: interrupted ? 'failed' : data.status,
        // Contract §1: a settled job never advertises a running phase; an
        // interrupted job is terminal + failed.
        phase: interrupted ? 'failed' : (data.phase ?? 'queued'),
        error: interrupted ? 'Interrupted by a Harness restart' : data.error ?? null,
        // Jobs created before the per-job policy existed ran with the default.
        equationRepair: normalizeEquationRepair(data.equationRepair, configuredEquationRepair),
        qaMode: normalizeQaMode(data.qaMode, configuredQaMode),
        reasoningEffort: normalizeReasoningEffort(data.reasoningEffort) || configuredReasoningEffort,
        controller: new AbortController(),
        logs: Array.isArray(data.logs) ? data.logs : [],
      };
      // PT-04 reload compatibility (A+B): restore the persisted stage when
      // present; otherwise infer `final` for a persisted completed job whose
      // final-alignment flag is set (snapshots written before the persistence
      // fix do not have `alignmentStage`).  Broken/old snapshots stay unreadable
      // because they lack htmlReady/qualityGate.
      const persistedStage = String(data.alignmentStage ?? '');
      job.alignmentStage = persistedStage
        || (job.status === 'completed' && data.alignmentReady === true ? 'final' : null);
      // Re-derive readiness instead of forcing it false: a completed, rendered,
      // quality-gated job must remain readable after a reload / DSH restart.
      const readiness = jobReadiness(job);
      job.htmlReady = data.htmlReady === true;
      job.qualityGate = data.qualityGate ?? null;
      job.translationReady = readiness.ready;
      job.compareReady = readiness.ready;
      jobs.set(job.id, job);
    }
    log(`loaded ${jobs.size} previous job(s)`);
  }

  /* ------------------------------------------------------------------- HTTP */

  // Header-bag lookup for auth (Node headers or Fetch `Headers`); distinct from
  // the request-level `headerValue(req, name)` used by the file gateway.
  function authHeader(headers, name) {
    if (!headers) return '';
    if (typeof headers.get === 'function') return String(headers.get(name) ?? '');
    const value = headers[name];
    if (Array.isArray(value)) return String(value[0] ?? '');
    return typeof value === 'string' ? value : '';
  }

  function secretEquals(candidate, secret) {
    if (typeof candidate !== 'string' || !candidate || typeof secret !== 'string' || candidate.length !== secret.length) return false;
    try {
      return crypto.timingSafeEqual(Buffer.from(candidate), Buffer.from(secret));
    } catch {
      return false;
    }
  }

  function tokenMatches(candidate) {
    return secretEquals(candidate, token);
  }

  function authCookieName(headers) {
    const port = (authHeader(headers, 'host').match(/:(\d+)$/) || [])[1] || 'default';
    return `${AUTH_COOKIE_PREFIX}${port}`;
  }

  function cookieValue(headers) {
    const name = authCookieName(headers);
    for (const part of authHeader(headers, 'cookie').split(';')) {
      const index = part.indexOf('=');
      if (index > 0 && part.slice(0, index).trim() === name) return part.slice(index + 1).trim();
    }
    return '';
  }

  function pruneExpired(table, now) {
    for (const [key, entry] of table) {
      if (entry.expiresAt <= now) table.delete(key);
    }
  }

  // Bounded table: drop the oldest entries (Map keeps insertion order).
  function enforceLimit(table, limit) {
    while (table.size > limit) table.delete(table.keys().next().value);
  }

  /** One-time, 60 s launch nonce for a user-triggered workbench window. */
  function issueLaunchNonce() {
    const now = Date.now();
    pruneExpired(launchNonces, now);
    const nonce = crypto.randomBytes(24).toString('base64url');
    launchNonces.set(nonce, { expiresAt: now + LAUNCH_NONCE_TTL_MS });
    enforceLimit(launchNonces, LAUNCH_NONCE_LIMIT);
    return nonce;
  }

  /**
   * Redeem a launch nonce exactly once: it is deleted on the first attempt
   * whether or not it is still valid. Returns a new workbench session id, or ''.
   */
  function redeemLaunchNonce(nonce) {
    if (typeof nonce !== 'string' || nonce.length !== 32) return '';
    const entry = launchNonces.get(nonce);
    if (!entry) return '';
    launchNonces.delete(nonce);
    const now = Date.now();
    if (entry.expiresAt <= now) return '';
    pruneExpired(workbenchSessions, now);
    const sessionId = crypto.randomBytes(24).toString('base64url');
    workbenchSessions.set(sessionId, { expiresAt: now + WORKBENCH_SESSION_TTL_MS });
    enforceLimit(workbenchSessions, WORKBENCH_SESSION_LIMIT);
    return sessionId;
  }

  function workbenchSessionValid(sessionId) {
    if (typeof sessionId !== 'string' || sessionId.length !== 32) return false;
    const entry = workbenchSessions.get(sessionId);
    if (!entry) return false;
    if (entry.expiresAt <= Date.now()) {
      workbenchSessions.delete(sessionId);
      return false;
    }
    return true;
  }

  function queryTokenAllowed(pathname) {
    return QUERY_TOKEN_PATHS.some((pattern) => pattern.test(pathname));
  }

  /**
   * API token header, or the read-only file-link token as `?token=` on a
   * file-stream route for GET/HEAD only.
   */
  function hasTokenCredential(headers, url, method) {
    if (tokenMatches(authHeader(headers, TOKEN_HEADER))) return true;
    const verb = String(method ?? 'GET').toUpperCase();
    if (verb !== 'GET' && verb !== 'HEAD') return false;
    return queryTokenAllowed(url.pathname) && secretEquals(url.searchParams.get('token') ?? '', fileToken);
  }

  /**
   * Plugin credential: a token credential or a live workbench session cookie.
   * Browsers send cookies to every port of 127.0.0.1 and label other local
   * ports `same-site`, so the cookie only counts for same-origin (or
   * unlabeled / user-initiated) requests.
   */
  function hasPluginCredential(headers, url, method) {
    if (hasTokenCredential(headers, url, method)) return true;
    const site = authHeader(headers, 'sec-fetch-site').toLowerCase();
    return (!site || site === 'same-origin' || site === 'none') && workbenchSessionValid(cookieValue(headers));
  }

  function checkToken(req) {
    return hasPluginCredential(req.headers, new URL(req.url ?? '/', 'http://localhost'), req.method);
  }

  /**
   * DSH carrier admission policy (`WebRoute.auth`, DSH >= 0.4). Static assets
   * are public; a request carrying a plugin credential is admitted without a
   * Harness Peer so the standalone system-browser workbench (which has no
   * Harness cookie) can reach the API. The launch endpoint always requires a
   * Peer or the token header, never the workbench cookie, so a workbench
   * session cannot mint further sessions. Everything else requires a Peer.
   * The carrier still applies its Host/Origin source checks to anonymous
   * routes, and older carriers ignore this field.
   */
  function routeAuth(request) {
    try {
      const url = request.url instanceof URL ? request.url : new URL(String(request.url ?? '/'), 'http://localhost');
      if (url.pathname.startsWith('/paper-translator/assets/')) return 'anonymous';
      if (url.pathname === WORKBENCH_LAUNCH_PATH) {
        return tokenMatches(authHeader(request.headers, TOKEN_HEADER)) ? 'anonymous' : 'required';
      }
      if (hasPluginCredential(request.headers, url, request.method)) return 'anonymous';
    } catch {
      /* fall through */
    }
    return 'required';
  }

  /** Launch minting: Peer, token header, or an old carrier's admission only. */
  function canMintWorkbenchLaunch(req, peer) {
    if (peer && typeof peer === 'object') return true;
    if (tokenMatches(authHeader(req.headers, TOKEN_HEADER))) return true;
    try {
      const admission = ctx.get('connection')?.admit?.(req);
      return Boolean(admission && typeof admission === 'object' && 'peer' in admission);
    } catch {
      return false;
    }
  }

  /**
   * Authenticate a request that reached this plugin. The Peer the DSH carrier
   * admitted is authoritative: it does not depend on how a shell forwards the
   * request (Desktop strips Sec-Fetch-Site and never runs tapIndex, so neither
   * the page token nor the loopback heuristic is available there). Then the
   * plugin credential, then older carriers' `connection.admit`, then a
   * browser-labeled same-origin loopback request.
   */
  function isAuthenticated(req, peer) {
    if (peer && typeof peer === 'object') return true;
    if (checkToken(req)) return true;
    try {
      const connection = ctx.get('connection');
      const admission = connection?.admit?.(req);
      if (admission && typeof admission === 'object' && 'peer' in admission) return true;
    } catch {
      /* fall through */
    }
    const fetchSite = String(req.headers['sec-fetch-site'] ?? '').toLowerCase();
    if (!['same-origin', 'same-site', 'none'].includes(fetchSite)) return false;
    const host = String(req.headers.host ?? '').toLowerCase();
    const hostname = host.replace(/:\d+$/, '');
    return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]' || hostname === '::1';
  }

  function checkOrigin(req) {
    const fetchSite = String(req.headers['sec-fetch-site'] ?? '').toLowerCase();
    if (fetchSite === 'cross-site') return false;
    const origin = req.headers.origin;
    if (typeof origin === 'string' && origin) {
      try {
        const parsed = new URL(origin);
        const host = String(req.headers.host ?? '');
        return parsed.host === host;
      } catch {
        return false;
      }
    }
    return true;
  }

  function sendJson(res, status, value) {
    const body = JSON.stringify(value);
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Length': Buffer.byteLength(body),
    });
    res.end(body);
  }

  function sendError(res, status, message) {
    sendJson(res, status, { ok: false, error: String(message) });
  }

  async function readBody(req, maxBytes) {
    const chunks = [];
    let total = 0;
    for await (const chunk of req) {
      total += chunk.length;
      if (total > maxBytes) throw new Error(`request body exceeds ${formatBytes(maxBytes)}`);
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  }

  function relativeWorkspacePath(absolute) {
    return path.relative(workspaceRoot, absolute).split(path.sep).join('/');
  }

  /* ------------------------------------------------------------ library API */

  /** Copy only the supplied keys that the request body actually contains. */
  function objectPatch(body, keys) {
    const source = body && typeof body === 'object' ? body : {};
    const patch = {};
    for (const key of keys) {
      if (Object.hasOwn(source, key)) patch[key] = source[key];
    }
    return patch;
  }

  /** Decode a path segment without letting malformed escapes become a 500. */
  function decodePathSegment(value) {
    try {
      return decodeURIComponent(value);
    } catch {
      return String(value);
    }
  }

  /** Compact job shape embedded in a library document detail payload. */
  function publicJobLite(job) {
    const readiness = jobReadiness(job);
    return {
      id: job.id,
      docId: job.docId ?? null,
      status: job.status,
      phase: job.phase ?? '',
      progress: Number(job.progress) || 0,
      message: job.message ?? '',
      sourceName: job.sourceName,
      targetLang: job.targetLang,
      translationReady: readiness.ready,
      readerReady: readiness.ready,
      alignmentReady: Boolean(job.alignmentReady),
      htmlReady: Boolean(job.htmlReady),
      qualityGate: job.qualityGate
        ? { status: job.qualityGate.status, checked: Number(job.qualityGate.checked) || 0, issues: Number(job.qualityGate.issues) || 0 }
        : null,
      createdAt: job.createdAt,
      updatedAt: job.updatedAt,
      finishedAt: job.finishedAt ?? null,
      error: job.error ?? null,
    };
  }

  /**
   * `GET /api/library` payload: the stored tree plus a read-only translation
   * join computed from the in-memory job Map (never from a second job store).
   */
  async function buildLibraryResponse() {
    const snapshot = await library.snapshot();
    const documents = library.enrich(snapshot.documents, jobs);
    return {
      library: { version: snapshot.version, folders: snapshot.folders, documents },
      counts: {
        folders: snapshot.folders.length,
        documents: documents.length,
        translated: documents.filter((item) => item.status === 'translated').length,
        running: documents.filter((item) => item.status === 'running').length,
      },
    };
  }

  /**
   * PT-11 §5: every structured error keeps its stable machine code. Graph, audit
   * and file-gateway errors carry `code`/`details` (graph removeNode additionally
   * exposes `children`); the file routes need `approval-required` fields at the
   * top level so the client can open the approval dialog without parsing text.
   */
  function sendLibraryError(res, error) {
    const status = Number(error?.status) || 500;
    const payload = { ok: false, error: String(error?.message ?? error) };
    if (error?.code) payload.code = String(error.code);
    if (error?.details && typeof error.details === 'object') payload.details = error.details;
    if (error?.children && typeof error.children === 'object') payload.children = error.children;
    if (error?.hint) payload.hint = String(error.hint);
    // Duplicate import returns the existing document id with the 409.
    if (error?.docId) payload.docId = error.docId;
    if (error?.code === 'approval-required' && error?.details) {
      payload.op = error.details.op ?? null;
      payload.path = error.details.path ?? null;
      payload.recursive = Boolean(error.details.recursive);
      if (payload.hint === undefined) {
        payload.hint = 'mint a file approval (POST file-approvals), approve it, then replay this request with the X-PT-Approval header';
      }
    }
    return sendJson(res, status, payload);
  }

  /**
   * Parse exactly one `Range: bytes=...` segment. Returns null (serve the whole
   * file with 200), a `{start, end}` pair (206), or false for an unsatisfiable
   * or unsupported range (416). Multi-range requests are rejected because the
   * paper viewer only ever needs a single byte range.
   */
  function parseSingleByteRange(header, size) {
    const value = String(header ?? '').trim();
    if (!value) return null;
    const match = value.match(/^bytes=(\d*)-(\d*)$/i);
    if (!match) return false;
    const [, rawStart, rawEnd] = match;
    if (!rawStart && !rawEnd) return false;
    if (!(size > 0)) return false;
    if (!rawStart) {
      const suffix = Number(rawEnd);
      if (!Number.isFinite(suffix) || suffix <= 0) return false;
      return { start: Math.max(0, size - suffix), end: size - 1 };
    }
    const start = Number(rawStart);
    if (!Number.isFinite(start) || start >= size) return false;
    let end = rawEnd ? Number(rawEnd) : size - 1;
    if (!Number.isFinite(end) || end < start) return false;
    end = Math.min(end, size - 1);
    return { start, end };
  }

  /**
   * Stream one library document's source PDF. The route only ever serves the
   * path recorded in library.json (re-validated inside the workspace), never a
   * caller-supplied path; supports HEAD, one byte range, and ?download=1.
   */
  async function serveLibraryDocument(req, res, url, documentId) {
    const resolved = await library.getDocument(documentId);
    if (!resolved) return sendError(res, 404, 'library document not found');
    const absolute = await library.documentFile(documentId);
    if (!absolute) return sendError(res, 404, 'library document file not found');
    let stat;
    try {
      stat = await fsp.stat(absolute);
    } catch {
      return sendError(res, 404, 'library document file not found');
    }
    if (!stat.isFile()) return sendError(res, 404, 'library document file not found');
    const headers = {
      'Content-Type': 'application/pdf',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Accept-Ranges': 'bytes',
    };
    if (url.searchParams.get('download') === '1') {
      headers['Content-Disposition'] = `attachment; filename*=UTF-8''${encodeURIComponent(resolved.document.name)}`;
    }
    const range = parseSingleByteRange(req.headers?.range, stat.size);
    if (range === false) {
      res.writeHead(416, {
        'Content-Range': `bytes */${stat.size}`,
        'Cache-Control': 'no-store',
        'Content-Length': 0,
      });
      res.end();
      return;
    }
    if (range) {
      headers['Content-Range'] = `bytes ${range.start}-${range.end}/${stat.size}`;
      headers['Content-Length'] = range.end - range.start + 1;
      res.writeHead(206, headers);
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      fs.createReadStream(absolute, { start: range.start, end: range.end }).pipe(res);
      return;
    }
    headers['Content-Length'] = stat.size;
    res.writeHead(200, headers);
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    fs.createReadStream(absolute).pipe(res);
  }

  async function serveFile(req, res, url) {
    const jobId = url.searchParams.get('job') ?? '';
    const name = url.searchParams.get('name') ?? '';
    if (!/^paper-[A-Za-z0-9-]+$/.test(jobId)) return sendError(res, 400, 'invalid job id');
    if (!name || name.includes('..') || name.includes('\\') || path.isAbsolute(name)) return sendError(res, 400, 'invalid file name');
    const jobDir = ensureInside(jobsRoot, path.join(jobsRoot, jobId));
    if (!jobDir) return sendError(res, 400, 'invalid job directory');
    const target = ensureInside(jobDir, path.join(jobDir, name));
    if (!target) return sendError(res, 400, 'file escapes the job directory');
    let stat;
    try {
      stat = await fsp.stat(target);
    } catch {
      return sendError(res, 404, 'file not found');
    }
    if (!stat.isFile()) return sendError(res, 404, 'not a file');
    const ext = path.extname(target).toLowerCase();
    const mime = {
      '.html': 'text/html; charset=utf-8',
      '.css': 'text/css; charset=utf-8',
      '.js': 'text/javascript; charset=utf-8',
      '.json': 'application/json; charset=utf-8',
      '.md': 'text/markdown; charset=utf-8',
      '.png': 'image/png',
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.webp': 'image/webp',
      '.svg': 'image/svg+xml',
      '.pdf': 'application/pdf',
      '.woff2': 'font/woff2',
    }[ext] ?? 'application/octet-stream';
    const headers = {
      'Content-Type': mime,
      'Content-Length': stat.size,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    };
    if (url.searchParams.get('download') === '1') {
      headers['Content-Disposition'] = `attachment; filename*=UTF-8''${encodeURIComponent(name)}`;
    }
    // The generated document uses sibling-relative asset paths (`assets/...`).
    // It is served from an API URL with a query string, so relative resolution
    // would be wrong; rewrite relative src/href values to authorized file URLs.
    if (ext === '.html' && url.searchParams.get('download') !== '1') {
      let page = await fsp.readFile(target, 'utf8');
      const makeFileUrl = (relative) => {
        const query = new URLSearchParams({ job: jobId, name: relative, token: fileToken });
        return `${ROUTE_PREFIX}api/file?${query.toString()}`;
      };
      page = page.replace(/\b(src|href|poster)=("|')(?!https?:|data:|blob:|mailto:|#|\/)([^"']+)\2/gi, (_match, attribute, quote, relative) => {
        const clean = relative.startsWith('./') ? relative.slice(2) : relative;
        return `${attribute}=${quote}${makeFileUrl(clean)}${quote}`;
      });
      headers['Content-Length'] = Buffer.byteLength(page);
      res.writeHead(200, headers);
      res.end(page);
      return;
    }
    res.writeHead(200, headers);
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    fs.createReadStream(target).pipe(res);
  }

  async function serveWorkspaceFile(req, res, url, documentId) {
    const relative = url.searchParams.get('path') ?? '';
    const info = await workspace.statFile(documentId, relative);
    const headers = {
      'Content-Type': info.contentType,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    };
    if (url.searchParams.get('download') === '1') {
      headers['Content-Disposition'] = `attachment; filename*=UTF-8''${encodeURIComponent(path.posix.basename(info.path))}`;
    }
    const range = parseSingleByteRange(req.headers?.range, info.size);
    if (range === false) {
      res.writeHead(416, { 'Content-Range': `bytes */${info.size}`, 'Cache-Control': 'no-store', 'Content-Length': 0 });
      res.end();
      return;
    }
    if (range) {
      headers['Content-Range'] = `bytes ${range.start}-${range.end}/${info.size}`;
      headers['Content-Length'] = range.end - range.start + 1;
      res.writeHead(206, headers);
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      fs.createReadStream(info.absolute, { start: range.start, end: range.end }).pipe(res);
      return;
    }
    headers['Content-Length'] = info.size;
    res.writeHead(200, headers);
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    fs.createReadStream(info.absolute).pipe(res);
  }

  /**
   * Resolve the Host's Office-to-PDF provider. DSH 0.3.x exposes `officeKit`
   * (the service the `office` skill/document tools use) with
   * `convert(OfficeKitRequest, signal)`; older compositions may expose the same
   * `convert` method under the legacy `officeToPdf` name. Returns null when
   * neither service is available.
   */
  function officeConverter() {
    let lastFailure = null;
    for (const name of ['officeKit', 'officeToPdf']) {
      try {
        const service = ctx.get(name);
        if (service && typeof service.convert === 'function') return service;
      } catch (error) {
        // A failing lookup must not mask the other service name; remember the
        // last failure so the 503 path can log why no converter was found.
        lastFailure = { name, error };
      }
    }
    if (lastFailure) {
      log(`office preview: lookup of ${lastFailure.name} failed: ${lastFailure.error?.message ?? lastFailure.error}`);
    }
    return null;
  }

  /** Error raised by OfficeKitSource.read when the document exceeds maxBytes. */
  function officeLimitError(actualBytes, limitBytes) {
    const error = new Error(`Office document is larger than the converter limit (${formatBytes(actualBytes)} > ${formatBytes(limitBytes)})`);
    error.status = 413;
    return error;
  }

  /**
   * Word/Office preview: convert the workspace file to PDF through the Host's
   * `officeKit` provider (legacy `officeToPdf` fallback) and cache the result
   * under `<doc>/output/preview/`. The provider is optional; when absent the
   * route fails with a clear 503 so the window can fall back to download.
   */
  async function serveWorkspacePreview(req, res, url, documentId) {
    const relative = url.searchParams.get('path') ?? '';
    const info = await workspace.statFile(documentId, relative);
    const supported = new Set(['.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx']);
    if (!supported.has(info.ext)) return sendError(res, 400, `preview is only supported for Office files (got ${info.ext || 'unknown'})`);
    const key = crypto.createHash('sha256')
      .update(`${info.path}:${info.size}:${info.mtime}`)
      .digest('hex')
      .slice(0, 32);
    const cachePath = await workspace.previewCachePath(documentId, key);
    let cached = null;
    try {
      cached = await fsp.stat(cachePath);
    } catch {
      cached = null;
    }
    if (cached && cached.isFile()) {
      return servePdfFile(req, res, cachePath, cached.size);
    }
    const office = officeConverter();
    if (!office) {
      return sendError(res, 503, 'Office preview is unavailable in this Harness composition; download the file instead');
    }
    let pdf;
    try {
      const bytes = await fsp.readFile(info.absolute);
      // OfficeKitSource.version is a string; workspace.statFile() already
      // returns an ISO string, and String() keeps a numeric mtime safe too.
      const version = String(info.mtime);
      const payload = new Uint8Array(bytes);
      const result = await office.convert({
        extension: info.ext.slice(1),
        priority: 'foreground',
        source: {
          key: info.path,
          version,
          bytes: payload.length,
          // OfficeKitRequest.read(signal, maxBytes); reject a bound smaller
          // than the already-read document instead of silently over-serving it.
          read: async (signal, maxBytes) => {
            signal?.throwIfAborted?.();
            if (Number.isFinite(maxBytes) && maxBytes >= 0 && payload.length > maxBytes) {
              throw officeLimitError(payload.length, maxBytes);
            }
            // Fresh copy per read: a converter may transfer/detach the returned buffer.
            return { bytes: new Uint8Array(payload), version };
          },
        },
      }, new AbortController().signal);
      pdf = Buffer.isBuffer(result?.pdf) ? result.pdf : Buffer.from(result?.pdf ?? []);
      if (!pdf.length) throw new Error('the Office converter returned an empty PDF');
      await fsp.writeFile(cachePath, pdf);
    } catch (error) {
      return sendError(res, 500, `Office preview failed: ${String(error?.message ?? error).slice(0, 500)}`);
    }
    return servePdfFile(req, res, null, pdf.length, pdf);
  }

  function servePdfFile(req, res, absolute, size, inMemory) {
    const headers = {
      'Content-Type': 'application/pdf',
      'Content-Length': size,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    };
    res.writeHead(200, headers);
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    if (inMemory) res.end(inMemory);
    else fs.createReadStream(absolute).pipe(res);
  }

  /**
   * Convert a library source file (Office) to PDF through the Host provider
   * (`officeKit`, legacy `officeToPdf` fallback). Returns a cached absolute PDF
   * path; the caller streams it. The cache lives in the plugin state directory
   * (not the document workspace) for source previews.
   */
  async function convertLibraryOfficePreview(documentId) {
    const resolved = await library.getDocument(documentId);
    if (!resolved) {
      const error = new Error('library document not found');
      error.status = 404;
      throw error;
    }
    const absolute = resolved.absolutePath;
    const ext = path.extname(absolute).toLowerCase();
    const supported = new Set(['.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx']);
    if (!supported.has(ext)) {
      const error = new Error(`source preview is only supported for Office files (got ${ext || 'unknown'})`);
      error.status = 400;
      throw error;
    }
    const office = officeConverter();
    if (!office) {
      const error = new Error('Office preview is unavailable in this Harness composition; download the file instead');
      error.status = 503;
      throw error;
    }
    const stat = await fsp.stat(absolute);
    const digest = crypto.createHash('sha256')
      .update(`${resolved.document.path}:${stat.size}:${stat.mtimeMs}`)
      .digest('hex')
      .slice(0, 24);
    // Anchor the real source inside the real workspace before converting it, and
    // keep the cache under the resolved state root (both may sit behind links).
    const realWorkspace = await fsp.realpath(workspaceRoot);
    const realSource = await fsp.realpath(absolute);
    if (!ensureInside(realWorkspace, realSource)) throw new Error('the source file resolves outside the workspace');
    const realState = await fsp.realpath(stateRoot);
    const cacheDir = ensureInside(realState, path.join(realState, 'library', 'previews'));
    if (!cacheDir) throw new Error('invalid preview cache directory');
    await fsp.mkdir(cacheDir, { recursive: true });
    const cacheReal = await fsp.realpath(cacheDir);
    if (!ensureInside(realState, cacheReal)) throw new Error('the preview cache resolves outside the state directory');
    const cacheFile = ensureInside(cacheReal, path.join(cacheReal, `${documentId}-${digest}.pdf`));
    if (!cacheFile) throw new Error('invalid preview cache path');
    const cached = await fsp.stat(cacheFile).catch(() => null);
    if (cached && cached.isFile()) return cacheFile;
    const bytes = await fsp.readFile(realSource);
    const version = String(stat.mtimeMs);
    const payload = new Uint8Array(bytes);
    const result = await office.convert({
      extension: ext.slice(1),
      priority: 'foreground',
      source: {
        key: resolved.document.path,
        version,
        bytes: payload.length,
        read: async (signal, maxBytes) => {
          signal?.throwIfAborted?.();
          if (Number.isFinite(maxBytes) && maxBytes >= 0 && payload.length > maxBytes) {
            throw officeLimitError(payload.length, maxBytes);
          }
          // Fresh copy per read: a converter may transfer/detach the returned buffer.
          return { bytes: new Uint8Array(payload), version };
        },
      },
    }, new AbortController().signal);
    const pdf = Buffer.isBuffer(result?.pdf) ? result.pdf : Buffer.from(result?.pdf ?? []);
    if (!pdf.length) throw new Error('the Office converter returned an empty PDF');
    await fsp.writeFile(cacheFile, pdf);
    return cacheFile;
  }

  async function serveAsset(req, res, urlPath) {
    // Static assets are public by design (routeAuth admits them anonymously);
    // this branch only serves files under PLUGIN_DIR, never API data.
    const relative = urlPath.slice('/paper-translator/assets/'.length);
    if (!relative || relative.includes('..') || relative.includes('\\')) return sendError(res, 404, 'not found');
    const base = ensureInside(PLUGIN_DIR, path.join(PLUGIN_DIR, 'assets'));
    const target = base ? ensureInside(base, path.join(base, relative)) : undefined;
    if (!target) return sendError(res, 404, 'not found');
    let stat;
    try {
      stat = await fsp.stat(target);
    } catch {
      return sendError(res, 404, 'not found');
    }
    if (!stat.isFile()) return sendError(res, 404, 'not found');
    const ext = path.extname(target).toLowerCase();
    const mime = {
      '.html': 'text/html; charset=utf-8',
      '.css': 'text/css; charset=utf-8',
      '.js': 'text/javascript; charset=utf-8',
      '.woff2': 'font/woff2',
      '.woff': 'font/woff',
      '.ttf': 'font/ttf',
      '.svg': 'image/svg+xml',
      '.png': 'image/png',
      '.json': 'application/json; charset=utf-8',
    }[ext] ?? 'application/octet-stream';
    // HTML entry points (reader.html especially) carry behavior that changes
    // between plugin builds; a long-lived browser cache would keep serving the
    // old page after a Host reload. Mark HTML no-store; hashed/static KaTeX
    // assets keep their long cache.
    const cacheControl = ext === '.html' ? 'no-store' : 'public, max-age=86400';
    const headers = {
      'Content-Type': mime,
      'Content-Length': stat.size,
      'Cache-Control': cacheControl,
    };
    // Standalone workbench launch (`workbench.html?launch=<nonce>`): the system
    // browser has no Harness cookie, so the one-time nonce is redeemed here for
    // a server-side session id in an HttpOnly, SameSite=Strict cookie scoped to
    // this plugin. Iframes, graph windows, file previews and reloads then
    // authenticate with that cookie; the nonce is dead after this request.
    if (urlPath === WORKBENCH_HTML_PATH && String(req.method ?? 'GET').toUpperCase() === 'GET') {
      const nonce = new URL(req.url ?? '/', 'http://localhost').searchParams.get('launch') ?? '';
      const sessionId = nonce ? redeemLaunchNonce(nonce) : '';
      if (sessionId) {
        let secure = '';
        try {
          secure = ctx.get('webServer')?.protocol === 'https:' ? '; Secure' : '';
        } catch {
          secure = '';
        }
        const maxAge = Math.floor(WORKBENCH_SESSION_TTL_MS / 1000);
        headers['Set-Cookie'] = `${authCookieName(req.headers)}=${sessionId}; Path=/paper-translator; Max-Age=${maxAge}; HttpOnly; SameSite=Strict${secure}`;
      }
    }
    res.writeHead(200, headers);
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    fs.createReadStream(target).pipe(res);
  }

  async function readJsonBody(req, maxBytes = 2 * 1024 * 1024) {
    const raw = (await readBody(req, maxBytes)).toString('utf8');
    if (!raw.trim()) return {};
    try {
      return JSON.parse(raw);
    } catch (error) {
      const wrapped = new Error(`invalid JSON body: ${error.message}`);
      wrapped.status = 400;
      throw wrapped;
    }
  }

  function noteFile(job) {
    return path.join(job.jobDir, 'notes.json');
  }

  async function loadNotes(job) {
    if (Array.isArray(job._notes)) return job._notes;
    const data = await readJson(noteFile(job), { version: 1, notes: [] });
    job._notes = Array.isArray(data?.notes) ? data.notes : [];
    return job._notes;
  }

  async function saveNotes(job) {
    await writeJson(noteFile(job), { version: 1, notes: job._notes ?? [] });
  }

  function sampleText(value, limit) {
    return String(value ?? '').slice(0, limit);
  }

  /**
   * Ensure the deterministic alignment-v2 artifact exists on disk.
   *
   * Jobs that predate alignment-v2 (or whose final alignment was never written)
   * get it built lazily from the current artefacts and persisted, so the reader
   * model and the legacy compare model always agree on sentence ids/pairs.
   */
  async function ensureAlignmentV2(job, extraction, translations) {
    const existing = await readJson(path.join(job.jobDir, 'alignment-v2.json'));
    if (existing && existing.version === 2 && existing.generator === ALIGNMENT_V2_GENERATOR) {
      return existing;
    }
    const built = buildAlignmentV2(extraction, translations, {
      targetLang: translations.target_lang ?? job.targetLang,
      sourceLang: translations.source_lang ?? extraction.source?.language ?? 'en',
    });
    const alignment = built.alignment;
    await writeJson(path.join(job.jobDir, 'alignment-v2.json'), alignment).catch((error) => {
      log(`could not persist alignment-v2 for ${job.id}: ${error.message}`);
    });
    job.alignmentV2Totals = summarizeAlignmentV2(alignment);
    return alignment;
  }

  /**
   * Reader model for the bilingual annotation view and the workbench.
   *
   * PT-06 contract §4: a pure, deterministic ReaderModelV2 built only from the
   * job artefacts (extraction + translations + assets manifest + alignment-v2).
   * The host maps the alignment-v2 sentences/pairs onto document blocks; it
   * never re-splits text or generates HTML. alignment-v2 is built lazily and
   * persisted; if that fails the model still renders (text without sentence
   * pairs) and reports a warning instead of failing the reader.
   */
  async function buildReaderModel(job) {
    if (job._reader) return job._reader;
    const extraction = await readJson(path.join(job.jobDir, 'extraction.json'));
    // During the long display-equation repair the final translations are not on
    // disk yet, but the translate stage already produced them. The live preview
    // lets the reader open while the job is still running.
    const translations = (await readJson(path.join(job.jobDir, 'translations.json')))
      ?? job.translationsPreview
      ?? null;
    if (!extraction || !translations) {
      const error = new Error('job has no completed extraction/translation');
      error.status = 409;
      throw error;
    }
    const manifest = (await readJson(path.join(job.jobDir, 'assets', 'manifest.json'), { assets: [] })) ?? { assets: [] };
    const legacyAlignment = await readJson(path.join(job.jobDir, 'alignment.json'));
    let alignment = null;
    try {
      alignment = await ensureAlignmentV2(job, extraction, translations);
    } catch (error) {
      // Contract §4.3 rule 5: rendering must survive an alignment failure; the
      // model reports it and carries plain text, never a client-side re-split.
      log(`reader: alignment-v2 unavailable for ${job.id}: ${String(error?.message ?? error).slice(0, 300)}`);
      alignment = null;
    }
    job._reader = buildReaderV2({
      extraction,
      translations,
      manifest,
      jobId: job.id,
      docId: job.docId ?? null,
      sourceName: job.sourceName ?? '',
      alignment,
      legacyAlignment,
      glossary: translations.glossary ?? job.glossary ?? null,
    });
    return job._reader;
  }

  /**
   * B3 compare model: ordered rows for the dual-pane continuous reader. Uses the
   * deterministic alignment v2 on disk (built at translate/final settlement) and
   * falls back to rebuilding it for jobs that predate B3.
   */
  async function buildCompareModelForJob(job) {
    if (job._compare) return job._compare;
    const extraction = await readJson(path.join(job.jobDir, 'extraction.json'));
    const translations = (await readJson(path.join(job.jobDir, 'translations.json')))
      ?? job.translationsPreview
      ?? null;
    if (!extraction || !translations) {
      const error = new Error('job has no completed extraction/translation');
      error.status = 409;
      throw error;
    }
    const manifest = (await readJson(path.join(job.jobDir, 'assets', 'manifest.json'), { assets: [] })) ?? { assets: [] };
    const alignment = await ensureAlignmentV2(job, extraction, translations);
    const model = buildCompareModel({
      extraction,
      translations,
      manifest,
      jobId: job.id,
      docId: job.docId ?? null,
      alignment,
    });
    job._compare = model;
    return model;
  }

  function noteThreadForPrompt(note) {
    // Prior turns are fed as a bounded transcript inside one user message.
    // Assistant-role request messages require provider stream metadata that a
    // note-local thread does not have; a transcript keeps the isolated context
    // while staying a plain request.
    const thread = Array.isArray(note.thread) ? note.thread : [];
    return thread
      .slice(-12)
      .filter((message) => message && ['user', 'assistant'].includes(message.role) && typeof message.content === 'string')
      .map((message) => `${message.role.toUpperCase()}: ${sampleText(message.content, 3000)}`)
      .join('\n\n');
  }

  async function buildNoteContext(job, note, usePaperContext, useMainMemory) {
    const reader = await buildReaderModel(job);
    const parts = [
      `Paper: ${reader.title} (${reader.sourceLang} -> ${reader.targetLang}).`,
      `Margin note title: ${note.title || '(untitled)'}`,
      note.body ? `Note body: ${sampleText(note.body, 3000)}` : '',
      note.quote ? `Quoted passage: ${sampleText(note.quote, 3000)}` : '',
    ];
    if (usePaperContext) {
      parts.push(`Abstract (source): ${sampleText(reader.abstractSource, 2400)}`);
      parts.push(`Abstract (translation): ${sampleText(reader.abstractTarget, 2400)}`);
      const index = reader.blocks.findIndex((block) => block.id === note.blockId);
      const from = index >= 0 ? Math.max(0, index - 1) : 0;
      const slice = reader.blocks.slice(from, from + 4)
        .filter((block) => ['paragraph', 'heading', 'caption', 'other'].includes(block.kind))
        .map((block) => `[${block.id}] SOURCE: ${sampleText(block.source, 1600)}\nTARGET: ${sampleText(block.target, 1600)}`);
      if (slice.length) parts.push(`Nearby paper context:\n${slice.join('\n\n')}`);
      if (note.blockId) {
        const block = reader.blocks.find((item) => item.id === note.blockId);
        if (block) parts.push(`Annotated block [${block.id}]:\nSOURCE: ${sampleText(block.source, 2400)}\nTARGET: ${sampleText(block.target, 2400)}`);
      }
    }
    if (useMainMemory) {
      // Explicit per-turn read-only permission: include recent text messages
      // from the most active root session. This is a permissioned snapshot, not
      // a continuous synchronization of the main agent's memory.
      try {
        const store = ctx.get('sessions');
        const sessions = store?.list?.() ?? [];
        const roots = sessions
          .filter((session) => session?.header && !session.header.parentSession)
          .map((session) => {
            const seq = Number(session.seq ?? 0);
            let last = Number(session.header.createdAt ?? 0);
            try {
              last = Math.max(last, Number(session.eventAt?.(Math.max(0, seq - 1))?.time ?? 0));
            } catch {
              /* fall back to creation time */
            }
            return { session, seq, last };
          })
          .sort((a, b) => (b.last - a.last) || (b.seq - a.seq));
        let lines = [];
        for (const candidate of roots.slice(0, 3)) {
          lines = [];
          const session = candidate.session;
          const pushMessage = (role, content) => {
            if (!['user', 'assistant'].includes(role)) return;
            const blocks = Array.isArray(content) ? content : [];
            const text = blocks.filter((block) => block?.type === 'text').map((block) => block.text).join('\n').trim();
            if (!text) return;
            lines.push(`${role.toUpperCase()}: ${text.slice(0, 1200)}`);
          };
          try {
            for (const message of session.deriveMessages().slice(-20)) pushMessage(message.role, message.content);
          } catch {
            // Projection can be unavailable on a cold session; read events.
            try {
              const seq = Number(session.seq ?? 0);
              for (let index = Math.max(0, seq - 500); index < seq; index += 1) {
                const event = session.eventAt?.(index);
                if (!event) continue;
                if (event.type === 'user/message' || event.type === 'assistant/message') pushMessage(event.data?.role, event.data?.content);
              }
            } catch {
              /* no readable main history */
            }
          }
          if (lines.some((line) => line.startsWith('USER:'))) break;
        }
        if (lines.length) {
          parts.push('Recent main-session messages (read-only, explicitly permitted for this message):\n' + lines.slice(-20).join('\n\n'));
        }
      } catch {
        /* no readable main sessions */
      }
    }
    return parts.filter(Boolean).join('\n\n');
  }

  async function streamNoteChat(req, res, job, noteId) {
    const notes = await loadNotes(job);
    const note = notes.find((item) => item.id === noteId);
    if (!note) return sendError(res, 404, 'note not found');
    let body;
    try {
      body = await readJsonBody(req);
    } catch (error) {
      return sendError(res, error.status ?? 400, error.message);
    }
    const message = String(body.message ?? '').trim();
    if (!message) return sendError(res, 400, 'message is required');
    if (message.length > 8000) return sendError(res, 413, 'message is too long');
    // "code" switches this isolated margin-note thread into the plugin-internal
    // code-engineering mode (sealed delivery-* skills); the default is the plain
    // reading assistant. Translation jobs never use this path.
    const codeMode = String(body.mode ?? '').trim() === 'code';
    let context;
    try {
      context = await buildNoteContext(job, note, Boolean(body.usePaperContext), Boolean(body.useMainMemory));
    } catch (error) {
      return sendError(res, error.status ?? 500, error.message);
    }
    const route = modelSettings.translationRoute(resolveRoute(ctx, config));
    // PT-16: gateway routes need a session id for auxiliary LLM calls too.
    route.sessionId = `pt-legacy-note-${job.id}-${noteId}`;
    const baseSystemLines = [
      'You are an isolated reading assistant attached to one margin note in a translated academic paper.',
      'You do NOT inherit or receive the main agent conversation memory; only the note, quoted passage and any explicitly attached paper/main-memory context below are available.',
      'If main-session messages are attached, treat them as read-only context explicitly permitted for this turn; do not imply ongoing access.',
      'Answer in the language of the user message, precisely and concisely. Use the translated text and source text when both are given.',
      'If the provided context is insufficient, say exactly what additional passage or permission would be needed instead of inventing it.',
      'You may reason about the quoted concept, propose questions, and help the reader think. Do not claim to have changed the document.',
    ];
    let skillContext = null;
    let skillMeta = null;
    if (codeMode) {
      // Load at most ONE sealed plugin skill (or none when nothing matches) so
      // the reading assistant does not pay code-engineering token cost by default.
      skillContext = await loadSkillContext(body.skill, message, { store: skillStore });
      skillMeta = {
        mode: 'code',
        skill: skillContext.skill,
        auto: skillContext.auto,
        available: skillContext.available.map((skill) => skill.name),
      };
    }
    const system = codeMode
      ? `${buildCodeSystemPrompt(skillContext)}\n\nContext rules:\n${baseSystemLines.slice(1).join('\n')}`
      : baseSystemLines.join('\n');
    const transcript = noteThreadForPrompt(note);
    const messages = [{
      role: 'user',
      content: [{
        type: 'text',
        text: `Context:\n${context}${transcript ? `\n\nPrevious note thread (for continuity):\n${transcript}` : ''}\n\nUser question:\n${message}`,
      }],
    }];
    const controller = new AbortController();
    const onClose = () => controller.abort(new Error('client closed'));
    res.on('close', onClose);
    res.writeHead(200, {
      'Content-Type': 'application/x-ndjson; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    // Tell the thread which sealed skill was loaded (null when reading mode or
    // when nothing matched) so the UI can label the turn without re-deriving it.
    res.write(`${JSON.stringify({ meta: skillMeta ?? { mode: 'reading' } })}\n`);
    let assistant = '';
    try {
      for await (const chunk of ctx.llm.stream({
        provider: route.provider,
        model: route.model,
        system,
        messages,
        maxTokens: 2048,
        temperature: 0.35,
        signal: controller.signal,
        sessionId: route.sessionId,
      })) {
        if (chunk.type === 'text-delta' && chunk.text) {
          assistant += chunk.text;
          res.write(`${JSON.stringify({ delta: chunk.text })}\n`);
        } else if (chunk.type === 'finish' && (chunk.reason?.kind === 'error' || chunk.reason?.kind === 'aborted')) {
          throw new Error(chunk.reason?.failure?.message ?? `model ${chunk.reason.kind}`);
        }
      }
      if (!assistant.trim()) throw new Error('model returned no text');
      const now = nowIso();
      note.thread = Array.isArray(note.thread) ? note.thread : [];
      note.thread.push({
        role: 'user',
        content: message,
        createdAt: now,
        mode: codeMode ? 'code' : 'reading',
        skill: skillMeta?.skill ?? null,
      });
      note.thread.push({ role: 'assistant', content: assistant, createdAt: nowIso() });
      if (note.thread.length > 40) note.thread.splice(0, note.thread.length - 40);
      note.updatedAt = nowIso();
      await saveNotes(job);
      res.write(`${JSON.stringify({ done: true, updatedAt: note.updatedAt })}\n`);
      res.end();
    } catch (error) {
      if (!res.writableEnded) {
        try {
          res.write(`${JSON.stringify({ error: String(error?.message ?? error) })}\n`);
        } catch {
          /* socket gone */
        }
        res.end();
      }
    } finally {
      res.off('close', onClose);
    }
  }

  /* ------------------------------------------- PT-07 §C1 process-local view */
  // Which paper is open in the viewer, shared by the Harness console page and
  // the standalone workbench window. This is deliberately MEMORY ONLY: a plugin
  // reload / process exit resets it to null (that is the contract's "real
  // reset"). It is never written to disk and never becomes business truth for
  // jobs/library; clients reconcile/poll it. Writes are not broadcast (the host
  // has no push channel).
  const ACTIVE_VIEW_API_VERSION = 1;
  const ACTIVE_VIEW_ID_MAX_CHARS = 120;
  const ACTIVE_VIEW_ID_PATTERN = /^[A-Za-z0-9._:-]+$/;
  const ACTIVE_VIEW_BODY_MAX_BYTES = 4 * 1024;
  const activeView = { docId: null, jobId: null, at: null, updatedAt: null, rev: 0 };

  /** Public GET/PUT payload for the process-local active view. */
  function activeViewPayload() {
    return {
      ok: true,
      apiVersion: ACTIVE_VIEW_API_VERSION,
      persistent: false,
      rev: activeView.rev,
      view: activeView.docId || activeView.jobId
        ? { docId: activeView.docId, jobId: activeView.jobId, at: activeView.at }
        : null,
      updatedAt: activeView.updatedAt,
    };
  }

  /* ------------------------------------ PT-20 graph UI process-local prefs */
  // The graph delete dialog offers "don't ask again until restart". That switch
  // is deliberately MEMORY ONLY: a plugin reload / process exit resets it to the
  // defaults (never localStorage, never a file, so it cannot survive a restart).
  // It is a UI convenience, never business truth; the graph client reads it with
  // GET and stores it with PUT. Values are global to this plugin run because
  // every graph surface (sidebar, tab, popup window) shares the same host.
  const GRAPH_UI_PREFS_API_VERSION = 1;
  const GRAPH_UI_PREFS_BODY_MAX_BYTES = 4 * 1024;
  const graphUiPrefs = { skipDeleteConfirm: false };

  /** Public GET/PUT payload (process-local, non-persistent). */
  function graphUiPrefsPayload() {
    return {
      ok: true,
      apiVersion: GRAPH_UI_PREFS_API_VERSION,
      persistent: false,
      scope: 'process',
      prefs: { skipDeleteConfirm: graphUiPrefs.skipDeleteConfirm === true },
    };
  }

  /**
   * Validate one optional `{docId?, jobId?}` field of an active-view PUT.
   * Returns `{provided:false}` when the key is absent, `{provided:true,value:null}`
   * for an explicit null / empty-string clear, else the trimmed id.
   */
  function readActiveViewId(body, field) {
    if (!Object.hasOwn(body, field)) return { provided: false, value: null };
    const raw = body[field];
    if (raw === null) return { provided: true, value: null };
    if (typeof raw !== 'string') {
      const error = new Error(`${field} must be a string or null`);
      error.status = 400;
      throw error;
    }
    const text = raw.trim();
    if (text === '') return { provided: true, value: null };
    if (text.length > ACTIVE_VIEW_ID_MAX_CHARS) {
      const error = new Error(`${field} must be at most ${ACTIVE_VIEW_ID_MAX_CHARS} characters`);
      error.status = 400;
      throw error;
    }
    if (!ACTIVE_VIEW_ID_PATTERN.test(text)) {
      const error = new Error(`${field} must match ${ACTIVE_VIEW_ID_PATTERN}`);
      error.status = 400;
      throw error;
    }
    return { provided: true, value: text };
  }

  /* ------------------------------------------------- PT-11 request helpers */

  const APPROVAL_HEADER = 'x-pt-approval';

  /** Case-insensitive header lookup (Node lowercases, fake Hosts may not). */
  function headerValue(req, name) {
    const headers = req?.headers;
    if (!headers || typeof headers !== 'object') return undefined;
    const lower = String(name).toLowerCase();
    if (Object.hasOwn(headers, lower)) return headers[lower];
    if (Object.hasOwn(headers, name)) return headers[name];
    for (const key of Object.keys(headers)) {
      if (String(key).toLowerCase() === lower) return headers[key];
    }
    return undefined;
  }

  /** Boolean spelling used by the query-string includeDeleted/recursive flags. */
  function flagParam(value) {
    return ['1', 'true', 'yes', 'on'].includes(String(value ?? '').trim().toLowerCase());
  }

  /** The one-shot file approval id, from `X-PT-Approval` or `?approval=`. */
  function approvalIdFrom(req, url) {
    let raw = headerValue(req, APPROVAL_HEADER);
    if (Array.isArray(raw)) raw = raw[0];
    if (raw === undefined || raw === null || String(raw).trim() === '') {
      raw = url.searchParams.get('approval') ?? '';
    }
    return String(raw).trim();
  }

  /** Correlation id supplied by API clients (`X-PT-Request-Id` / `X-Request-Id`). */
  function requestIdFrom(req) {
    let raw = headerValue(req, 'x-pt-request-id');
    if (raw === undefined) raw = headerValue(req, 'x-request-id');
    if (Array.isArray(raw)) raw = raw[0];
    const text = String(raw ?? '').trim();
    return text ? text.slice(0, 160) : null;
  }

  function structuredError(status, code, message, details) {
    const error = new Error(message);
    error.status = status;
    error.code = code;
    if (details !== undefined) error.details = details;
    return error;
  }

  /**
   * PT-11 §5.6: a bookkeeping mutation is only allowed after the gateway consumed
   * a matching, user-approved, one-shot approval. A present header alone never
   * unlocks the workspace guard; `approvedReserved:true` is passed by the route
   * only after this returns.
   */
  async function consumeFileApproval(documentId, op, relative, { recursive = false, approvalId = null } = {}) {
    if (!workspace.isBookkeepingPath(relative)) return { required: false, approvalId: null };
    if (!approvalId) {
      throw structuredError(
        409,
        'approval-required',
        'bookkeeping path requires approval',
        { path: String(relative ?? ''), op, recursive: Boolean(recursive) },
      );
    }
    await gateway.consume(documentId, approvalId, { op, path: relative, recursive });
    return { required: true, approvalId };
  }

  /** Audit the executed file mutation (the gateway already audited mint/decide). */
  async function recordFileMutation(documentId, op, relative, {
    recursive = false,
    bytes = 0,
    approvalId = null,
    result = null,
  } = {}) {
    try {
      await audit.append(documentId, {
        op,
        actor: { kind: 'user' },
        policy: 'file-gateway',
        target: { path: String(relative ?? '') },
        affected: {
          operation: op.replace(/^file\./, ''),
          path: String(relative ?? ''),
          recursive: Boolean(recursive),
          bytes: Number(bytes) || 0,
          approvalId: approvalId ?? null,
          resultType: result?.type ?? null,
        },
        detail: { approvalId: approvalId ?? null, executedAt: nowIso() },
      });
    } catch (error) {
      log(`audit: could not record ${op} for ${relative}: ${error?.message ?? error}`);
    }
  }

  /**
   * PT-12 §3: read the Host-owned archived-session set ONCE per request so a
   * notes list with N notes performs one registry read, not N. The archive set
   * is owned by the Host workspace registry; a reduced composition (service or
   * `archivedSessionIds` missing/unreadable) reports `null` instead of failing.
   */
  function archivedSessionIdSet() {
    try {
      const registry = ctx.get('workspaceRegistry');
      // Read the possibly-cloning getter exactly once.
      const raw = registry?.archivedSessionIds;
      if (Array.isArray(raw)) return new Set(raw.map(String));
    } catch {
      /* reduced Host composition: no readable archive set */
    }
    return null;
  }

  /**
   * PT-12 §3: `archived` is a read-only derived field. Missing registry/archive
   * set (or a note without a session id) reads as `false`, never an error.
   */
  function noteArchivedFlag(sessionId, archivedIds = archivedSessionIdSet()) {
    const id = String(sessionId ?? '');
    if (!id || !archivedIds) return false;
    return archivedIds.has(id);
  }

  /** PT-12 §3: copy a public note and add the additive `archived` field. */
  function withArchivedNote(note, archivedIds) {
    if (!note || typeof note !== 'object') return note;
    return { ...note, archived: noteArchivedFlag(note.sessionId, archivedIds) };
  }

  /**
   * Best-effort archived state for `GET /notes/<id>/session`. The archive set is
   * owned by the Host workspace registry; the controller exposes commands only.
   * An unknown composition reports `null` instead of guessing.
   */
  function sessionArchivedState(sessionId) {
    const id = String(sessionId ?? '');
    if (!id) return null;
    // PT-12 §3: same single-read helper as the notes list/detail decoration.
    const archivedIds = archivedSessionIdSet();
    if (archivedIds) return archivedIds.has(id);
    try {
      const controller = ctx.get('workspaceController');
      if (Array.isArray(controller?.archivedSessionIds)) {
        return controller.archivedSessionIds.map(String).includes(id);
      }
    } catch {
      /* unknown archive state */
    }
    return null;
  }

  /**
   * PT-11 §5.5: archive/unarchive one note's real DSH session through the
   * Host `workspaceController` service. Missing service -> 503; a running-work
   * refusal keeps its stable `workspace/session-active` meaning as 409.
   */
  async function archiveNoteSession(documentId, noteId, { unarchive = false, stopActivity = false } = {}) {
    const located = await noteStore.locate(documentId, noteId);
    if (!located) throw structuredError(404, 'note-not-found', 'note not found', { noteId });
    const controller = ctx.get('workspaceController');
    const method = unarchive ? 'unarchiveSession' : 'archiveSession';
    if (!controller || typeof controller[method] !== 'function') {
      log(`notes: workspaceController.${method} is unavailable; note session archiving is disabled`);
      throw structuredError(
        503,
        'session-api-unavailable',
        'the Host workspaceController service is unavailable; note session archiving is disabled',
        { method, noteId, sessionId: located.sessionId },
      );
    }
    const request = {
      sessionId: located.sessionId,
      ...(unarchive ? {} : (stopActivity ? { stopActivity: true } : {})),
    };
    let result;
    try {
      result = await controller[method](request);
    } catch (error) {
      const hostCode = String(error?.code ?? '');
      const message = String(error?.message ?? error);
      const details = { hostCode: hostCode || null, noteId, sessionId: located.sessionId };
      if (hostCode === 'workspace/session-active') {
        throw structuredError(409, 'session-active', message, { ...details, ...(error?.details ?? {}) });
      }
      if (hostCode === 'session/not-found') {
        throw structuredError(404, 'session-not-found', message, { ...details, ...(error?.details ?? {}) });
      }
      if (hostCode === 'gateway/bad-request') {
        throw structuredError(400, 'session-invalid-request', message, { ...details, ...(error?.details ?? {}) });
      }
      throw structuredError(
        502,
        'session-archive-failed',
        `the Host workspaceController could not ${unarchive ? 'unarchive' : 'archive'} the note session: ${message}`,
        details,
      );
    }
    const archivedSessionIds = Array.isArray(result?.archivedSessionIds)
      ? result.archivedSessionIds.map(String)
      : null;
    const archived = unarchive !== true;
    try {
      await audit.append(documentId, {
        op: archived ? 'session.archive' : 'session.unarchive',
        actor: { kind: 'user' },
        policy: 'workspace-controller',
        target: { nodeIds: [located.noteId ?? noteId] },
        affected: {
          noteId,
          sessionId: located.sessionId,
          archived,
          stopActivity: archived && stopActivity,
          archivedCount: archivedSessionIds ? archivedSessionIds.length : null,
        },
        detail: { noteId, sessionId: located.sessionId },
      });
    } catch (error) {
      log(`audit: could not record ${archived ? 'session.archive' : 'session.unarchive'} for ${noteId}: ${error?.message ?? error}`);
    }
    return {
      ok: true,
      noteId,
      sessionId: located.sessionId,
      archived,
      archivedSessionIds,
    };
  }

  async function handleApi(req, res, url) {
    const method = String(req.method ?? 'GET').toUpperCase();
    const pathname = url.pathname;
    // ---- Environment: discovery, guided install and persisted overrides. ----
    // The Environment panel in the console reads and drives only these routes;
    // installation itself is limited to the plugin's own dependency manifest.
    if (pathname === '/paper-translator/api/env' && method === 'GET') {
      const refresh = String(url.searchParams.get('refresh') || '') === '1';
      try {
        const report = refresh ? await environment.refresh() : await environment.probe();
        return sendJson(res, 200, { ok: true, env: report });
      } catch (error) {
        return sendJson(res, 500, { ok: false, error: String(error?.message ?? error) });
      }
    }
    if (pathname === '/paper-translator/api/env/settings' && method === 'POST') {
      let payload;
      try {
        payload = JSON.parse((await readBody(req, 256 * 1024)).toString('utf8') || '{}');
      } catch (error) {
        return sendError(res, 400, `invalid JSON: ${error.message}`);
      }
      try {
        await environment.updateSettings(payload && typeof payload === 'object' ? payload : {});
        const report = await environment.refresh();
        return sendJson(res, 200, { ok: true, env: report });
      } catch (error) {
        return sendJson(res, Number(error?.status) || 400, {
          ok: false,
          error: String(error?.message ?? error),
          code: error?.code || '',
        });
      }
    }
    if (pathname === '/paper-translator/api/env/install' && method === 'POST') {
      let payload;
      try {
        payload = JSON.parse((await readBody(req, 256 * 1024)).toString('utf8') || '{}');
      } catch (error) {
        return sendError(res, 400, `invalid JSON: ${error.message}`);
      }
      try {
        const view = await environment.startInstall(payload && typeof payload === 'object' ? payload : {});
        return sendJson(res, 200, { ok: true, install: view });
      } catch (error) {
        const status = Number(error?.status) || (error?.code === 'env-install-busy' ? 409 : 400);
        return sendJson(res, status, {
          ok: false,
          error: String(error?.message ?? error),
          code: error?.code || '',
          install: environment.installStatus() || null,
        });
      }
    }
    if (pathname === '/paper-translator/api/env/install' && method === 'GET') {
      const view = environment.installStatus(url.searchParams.get('id') || undefined);
      return sendJson(res, 200, { ok: true, install: view || null });
    }
    if (pathname === '/paper-translator/api/env/install/cancel' && method === 'POST') {
      return sendJson(res, 200, { ok: true, install: environment.cancelInstall() || null });
    }
    // ---- PT-16 Model settings API: translation/note model routes, batching,
    // context budgets, note timeout and provider API keys. Values are persisted
    // in <stateRoot>/model-config.json; API key material lives only in the Host
    // credential store and is never returned to the browser.
    async function buildModelReport() {
      const report = await collectModelReport(ctx, modelSettings, {
        baseRoute: resolveRoute(ctx, config),
      });
      return { ok: true, version: 1, ...report };
    }
    function sendModelSettingsError(res, error) {
      const status = Number(error?.status);
      if (error instanceof ModelSettingsError || (Number.isFinite(status) && status >= 400 && status < 600)) {
        return sendJson(res, Number.isFinite(status) ? status : 400, {
          ok: false,
          code: error?.code || 'models/invalid-config',
          error: String(error?.message ?? error),
          errors: Array.isArray(error?.errors) ? error.errors : undefined,
        });
      }
      log(`models: request failed: ${error?.message ?? error}`);
      return sendError(res, 500, String(error?.message ?? error).slice(0, 1000));
    }
    function providerApiKeyRef(providerId) {
      const id = String(providerId ?? '').trim();
      if (!id) return null;
      try {
        return resolveApiKeyRef({
          provider: id,
          catalogProviders: collectCatalogProviders(ctx),
          configuredProfiles: collectConfiguredProfiles(ctx),
        });
      } catch (error) {
        log(`models: api-key ref resolution failed for ${id}: ${error?.message ?? error}`);
        return null;
      }
    }
    if (pathname === '/paper-translator/api/models' && method === 'GET') {
      try {
        return sendJson(res, 200, await buildModelReport());
      } catch (error) {
        return sendModelSettingsError(res, error);
      }
    }
    if (pathname === '/paper-translator/api/models' && method === 'PUT') {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (error) {
        return sendError(res, error.status ?? 400, error.message);
      }
      try {
        const saved = await modelSettings.save(body);
        let report;
        try {
          report = await buildModelReport();
        } catch (error) {
          log(`models: report after save failed: ${error?.message ?? error}`);
          report = { ok: true, version: 1, settings: saved.value };
        }
        return sendJson(res, 200, { ...report, changed: saved.changed });
      } catch (error) {
        return sendModelSettingsError(res, error);
      }
    }
    if (pathname === '/paper-translator/api/models/reset' && method === 'POST') {
      try {
        const saved = await modelSettings.reset();
        let report;
        try {
          report = await buildModelReport();
        } catch (error) {
          report = { ok: true, version: 1, settings: saved.value };
        }
        return sendJson(res, 200, { ...report, changed: saved.changed });
      } catch (error) {
        return sendModelSettingsError(res, error);
      }
    }
    if (pathname === '/paper-translator/api/models/api-key' && method === 'POST') {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (error) {
        return sendError(res, error.status ?? 400, error.message);
      }
      const provider = String(body?.provider ?? '').trim();
      const apiKey = typeof body?.apiKey === 'string' ? body.apiKey.trim() : '';
      if (!provider) return sendError(res, 400, 'provider is required');
      if (!apiKey) return sendError(res, 400, 'apiKey is required');
      const ref = providerApiKeyRef(provider);
      if (!ref || !ref.ref) {
        if (ref && ref.account) {
          return sendJson(res, 200, {
            ok: true,
            provider,
            account: true,
            apiKey: { configured: true, writable: false, ref: null, source: 'account', account: true },
          });
        }
        return sendJson(res, 400, {
          ok: false,
          code: 'models/no-api-key-ref',
          error: `provider "${provider}" does not declare an API-key reference; configure it in the DSH Models settings first`,
        });
      }
      const credentials = ctx.get('credentials');
      if (!credentials || typeof credentials.set !== 'function') {
        return sendError(res, 503, 'the Host credential store is unavailable');
      }
      try {
        await credentials.set(ref.ref, apiKey);
      } catch (error) {
        log(`models: storing the API key for ${provider} failed: ${error?.message ?? error}`);
        return sendJson(res, 400, {
          ok: false,
          code: 'models/api-key-rejected',
          error: String(error?.message ?? error).slice(0, 600),
        });
      }
      log(`models: API key stored for provider ${provider} (ref ${ref.ref})`);
      const report = await buildModelReport().catch(() => null);
      return sendJson(res, 200, {
        ok: true,
        provider,
        changed: true,
        ...(report ? { providers: report.providers } : {}),
      });
    }
    if (pathname === '/paper-translator/api/models/api-key' && method === 'DELETE') {
      const provider = String(url.searchParams.get('provider') ?? '').trim();
      if (!provider) return sendError(res, 400, 'provider is required');
      const ref = providerApiKeyRef(provider);
      if (!ref || !ref.ref) {
        return sendJson(res, 400, {
          ok: false,
          code: 'models/no-api-key-ref',
          error: `provider "${provider}" does not declare an API-key reference`,
        });
      }
      const credentials = ctx.get('credentials');
      if (!credentials || typeof credentials.unset !== 'function') {
        return sendError(res, 503, 'the Host credential store is unavailable');
      }
      try {
        await credentials.unset(ref.ref);
      } catch (error) {
        log(`models: clearing the API key for ${provider} failed: ${error?.message ?? error}`);
        return sendJson(res, 400, {
          ok: false,
          code: 'models/api-key-rejected',
          error: String(error?.message ?? error).slice(0, 600),
        });
      }
      log(`models: API key cleared for provider ${provider} (ref ${ref.ref})`);
      const report = await buildModelReport().catch(() => null);
      return sendJson(res, 200, {
        ok: true,
        provider,
        changed: true,
        ...(report ? { providers: report.providers } : {}),
      });
    }
    if (pathname === '/paper-translator/api/health' && method === 'GET') {
      // PT-16: make health reflect the stored model settings even on the very
      // first read after a plugin reload (load falls back to defaults on error).
      try {
        await modelSettings.load();
      } catch (error) {
        log(`health: model settings load failed: ${error?.message ?? error}`);
      }
      let vision = null;
      try {
        vision = await probeVisionCapability(ctx, modelSettings.translationRoute(resolveRoute(ctx, config)));
      } catch (error) {
        vision = { error: String(error?.message ?? error).slice(0, 1000) };
      }
      // Library counts are best-effort: health must answer even if the library
      // manifest is temporarily unreadable (the plugin itself is still up).
      let libraryCounts = { folders: 0, documents: 0 };
      try {
        const snapshot = await library.snapshot();
        libraryCounts = { folders: snapshot.folders.length, documents: snapshot.documents.length };
      } catch (error) {
        log(`health: could not read the material library: ${error.message}`);
      }
      return sendJson(res, 200, {
        ok: true,
        name: 'paper-translator',
        version: pluginVersion,
        workspace: workspaceRoot,
        // Absolute http origin of this Host's web server. The Harness desktop
        // page runs on dsh-app:// so a relative URL cannot be opened as a
        // system-browser window; the client uses this origin to build the
        // standalone workbench URL.
        origin: (() => {
          try {
            return ctx.get('webServer')?.getOrigin?.() ?? null;
          } catch {
            return null;
          }
        })(),
        // The standalone system-browser window has no Harness cookie. The
        // client mints a one-time launch URL per click through
        // `POST /api/workbench/launch`; health itself never carries a token.
        workbenchLaunch: { apiVersion: 1, nonceTtlMs: LAUNCH_NONCE_TTL_MS, sessionTtlMs: WORKBENCH_SESSION_TTL_MS },
        viewerState: true,
        // PT-07 §C1: process-local active view API (which paper is open in the
        // viewer). Memory only, reset by a plugin reload/process exit.
        activeView: { apiVersion: 1, persistent: false, scope: 'process' },
        // PT-20: process-local graph UI preferences (same reset semantics as the
        // active view: memory only, no file, no push channel).
        graphUiPrefs: { apiVersion: 1, persistent: false, scope: 'process', keys: ['skipDeleteConfirm'] },
        katex: true,
        targetLang: config.targetLang,
        provider: config.provider || null,
        model: config.model || null,
        pythonPath: environment.cachedReport()?.python?.path || config.pythonPath,
        // Environment contract: the client renders the readiness banner and the
        // Environment panel from the same report. `summary()` never probes (it
        // reports the cached result) so health stays fast.
        env: await environment.summary(),
        equationRepair: configuredEquationRepair,
        equationRepairModes: ['vision', 'all', 'auto', 'text'],
        qaMode: configuredQaMode,
        // Contract §4: the quality gate is part of the public health contract.
        qualityGate: {
          version: 1,
          modes: ['full', 'sample', 'off'],
          defaultMode: configuredQaMode,
          artifacts: ['qa-report.json', 'vision-equations.json'],
          blocksReadiness: true,
        },
        reasoningEffort: configuredReasoningEffort || null,
        stageReasoning: {
          inlineRepair: configuredInlineReasoning,
          equationRepair: configuredReasoningEffort || 'adapter-default',
          // PT-04: the vision fast path runs with low reasoning (a high budget
          // burned 8192 maxTokens before emitting text) and the page QA with high.
          equationVision: 'low',
          qaVision: 'high',
        },
        visionPipeline: {
          equationRebuild: true,
          pageQa: true,
          batchImagesPerRequest: 4,
          maxEquationRequests: 40,
          fallback: 'deterministic',
        },
        usageAccounting: true,
        batchApi: true,
        // Material library = independent viewer backend; document<->job
        // association is a read-only join over the job queue.
        libraryApi: true,
        library: {
          folders: libraryCounts.folders,
          documents: libraryCounts.documents,
          dir: relativeWorkspacePath(path.join(stateRoot, 'library')),
        },
        // B2: per-document workspaces + configurable docsRoot + file API.
        workspaceApi: true,
        docsRoot: await (async () => {
          try {
            const snapshot = await workspace.settingsSnapshot();
            return {
              root: snapshot.docsRootRelative,
              defaultRoot: snapshot.defaultDocsRootRelative,
            };
          } catch (error) {
            log(`health: could not read the document workspace settings: ${error.message}`);
            return null;
          }
        })(),
        // B4: document-scoped notes backed by real DSH sessions.
        notesApi: {
          version: 2,
          docScoped: true,
          sessions: true,
          approval: 'never',
          agentPreset: 'standard',
          harnessUrl: Boolean(ctx.get('webServer')?.getOrigin?.()),
          // PT-15: multi-file input plus post-turn naming/edge-label enrichment.
          attachments: true,
          attachmentLimit: MAX_ATTACHMENTS,
          naming: true,
          namingEvents: ['naming'],
          // PT-15 §4.1: original-article access (bounded block + 4 tools).
          article: true,
          // PT-19 §5: persistent per-note-root file memory. Static capability
          // metadata only — health never reads a document/note to advertise it.
          fileMemory: true,
          fileMemoryLimit: MAX_FILE_MEMORY_ENTRIES,
          // PT-16: the note-assistant model route + context budgets are
          // configurable from the Model settings tab.
          model: modelSettings.noteRoute(),
          modelConfigurable: true,
          contextBudgets: modelSettings.noteContextBudgets(),
          turnTimeoutMinutes: Math.round(modelSettings.noteTurnTimeoutMs() / 60000),
        },
        // PT-19 §5: static descriptor of the persistent file-memory layer
        // (storage route, prompt block, scope-local tools, graph artifact kind).
        fileMemoryApi: {
          version: 1,
          docScoped: true,
          noteScoped: true,
          route: 'library/documents/:docId/notes/:noteId/file-memory',
          methods: ['GET', 'POST', 'DELETE'],
          limit: MAX_FILE_MEMORY_ENTRIES,
          previewChars: MAX_FILE_MEMORY_PREVIEW_CHARS,
          context: 'file-memory',
          contextBudget: 'notes.context.attachments',
          tools: ['file_memory_list', 'file_memory_read'],
          artifactKind: 'file-memory',
          inheritance: 'child-notes-at-creation',
        },
        // PT-15 §4.1: static descriptor of the note-scoped article access layer
        // (bounded per-turn block + four scope-local tools). Reads no document.
        articleApi: {
          version: 1,
          docScoped: true,
          context: 'article-context',
          tools: [...ARTICLE_TOOL_NAMES],
          budget: modelSettings.noteContextBudgets().article,
          route: 'library/documents/:docId/article',
        },
        // B5: host-authoritative graph + snapshots + honest edge deltas.
        graphApi: {
          version: 1,
          docScoped: true,
          snapshots: 'sha256',
          graphPatchTool: 'agent-scoped',
          cycles: 'reference-only',
          // PT-11 §7: server-side mutation capability matrix. Static metadata
          // only — health must never read a document to advertise capabilities.
          mutations: {
            softDelete: true,
            restore: true,
            removeEdge: true,
            reparent: true,
            pruneKeep: true,
            // PT-20: permanent removal of an already-tombstoned node (+ edges).
            purge: true,
            policies: ['refuse', 'cascade', 'prune'],
            notesTombstone: true,
            audit: 'graph/audit.jsonl',
            agentScope: 'own-subtree',
          },
          // PT-12 §3: static UI capability descriptor for the live-graph client
          // (compact sidebar graph, live badges, graph mutations, audit panel,
          // deleted-tombstone toggle). Metadata only; no document is read.
          ui: {
            compact: true,
            liveStatus: true,
            mutations: ['removeNode', 'restoreNode', 'removeEdge', 'reparentNode', 'updateNode', 'updateEdge', 'purgeNode'],
            auditPanel: true,
            showDeleted: true,
            // PT-20: "don't ask again until restart" is a process-local host pref.
            prefs: ['skipDeleteConfirm'],
          },
          // PT-15: relationship labels on edges + the graph-console operations
          // (create node/edge from the graph, pop the graph out into its own
          // window, agent-filled naming). Static metadata only.
          labels: true,
          naming: true,
          autoLabelRoute: 'graph/auto-label',
          createOps: ['node', 'edge'],
          window: 'assets/graph-window.html',
          // PT-13 §3: static memory-injection budget + snapshot retention
          // metadata (never reads a document). `edgeInjection` names the NDJSON
          // event emitted before `session` for the explicit creation-time
          // selection block; `budget.edge` mirrors MAX_EDGE_CONTEXT_BYTES.
          context: {
            edgeInjection: 'edge-context',
            // PT-16: live values from the Model settings tab (note context budgets).
            budget: { ...modelSettings.noteContextBudgets() },
            snapshotRetention: 8,
          },
        },
        // PT-11 §7: append-only audit journal + bookkeeping file gateway.
        fileGateway: {
          version: 1,
          reserved: ['notes', 'graph', 'evidence'],
          approvals: ['write', 'delete', 'mkdir'],
          mode: 'mint-approve',
          ttlMs: 5 * 60 * 1000,
        },
        // PT-11 §7: note sessions use native Host workspaceController archiving;
        // this plugin never hard-deletes a session.
        sessionApi: {
          archive: true,
          unarchive: true,
          hardDelete: false,
          native: 'workspaceController',
        },
        // B6: document-level content-addressed evidence tree shared by all notes.
        evidenceApi: {
          version: 1,
          docScoped: true,
          blobs: 'sha256',
          tools: 'agent-scoped',
          citations: '[ev:<id>]',
        },
        renderCheck: true,
        // PT-16: live (non-sensitive) summary of the Model settings tab.
        modelsApi: await (async () => {
          const health = modelSettings.healthSummary();
          let catalogCounts = health.catalog;
          try {
            const live = await modelSettings.catalog();
            catalogCounts = {
              available: live?.available !== false,
              providers: Array.isArray(live?.providers) ? live.providers.length : 0,
              models: Array.isArray(live?.providers)
                ? live.providers.reduce((total, provider) => total
                  + (Array.isArray(provider.models) ? provider.models.length : 0), 0)
                : 0,
            };
          } catch (error) {
            log(`health: model catalog unavailable: ${error?.message ?? error}`);
          }
          return {
            version: 1,
            configurable: true,
            configFile: relativeWorkspacePath(path.join(stateRoot, 'model-config.json')),
            translation: { ...health.translation },
            notes: { ...health.notes },
            reasoningEfforts: Array.isArray(health.reasoningEfforts) ? [...health.reasoningEfforts] : ['', 'low', 'high', 'max'],
            presets: health.presets ? JSON.parse(JSON.stringify(health.presets)) : undefined,
            catalog: catalogCounts,
            apiKeys: {
              supported: Boolean(ctx.get('credentials')),
              providers: collectCatalogProviders(ctx).map((entry) => entry.provider),
            },
            // Static contract fields: `configured` reflects an explicit note
            // model; `applied` is not tracked by the Host (turns report it).
            noteModel: { configured: Boolean(modelSettings.noteRoute()?.provider), applied: false },
          };
        })(),
        toolTimeoutMs,
        // WORKBENCH-UX-03: one source of truth for the translation options the
        // console and the workbench initialize from (the per-task API keeps
        // accepting explicit overrides).
        defaults: {
          targetLang: TARGET_LANGS.includes(config.targetLang) ? config.targetLang : DEFAULTS.targetLang,
          maxTerms,
          equationRepair: configuredEquationRepair,
          qaMode: configuredQaMode,
          reasoningEffort: configuredReasoningEffort || null,
          translateReferences: Boolean(config.translateReferences),
        },
        // T5 contract §3: glossary v2 — model-decided term count (maxTerms=0),
        // one web search per term, display fields only (no confidence).
        glossaryApi: {
          version: 2,
          confidence: false,
          statusBadge: false,
          maxTerms: 'auto',
          displayFields: ['term', 'translation', 'domain', 'definition', 'usage', 'sources'],
          sources: { fields: ['title', 'url'], perTermMax: 4 },
          searchesPerTerm: 1,
        },
        // B8: skill dock. Code-writing skills are plugin-internal and are only
        // injected into the margin-note assistant (base: every turn; workflow:
        // code mode); the translation pipeline never loads them.
        // PT-07 §B1: injection is full-text and unlimited — every enabled skill
        // of the selected tiers is injected verbatim (no character/token budget,
        // no truncation). `budget: 0` uses the same 0 = unlimited convention as
        // glossary `maxTerms: 0`.
        notesSkills: await (async () => {
          let counts = { count: 0, base: 0, workflow: 0 };
          try {
            counts = await skillStore.summary();
          } catch (error) {
            log(`health: could not read the skill store: ${error?.message ?? error}`);
          }
          return {
            sealed: true,
            scope: 'plugin-internal',
            apiVersion: 2,
            editable: true,
            store: relativeWorkspacePath(path.join(stateRoot, 'skills')),
            count: counts.count,
            base: counts.base,
            workflow: counts.workflow,
            scopeTiers: { base: 'always', workflow: 'code-mode' },
            injection: 'full',
            budget: 0,
            injectionEvent: 'skill-context',
            previewApi: true,
            // PT-08 §H1: the note composer skill picker selects a set of
            // workflow skills per turn (`skills[]`); `null`/omitted = auto.
            selection: 'multi',
            maxSelected: MAX_SELECTED_SKILLS,
          };
        })(),
        // Reload probe for the universal-acceptance batch: HMR recomposition
        // must expose the current linked-package code generation.
        codegen: 'v1.25.1-inspector-stale-selection',
        vision,
        tokenProtected: true,
      });
    }
    // ---- B8 skills API: runtime skill store (list/detail/create/update/delete),
    // injection preview and built-in restore. Metadata only here; the full skill
    // text is returned by the detail/preview routes. Translation never calls it.
    const skillsBase = '/paper-translator/api/skills';
    if (pathname === skillsBase && method === 'GET') {
      try {
        const counts = await skillStore.summary();
        const status = await skillStore.status();
        const skills = (await skillStore.list())
          .sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0) || a.id.localeCompare(b.id))
          .map((skill) => skillStore.toSummary(skill));
        return sendJson(res, 200, {
          ok: true,
          apiVersion: 2,
          sealed: true,
          scope: 'plugin-internal',
          editable: true,
          store: { path: relativeWorkspacePath(path.join(stateRoot, 'skills')), exists: status.exists },
          tiers: { base: 'always', workflow: 'code-mode' },
          count: counts.count,
          base: counts.base,
          workflow: counts.workflow,
          skills,
        });
      } catch (error) {
        return sendError(res, error.status ?? 500, error.message);
      }
    }
    if (pathname === skillsBase && method === 'POST') {
      try {
        const body = await readJsonBody(req);
        const skill = await skillStore.create(body && typeof body === 'object' ? body : {});
        return sendJson(res, 200, { ok: true, skill: skillStore.toSummary(skill) });
      } catch (error) {
        return sendError(res, error.status ?? 500, error.message);
      }
    }
    if (pathname === `${skillsBase}/preview` && method === 'POST') {
      try {
        const body = await readJsonBody(req);
        // Same builder as the real per-turn injection: preview and reality can
        // never drift (text/bytes/skills/budget are identical for the same
        // state). PT-07 §B1: the block is full-text and unlimited — no character
        // budget, no truncation (budget.maxChars === 0, clipped === false).
        // PT-08 §H1: accepts the same `skills[]` multi-select as the messages
        // route ([] = no workflow skill, omitted = every enabled workflow skill).
        const context = await buildSkillContext(skillStore, { mode: body?.mode, skill: body?.skill, skills: body?.skills });
        return sendJson(res, 200, { ok: true, context });
      } catch (error) {
        return sendError(res, error.status ?? 400, error.message);
      }
    }
    if (pathname === `${skillsBase}/restore` && method === 'POST') {
      try {
        const body = await readJsonBody(req);
        const result = await skillStore.restore({ id: body?.id });
        return sendJson(res, 200, { ok: true, restored: result.restored });
      } catch (error) {
        return sendError(res, error.status ?? 400, error.message);
      }
    }
    const skillMatch = pathname.match(/^\/paper-translator\/api\/skills\/([^/]+)$/);
    if (skillMatch) {
      const skillId = decodePathSegment(skillMatch[1]);
      try {
        if (method === 'GET') {
          const skill = await skillStore.get(skillId);
          if (!skill) return sendError(res, 404, 'skill not found');
          return sendJson(res, 200, {
            ok: true,
            skill: {
              ...skillStore.toSummary(skill),
              content: skill.content,
              references: skill.references,
            },
          });
        }
        if (method === 'PATCH') {
          const body = await readJsonBody(req);
          const skill = await skillStore.update(skillId, body && typeof body === 'object' ? body : {});
          return sendJson(res, 200, { ok: true, skill: skillStore.toSummary(skill) });
        }
        if (method === 'DELETE') {
          const removed = await skillStore.remove(skillId);
          return sendJson(res, 200, { ok: true, removed });
        }
        return sendError(res, 405, 'method not allowed');
      } catch (error) {
        return sendError(res, error.status ?? 500, error.message);
      }
    }
    // ---- PT-07 §C1: active view = which paper is open, shared by the Harness
    // page and the standalone workbench window. Process-local memory only (see
    // the state comment above): GET returns the current view, PUT replaces it.
    if (pathname === '/paper-translator/api/active-view') {
      if (method === 'GET') return sendJson(res, 200, activeViewPayload());
      if (method === 'PUT') {
        let body;
        try {
          body = await readJsonBody(req, ACTIVE_VIEW_BODY_MAX_BYTES);
        } catch (error) {
          return sendError(res, /exceeds/.test(String(error?.message)) ? 413 : 400, error.message);
        }
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          return sendError(res, 400, 'active-view body must be a JSON object');
        }
        try {
          const docInput = readActiveViewId(body, 'docId');
          const jobInput = readActiveViewId(body, 'jobId');
          if (!docInput.provided && !jobInput.provided) {
            return sendError(res, 400, 'at least one of docId or jobId is required');
          }
          // PUT replaces the whole view: an omitted field is cleared. When both
          // are provided docId is the primary key and jobId is stored for the
          // workbench to follow; all-null/empty clears the view.
          const nextDocId = docInput.provided ? docInput.value : null;
          const nextJobId = jobInput.provided ? jobInput.value : null;
          const now = nowIso();
          const changed = nextDocId !== activeView.docId || nextJobId !== activeView.jobId;
          activeView.docId = nextDocId;
          activeView.jobId = nextJobId;
          if (!nextDocId && !nextJobId) activeView.at = null;
          else if (changed || !activeView.at) activeView.at = now;
          activeView.updatedAt = now;
          activeView.rev += 1;
          return sendJson(res, 200, activeViewPayload());
        } catch (error) {
          return sendError(res, error.status ?? 400, error.message);
        }
      }
      return sendError(res, 405, 'method not allowed');
    }
    // ---- PT-20 graph UI preferences: process-local toggles shared by every
    // graph surface of this plugin run ("本次启动不再提示" / "don't ask again until
    // restart"). Memory only; no push channel — clients GET on mount and PUT on
    // change, and a plugin reload simply resets the defaults.
    if (pathname === '/paper-translator/api/graph-ui-prefs' && method === 'GET') {
      return sendJson(res, 200, graphUiPrefsPayload());
    }
    if (pathname === '/paper-translator/api/graph-ui-prefs' && method === 'PUT') {
      let body;
      try {
        body = await readJsonBody(req, GRAPH_UI_PREFS_BODY_MAX_BYTES);
      } catch (error) {
        return sendError(res, /exceeds/.test(String(error?.message)) ? 413 : (error.status ?? 400), error.message);
      }
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return sendError(res, 400, 'graph-ui-prefs body must be a JSON object');
      }
      // Only the known boolean switch is accepted; a wrong type is a 400 and
      // never coerced, so a typo cannot silently disable the confirmation.
      if (typeof body.skipDeleteConfirm !== 'boolean') {
        return sendError(res, 400, 'skipDeleteConfirm must be a boolean');
      }
      graphUiPrefs.skipDeleteConfirm = body.skipDeleteConfirm === true;
      return sendJson(res, 200, graphUiPrefsPayload());
    }
    // ---- viewer state for the standalone workbench window: window geometry and
    // reader toggles shared across browser engines (Electron page <-> system
    // browser window). UI preference cache only; no document/job truth here.
    if (pathname === '/paper-translator/api/viewer-state' && method === 'GET') {
      try {
        const key = String(url.searchParams.get('key') || '').trim();
        if (key) return sendJson(res, 200, { ok: true, key, state: await viewerState.get(key) });
        return sendJson(res, 200, { ok: true, states: await viewerState.all() });
      } catch (error) {
        return sendError(res, error.status ?? 500, error.message);
      }
    }
    if (pathname === '/paper-translator/api/viewer-state' && method === 'PUT') {
      try {
        let body;
        try {
          body = await readJsonBody(req, 16 * 1024);
        } catch (error) {
          return sendError(res, /exceeds/.test(String(error?.message)) ? 413 : 400, error.message);
        }
        const key = String(body?.key ?? '');
        const state = await viewerState.set(key, body?.state);
        return sendJson(res, 200, { ok: true, key, state });
      } catch (error) {
        return sendError(res, error.status ?? 500, error.message);
      }
    }
    // ---- material library: independent viewer backend (folders / documents /
    // source-PDF streams). It shares the plugin state directory with the job
    // queue but never creates or mutates jobs. Placed before the /api/jobs
    // routes because job creation opts into a library document via `docId`.
    if (pathname === '/paper-translator/api/library' && method === 'GET') {
      try {
        return sendJson(res, 200, { ok: true, ...(await buildLibraryResponse()) });
      } catch (error) {
        return sendLibraryError(res, error);
      }
    }
    if (pathname === '/paper-translator/api/library/folders' && method === 'POST') {
      try {
        const body = await readJsonBody(req);
        const folder = await library.createFolder({
          name: body?.name,
          parentId: body?.parentId,
        });
        return sendJson(res, 200, { ok: true, folder });
      } catch (error) {
        return sendLibraryError(res, error);
      }
    }
    const libraryFolderMatch = pathname.match(/^\/paper-translator\/api\/library\/folders\/([^/]+)$/);
    if (libraryFolderMatch) {
      const folderId = decodePathSegment(libraryFolderMatch[1]);
      if (method === 'PATCH') {
        try {
          const body = await readJsonBody(req);
          const folder = await library.updateFolder(folderId, objectPatch(body, ['name', 'parentId']));
          return sendJson(res, 200, { ok: true, folder });
        } catch (error) {
          return sendLibraryError(res, error);
        }
      }
      if (method === 'DELETE') {
        try {
          const recursive = ['1', 'true', 'yes'].includes(String(url.searchParams.get('recursive') ?? '').toLowerCase());
          const result = await library.deleteFolder(folderId, { recursive });
          return sendJson(res, 200, { ok: true, removed: result.removed });
        } catch (error) {
          return sendLibraryError(res, error);
        }
      }
    }
    if (pathname === '/paper-translator/api/library/documents' && method === 'POST') {
      // Raw PDF body: the browser uploads the file bytes and passes the display
      // name / target folder in the query string.
      let body;
      try {
        body = await readBody(req, config.maxUploadBytes);
      } catch (error) {
        return sendError(res, 413, error.message);
      }
      try {
        const document = await library.addDocumentFromBuffer({
          name: url.searchParams.get('name') ?? '',
          bytes: body,
          folderId: url.searchParams.get('folderId'),
        });
        try {
          await workspace.ensureDocumentDirectory(document.id);
        } catch (error) {
          log(`workspace: could not prepare ${document.id}: ${error.message}`);
        }
        return sendJson(res, 200, { ok: true, document });
      } catch (error) {
        return sendLibraryError(res, error);
      }
    }
    if (pathname === '/paper-translator/api/library/import' && method === 'POST') {
      try {
        const body = await readJsonBody(req);
        const document = await library.importWorkspaceDocument({
          path: body?.path,
          folderId: body?.folderId,
        });
        try {
          await workspace.ensureDocumentDirectory(document.id);
        } catch (error) {
          log(`workspace: could not prepare ${document.id}: ${error.message}`);
        }
        return sendJson(res, 200, { ok: true, document });
      } catch (error) {
        return sendLibraryError(res, error);
      }
    }
    // ---- per-document workspace files (B2): list/upload/delete/mkdir, raw file
    // streams with Range, and Office->PDF previews. All paths stay inside the
    // document workspace; the library's `/file` route keeps serving the source.
    // PT-11 §4.1: mutations of the plugin-managed bookkeeping trees (`notes/`,
    // `graph/`, `evidence/`) require a consumed file approval first.
    const workspaceFilesMatch = pathname.match(
      /^\/paper-translator\/api\/library\/documents\/([^/]+)\/files(?:\/(mkdir|content|preview))?$/,
    );
    if (workspaceFilesMatch) {
      const workspaceDocId = decodePathSegment(workspaceFilesMatch[1]);
      const action = workspaceFilesMatch[2] ?? '';
      try {
        if (!action && method === 'GET') {
          return sendJson(res, 200, { ok: true, ...(await workspace.listFiles(workspaceDocId, url.searchParams.get('path'))) });
        }
        if (!action && method === 'POST') {
          let body;
          try {
            body = await readBody(req, config.maxUploadBytes);
          } catch (error) {
            return sendError(res, 413, error.message);
          }
          const targetPath = url.searchParams.get('path') ?? '';
          const approvalId = approvalIdFrom(req, url);
          const approved = await consumeFileApproval(workspaceDocId, 'write', targetPath, { approvalId });
          const saved = await workspace.writeFile(workspaceDocId, targetPath, body, { approvedReserved: approved.required });
          if (approved.required) {
            await recordFileMutation(workspaceDocId, 'file.write', targetPath, {
              bytes: body.length,
              approvalId: approved.approvalId,
              result: saved,
            });
          }
          return sendJson(res, 200, { ok: true, file: saved });
        }
        if (!action && method === 'DELETE') {
          const recursive = flagParam(url.searchParams.get('recursive'));
          const targetPath = url.searchParams.get('path') ?? '';
          const approvalId = approvalIdFrom(req, url);
          const approved = await consumeFileApproval(workspaceDocId, 'delete', targetPath, { recursive, approvalId });
          const removed = await workspace.deleteEntry(workspaceDocId, targetPath, { recursive, approvedReserved: approved.required });
          if (approved.required) {
            await recordFileMutation(workspaceDocId, 'file.delete', targetPath, {
              recursive,
              approvalId: approved.approvalId,
              result: removed,
            });
          }
          return sendJson(res, 200, { ok: true, removed });
        }
        if (action === 'mkdir' && method === 'POST') {
          const body = await readJsonBody(req);
          const targetPath = body?.path ?? '';
          const approvalId = approvalIdFrom(req, url);
          const approved = await consumeFileApproval(workspaceDocId, 'mkdir', targetPath, { approvalId });
          const folder = await workspace.makeDirectory(workspaceDocId, targetPath, { approvedReserved: approved.required });
          if (approved.required) {
            await recordFileMutation(workspaceDocId, 'file.mkdir', targetPath, {
              approvalId: approved.approvalId,
              result: folder,
            });
          }
          return sendJson(res, 200, { ok: true, folder });
        }
        if (action === 'content' && (method === 'GET' || method === 'HEAD')) {
          return await serveWorkspaceFile(req, res, url, workspaceDocId);
        }
        if (action === 'preview' && (method === 'GET' || method === 'HEAD')) {
          return await serveWorkspacePreview(req, res, url, workspaceDocId);
        }
        return sendError(res, 405, 'method not allowed');
      } catch (error) {
        return sendLibraryError(res, error);
      }
    }
    // ---- PT-11 §4.2 file approvals: mint a pending approval for one
    // bookkeeping mutation, approve/deny it, list the pending ones. Approving
    // never executes anything: the client replays the original file request with
    // the one-shot approval id in `X-PT-Approval` (or `?approval=`).
    const fileApprovalsMatch = pathname.match(
      /^\/paper-translator\/api\/library\/documents\/([^/]+)\/file-approvals(?:\/([^/]+)(?:\/(approve|deny))?)?$/,
    );
    if (fileApprovalsMatch) {
      const approvalsDocId = decodePathSegment(fileApprovalsMatch[1]);
      const approvalId = fileApprovalsMatch[2] ? decodePathSegment(fileApprovalsMatch[2]) : '';
      const approvalAction = fileApprovalsMatch[3] ?? '';
      try {
        if (!approvalId && method === 'GET') {
          const approvals = await gateway.list(approvalsDocId);
          return sendJson(res, 200, { ok: true, approvals });
        }
        if (!approvalId && method === 'POST') {
          const body = await readJsonBody(req);
          const minted = await gateway.mint(approvalsDocId, {
            op: body?.op,
            path: body?.path,
            recursive: body?.recursive,
            bytes: body?.bytes,
            actor: { kind: 'user' },
          });
          return sendJson(res, 200, { ok: true, approval: { ...minted, docId: approvalsDocId } });
        }
        if (approvalId && approvalAction && method === 'POST') {
          const body = await readJsonBody(req).catch(() => null);
          const decided = await gateway.decide(approvalsDocId, approvalId, {
            approve: approvalAction === 'approve',
            actor: body?.actor && typeof body.actor === 'object' ? body.actor : { kind: 'user' },
          });
          if (decided.status === 'unknown') {
            return sendJson(res, 404, { ok: false, code: 'approval-unknown', error: 'unknown file approval', details: { approvalId } });
          }
          return sendJson(res, 200, { ok: true, status: decided.status, approval: decided.approval });
        }
        return sendError(res, 405, 'method not allowed');
      } catch (error) {
        return sendLibraryError(res, error);
      }
    }
    // ---- workspace settings: the configurable docsRoot (B2 / D-6a). Only new
    // documents use a changed root; existing documents keep their recorded
    // workspace path in library.json.
    if (pathname === '/paper-translator/api/settings' && method === 'GET') {
      try {
        return sendJson(res, 200, { ok: true, workspace: workspaceRoot, settings: await workspace.settingsSnapshot() });
      } catch (error) {
        return sendLibraryError(res, error);
      }
    }
    if (pathname === '/paper-translator/api/settings' && method === 'PUT') {
      try {
        const body = await readJsonBody(req);
        const settings = await workspace.setDocsRoot(body?.docsRoot);
        return sendJson(res, 200, { ok: true, settings });
      } catch (error) {
        return sendLibraryError(res, error);
      }
    }
    // ---- B5 note graph: nodes/edges/snapshots/workScene. The host is the sole
    // writer; note sessions only submit schema-validated GraphPatches.
    /**
     * PT-13 §3: build the graph node workScene from the note metadata, its
     * workspace artifacts and the authoritative session transcript.
     *
     * The artifact list is bounded (≤40 entries, ≤4000 total name characters);
     * an over-limit list is trimmed by a deterministic prefix scan and the
     * warning is logged by the caller. `fallbackLastAssistant` keeps the
     * previous graph value when the transcript could not be read (G7: a failed
     * read must never overwrite the old lastAssistant with an empty string).
     */
    async function buildNoteWorkScene(docId, note, located, transcript, { fallbackLastAssistant = '' } = {}) {
      const artifacts = [];
      let artifactNameChars = 0;
      let artifactsTrimmed = false;
      try {
        const entries = await fsp.readdir(located.rootDir, { withFileTypes: true });
        for (const entry of entries) {
          if (!entry.isFile() || entry.name.startsWith('.')) continue;
          // Note metadata and the file-memory index are bookkeeping, not products.
          if (entry.name === 'root.json' || entry.name === FILE_MEMORY_META_FILE) continue;
          if (artifacts.length >= MAX_WORKSCENE_ARTIFACTS
            || artifactNameChars + entry.name.length > MAX_WORKSCENE_ARTIFACT_NAME_CHARS) {
            artifactsTrimmed = true;
            break;
          }
          const info = await fsp.stat(path.join(located.rootDir, entry.name)).catch(() => null);
          artifacts.push({ name: entry.name, bytes: info ? info.size : 0, kind: 'file' });
          artifactNameChars += entry.name.length;
        }
      } catch {
        /* no artifacts yet */
      }
      // PT-19 §5.2: file-memory entries are products of this node, so they ride
      // the same bounded workScene.artifacts list (kind `file-memory`) and become
      // visible to the graph node/query/context and the child-note data flow. A
      // name already present as a workspace file wins so the list stays unique.
      try {
        const memory = await fileMemory.list({ rootDir: located.rootDir, noteId: note.id });
        const fileNames = new Set(artifacts.map((artifact) => artifact.name));
        for (const entry of memory) {
          if (artifacts.length >= MAX_WORKSCENE_ARTIFACTS
            || artifactNameChars + entry.name.length > MAX_WORKSCENE_ARTIFACT_NAME_CHARS) {
            artifactsTrimmed = true;
            break;
          }
          if (fileNames.has(entry.name)) continue;
          artifacts.push({ name: entry.name, bytes: Number(entry.bytes) || 0, kind: 'file-memory' });
          fileNames.add(entry.name);
          artifactNameChars += entry.name.length;
        }
      } catch (error) {
        log(`graph: file-memory artifacts failed for ${note.id}: ${error?.message ?? error}`);
      }
      if (artifactsTrimmed) {
        log(`graph: workScene artifacts trimmed for ${note.id} (keeping ${artifacts.length} entries, ${artifactNameChars} name chars)`);
      }
      const messages = Array.isArray(transcript?.messages) ? transcript.messages : [];
      const lastAssistant = [...messages].reverse().find((message) => message && message.role === 'assistant');
      const fallback = String(fallbackLastAssistant ?? '').slice(0, 4000);
      return {
        objective: note.title || '',
        selection: note.seed ?? note.edge?.payload ?? null,
        artifacts,
        lastAssistant: lastAssistant ? String(lastAssistant.text ?? '').slice(0, 4000) : fallback,
      };
    }

    /**
     * PT-13 §3 (G7): one post-turn graph refresh. A tombstoned/missing note is
     * skipped (no transcript read, no workScene/snapshot/title refresh, so an
     * automatic post-turn sync can never resurrect a deleted node). When the
     * transcript read throws (or reports `{error}`), the current visible graph
     * node's stored workScene.lastAssistant is reused as the fallback instead of
     * being overwritten with an empty value.
     *
     * @returns {Promise<{skipped:string}|{located:object, synced:true}>}
     */
    async function syncGraphNote(docId, noteId) {
      const note = await noteStore.get(docId, noteId, { includeDeleted: true });
      if (!note) return { skipped: 'missing' };
      if (note.deleted === true) return { skipped: 'deleted' };
      const located = await noteStore.locate(docId, noteId);
      if (!located) return { skipped: 'missing' };
      let transcript = null;
      let transcriptError = null;
      try {
        transcript = await noteSessions.transcript({ sessionId: located.sessionId });
        if (transcript && transcript.error) transcriptError = String(transcript.error);
      } catch (error) {
        transcript = null;
        transcriptError = String(error?.message ?? error);
      }
      let fallbackLastAssistant = '';
      if (transcriptError) {
        // Contract §3: read the current *visible* graph node and keep its
        // stored reply; a missing/tombstoned node simply has no fallback.
        const existing = await graph.getNode(docId, note.id).catch(() => null);
        fallbackLastAssistant = String(existing?.workScene?.lastAssistant ?? '');
        log(`graph: transcript read failed for ${note.id}; keeping the previous lastAssistant (${transcriptError})`);
      }
      const workScene = await buildNoteWorkScene(docId, note, located, transcript, { fallbackLastAssistant });
      const synced = await graph.syncNode(docId, {
        id: note.id,
        rootId: note.kind === 'root' ? note.id : note.rootId,
        kind: note.kind,
        title: note.title,
        sessionId: note.sessionId,
        workScene,
      });
      // PT-13 §3: if a graph layer ever returns trim warnings for this scene,
      // surface them in the log (system maintenance, never an audit). The graph
      // module logs its own workScene clipping through `onTrim` as well.
      if (Array.isArray(synced?.warnings) && synced.warnings.length) {
        log(`graph: workScene trimmed for ${note.id}: ${synced.warnings.join('; ')}`);
      }
      if (synced?.skipped === 'deleted') return { skipped: 'deleted' };
      if (note.kind !== 'root' && note.parentId) {
        const parent = await noteStore.get(docId, note.parentId, { includeDeleted: true });
        if (parent && parent.deleted !== true) {
          // Ensure the parent node/snapshot exists but never overwrite its
          // workScene: the parent owns its own turns and explicit patches.
          await graph.ensureParentNode(docId, parent).catch(() => {});
          await graph.addChildEdge(docId, note.parentId, {
            id: note.id,
            rootId: note.rootId,
            title: note.title,
            sessionId: note.sessionId,
            edge: note.edge,
            seed: note.seed,
          }).catch((error) => {
            if (error && error.status !== 409) log(`graph: child edge failed for ${note.id}: ${error.message}`);
          });
        }
      }
      return { located, synced: true };
    }

    /**
     * PT-13 §3 (G7): controlled post-turn sync — 2 attempts with a 50ms
     * backoff; deleted/missing notes short-circuit. Never throws: a failure is
     * logged and returned so the `done` frame can report it honestly while the
     * NDJSON stream still ends normally.
     *
     * @returns {Promise<{ok:boolean, attempts:number, error?:string, skipped?:string}>}
     */
    async function syncGraphNoteReliably(docId, noteId) {
      let attempts = 0;
      let lastError = null;
      for (let index = 0; index < GRAPH_SYNC_ATTEMPTS; index += 1) {
        attempts += 1;
        try {
          const outcome = await syncGraphNote(docId, noteId);
          if (outcome?.skipped) return { ok: true, attempts, skipped: outcome.skipped };
          return { ok: true, attempts };
        } catch (error) {
          lastError = error;
          if (index + 1 < GRAPH_SYNC_ATTEMPTS) {
            await new Promise((resolve) => { setTimeout(resolve, GRAPH_SYNC_BACKOFF_MS); });
          }
        }
      }
      const message = String(lastError?.message ?? lastError).slice(0, 300);
      log(`graph: post-turn sync failed for ${noteId} after ${attempts} attempt(s): ${message}`);
      return { ok: false, attempts, error: message };
    }

    // PT-08 R2: old note titles (creation-time placeholders) are migrated lazily
    // inside the note store on list()/get(). After a persisted migration, mirror
    // the new title onto the graph node through the same GraphPatch path used by
    // UI renames. `syncNoteTitles:false` is required here: the note JSON was
    // already written with its derived seed/default source, and the patch's
    // default note-title sync would wrongly flip it to "manual". Best-effort:
    // a missing graph node / graph write failure only logs.
    async function syncMigratedNoteTitle(docId, migratedNote) {
      if (!migratedNote || !migratedNote.id || !migratedNote.title) return;
      try {
        await graph.applyPatch(docId, {
          ops: [{ op: 'updateNode', noteId: migratedNote.id, title: migratedNote.title }],
        }, { syncNoteTitles: false });
      } catch (error) {
        log(`graph: legacy-title sync failed for ${migratedNote.id}: ${error?.message ?? error}`);
      }
    }

    function graphToolDefinitions(docId, noteId) {
      return [
        {
          name: 'graph_patch',
          description: [
            'Submit a schema-validated GraphPatch for the current document note graph. The Host validates and applies it atomically and records one append-only audit entry per successful op.',
            'Ops: setWorkScene / updateNode / takeSnapshot / addEdge / addReference / updateEdge / removeEdge / reparentNode / removeNode / restoreNode.',
            'Edges may carry a short `label` (`addEdge` accepts it; `updateEdge {edgeId,label}` rewrites it) describing how the two nodes relate; the graph and the next parent-chain context read that label.',
            'Removal is a SOFT delete (tombstone): the node stays in graph.json and the note JSON for recovery, its descendants are not touched unless you pass policy:"cascade" or policy:"prune". A refused deletion of a node with children returns code graph/node-has-children; pass confirm:true and an explicit policy to proceed. Every destructive op needs confirm:true and, when asked, a short reason.',
            'Only use this tool when the user explicitly asked for the graph change. It is the ONLY legal way to change graph.json or the note tree: never edit graph.json, note JSON or the notes/ tree with write/pwsh/file tools.',
            'An agent can only modify its own subtree (itself and descendants); out-of-scope mutations are refused with graph/forbidden.',
          ].join(' '),
          parameters: {
            type: 'object',
            properties: {
              ops: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    op: {
                      type: 'string',
                      enum: [
                        'setWorkScene', 'updateNode', 'addEdge', 'addReference', 'updateEdge',
                        'removeNode', 'restoreNode', 'removeEdge', 'reparentNode', 'takeSnapshot',
                      ],
                    },
                    noteId: { type: 'string' },
                    from: { type: 'string' },
                    to: { type: 'string' },
                    parentId: { type: 'string' },
                    edgeId: { type: 'string' },
                    type: { type: 'string', enum: ['parent', 'branch', 'selection', 'quote', 'reply', 'reference', 'embed'] },
                    title: { type: 'string' },
                    label: { type: 'string' },
                    workScene: { type: 'object' },
                    delta: { type: 'object' },
                    transition: { type: 'object' },
                    tags: { type: 'array', items: { type: 'string' } },
                    // Soft-delete controls (removeNode / restoreNode / removeEdge / reparentNode).
                    confirm: { type: 'boolean' },
                    reason: { type: 'string' },
                    policy: { type: 'string', enum: ['refuse', 'cascade', 'prune'] },
                    keep: { type: 'array', items: { type: 'string' } },
                    includeDescendants: { type: 'boolean' },
                  },
                  required: ['op'],
                  additionalProperties: false,
                },
              },
            },
            required: ['ops'],
            additionalProperties: false,
          },
          output: {
            schema: { type: 'object' },
            render: (_args, value) => [{ type: 'text', text: JSON.stringify(value).slice(0, 4000) }],
          },
          execute: async (args) => graph.applyPatch(docId, args, {
            actorKind: 'agent',
            actorNoteId: noteId,
            requestId: `agent-${crypto.randomBytes(6).toString('hex')}`,
          }),
        },
        {
          name: 'graph_query',
          description: 'Query the current document note graph: walk parent/child/reference edges around a note and return nodes plus honest edge deltas. Tombstoned nodes and dangling/removed edges are hidden by default; set includeDeleted:true to inspect them (for recovery or repair).',
          parameters: {
            type: 'object',
            properties: {
              start: { type: 'string' },
              relation: { type: 'string', enum: ['out', 'in', 'both'] },
              depth: { type: 'integer' },
              includeDeleted: { type: 'boolean' },
            },
            additionalProperties: false,
          },
          output: {
            schema: { type: 'object' },
            render: (_args, value) => [{ type: 'text', text: JSON.stringify(value).slice(0, 4000) }],
          },
          execute: async (args) => {
            const result = await graph.query(docId, {
              start: args?.start || noteId,
              relation: args?.relation || 'both',
              depth: args?.depth || 2,
              includeDeleted: args?.includeDeleted === true,
            });
            return {
              start: result.start,
              includeDeleted: result.includeDeleted,
              nodes: result.nodes.map((node) => ({
                id: node.id,
                title: node.title,
                kind: node.kind,
                workScene: node.workScene,
                deleted: node.deleted === true,
              })),
              edges: result.edges.map((edge) => ({
                id: edge.id,
                from: edge.from,
                to: edge.to,
                type: edge.type,
                delta: edge.delta,
                checksum: edge.checksum,
                removed: edge.removed === true,
                dangling: edge.dangling === true,
              })),
            };
          },
        },
      ];
    }

    function evidenceToolDefinitions(docId, noteId) {
      return [
        {
          name: 'evidence_add',
          description: 'Add a text or workspace file to the document public evidence tree shared by all notes. Returns a content-addressed evidence id; the same payload is idempotent.',
          parameters: {
            type: 'object',
            properties: {
              kind: { type: 'string', enum: ['quote', 'file', 'web', 'note', 'derived', 'image'] },
              title: { type: 'string' },
              text: { type: 'string' },
              path: { type: 'string' },
              tags: { type: 'array', items: { type: 'string' } },
            },
            additionalProperties: false,
          },
          output: {
            schema: { type: 'object' },
            render: (_args, value) => [{ type: 'text', text: JSON.stringify(value).slice(0, 3000) }],
          },
          execute: async (args) => evidence.add(docId, {
            kind: args?.kind || 'quote',
            title: args?.title,
            text: typeof args?.text === 'string' ? args.text : undefined,
            path: typeof args?.path === 'string' ? args.path : undefined,
            tags: args?.tags,
            noteId,
            source: { noteId, sessionId: null, path: args?.path ?? null, quote: typeof args?.text === 'string' ? args.text.slice(0, 4000) : null },
          }),
        },
        {
          name: 'evidence_query',
          description: 'Query the document public evidence tree (shared by every note of this document) by id/text/tags/kind.',
          parameters: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              query: { type: 'string' },
              tags: { type: 'array', items: { type: 'string' } },
              kind: { type: 'string' },
              noteId: { type: 'string' },
            },
            additionalProperties: false,
          },
          output: {
            schema: { type: 'object' },
            render: (_args, value) => [{ type: 'text', text: JSON.stringify(value).slice(0, 4000) }],
          },
          execute: async (args) => evidence.query(docId, {
            id: args?.id,
            query: args?.query,
            tags: args?.tags,
            kind: args?.kind,
            noteId: args?.noteId,
          }),
        },
        {
          name: 'evidence_link',
          description: 'Link an evidence item to this/another note, or link two evidence items together (references may form cycles).',
          parameters: {
            type: 'object',
            properties: {
              from: { type: 'string' },
              to: { type: 'string' },
              evidenceId: { type: 'string' },
              noteId: { type: 'string' },
              relation: { type: 'string' },
            },
            additionalProperties: false,
          },
          output: {
            schema: { type: 'object' },
            render: (_args, value) => [{ type: 'text', text: JSON.stringify(value).slice(0, 3000) }],
          },
          execute: async (args) => evidence.link(docId, {
            from: args?.from,
            to: args?.to,
            evidenceId: args?.evidenceId,
            noteId: args?.noteId || noteId,
            relation: args?.relation,
          }),
        },
      ];
    }

    /**
     * PT-19 §5.2: scope-local file-memory tools for one note turn. Both are
     * agent-scoped: they only ever see entries visible to this note id, so an
     * agent can never read another note's files. `file_memory_read` returns text
     * inline (≤64KB) and, for binaries, metadata + the host path so the agent can
     * use its own file tools instead of dumping bytes into the context.
     */
    function fileMemoryToolDefinitions(docId, noteId) {
      const renderJson = (value) => [{ type: 'text', text: JSON.stringify(value).slice(0, 4000) }];
      return [
        {
          name: 'file_memory_list',
          description: 'List the persistent file-memory files of the current note node (files the user uploaded to this note, or that this node inherited from its parent at creation). Returns id/name/bytes/mime/createdAt, a short preview and the host path; use file_memory_read to read the content.',
          parameters: {
            type: 'object',
            properties: {},
            additionalProperties: false,
          },
          output: {
            schema: { type: 'object' },
            render: (_args, value) => renderJson(value),
          },
          execute: async () => {
            const located = await noteStore.locate(docId, noteId);
            if (!located) return { ok: false, reason: 'note-not-found', message: '当前随笔节点不存在。 / The current note does not exist.' };
            const memory = await fileMemory.list({ rootDir: located.rootDir, noteId });
            return {
              ok: true,
              count: memory.length,
              limit: fileMemory.maxEntries,
              memory: memory.map((entry) => ({
                id: entry.id,
                name: entry.name,
                bytes: entry.bytes,
                mime: entry.mime,
                createdAt: entry.createdAt,
                preview: String(entry.preview ?? '').slice(0, FILE_MEMORY_TOOL_PREVIEW_CHARS),
                path: entry.absolutePath,
              })),
            };
          },
        },
        {
          name: 'file_memory_read',
          description: 'Read one file-memory file of the current note by memoryId (from file_memory_list or the [file-memory] context block). Text files return up to 64KB of text; PDFs/images/other binaries return metadata plus a host path and instruct you to read the file with the file tools.',
          parameters: {
            type: 'object',
            properties: {
              memoryId: { type: 'string', description: 'Memory entry id, e.g. "mem-<uuid>" from file_memory_list.' },
            },
            required: ['memoryId'],
            additionalProperties: false,
          },
          output: {
            schema: { type: 'object' },
            render: (_args, value) => renderJson(value),
          },
          execute: async (args) => {
            const memoryId = typeof args?.memoryId === 'string' ? args.memoryId.trim() : '';
            if (!memoryId) return { ok: false, reason: 'missing-memory-id', message: 'file_memory_read 需要 memoryId 参数。 / file_memory_read requires memoryId.' };
            const located = await noteStore.locate(docId, noteId);
            if (!located) return { ok: false, reason: 'note-not-found', message: '当前随笔节点不存在。 / The current note does not exist.' };
            let found;
            try {
              found = await fileMemory.read({ rootDir: located.rootDir, noteId, memoryId });
            } catch (error) {
              if (error?.status === 400) {
                return { ok: false, reason: 'memory-not-found', message: String(error.message) };
              }
              throw error;
            }
            const entry = found.entry;
            const base = {
              id: entry.id,
              name: entry.name,
              bytes: entry.bytes,
              mime: entry.mime,
              createdAt: entry.createdAt,
              sha256: entry.sha256,
              path: found.absolutePath,
            };
            if (!found.exists) {
              return { ok: false, reason: 'file-missing', ...base, message: '记忆条目存在但文件已丢失。 / The memory entry exists but its file is missing.' };
            }
            if (!isTextualFile(entry.name, entry.mime)) {
              return {
                ok: true,
                binary: true,
                ...base,
                message: '二进制文件不内联文本；请用 read/pwsh 等文件工具按 path 读取。 / Binary file: read it with the file tools at `path`.',
              };
            }
            const head = await readFilePrefix(found.absolutePath, FILE_MEMORY_READ_MAX_BYTES);
            return {
              ok: true,
              binary: false,
              ...base,
              text: head.text,
              chars: head.text.length,
              truncated: head.truncated,
              readBytes: head.bytes,
            };
          },
        },
      ];
    }

    // Combined prompt context: skill injection (B8; PT-07 §B1 full text, no
    // character budget) + graph parent chain + the explicit creation-time
    // `[edge-context]` block (PT-13 §3 G4) + public evidence ids. Returns the
    // exact text plus the NDJSON events that describe the injected blocks; those
    // events are emitted before the `session` event, in the same order as the
    // parts they describe. PT-08 §H1: `skills` (multi-select) is passed to the
    // same builder the preview route uses, so preview and the real per-turn
    // `skill-context` event are byte-identical.
    async function notePromptContext(docId, noteId, { mode = 'chat', skill = null, skills } = {}) {
      const parts = [];
      const events = [];
      try {
        const skillContext = await buildSkillContext(skillStore, { mode, skill, skills });
        if (skillContext && skillContext.text) {
          parts.push(skillContext.text);
          events.push({
            type: 'skill-context',
            mode: skillContext.mode,
            skills: skillContext.skills,
            bytes: skillContext.bytes,
            text: skillContext.text,
            budget: skillContext.budget,
          });
        }
      } catch (error) {
        // The route validates mode/skill before the stream starts; a store read
        // failure must not abort the user's turn, so it only degrades context.
        log(`notes: skill context failed: ${error?.message ?? error}`);
      }
      try {
        const graphContext = await graph.contextFor(docId, noteId);
        if (graphContext && graphContext.text) {
          parts.push(graphContext.text);
          // PT-13 §3: describe the exact injected graph block (PT-13 §2 adds
          // `truncated`/`layers`/`droppedLayers` to the same return value).
          events.push({
            type: 'graph-context',
            bytes: Number.isFinite(graphContext.bytes) ? graphContext.bytes : Buffer.byteLength(graphContext.text, 'utf8'),
            truncated: graphContext.truncated === true,
          });
        }
      } catch (error) {
        log(`notes: graph context failed: ${error?.message ?? error}`);
      }
      // PT-15 §4.1: original-article access for this node. The block is a bounded
      // metadata + own-slice excerpt; the whole original text stays behind the
      // scope-local article tools (segment/read/search/outline). A document with
      // no completed translation gets no block and no event.
      try {
        const articleContext = await noteArticleContext(docId, noteId);
        if (articleContext && articleContext.text) {
          parts.push(articleContext.text);
          events.push({
            type: 'article-context',
            bytes: articleContext.bytes,
            truncated: articleContext.truncated === true,
            blockIds: Array.isArray(articleContext.blockIds) ? articleContext.blockIds : [],
            pages: Array.isArray(articleContext.pages) ? articleContext.pages : [],
          });
        }
      } catch (error) {
        log(`notes: article context failed: ${error?.message ?? error}`);
      }
      // PT-13 §3 (G4): honest first-turn injection of the selection the note was
      // created from. The block is built from the note's creation-time seed or
      // edge payload; a note without quote/text emits no block and no event. Its
      // metadata is recorded on the note JSON once (additive `edgeInjection`,
      // idempotent) so the UI/verifier can compare claim vs. reality.
      try {
        const note = await noteStore.get(docId, noteId, { includeDeleted: true });
        const edgeContext = buildEdgeContext(note, modelSettings.noteContextBudgets().edge);
        if (edgeContext) {
          parts.push(edgeContext.text);
          events.push({
            type: 'edge-context',
            bytes: edgeContext.bytes,
            truncated: edgeContext.truncated,
            chars: edgeContext.chars,
            source: edgeContext.source,
          });
          await noteStore.recordEdgeInjection(docId, noteId, {
            at: nowIso(),
            bytes: edgeContext.bytes,
            truncated: edgeContext.truncated,
            chars: edgeContext.chars,
            source: edgeContext.source,
          });
        }
      } catch (error) {
        // Best-effort: a missing note or a failed bookkeeping write only logs and
        // never blocks the user's turn or changes the injected text.
        log(`notes: edge context failed: ${error?.message ?? error}`);
      }
      // PT-15 §4.6: attachments uploaded into this note root's session cwd.
      try {
        const located = await noteStore.locate(docId, noteId);
        if (located) {
          const attachmentsContext = await noteAttachmentsContext(docId, located.rootId, located.rootDir);
          if (attachmentsContext && attachmentsContext.text) {
            parts.push(attachmentsContext.text);
            events.push({
              type: 'attachments-context',
              bytes: attachmentsContext.bytes,
              count: attachmentsContext.count,
              truncated: attachmentsContext.truncated === true,
            });
          }
        }
      } catch (error) {
        log(`notes: attachments context failed: ${error?.message ?? error}`);
      }
      // PT-19 §5.2: `[file-memory]` sits after `[attachments-context]` and before
      // the session/user turn. Its own try/catch keeps a memory read failure from
      // dropping the other prompt blocks (and vice versa).
      try {
        const located = await noteStore.locate(docId, noteId);
        if (located) {
          const memoryContext = await noteFileMemoryContext(noteId, located);
          if (memoryContext && memoryContext.text) {
            parts.push(memoryContext.text);
            events.push({
              type: 'file-memory',
              bytes: memoryContext.bytes,
              count: memoryContext.count,
              truncated: memoryContext.truncated === true,
            });
          }
        }
      } catch (error) {
        log(`notes: file-memory context failed: ${error?.message ?? error}`);
      }
      try {
        const evidenceContext = await evidence.contextFor(docId, noteId);
        if (evidenceContext && evidenceContext.text) {
          parts.push(evidenceContext.text);
        }
      } catch (error) {
        log(`notes: evidence context failed: ${error?.message ?? error}`);
      }
      if (!parts.length) return null;
      const text = parts.join('\n---\n');
      return { text, bytes: Buffer.byteLength(text, 'utf8'), events };
    }

    async function noteToolDefinitions(docId, noteId) {
      // PT-15 §4.1: scope-local article tools. `getArticle` re-resolves on every
      // call so a note turn that starts before the translation completes can
      // still read the article once it is ready; a missing article answers a
      // structured `article-not-ready` instead of throwing.
      const seed = await noteArticleSeed(docId, noteId).catch(() => null);
      return [
        ...graphToolDefinitions(docId, noteId),
        ...evidenceToolDefinitions(docId, noteId),
        // PT-19 §5.2: the persistent file memory visible to this note.
        ...fileMemoryToolDefinitions(docId, noteId),
        ...articleToolDefinitions({
          noteId,
          seed,
          getArticle: async () => {
            const article = await resolveDocumentArticle(docId);
            return article ? { index: article.index } : null;
          },
        }),
      ];
    }

    // The session log is the transcript truth; note JSON stores metadata/edges.
    const docNotesMatch = pathname.match(
      /^\/paper-translator\/api\/library\/documents\/([^/]+)\/notes(?:\/([^/]+))?(?:\/(messages|stop|session|attachments|file-memory)(?:\/(archive|unarchive))?)?$/,
    );
    if (docNotesMatch) {
      const notesDocId = decodePathSegment(docNotesMatch[1]);
      const noteId = docNotesMatch[2] ?? '';
      const action = docNotesMatch[3] ?? '';
      const subAction = docNotesMatch[4] ?? '';
      try {
        if (!noteId && method === 'GET') {
          // PT-08 R2: a normal list read performs no writes; only notes whose
          // legacy placeholder title is migrated on this read reach the callback.
          // PT-11 §3/§5.5: tombstones are filtered by default; includeDeleted=1
          // keeps them (with deleted/deletedAt) for recovery UI and graph repair.
          // PT-12 §3: one archive-set read decorates every root and child note of
          // this response with the additive, read-only `archived` flag.
          const includeDeleted = flagParam(url.searchParams.get('includeDeleted'));
          const archivedIds = archivedSessionIdSet();
          const listed = await noteStore.list(notesDocId, {
            includeDeleted,
            onMigrated: (migratedNote) => syncMigratedNoteTitle(notesDocId, migratedNote),
          });
          const roots = Array.isArray(listed.roots)
            ? listed.roots.map((root) => ({
              ...withArchivedNote(root, archivedIds),
              nodes: Array.isArray(root.nodes)
                ? root.nodes.map((node) => withArchivedNote(node, archivedIds))
                : root.nodes,
            }))
            : listed.roots;
          return sendJson(res, 200, { ok: true, ...listed, roots, includeDeleted, apiVersion: 2, approval: 'never' });
        }
        if (!noteId && method === 'POST') {
          const body = await readJsonBody(req);
          const isChild = Boolean(body?.parentId || body?.rootId);
          let created;
          try {
            if (isChild) {
              created = await noteStore.createNode(notesDocId, {
                rootId: body.rootId ?? body.parentId,
                parentId: body.parentId ?? body.rootId,
                title: body.title,
                seed: body.seed ?? null,
                edge: body.edge ?? null,
              });
            } else {
              created = await noteStore.createRoot(notesDocId, {
                title: body?.title,
                seed: body?.seed ?? null,
              });
            }
          } catch (error) {
            // PT-11 §3: a tombstoned parent refuses new children.
            if (error?.status === 409 && /parent note is deleted/.test(String(error?.message ?? ''))) {
              return sendJson(res, 409, {
                ok: false,
                code: 'note/parent-deleted',
                error: 'parent note is deleted',
                details: { parentId: body?.parentId ?? body?.rootId ?? null },
              });
            }
            throw error;
          }
          const located = await noteStore.locate(notesDocId, created.id);
          if (!located) return sendError(res, 500, 'note was created but cannot be located');
          let sessionError = null;
          try {
            await noteSessions.ensure({ sessionId: located.sessionId, cwd: located.rootDir });
          } catch (error) {
            sessionError = String(error?.message ?? error);
            log(`notes: session ensure failed for ${created.id}: ${sessionError}`);
          }
          // PT-19 §5.1: a child note inherits the parent's file memory before the
          // first graph sync, so the inherited entries are visible in the node's
          // workScene artifacts immediately. Metadata only — files are shared.
          // Best-effort: a failure is logged and never fails the create.
          if (isChild) {
            try {
              await fileMemory.inherit({
                rootDir: located.rootDir,
                parentNoteId: created.parentId ?? created.rootId,
                childNoteId: created.id,
              });
            } catch (error) {
              log(`file-memory: inherit failed for ${created.id}: ${error?.message ?? error}`);
            }
          }
          // B5: create/refresh the graph node + honest parent edge for this note.
          try {
            await syncGraphNote(notesDocId, created.id);
            // PT-15 §4.5: a node created from the graph console may carry the
            // user's natural-language relationship for its parent edge. Apply it
            // as an explicit user mutation (audited) once the edge exists.
            const relationLabel = isChild && typeof body?.edge?.label === 'string' ? body.edge.label.trim() : '';
            if (relationLabel) {
              const exported = await graph.exportGraph(notesDocId);
              const edge = Object.values(exported?.graph?.edges ?? {}).find((item) => item
                && item.to === created.id && item.removed !== true);
              if (edge) {
                await graph.applyPatch(notesDocId, {
                  ops: [{ op: 'updateEdge', edgeId: edge.id, label: relationLabel }],
                }, {
                  actorKind: 'user',
                  requestId: requestIdFrom(req),
                });
              }
            }
          } catch (error) {
            log(`graph: sync after note create failed for ${created.id}: ${error?.message ?? error}`);
          }
          return sendJson(res, 200, {
            ok: true,
            note: created,
            session: { sessionId: located.sessionId, cwd: located.rootDir, error: sessionError },
          });
        }
        if (noteId && !action && method === 'GET') {
          // PT-08 R2: lazy legacy-title migration happens in get(); mirror any
          // persisted migration onto the graph node (no-op for normal reads).
          // PT-11 §5.5: a tombstoned note is 404 by default; includeDeleted=1
          // returns the tombstone (deleted/deletedAt) for the recovery UI.
          const includeDeleted = flagParam(url.searchParams.get('includeDeleted'));
          const note = await noteStore.get(notesDocId, noteId, {
            includeDeleted,
            onMigrated: (migratedNote) => syncMigratedNoteTitle(notesDocId, migratedNote),
          });
          if (!note) return sendError(res, 404, 'note not found');
          // PT-12 §3: the detail note carries the same derived `archived` flag; a
          // root detail also decorates its children so both views agree.
          const archivedIds = archivedSessionIdSet();
          const decoratedNote = Array.isArray(note.nodes)
            ? {
              ...withArchivedNote(note, archivedIds),
              nodes: note.nodes.map((node) => withArchivedNote(node, archivedIds)),
            }
            : withArchivedNote(note, archivedIds);
          const located = await noteStore.locate(notesDocId, noteId);
          let transcript = { exists: false, messages: [] };
          try {
            transcript = await noteSessions.transcript({ sessionId: located.sessionId });
          } catch (error) {
            transcript = { exists: false, messages: [], error: String(error?.message ?? error) };
          }
          const origin = ctx.get('webServer')?.getOrigin?.() ?? '';
          const inspected = await noteSessions.inspect(located.sessionId).catch(() => null);
          // PT-15 §4.6: note-root attachments (multi-file input) are listed with
          // the note detail so the composer can restore its chips.
          let attachments = [];
          try {
            attachments = await listNoteAttachments(notesDocId, located.rootId, located.rootDir);
          } catch (error) {
            log(`notes: attachment listing failed for ${noteId}: ${error?.message ?? error}`);
          }
          // PT-19 §5.2: the persistent file memory visible to this note rides the
          // detail response for the composer's memory list. `path` is the host
          // absolute path (the same shape the attachments response exposes).
          let fileMemoryList = [];
          try {
            fileMemoryList = (await fileMemory.list({ rootDir: located.rootDir, noteId }))
              .map(({ absolutePath, ...entry }) => ({ ...entry, path: absolutePath }));
          } catch (error) {
            log(`notes: file-memory listing failed for ${noteId}: ${error?.message ?? error}`);
          }
          return sendJson(res, 200, {
            ok: true,
            includeDeleted,
            note: decoratedNote,
            transcript,
            attachments,
            fileMemory: fileMemoryList,
            session: {
              ...noteSessions.sessionInfo({ sessionId: located.sessionId, cwd: located.rootDir }),
              exists: Boolean(inspected),
              sessionId: located.sessionId,
              harnessUrl: origin ? `${origin}/` : '',
            },
          });
        }
        if (noteId && action === 'messages' && method === 'POST') {
          const body = await readJsonBody(req);
          const text = sampleText(body?.text, 60000).trim();
          if (!text) return sendError(res, 400, 'a message is required');
          // B8/PT-08 §H1: per-turn conversation mode (`chat` default | `code`)
          // and the optional workflow-skill selection: `skill` is the legacy
          // single id, `skills[]` is the multi-select set; providing both is a
          // 400. Validate before the NDJSON status line so a bad request stays a
          // plain 400 (not a 200 stream).
          let selection;
          try {
            selection = await assertSkillSelection(skillStore, { mode: body?.mode, skill: body?.skill, skills: body?.skills });
          } catch (error) {
            return sendError(res, error.status ?? 400, error.message);
          }
          const mode = selection.mode;
          const requestedSkill = selection.skill;
          const requestedSkills = selection.skills;
          const located = await noteStore.locate(notesDocId, noteId);
          if (!located) return sendError(res, 404, 'note not found');
          // PT-11 §0 G3: a tombstoned note accepts no new user turn. This must
          // stay a plain 409 JSON response before the NDJSON stream opens.
          if (located.deleted === true) {
            return sendJson(res, 409, {
              ok: false,
              code: 'note/deleted',
              error: 'note is deleted; restore it before sending messages',
              details: { noteId },
            });
          }
          if (noteSessions.isBusy(located.sessionId)) return sendError(res, 409, 'this note is already generating a reply');
          // PT-08 §H2: the first real user message names a node that still has an
          // automatic title (seed/default). Manual titles are never overwritten,
          // and a note that already had a real user turn (or whose auto title was
          // already derived from a message) keeps its title. Failures only log:
          // naming must never block the user's turn.
          try {
            const current = await noteStore.get(notesDocId, noteId);
            const autoNamed = Boolean(current)
              && current.titleSource !== 'manual'
              && current.titleSource !== 'message'
              && !current.autoTitleUpdatedAt;
            if (autoNamed) {
              const history = await noteSessions.transcript({ sessionId: located.sessionId }).catch(() => null);
              const hasUserTurn = Boolean(history
                && Array.isArray(history.messages)
                && history.messages.some((message) => message && message.role === 'user'));
              const title = singleLineTitle(text);
              if (!hasUserTurn && title) {
                const updated = await noteStore.updateTitle(notesDocId, noteId, title, {
                  source: 'message',
                  autoTitleUpdatedAt: new Date().toISOString(),
                });
                if (updated) {
                  // Keep the graph node title in step immediately; the post-turn
                  // sync below would fix it eventually, this makes it observable.
                  await syncGraphNote(notesDocId, noteId).catch((error) => {
                    log(`graph: title sync after auto-naming failed for ${noteId}: ${error?.message ?? error}`);
                  });
                }
              }
            }
          } catch (error) {
            log(`notes: automatic title update failed for ${noteId}: ${error?.message ?? error}`);
          }
          res.writeHead(200, {
            'Content-Type': 'application/x-ndjson; charset=utf-8',
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
          });
          const abort = new AbortController();
          const onClose = () => {
            if (!res.writableEnded) abort.abort();
          };
          // Use the response lifetime: req 'close' also fires once the request
          // body is consumed and is not a reliable client-disconnect signal.
          if (typeof res.on === 'function') res.on('close', onClose);
          const streamState = { assistantText: '' };
          const write = (payload) => {
            if (payload && payload.type === 'assistant-final') streamState.assistantText = String(payload.text ?? '');
            if (res.writableEnded) return;
            try {
              res.write(`${JSON.stringify(payload)}\n`);
            } catch {
              /* client gone */
            }
          };
          try {
            const result = await noteSessions.sendMessage(
              { sessionId: located.sessionId, cwd: located.rootDir },
              text,
              {
                onEvent: write,
                signal: abort.signal,
                // B5/B6: honest graph context + shared public evidence ids, and
                // scope-local graph/evidence tools for this agent only.
                contextProvider: () => notePromptContext(notesDocId, noteId, { mode, skill: requestedSkill, skills: requestedSkills }),
                toolProvider: () => noteToolDefinitions(notesDocId, noteId),
                // PT-16: apply the Model settings note-assistant model selection
                // (null = follow the DSH default; the Host applies it once per
                // distinct selection and reports the outcome additively).
                modelProvider: async () => {
                  await modelSettings.load().catch(() => null);
                  return modelSettings.noteRoute();
                },
              },
            );
            // B6: resolve [ev:<id>] citations against the document evidence tree.
            try {
              const citations = await evidence.resolveCitations(notesDocId, streamState.assistantText);
              if (citations.ids.length) write({ type: 'citations', ...citations });
            } catch (error) {
              log(`notes: citation resolution failed: ${error?.message ?? error}`);
            }
            // PT-13 §3 (G7): the post-turn graph refresh is a controlled await —
            // 2 attempts with a 50ms backoff — reported in the `done` frame
            // instead of a fire-and-forget setTimeout. A failed sync only logs
            // and still ends the NDJSON stream normally.
            const graphSync = await syncGraphNoteReliably(notesDocId, noteId);
            // PT-15 §4.7: rename the node with a one-line task summary and fill
            // the parent edge's relation label. Bounded and best-effort: a
            // failure/timeout is reported honestly but never fails the turn.
            let naming = null;
            try {
              naming = await enrichNodeNaming(notesDocId, noteId, { task: text, answer: streamState.assistantText });
              if (naming) write({ type: 'naming', ...naming });
            } catch (error) {
              log(`notes: post-turn naming failed for ${noteId}: ${error?.message ?? error}`);
            }
            write({ type: 'done', result, graphSync, naming });
          } catch (error) {
            write({ type: 'error', message: String(error?.message ?? error).slice(0, 1000), status: error?.status ?? null });
            // Keep the pre-PT-13 post-turn refresh on a failed turn too, but as
            // an awaited controlled sync (no detached timer). The failure is only
            // logged; a second error frame is never added for it.
            await syncGraphNoteReliably(notesDocId, noteId);
          } finally {
            if (typeof res.removeListener === 'function') res.removeListener('close', onClose);
            void noteStore.touch(notesDocId, noteId).catch(() => {});
            try { res.end(); } catch { /* ignore */ }
          }
          return;
        }
        // PT-15 §4.6: note-root attachments (multi-file input). The files live
        // under the root note's session cwd so the note agent's own file tools
        // can read them; listing/URLs reuse the document workspace read route.
        if (noteId && action === 'attachments') {
          const located = await noteStore.locate(notesDocId, noteId);
          if (!located) return sendError(res, 404, 'note not found');
          const dir = noteAttachmentsDir(located.rootDir);
          try {
            if (method === 'GET') {
              const attachments = await listNoteAttachments(notesDocId, located.rootId, located.rootDir);
              return sendJson(res, 200, { ok: true, attachments });
            }
            if (method === 'POST') {
              const name = sanitizeAttachmentName(url.searchParams.get('name'));
              if (!name) return sendError(res, 400, 'a valid attachment name is required');
              let body;
              try {
                body = await readBody(req, config.maxUploadBytes);
              } catch (error) {
                return sendError(res, 413, error.message);
              }
              if (!body || body.length === 0) return sendError(res, 400, 'empty attachment');
              const existing = await listNoteAttachments(notesDocId, located.rootId, located.rootDir);
              if (existing.length >= MAX_ATTACHMENTS && !existing.some((item) => item.name === name)) {
                return sendJson(res, 409, {
                  ok: false,
                  code: 'note/attachment-limit',
                  error: `this note already has ${MAX_ATTACHMENTS} attachments`,
                  details: { limit: MAX_ATTACHMENTS },
                });
              }
              await fsp.mkdir(dir, { recursive: true });
              const target = path.join(dir, name);
              if (!ensureInside(dir, target)) return sendError(res, 400, 'attachment path escapes the note directory');
              await fsp.writeFile(target, body);
              const attachments = await listNoteAttachments(notesDocId, located.rootId, located.rootDir);
              const attachment = attachments.find((item) => item.name === name)
                ?? { name, bytes: body.length, type: attachmentMimeType(name) };
              return sendJson(res, 200, { ok: true, attachment, count: attachments.length });
            }
            if (method === 'DELETE') {
              const name = sanitizeAttachmentName(url.searchParams.get('name'));
              if (!name) return sendError(res, 400, 'a valid attachment name is required');
              const target = path.join(dir, name);
              if (!ensureInside(dir, target)) return sendError(res, 400, 'attachment path escapes the note directory');
              await fsp.rm(target, { force: true });
              return sendJson(res, 200, { ok: true, removed: name });
            }
            return sendError(res, 405, 'method not allowed');
          } catch (error) {
            return sendLibraryError(res, error);
          }
        }
        // PT-19 §5.2: persistent file memory of one note. GET lists the entries
        // visible to this note; POST takes the raw body + `?name=` (same mode as
        // attachments; the per-file limit is the existing maxUploadBytes); DELETE
        // detaches `?memoryId=` (an inherited entry is only detached from this
        // note; the file is removed with its last reference). Every successful
        // mutation refreshes the graph node so workScene.artifacts reflect the
        // memory immediately; a sync failure is logged and never fails the upload.
        if (noteId && action === 'file-memory') {
          const located = await noteStore.locate(notesDocId, noteId);
          if (!located) return sendError(res, 404, 'note not found');
          try {
            const listMemory = async () => (await fileMemory.list({ rootDir: located.rootDir, noteId }))
              .map(({ absolutePath, ...entry }) => ({ ...entry, path: absolutePath }));
            const syncMemoryGraph = async (op) => {
              try {
                await syncGraphNote(notesDocId, noteId);
              } catch (error) {
                log(`graph: file-memory ${op} sync failed for ${noteId}: ${error?.message ?? error}`);
              }
            };
            if (method === 'GET') {
              const memory = await listMemory();
              return sendJson(res, 200, {
                ok: true,
                memory,
                count: memory.length,
                limit: fileMemory.maxEntries,
              });
            }
            if (method === 'POST') {
              let body;
              try {
                body = await readBody(req, config.maxUploadBytes);
              } catch (error) {
                return sendError(res, 413, error.message);
              }
              const added = await fileMemory.add({
                rootDir: located.rootDir,
                noteId,
                name: url.searchParams.get('name'),
                data: body,
                maxBytes: config.maxUploadBytes,
              });
              await syncMemoryGraph('upload');
              const memory = await listMemory();
              return sendJson(res, 200, {
                ok: true,
                entry: { ...added.entry, path: added.absolutePath },
                overwritten: added.overwritten,
                memory,
                count: memory.length,
                limit: fileMemory.maxEntries,
              });
            }
            if (method === 'DELETE') {
              const memoryId = url.searchParams.get('memoryId');
              const removed = await fileMemory.detach({ rootDir: located.rootDir, noteId, memoryId });
              await syncMemoryGraph('detach');
              const memory = await listMemory();
              return sendJson(res, 200, {
                ok: true,
                removed: memoryId,
                deleted: removed.deleted === true,
                memory,
                count: memory.length,
                limit: fileMemory.maxEntries,
              });
            }
            return sendError(res, 405, 'method not allowed');
          } catch (error) {
            return sendLibraryError(res, error);
          }
        }
        if (noteId && action === 'stop' && method === 'POST') {
          const located = await noteStore.locate(notesDocId, noteId);
          if (!located) return sendError(res, 404, 'note not found');
          const stopped = await noteSessions.stop({ sessionId: located.sessionId, cwd: located.rootDir });
          return sendJson(res, 200, { ok: true, ...stopped });
        }
        if (noteId && action === 'session' && method === 'GET') {
          const located = await noteStore.locate(notesDocId, noteId);
          if (!located) return sendError(res, 404, 'note not found');
          const origin = ctx.get('webServer')?.getOrigin?.() ?? '';
          const inspected = await noteSessions.inspect(located.sessionId).catch(() => null);
          return sendJson(res, 200, {
            ok: true,
            session: {
              ...noteSessions.sessionInfo({ sessionId: located.sessionId, cwd: located.rootDir }),
              exists: Boolean(inspected),
              harnessUrl: origin ? `${origin}/` : '',
              sessionId: located.sessionId,
              // PT-11 §5.5: best-effort archive state (null when the Host
              // composition exposes no readable archive set).
              archived: sessionArchivedState(located.sessionId),
            },
          });
        }
        // PT-11 §5.5 / §0 G4: note session archive/unarchive through the native
        // Host workspaceController; never a hard delete. Both are audited.
        if (noteId && action === 'session' && (subAction === 'archive' || subAction === 'unarchive') && method === 'POST') {
          let body = {};
          try {
            body = await readJsonBody(req);
          } catch (error) {
            return sendError(res, error.status ?? 400, error.message);
          }
          const result = await archiveNoteSession(notesDocId, noteId, {
            unarchive: subAction === 'unarchive',
            stopActivity: body?.stopActivity === true,
          });
          return sendJson(res, 200, result);
        }
        return sendError(res, 405, 'method not allowed');
      } catch (error) {
        return sendLibraryError(res, error);
      }
    }
    // PT-15 §4.1: read-only article metadata for UI reference jumps. Never
    // returns block bodies (agents use the scope-local tools); an untranslated
    // document answers `article:null` so the client can hide its entry point.
    const articleMatch = pathname.match(/^\/paper-translator\/api\/library\/documents\/([^/]+)\/article(?:\/(outline|segment))?$/);
    if (articleMatch) {
      const articleDocId = decodePathSegment(articleMatch[1]);
      const articleAction = articleMatch[2] ?? '';
      try {
        const outline = await noteArticleOutline(articleDocId);
        if (!outline) {
          return sendJson(res, 200, { ok: true, article: null, reason: 'article-not-ready' });
        }
        if (!articleAction || articleAction === 'outline') {
          return sendJson(res, 200, {
            ok: true,
            article: outline,
            apiVersion: 1,
            context: 'article-context',
            tools: [...ARTICLE_TOOL_NAMES],
          });
        }
        const articleNoteId = String(url.searchParams.get('noteId') ?? '');
        if (!articleNoteId) return sendError(res, 400, 'noteId is required for the article segment');
        const article = await resolveDocumentArticle(articleDocId);
        const seed = await noteArticleSeed(articleDocId, articleNoteId);
        const segment = segmentForSeed(article.index, seed);
        const rawSegmentBudget = Number(modelSettings.noteContextBudgets().article);
        const segmentBudget = rawSegmentBudget === 0
          ? Infinity
          : (rawSegmentBudget > 0 ? rawSegmentBudget : ARTICLE_CONTEXT_BUDGET_BYTES);
        const context = buildArticleContext(article.index, segment, { budget: segmentBudget });
        return sendJson(res, 200, { ok: true, segment: { ...segment, context: context?.text ?? '' } });
      } catch (error) {
        return sendLibraryError(res, error);
      }
    }
    // ---- B5 graph routes: summary/backfill, node detail, edge detail, patches,
    // queries, export. All paths are document-scoped and host-authoritative.
    const graphBaseMatch = pathname.match(/^\/paper-translator\/api\/library\/documents\/([^/]+)\/graph(?:\/(.*))?$/);
    if (graphBaseMatch) {
      const graphDocId = decodePathSegment(graphBaseMatch[1]);
      const rest = graphBaseMatch[2] ?? '';
      try {
        if (!rest && method === 'GET') {
          await graph.backfill(graphDocId);
          return sendJson(res, 200, { ok: true, graph: await graph.summary(graphDocId) });
        }
        if (rest === 'patches' && method === 'POST') {
          const body = await readJsonBody(req);
          await graph.backfill(graphDocId);
          // PT-11 §5.3: HTTP patches are user mutations (actorKind user) and
          // carry the client's correlation id into the audit journal.
          const result = await graph.applyPatch(graphDocId, body?.patch ?? body, {
            actorKind: 'user',
            requestId: requestIdFrom(req),
          });
          return sendJson(res, 200, { ok: true, ...result });
        }
        // PT-15 §4.4: one bounded model call that fills an empty relationship
        // label for an existing edge. The graph console calls this right after
        // creating an edge whose natural-language relation was left empty. A
        // model failure returns `generated:false` instead of blocking the edge.
        if (rest === 'auto-label' && method === 'POST') {
          const body = await readJsonBody(req).catch(() => null);
          const edgeId = decodePathSegment(String(body?.edgeId ?? ''));
          if (!edgeId) return sendError(res, 400, 'edgeId is required');
          await graph.backfill(graphDocId);
          const exported = await graph.exportGraph(graphDocId);
          const edge = exported?.graph?.edges?.[edgeId];
          if (!edge) return sendError(res, 404, 'graph edge not found');
          const existingLabel = String(edge.label ?? '').trim();
          if (existingLabel) {
            return sendJson(res, 200, { ok: true, edge: { id: edgeId, label: existingLabel }, generated: false, source: 'existing' });
          }
          const from = exported?.graph?.nodes?.[edge.from] ?? null;
          const to = exported?.graph?.nodes?.[edge.to] ?? null;
          // Gateway routes may require a session id on auxiliary calls; the child
          // node already owns a real note session, so reuse it.
          const toLocated = edge.to ? await noteStore.locate(graphDocId, edge.to).catch(() => null) : null;
          let label = null;
          let source = null;
          const text = await namingModelText(buildEdgeLabelRequest({
            parentTitle: from?.title ?? null,
            parentObjective: from?.workScene?.objective ?? null,
            childTitle: to?.title ?? null,
            childTask: to?.workScene?.objective ?? null,
            childAnswer: to?.workScene?.lastAssistant ?? null,
          }), NAMING_EDGE_TIMEOUT_MS, toLocated?.sessionId || null);
          if (text) {
            const parsed = parseEdgeLabel(text);
            if (parsed && parsed.label) {
              label = parsed.label;
              source = 'llm';
            }
          }
          if (!label) {
            label = fallbackEdgeLabel(from?.title ?? '', to?.title ?? '');
            source = label ? 'fallback' : null;
          }
          if (label) {
            await graph.applyPatch(graphDocId, {
              ops: [{ op: 'updateEdge', edgeId, label }],
            }, {
              actorKind: 'user',
              requestId: requestIdFrom(req),
            });
          }
          return sendJson(res, 200, {
            ok: true,
            edge: { id: edgeId, label: label ?? '' },
            generated: Boolean(label),
            source,
          });
        }
        if (!rest && method === 'POST') {
          const body = await readJsonBody(req);
          await graph.backfill(graphDocId);
          const result = await graph.applyPatch(graphDocId, body?.patch ?? body, {
            actorKind: 'user',
            requestId: requestIdFrom(req),
          });
          return sendJson(res, 200, { ok: true, ...result });
        }
        if (rest === 'export' && method === 'GET') {
          await graph.backfill(graphDocId);
          const exported = await graph.exportGraph(graphDocId);
          return sendJson(res, 200, { ok: true, ...exported });
        }
        if (rest === 'query' && method === 'GET') {
          const result = await graph.query(graphDocId, {
            start: url.searchParams.get('start') ?? '',
            relation: url.searchParams.get('relation') ?? 'out',
            depth: Number(url.searchParams.get('depth') ?? 2),
            includeDeleted: flagParam(url.searchParams.get('includeDeleted')),
          });
          return sendJson(res, 200, { ok: true, ...result });
        }
        // PT-11 §5.3: append-only mutation journal, newest→oldest with paging
        // (`limit`, `before` cursor) and an optional nodeId filter.
        if (rest === 'audit' && method === 'GET') {
          const result = await graph.auditRead(graphDocId, {
            limit: Number(url.searchParams.get('limit') ?? 50),
            before: url.searchParams.get('before') ?? null,
            nodeId: url.searchParams.get('nodeId') ?? null,
          });
          return sendJson(res, 200, { ok: true, ...result });
        }
        const nodeMatch = rest.match(/^nodes\/([^/]+)$/);
        if (nodeMatch && method === 'GET') {
          const nodeId = decodePathSegment(nodeMatch[1]);
          const includeDeleted = flagParam(url.searchParams.get('includeDeleted'));
          // PT-11 §2.2/§5.3: deleted nodes are 404 unless includeDeleted=1; the
          // incident edge lists use the same visibility rule.
          const node = await graph.getNode(graphDocId, nodeId, { includeDeleted });
          const { data } = await graph.load(graphDocId);
          const edgeVisible = (edge) => includeDeleted || graph.edgeVisible(data, edge);
          const incoming = Object.values(data.edges)
            .filter((edge) => edge.to === nodeId && edgeVisible(edge))
            .map((edge) => ({ ...edge }));
          const outgoing = Object.values(data.edges)
            .filter((edge) => edge.from === nodeId && edgeVisible(edge))
            .map((edge) => ({ ...edge }));
          return sendJson(res, 200, {
            ok: true,
            includeDeleted,
            node,
            incoming,
            outgoing,
            context: graph.formatContext(data, nodeId),
            snapshots: data.snapshots,
          });
        }
        const edgeMatch = rest.match(/^edges\/([^/]+)$/);
        if (edgeMatch && method === 'GET') {
          const edgeId = decodePathSegment(edgeMatch[1]);
          const includeDeleted = flagParam(url.searchParams.get('includeDeleted'));
          const edge = await graph.getEdge(graphDocId, edgeId, { includeDeleted });
          const { data } = await graph.load(graphDocId);
          const snapshotIds = [edge.baseSnapshot, edge.childSnapshot].filter(Boolean);
          const snapshots = {};
          for (const snapshotId of snapshotIds) if (data.snapshots[snapshotId]) snapshots[snapshotId] = data.snapshots[snapshotId];
          return sendJson(res, 200, { ok: true, includeDeleted, edge, snapshots });
        }
        return sendError(res, 405, 'method not allowed');
      } catch (error) {
        return sendLibraryError(res, error);
      }
    }
    // ---- B6 evidence tree routes: shared by every note of this document.
    const evidenceBaseMatch = pathname.match(/^\/paper-translator\/api\/library\/documents\/([^/]+)\/evidence(?:\/(.*))?$/);
    if (evidenceBaseMatch) {
      const evidenceDocId = decodePathSegment(evidenceBaseMatch[1]);
      const rest = evidenceBaseMatch[2] ?? '';
      try {
        if (!rest && method === 'GET') {
          return sendJson(res, 200, { ok: true, evidence: await evidence.summary(evidenceDocId) });
        }
        if (!rest && method === 'POST') {
          const body = await readJsonBody(req);
          let bytes;
          if (typeof body?.base64 === 'string' && body.base64.trim()) {
            bytes = Buffer.from(body.base64.trim(), 'base64');
          }
          const added = await evidence.add(evidenceDocId, {
            kind: body?.kind,
            title: body?.title,
            text: body?.text,
            bytes,
            path: body?.path,
            tags: body?.tags,
            noteId: body?.noteId,
            source: body?.source,
          });
          return sendJson(res, 200, { ok: true, ...added });
        }
        if (rest === 'export' && method === 'GET') {
          const exported = await evidence.exportTree(evidenceDocId);
          return sendJson(res, 200, { ok: true, ...exported });
        }
        if (rest === 'query' && method === 'GET') {
          const tags = String(url.searchParams.get('tags') ?? '').split(',').map((tag) => tag.trim()).filter(Boolean);
          const result = await evidence.query(evidenceDocId, {
            id: url.searchParams.get('id') ?? '',
            query: url.searchParams.get('query') ?? '',
            tags,
            kind: url.searchParams.get('kind') ?? '',
            noteId: url.searchParams.get('noteId') ?? '',
            limit: Number(url.searchParams.get('limit') ?? 100),
          });
          return sendJson(res, 200, { ok: true, ...result });
        }
        if (rest === 'links' && method === 'POST') {
          const body = await readJsonBody(req);
          const result = await evidence.link(evidenceDocId, {
            from: body?.from,
            to: body?.to,
            evidenceId: body?.evidenceId,
            noteId: body?.noteId,
            relation: body?.relation,
          });
          return sendJson(res, 200, { ok: true, ...result });
        }
        if (rest && !rest.includes('/') && method === 'GET') {
          const found = await evidence.get(evidenceDocId, decodePathSegment(rest));
          if (!found) return sendError(res, 404, 'evidence not found');
          return sendJson(res, 200, { ok: true, ...found });
        }
        return sendError(res, 405, 'method not allowed');
      } catch (error) {
        return sendLibraryError(res, error);
      }
    }
    const libraryDocumentMatch = pathname.match(/^\/paper-translator\/api\/library\/documents\/([^/]+)(\/file|\/preview)?$/);
    if (libraryDocumentMatch) {
      const documentId = decodePathSegment(libraryDocumentMatch[1]);
      const resource = libraryDocumentMatch[2] ?? '';
      const isFile = resource === '/file';
      if (isFile && (method === 'GET' || method === 'HEAD')) {
        try {
          return await serveLibraryDocument(req, res, url, documentId);
        } catch (error) {
          return sendLibraryError(res, error);
        }
      }
      if (resource === '/preview' && (method === 'GET' || method === 'HEAD')) {
        try {
          const resolved = await library.getDocument(documentId);
          if (!resolved) return sendError(res, 404, 'library document not found');
          const ext = path.extname(resolved.absolutePath).toLowerCase();
          if (ext === '.pdf') return await serveLibraryDocument(req, res, url, documentId);
          const cacheFile = await convertLibraryOfficePreview(documentId);
          const stat = await fsp.stat(cacheFile);
          return servePdfFile(req, res, cacheFile, stat.size);
        } catch (error) {
          return sendLibraryError(res, error);
        }
      }
      if (!isFile && method === 'GET') {
        try {
          const resolved = await library.getDocument(documentId);
          if (!resolved) return sendError(res, 404, 'library document not found');
          // Detail = stored record + read-only translation join + recent jobs.
          const enriched = library.enrich([resolved.document], jobs)[0];
          const related = library.relatedJobs(resolved.document, jobs).slice(0, 10).map(publicJobLite);
          const outputs = await workspace.outputFiles(documentId).catch(() => []);
          return sendJson(res, 200, {
            ok: true,
            document: enriched,
            translation: enriched.translation,
            jobs: related,
            workspace: {
              path: resolved.document.workspace ?? null,
              outputs,
            },
          });
        } catch (error) {
          return sendLibraryError(res, error);
        }
      }
      if (!isFile && method === 'PATCH') {
        try {
          const body = await readJsonBody(req);
          const document = await library.updateDocument(documentId, objectPatch(body, ['name', 'folderId']));
          return sendJson(res, 200, { ok: true, document });
        } catch (error) {
          return sendLibraryError(res, error);
        }
      }
      if (!isFile && method === 'DELETE') {
        try {
          const deleteWorkspace = ['1', 'true'].includes(String(url.searchParams.get('workspace') ?? '').toLowerCase());
          let workspaceRemoval = null;
          if (deleteWorkspace) workspaceRemoval = await workspace.deleteDocumentWorkspace(documentId);
          const document = await library.removeDocument(documentId);
          return sendJson(res, 200, {
            ok: true,
            removed: { docId: document.id, workspace: Boolean(workspaceRemoval) },
          });
        } catch (error) {
          return sendLibraryError(res, error);
        }
      }
    }
    if (pathname === '/paper-translator/api/pdfs' && method === 'GET') {
      const pdfs = listFilesRecursive(workspaceRoot, {
        maxDepth: 3,
        maxEntries: 600,
        filter: (file) => file.toLowerCase().endsWith('.pdf') && !file.includes(`${path.sep}${config.jobsDir}${path.sep}`) && !file.includes(`${path.sep}.dsh-paper-translator${path.sep}jobs`),
      }).map((file) => ({
        path: relativeWorkspacePath(file.path),
        name: file.name,
        bytes: file.bytes,
        mtime: file.mtime,
      }));
      pdfs.sort((a, b) => b.mtime - a.mtime);
      return sendJson(res, 200, { ok: true, pdfs: pdfs.slice(0, 240) });
    }
    if (pathname === '/paper-translator/api/upload' && method === 'POST') {
      const name = safeName(url.searchParams.get('name') ?? 'paper.pdf', 'paper.pdf');
      if (path.extname(name).toLowerCase() !== '.pdf') return sendError(res, 400, 'only .pdf uploads are accepted');
      let body;
      try {
        body = await readBody(req, config.maxUploadBytes);
      } catch (error) {
        return sendError(res, 413, error.message);
      }
      if (body.length === 0) return sendError(res, 400, 'empty upload');
      const target = path.join(uploadsRoot, `${randomId('upload')}-${name}`);
      await fsp.writeFile(target, body);
      return sendJson(res, 200, {
        ok: true,
        path: relativeWorkspacePath(target),
        name,
        bytes: body.length,
      });
    }
    // Experimental visual-reconstruction probe (2026-10-21 efficiency/cost
    // experiment). It reads equation crops from a finished (or extracting) job,
    // sends each crop to the configured vision model, and returns latency +
    // token usage + KaTeX validity. It never writes job artifacts.
    if (pathname === '/paper-translator/api/vision-probe' && method === 'POST') {
      let payload;
      try {
        payload = JSON.parse((await readBody(req, 1 * 1024 * 1024)).toString('utf8') || '{}');
      } catch (error) {
        return sendError(res, 400, `invalid JSON: ${error.message}`);
      }
      const job = jobs.get(String(payload.jobId ?? ''));
      if (!job) return sendError(res, 404, 'job not found');
      const extraction = await readJson(path.join(job.jobDir, 'extraction.json'));
      if (!extraction || !Array.isArray(extraction.blocks)) {
        return sendError(res, 409, 'job has no extraction.json yet');
      }
      const route = modelSettings.translationRoute(resolveRoute(ctx, config));
      const capability = await probeVisionCapability(ctx, route);
      if (!capability.supportsImage) {
        return sendJson(res, 200, {
          ok: false,
          error: 'the configured model route does not declare image input modality; visual reconstruction is unavailable',
          capability,
        });
      }
      let pricing = null;
      try {
        pricing = ctx.llm.imageRequestPricing?.(route.provider, route.model) ?? null;
      } catch {
        pricing = null;
      }
      const equationBlocks = extraction.blocks.filter((block) => block && block.kind === 'equation');
      const wantedIds = Array.isArray(payload.equationIds) ? payload.equationIds.map(String) : null;
      let targets = wantedIds?.length ? equationBlocks.filter((block) => wantedIds.includes(String(block.id))) : equationBlocks;
      const limit = Number(payload.limit) || 0;
      if (limit > 0) targets = targets.slice(0, Math.min(limit, 120));
      const maxTokens = clamp(Number(payload.maxTokens) || 2048, 256, 16384);
      const reasoningEffort = typeof payload.reasoningEffort === 'string' && payload.reasoningEffort.trim()
        ? payload.reasoningEffort.trim()
        : null;
      if (!targets.length) return sendJson(res, 409, 'no display equations with crops found in this job');
      const probeController = new AbortController();
      const results = [];
      for (const block of targets) {
        // Finished jobs clear math.image after model repair; the extractor's
        // crop is still in assets/, so fall back to its stable file name.
        const relative = String(block.math?.image ?? '').trim() || `assets/eq_${block.id}.png`;
        const file = ensureInside(job.jobDir, path.join(job.jobDir, relative));
        if (!file) {
          results.push({ id: block.id, error: 'equation crop path escapes the job directory' });
          continue;
        }
        let data;
        try {
          data = await fsp.readFile(file);
        } catch (error) {
          results.push({ id: block.id, error: `equation crop missing: ${error.message}` });
          continue;
        }
        try {
          const verdict = await reconstructEquationFromImage(ctx, route, {
            data,
            mediaType: 'image/png',
            name: `${block.id}.png`,
            page: block.page,
            number: String(block.math.number ?? ''),
            equationId: block.id,
            signal: probeController.signal,
            pricing,
            maxTokens,
            reasoningEffort,
            log: (line) => log(`[vision-probe] ${line}`),
          });
          results.push({
            ...verdict,
            // Comparison input only (never sent to the model): the text-layer
            // reconstruction already stored in the job's extraction.json.
            textLayerLatex: String(block.math.latex ?? '').slice(0, 800),
            textLayerConfidence: block.math.confidence ?? null,
            sameAsTextLayer: String(block.math.latex ?? '').trim() === verdict.latex,
          });
        } catch (error) {
          results.push({ id: block.id, page: block.page, error: String(error?.message ?? error).slice(0, 1200) });
        }
      }
      const probed = results.filter((entry) => !entry.error);
      const valid = probed.filter((entry) => entry.validation?.acceptable).length;
      const usage = probed.reduce((total, entry) => {
        total.inputTokens += Number(entry.usage?.inputTokens) || 0;
        total.outputTokens += Number(entry.usage?.outputTokens) || 0;
        total.latencyMs += Number(entry.latencyMs) || 0;
        total.uploadMs += Number(entry.uploadMs) || 0;
        total.imageBytes += Number(entry.image?.bytes) || 0;
        return total;
      }, { inputTokens: 0, outputTokens: 0, latencyMs: 0, uploadMs: 0, imageBytes: 0 });
      if (probed.length) {
        usage.avgLatencyMs = Math.round(usage.latencyMs / probed.length);
      }
      return sendJson(res, 200, {
        ok: true,
        experimental: true,
        jobId: job.id,
        capability,
        imagePricingDeclared: Boolean(pricing),
        maxTokens,
        reasoningEffort,
        equationCount: equationBlocks.length,
        probed: results.length,
        validity: `${valid}/${probed.length}`,
        usage,
        results,
      });
    }
    if (pathname === '/paper-translator/api/jobs' && method === 'GET') {
      const list = [...jobs.values()].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))).slice(0, 30).map(publicJob);
      return sendJson(res, 200, { ok: true, jobs: list });
    }
    if (pathname === '/paper-translator/api/jobs' && method === 'POST') {
      let payload;
      try {
        payload = JSON.parse((await readBody(req, 1 * 1024 * 1024)).toString('utf8') || '{}');
      } catch (error) {
        return sendError(res, 400, `invalid JSON: ${error.message}`);
      }
      try {
        const job = await createJob(payload);
        return sendJson(res, 200, { ok: true, job: publicJob(job) });
      } catch (error) {
        // Library-document resolution reports 400/404/413; path-based creation
        // keeps returning 400 exactly as before. A duplicate live translation is
        // a 409 that names the already-running job so the UI can select it.
        const status = Number(error?.status) || 400;
        if (status === 409 && error?.existingJobId) {
          return sendJson(res, 409, {
            ok: false,
            error: String(error?.message ?? error),
            existingJobId: String(error.existingJobId),
          });
        }
        if (error?.code || error?.details?.missing) {
          return sendJson(res, status, {
            ok: false,
            error: String(error?.message ?? error),
            code: error?.code || '',
            missing: Array.isArray(error?.details?.missing) ? error.details.missing : undefined,
          });
        }
        return sendError(res, status, error.message);
      }
    }
    const readerMatch = pathname.match(/^\/paper-translator\/api\/jobs\/([A-Za-z0-9-]+)\/reader$/);
    if (readerMatch && method === 'GET') {
      const job = jobs.get(readerMatch[1]);
      if (!job) return sendError(res, 404, 'job not found');
      try {
        return sendJson(res, 200, { ok: true, reader: await buildReaderModel(job) });
      } catch (error) {
        return sendError(res, error.status ?? 500, error.message);
      }
    }
    // Raw sentence alignment (also embedded in the reader model). Kept as its
    // own endpoint so tooling can validate the comparison data without pulling
    // the whole reader payload.
    const alignmentMatch = pathname.match(/^\/paper-translator\/api\/jobs\/([A-Za-z0-9-]+)\/alignment$/);
    if (alignmentMatch && method === 'GET') {
      const job = jobs.get(alignmentMatch[1]);
      if (!job) return sendError(res, 404, 'job not found');
      const alignment = await readJson(path.join(job.jobDir, 'alignment.json'));
      if (!alignment) return sendError(res, 404, 'alignment not ready');
      return sendJson(res, 200, { ok: true, alignment });
    }
    // B3: deterministic sentence alignment v2 (global ids + pair groups) and the
    // compact dual-pane compare model derived from it.
    const alignmentV2Match = pathname.match(/^\/paper-translator\/api\/jobs\/([A-Za-z0-9-]+)\/alignment-v2$/);
    if (alignmentV2Match && method === 'GET') {
      const job = jobs.get(alignmentV2Match[1]);
      if (!job) return sendError(res, 404, 'job not found');
      const alignment = await readJson(path.join(job.jobDir, 'alignment-v2.json'));
      if (!alignment) return sendError(res, 404, 'alignment v2 not ready');
      return sendJson(res, 200, { ok: true, alignment });
    }
    const compareModelMatch = pathname.match(/^\/paper-translator\/api\/jobs\/([A-Za-z0-9-]+)\/compare-model$/);
    if (compareModelMatch && method === 'GET') {
      const job = jobs.get(compareModelMatch[1]);
      if (!job) return sendError(res, 404, 'job not found');
      try {
        return sendJson(res, 200, { ok: true, model: await buildCompareModelForJob(job) });
      } catch (error) {
        return sendError(res, error.status ?? 500, error.message);
      }
    }
    const chatMatch = pathname.match(/^\/paper-translator\/api\/jobs\/([A-Za-z0-9-]+)\/notes\/([A-Za-z0-9-]+)\/chat$/);
    if (chatMatch && method === 'POST') {
      const job = jobs.get(chatMatch[1]);
      if (!job) return sendError(res, 404, 'job not found');
      return streamNoteChat(req, res, job, chatMatch[2]);
    }
    const noteMatch = pathname.match(/^\/paper-translator\/api\/jobs\/([A-Za-z0-9-]+)\/notes(?:\/([A-Za-z0-9-]+))?$/);
    if (noteMatch) {
      const job = jobs.get(noteMatch[1]);
      if (!job) return sendError(res, 404, 'job not found');
      const noteId = noteMatch[2];
      try {
        const notes = await loadNotes(job);
        if (!noteId && method === 'GET') {
          return sendJson(res, 200, { ok: true, notes });
        }
        if (!noteId && method === 'POST') {
          const body = await readJsonBody(req);
          const title = sampleText(body.title, 200).trim();
          const text = sampleText(body.body, 12000);
          const quote = sampleText(body.quote, 6000);
          const blockId = body.blockId ? sampleText(body.blockId, 80) : '';
          const parentId = body.parentId ? sampleText(body.parentId, 80) : null;
          if (!title && !text && !quote) return sendError(res, 400, 'a note needs a title, body, or quote');
          if (parentId && !notes.some((note) => note.id === parentId)) return sendError(res, 400, 'parent note not found');
          if (notes.length >= 240) return sendError(res, 409, 'note tree is full for this job');
          const note = {
            id: randomId('note'),
            parentId: parentId || null,
            title: title || (quote ? quote.slice(0, 60) : '随笔'),
            body: text,
            quote,
            blockId,
            createdAt: nowIso(),
            updatedAt: nowIso(),
            thread: [],
          };
          notes.push(note);
          await saveNotes(job);
          return sendJson(res, 200, { ok: true, note });
        }
        if (noteId && method === 'GET') {
          const note = notes.find((item) => item.id === noteId);
          if (!note) return sendError(res, 404, 'note not found');
          return sendJson(res, 200, { ok: true, note });
        }
        if (noteId && method === 'PATCH') {
          const note = notes.find((item) => item.id === noteId);
          if (!note) return sendError(res, 404, 'note not found');
          const body = await readJsonBody(req);
          if (typeof body.title === 'string') note.title = sampleText(body.title, 200);
          if (typeof body.body === 'string') note.body = sampleText(body.body, 12000);
          if (typeof body.quote === 'string') note.quote = sampleText(body.quote, 6000);
          if (typeof body.blockId === 'string') note.blockId = sampleText(body.blockId, 80);
          if (Object.hasOwn(body, 'parentId')) {
            const parentId = body.parentId ? sampleText(body.parentId, 80) : null;
            if (parentId === note.id) return sendError(res, 400, 'a note cannot parent itself');
            if (parentId && !notes.some((item) => item.id === parentId)) return sendError(res, 400, 'parent note not found');
            note.parentId = parentId;
          }
          note.updatedAt = nowIso();
          await saveNotes(job);
          return sendJson(res, 200, { ok: true, note });
        }
        if (noteId && method === 'DELETE') {
          const before = notes.length;
          job._notes = notes.filter((note) => note.id !== noteId);
          await saveNotes(job);
          return sendJson(res, 200, { ok: true, deleted: job._notes.length !== before });
        }
      } catch (error) {
        return sendError(res, error.status ?? 500, error.message);
      }
    }
    // ---- batch API: group serial jobs, report progress + usage, cancel/resume
    if (pathname === '/paper-translator/api/batches' && method === 'GET') {
      const list = [...batches.values()]
        .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
        .slice(0, 20)
        .map((batch) => {
          const summary = batchSummary(batch);
          return {
            id: batch.id,
            label: batch.label,
            status: summary.status,
            counts: summary.counts,
            createdAt: batch.createdAt,
            updatedAt: batch.updatedAt,
          };
        });
      return sendJson(res, 200, { ok: true, batches: list });
    }
    if (pathname === '/paper-translator/api/batches' && method === 'POST') {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (error) {
        return sendError(res, 400, `invalid JSON: ${error.message}`);
      }
      try {
        const { batch, errors } = await createBatch(body);
        return sendJson(res, 200, { ok: true, batch: { id: batch.id, label: batch.label }, errors, summary: batchSummary(batch) });
      } catch (error) {
        return sendError(res, 400, error.message);
      }
    }
    const batchMatch = pathname.match(/^\/paper-translator\/api\/batches\/([A-Za-z0-9-]+)(\/cancel|\/resume)?$/);
    if (batchMatch) {
      const batch = batches.get(batchMatch[1]);
      if (!batch) return sendError(res, 404, 'batch not found');
      if (batchMatch[2] && method === 'POST') {
        if (batchMatch[2] === '/cancel') {
          await cancelBatch(batch);
          return sendJson(res, 200, { ok: true, action: 'cancel', summary: batchSummary(batch) });
        }
        const result = await resumeBatch(batch);
        return sendJson(res, 200, {
          ok: true,
          action: 'resume',
          created: result.created,
          errors: result.errors,
          summary: batchSummary(batch),
        });
      }
      if (!batchMatch[2] && method === 'GET') {
        return sendJson(res, 200, {
          ok: true,
          batch: {
            id: batch.id,
            label: batch.label,
            createdAt: batch.createdAt,
            updatedAt: batch.updatedAt,
            options: batch.options,
          },
          summary: batchSummary(batch),
        });
      }
    }
    const jobMatch = pathname.match(/^\/paper-translator\/api\/jobs\/([A-Za-z0-9-]+)(\/cancel)?$/);
    if (jobMatch) {
      const job = jobs.get(jobMatch[1]);
      if (!job) return sendError(res, 404, 'job not found');
      if (jobMatch[2] && method === 'POST') {
        job.controller.abort(new Error('cancelled by user'));
        const state = queue.indexOf(job);
        if (state !== -1) queue.splice(state, 1);
        if (job.status === 'queued') settle(job, 'cancelled', { message: 'Cancelled', error: 'cancelled by user' });
        return sendJson(res, 200, { ok: true, job: publicJob(job) });
      }
      // Per-job delete (B7 queue UX): only settled jobs; a queued/running job
      // must be cancelled first. Removes the record + job directory and clears
      // batch references; document-workspace outputs are preserved.
      if (!jobMatch[2] && method === 'DELETE') {
        if (['queued', 'running'].includes(job.status)) {
          return sendError(res, 409, 'cancel it before deleting');
        }
        try {
          const removed = await deleteJobRecord(job);
          return sendJson(res, 200, { ok: true, removed });
        } catch (error) {
          return sendError(res, error.status ?? 500, error.message);
        }
      }
      if (!jobMatch[2] && method === 'GET') return sendJson(res, 200, { ok: true, job: publicJob(job) });
    }
    return sendError(res, 404, 'unknown paper-translator API route');
  }

  async function handleRequest(req, res, peer) {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
    try {
      if (!url.pathname.startsWith(ROUTE_PREFIX)) return sendError(res, 404, 'not found');
      if (url.pathname.startsWith('/paper-translator/assets/')) return await serveAsset(req, res, url.pathname);
      if (url.pathname === '/paper-translator/api/file') {
        if (!checkOrigin(req)) return sendError(res, 403, 'cross-site request refused');
        if (!isAuthenticated(req, peer)) return sendError(res, 401, 'missing or invalid paper-translator authentication');
        return await serveFile(req, res, url);
      }
      if (url.pathname === WORKBENCH_LAUNCH_PATH) {
        if (!checkOrigin(req)) return sendError(res, 403, 'cross-site request refused');
        if (String(req.method ?? 'GET').toUpperCase() !== 'POST') return sendError(res, 405, 'method not allowed');
        // A workbench session cookie or a file-link query token must never
        // mint another launch: only the Harness page (Peer) or a token header.
        if (!canMintWorkbenchLaunch(req, peer)) return sendError(res, 401, 'missing or invalid paper-translator authentication');
        let origin = '';
        try {
          origin = ctx.get('webServer')?.getOrigin?.() ?? '';
        } catch (error) {
          log(`workbench launch: web server origin unavailable: ${error?.message ?? error}`);
          origin = '';
        }
        if (typeof origin !== 'string' || !/^https?:\/\/[^/]+$/i.test(origin)) {
          if (origin) log(`workbench launch: unexpected web server origin shape: ${typeof origin}`);
          return sendError(res, 503, 'web server origin unavailable');
        }
        const target = new URL(`${origin}${WORKBENCH_HTML_PATH}`);
        target.searchParams.set('launch', issueLaunchNonce());
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ ok: true, url: target.toString(), expiresInMs: LAUNCH_NONCE_TTL_MS }));
        return;
      }
      if (url.pathname.startsWith('/paper-translator/api/')) {
        if (!checkOrigin(req)) return sendError(res, 403, 'cross-site request refused');
        if (!isAuthenticated(req, peer)) return sendError(res, 401, 'missing or invalid paper-translator authentication');
        return await handleApi(req, res, url);
      }
      return sendError(res, 404, 'not found');
    } catch (error) {
      log(`HTTP error: ${error?.stack ?? error}`);
      if (!res.headersSent) sendError(res, 500, error?.message ?? String(error));
      else res.end();
    }
  }

  // The carrier matches a prefix literally (`pathname === prefix ||
  // pathname.startsWith(`${prefix}/`)`), so registering the trailing-slash form
  // would create a double-slash test and never match requests.
  // `auth: routeAuth` keeps Harness-page requests on the carrier's Peer
  // admission and lets assets and plugin-credentialed requests in anonymously.
  ctx.effect(() => ctx.webServer.register({ kind: 'prefix', path: '/paper-translator', handler: handleRequest, auth: routeAuth }), 'paper-translator routes');

  // Workbench launch nonces and sessions die with this plugin instance: a
  // reload revokes every open standalone workbench (it shows "reopen from the
  // Harness plugin").
  ctx.effect(() => () => {
    launchNonces.clear();
    workbenchSessions.clear();
  }, 'paper-translator workbench sessions');

  // Per-instance request token for pages where the shell runs tapIndex (Web
  // GUI): the UI sends it in a header, so a random website cannot drive jobs
  // through loopback CSRF. Desktop never runs tapIndex; there the carrier Peer
  // authenticates. The separate file-link token only authenticates `?token=`
  // on the two file-stream routes. Static KaTeX assets stay public.
  ctx.effect(() => ctx.webServer.tapIndex((html) => {
    const marker = 'window.__DSH_PAPER_TRANSLATOR_TOKEN__';
    const script = `<script>${marker}=${JSON.stringify(token)};window.__DSH_PAPER_TRANSLATOR_FILE_TOKEN__=${JSON.stringify(fileToken)};window.__DSH_PAPER_TRANSLATOR_BASE__="/paper-translator/";</script>`;
    // The token rotates on every apply (plugin reload). The index HTML handed
    // to this transform can already carry an older assignment, so replace only
    // our own bootstrap instead of leaving a stale token in front; preserve
    // unrelated page markup and keep the token out of the URL.
    const escapedMarker = marker.replace(/[.*+?^${}()|[\[\]\\]/g, '\\$&');
    const existing = new RegExp(`<script>\\s*${escapedMarker}=[\\s\\S]*?;window\\.__DSH_PAPER_TRANSLATOR_BASE__=[\\"']/paper-translator/[\\"'];?\\s*</script>`);
    if (existing.test(html)) return html.replace(existing, script);
    return html.includes('</head>') ? html.replace('</head>', `${script}</head>`) : `${script}${html}`;
  }), 'paper-translator page token');

  /* ------------------------------------------------------------------- tool */

  const tool = {
    name: 'paper_translate',
    description:
      'Translate an academic paper PDF from the workspace into a target language. Extracts text, formulas, figures and tables with PyMuPDF; ' +
      'builds a domain glossary and verifies proper nouns / subject terms with web search; translates with the Host model; and renders a ' +
      'LaTeX-typeset HTML/PDF/Markdown document with formulas, figures and tables embedded. Returns the job id and output file paths.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        path: { type: 'string', description: 'Absolute path, or path relative to the workspace root, of the paper PDF.' },
        target_lang: { type: 'string', enum: TARGET_LANGS, description: `Target language (default ${config.targetLang}).` },
        max_terms: {
          type: 'integer',
          description:
            'Glossary term budget. 0 (default) = the model decides how many key terms the paper needs; ' +
            'a value between 4 and 64 is kept as a soft cap for compatibility.',
        },
        translate_references: { type: 'boolean', description: 'Translate the reference list too (default false).' },
        equation_repair: {
          type: 'string',
          enum: ['vision', 'all', 'auto', 'text'],
          description:
            'Display-equation repair policy. "vision" (default) rebuilds every equation from its page crop with ' +
            'the vision model in batches (low reasoning, single pass) and falls back to the validated deterministic ' +
            'LaTeX; "all" is a backward-compatible alias of the same path; "auto" skips equations whose deterministic ' +
            'extraction is already validated with confidence >= 0.9; "text" is the explicit experimental legacy ' +
            'text-reconstruction path. The config default stays in effect when omitted.',
        },
        qa_mode: {
          type: 'string',
          enum: ['full', 'sample', 'off'],
          description:
            'Quality-gate inspection mode: "full" (default) inspects every rendered page with the vision model, ' +
            '"sample" inspects the first/middle/last pages plus deterministic failures, "off" keeps only the ' +
            'deterministic checks. The config default stays in effect when omitted.',
        },
        reasoning_effort: {
          type: 'string',
          enum: ['off', 'low', 'high', 'max'],
          description:
            'Reasoning budget for translation/glossary/formula model calls. Omit to use the plugin config ' +
            '(adapter default when unset). "low" was measured ~48% faster with identical formula quality; ' +
            'use it for latency/cost-sensitive runs.',
        },
      },
      required: ['path'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
        properties: {
          job_id: { type: 'string' },
          status: { type: 'string' },
          summary: { type: 'string' },
          html: { type: 'string' },
          pdf: { type: 'string' },
          markdown: { type: 'string' },
          extraction_json: { type: 'string' },
          glossary: { type: 'array' },
          counts: { type: 'object' },
          warnings: { type: 'array' },
        },
        required: ['job_id', 'status', 'summary'],
      },
      render: (_args, value) => [{ type: 'text', text: String(value.summary ?? '') }],
    },
    timeoutMs: toolTimeoutMs,
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      // The tool reports the environment refusal verbatim so the model can tell
      // the user to open the plugin page → Environment.
      await environment.requirePython();
      const job = await createJob({
        path: args.path,
        targetLang: args.target_lang,
        maxTerms: args.max_terms,
        translateReferences: args.translate_references,
        equationRepair: args.equation_repair,
        qaMode: args.qa_mode,
        reasoningEffort: args.reasoning_effort,
      });
      const settled = await waitForJob(job.id, exec.signal).catch((error) => {
        // The cooperative deadline (or an explicit cancel) aborts the caller
        // signal; keep the job status semantics exactly as before, but tell the
        // caller which job was interrupted and how to retry it.
        job.controller.abort(new Error('tool call aborted'));
        const reason = String(error?.message ?? error ?? 'aborted');
        throw new Error(
          `paper translation tool call aborted while job ${job.id} was running (${reason}). ` +
          `The job was cancelled; its artifacts (if any) remain in ${job.jobDir}. ` +
          `Re-run paper_translate with the same PDF to retry, or query GET /paper-translator/api/jobs/${job.id} for its final status.`,
        );
      });
      if (settled.status !== 'completed') {
        throw new Error(
          `paper translation ${settled.status}: ${settled.error ?? settled.message} (job ${settled.id}). ` +
          `Re-run paper_translate with the same PDF to retry, or query GET /paper-translator/api/jobs/${settled.id} for its final status.`,
        );
      }
      const result = settled.result ?? {};
      const files = result.files ?? {};
      const output = {};
      for (const [key, label] of [['translated.html', 'html'], ['translated.pdf', 'pdf'], ['translated.md', 'markdown'], ['extraction.json', 'extraction_json']]) {
        if (files[key]) output[label] = path.join(settled.jobDir, key);
      }
      // T5/contract §3: term/translation/domain/definition/usage/sources are the
      // display fields; status/evidence stay for the tool summary only (the
      // public HTTP payload strips them). No confidence is produced any more.
      const glossary = (settled.glossary ?? []).slice(0, 64).map((item) => ({
        term: item.term,
        translation: item.translation,
        domain: item.domain ?? '',
        definition: item.definition ?? '',
        usage: item.usage ?? '',
        sources: (item.sources ?? []).slice(0, 4).map((source) => ({ title: source.title, url: source.url })),
        status: item.status ?? 'unverified',
        evidence: (item.evidence ?? []).slice(0, 2).map((source) => source.url).filter(Boolean),
      }));
      const counts = result.counts ?? {};
      const configuredTermBudget = settled.maxTerms === 0 || settled.maxTerms == null ? 'auto (model decides)' : `${settled.maxTerms} (soft cap)`;
      const summary = [
        `Translated "${settled.sourceName}" to ${settled.targetLang}.`,
        `Job ${settled.id} completed in ${Math.round((result.elapsedMs ?? 0) / 1000)}s.`,
        `Outputs: ${Object.keys(files).join(', ') || '(none)'} in ${settled.jobDir}`,
        `Glossary: ${glossary.length} terms, budget ${configuredTermBudget} (${glossary.filter((item) => item.status === 'verified').length} verified with web sources).`,
        `Pages ${counts.pages ?? '?'}; figures ${counts.figures ?? '?'}; tables ${counts.tables ?? '?'}; formulas ${counts.equations ?? '?'}.`,
        `Equation repair policy: ${settled.equationRepair ?? 'vision'} (mode ${result.equationMode ?? 'vision'}).`,
        `Quality gate: ${result.qualityGate?.status ?? 'unknown'}` +
        (result.qualityGate ? ` (${Number(result.qualityGate.issues) || 0} issue(s), ${Number(result.qualityGate.checked) || 0} check(s))` : '') +
        (settled.translationReady ? '; the document is readable.' : '; the document is NOT marked readable.'),
        (result.untranslatedIds ?? []).length
          ? `${(result.untranslatedIds ?? []).length} block(s) could not be translated and are marked as such.`
          : '',
        result.pdfEngine ? `PDF engine: ${result.pdfEngine}.` : '',
        result.assetCount ? `Original figure/table crops locked by index: ${result.assetCount}.` : '',
        result.renderFallback ? 'Note: the Python renderer failed; the built-in fallback HTML was used.' : '',
        (result.warnings ?? []).length ? `Warnings: ${(result.warnings ?? []).slice(0, 6).join(' | ')}` : '',
      ].filter(Boolean).join('\n');
      return {
        job_id: settled.id,
        status: settled.status,
        summary,
        ...output,
        glossary,
        counts,
        warnings: (result.warnings ?? []).slice(0, 20),
      };
    },
  };
  ctx.effect(() => ctx.tools.register(tool), 'paper-translator tool');

  // Abort everything the plugin owns when it is unloaded.
  ctx.effect(() => () => {
    for (const job of jobs.values()) {
      if (!['completed', 'failed', 'cancelled'].includes(job.status)) {
        try {
          job.controller.abort(new Error('plugin unloaded'));
        } catch {
          /* ignore */
        }
      }
    }
    for (const list of waiters.values()) {
      for (const resolve of list) resolve({ status: 'failed', error: 'plugin unloaded' });
    }
    waiters.clear();
  }, 'paper-translator jobs');

  void loadHistory();
  void loadBatches();
  log(`ready: workspace=${workspaceRoot} jobs=${jobsRoot} katex=${KATEX_BASE} terms<=${maxTerms} equationRepair=${configuredEquationRepair} qaMode=${configuredQaMode} reasoning=${configuredReasoningEffort || 'adapter-default'}`);
}
