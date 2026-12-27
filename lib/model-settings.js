/**
 * PT-16/PT-17 model settings: persisted route/context/turn options for the
 * Paper PDF Translator, the pure validator behind them, and the read-only
 * projections the Host routes consume (model catalog, provider API-key
 * reference discovery).
 *
 * PT-17 budget semantics: every budget accepts `0`, which means **unlimited**
 * (not "off"). The defaults are therefore `0` for the translation batch chars /
 * batch blocks, the four note context budgets and the note turn timeout; only
 * `concurrency` keeps a positive default (8). `MODEL_LIMITS.presets` carries the
 * "generous" one-click values the settings panel offers, and reasoning effort is
 * restricted to the four selectable tiers `'' | 'low' | 'high' | 'max'`.
 *
 * Persistence: `<stateRoot>/model-config.json`. The file is written atomically
 * (temp file + rename; a direct in-place write is the documented fallback when a
 * confined policy refuses the rename) and read once per plugin instance. A
 * missing, unreadable, oversized or corrupt file falls back to the defaults
 * field by field; loading never rewrites the user's file.
 *
 * Secret handling: this module never reads, stores, logs or returns an API-key
 * value. It only resolves the *name* of the credential reference a provider uses
 * (`apiKeyEnv` from the effective DSH settings, else the provider entry's
 * `nativeAuth.env[0]`) and leaves the value to the Host `credentials` service,
 * which reports only `{configured, writable, source, masked}`.
 *
 * Contract: PT-17 §3 (data model + `createModelSettings` API) and the catalog /
 * `resolveApiKeyRef` / read-only report helpers. The Host HTTP routes themselves
 * live in `index.js` (Lead integration).
 */
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';

/** Persisted schema version. Bumped only when a migration is implemented. */
export const MODEL_CONFIG_VERSION = 1;
/** File name under the plugin state root. */
export const MODEL_CONFIG_FILE = 'model-config.json';
/** A successfully built catalog is reused for this long. */
export const CATALOG_TTL_MS = 30 * 1000;
/** An unavailable catalog is retried sooner so a late Host service can recover. */
export const CATALOG_FAILURE_TTL_MS = 5 * 1000;

/** Defensive read limit: a settings file larger than this is treated as corrupt. */
const MAX_CONFIG_BYTES = 256 * 1024;
/** Bound for provider/model identifiers coming from the file or a request body. */
const MAX_NAME_CHARS = 200;
/** Upper bound for one context-budget block (1 MiB; PT-17). */
const MAX_CONTEXT_BYTES = 1000 * 1000;
/** Accepted reasoning efforts; the empty string means "follow the DSH default". */
const REASONING_EFFORTS = ['', 'low', 'high', 'max'];
/** Reasoning stages that can be overridden individually. */
const STAGE_NAMES = ['glossary', 'translate', 'equation', 'qa'];
/** POSIX environment-variable grammar of a credential reference. */
const CREDENTIAL_REF_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Public numeric/enum bounds for every tunable setting. The Host returns them as
 * the GET `/models` `limits` field and both the settings panel and this module
 * validate against the same numbers.
 *
 * PT-17: `min: 0` on a budget means "unlimited" (the value is not a cap); the
 * default for every budget is 0 so a fresh install does no budgeting at all.
 * `presets` holds the "generous" values the settings panel's preset buttons
 * apply when the user does want an explicit cap.
 */
export const MODEL_LIMITS = Object.freeze({
  translation: Object.freeze({
    batchChars: Object.freeze({ min: 0, max: 1000000, default: 0 }),
    batchBlocks: Object.freeze({ min: 0, max: 1000, default: 0 }),
    concurrency: Object.freeze({ min: 1, max: 32, default: 8 }),
  }),
  notes: Object.freeze({
    context: Object.freeze({
      graph: Object.freeze({ min: 0, max: MAX_CONTEXT_BYTES, default: 0 }),
      edge: Object.freeze({ min: 0, max: MAX_CONTEXT_BYTES, default: 0 }),
      article: Object.freeze({ min: 0, max: MAX_CONTEXT_BYTES, default: 0 }),
      attachments: Object.freeze({ min: 0, max: MAX_CONTEXT_BYTES, default: 0 }),
    }),
    turnTimeoutMinutes: Object.freeze({ min: 0, max: 1440, default: 0 }),
  }),
  /** Selectable effort ids (the settings panel adds its own "default" entry for ''). */
  reasoningEfforts: Object.freeze([...REASONING_EFFORTS]),
  /** Per-stage reasoning overrides accepted by {@link createModelSettings}' `stageRoute`. */
  stages: Object.freeze([...STAGE_NAMES]),
  /** One-click "generous but bounded" values for the settings panel (§3.3). */
  presets: Object.freeze({
    translation: Object.freeze({ batchChars: 60000, batchBlocks: 100, concurrency: 8 }),
    notes: Object.freeze({
      context: Object.freeze({ graph: 200000, edge: 200000, article: 200000, attachments: 100000 }),
      turnTimeoutMinutes: 120,
    }),
  }),
});

/* ------------------------------------------------------------------ helpers */

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

/** Detached JSON clone; the config is JSON-only by construction. */
function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

/* ------------------------------------------------------- defaults + validate */

/**
 * The complete default settings document (contract §3.1). An empty
 * provider/model/reasoningEffort means "follow the DSH default route", which is
 * the pre-PT-16 behavior. Every budget defaults to `0` = unlimited (PT-17);
 * `concurrency` is a parallelism setting, not a budget, so it defaults to 8.
 */
export function defaultModelConfig() {
  return {
    version: MODEL_CONFIG_VERSION,
    translation: {
      provider: '',
      model: '',
      reasoningEffort: '',
      batchChars: MODEL_LIMITS.translation.batchChars.default,
      batchBlocks: MODEL_LIMITS.translation.batchBlocks.default,
      concurrency: MODEL_LIMITS.translation.concurrency.default,
      stageReasoning: { glossary: '', translate: '', equation: '', qa: '' },
    },
    notes: {
      provider: '',
      model: '',
      reasoningEffort: '',
      context: {
        graph: MODEL_LIMITS.notes.context.graph.default,
        edge: MODEL_LIMITS.notes.context.edge.default,
        article: MODEL_LIMITS.notes.context.article.default,
        attachments: MODEL_LIMITS.notes.context.attachments.default,
      },
      turnTimeoutMinutes: MODEL_LIMITS.notes.turnTimeoutMinutes.default,
    },
  };
}

/**
 * PT-17 one-time upgrade: a file that still holds *exactly* the PT-16 default
 * budgets (6000/8/5, 5000/4000/2200/1200, 10 min) with no explicit model route
 * was never consciously tuned, so the new "unlimited" defaults replace it. Any
 * deviation (a chosen provider/model/effort, a changed number) is preserved.
 */
export function isLegacyDefaultModelConfig(value) {
  if (!isPlainObject(value)) return false;
  const translation = value.translation;
  const notes = value.notes;
  if (!isPlainObject(translation) || !isPlainObject(notes) || !isPlainObject(notes.context)) return false;
  const emptyRoute = (section) => section.provider === '' && section.model === '' && section.reasoningEffort === '';
  if (!emptyRoute(translation) || !emptyRoute(notes)) return false;
  const stages = translation.stageReasoning;
  if (!isPlainObject(stages)
    || stages.glossary !== '' || stages.translate !== '' || stages.equation !== '' || stages.qa !== '') {
    return false;
  }
  return translation.batchChars === 6000
    && translation.batchBlocks === 8
    && translation.concurrency === 5
    && notes.context.graph === 5000
    && notes.context.edge === 4000
    && notes.context.article === 2200
    && notes.context.attachments === 1200
    && notes.turnTimeoutMinutes === 10;
}

/**
 * Read one optional object-valued section. Unknown child keys are reported as
 * warnings (never copied into the effective value); a non-object section is an
 * error and leaves the default section in place.
 */
function readSection(parent, key, label, knownKeys, errors, warnings) {
  if (!hasOwn(parent, key)) return undefined;
  const raw = parent[key];
  if (raw === undefined || raw === null) return undefined;
  if (!isPlainObject(raw)) {
    errors.push(`${label} must be an object`);
    return undefined;
  }
  for (const child of Object.keys(raw)) {
    if (!knownKeys.includes(child)) warnings.push(`unknown key "${label}.${child}" ignored`);
  }
  return raw;
}

/** One optional provider/model identifier: trimmed string, '' = follow default. */
function readName(source, key, label, errors) {
  if (!hasOwn(source, key)) return '';
  const raw = source[key];
  if (raw === undefined) return '';
  if (typeof raw !== 'string') {
    errors.push(`${label} must be a string`);
    return '';
  }
  const text = raw.trim();
  if (text.length > MAX_NAME_CHARS) {
    errors.push(`${label} must be at most ${MAX_NAME_CHARS} characters`);
    return '';
  }
  if (/[\u0000-\u001f\u007f]/.test(text)) {
    errors.push(`${label} must not contain control characters`);
    return '';
  }
  return text;
}

/**
 * One optional reasoning effort: '' or one of low/high/max (case-insensitive).
 *
 * PT-17 migration: the persisted value `'off'` from PT-16/earlier means "no
 * override" and is normalized to `''` with a warning; `'default'` is an accepted
 * alias for `''`. The settings panel and DSH catalog never advertise `'off'`
 * anymore, so it is not a selectable tier.
 */
function readEffort(source, key, label, errors, warnings) {
  if (!hasOwn(source, key)) return '';
  const raw = source[key];
  if (raw === undefined) return '';
  if (typeof raw !== 'string') {
    errors.push(`${label} must be one of "", low, high, max`);
    return '';
  }
  const text = raw.trim().toLowerCase();
  if (text === '') return '';
  if (text === 'default') return '';
  if (text === 'off') {
    warnings.push(`${label}: legacy value "off" was migrated to "" (follow the default)`);
    return '';
  }
  if (!REASONING_EFFORTS.includes(text)) {
    errors.push(`${label} must be one of "", low, high, max`);
    return '';
  }
  return text;
}

/**
 * One bounded integer. Numeric strings from a JSON body are accepted
 * (`"6000"` → `6000`); fractional, non-numeric and out-of-range values are
 * errors and fall back to the documented default.
 */
function readInteger(source, key, label, limits, errors) {
  if (!hasOwn(source, key)) return limits.default;
  const raw = source[key];
  let number;
  if (typeof raw === 'number') number = raw;
  else if (typeof raw === 'string' && /^[+-]?\d+$/.test(raw.trim())) number = Number(raw.trim());
  else {
    errors.push(`${label} must be an integer between ${limits.min} and ${limits.max}`);
    return limits.default;
  }
  if (!Number.isInteger(number) || number < limits.min || number > limits.max) {
    errors.push(`${label} must be an integer between ${limits.min} and ${limits.max}`);
    return limits.default;
  }
  return number;
}

/**
 * Validate and normalize a raw `model-config.json` value.
 *
 * Pure: no I/O, no catalog access (provider existence is checked by `save()`,
 * which is the only entry point that needs the live catalog). Invalid or
 * unknown input never throws; callers decide what an `ok:false` result means.
 *
 * @param {unknown} raw parsed file content, a save patch target, or `undefined`
 * @returns {{ok: boolean, value: object, errors: string[], warnings: string[]}}
 *   `value` is always a complete settings document: every missing or invalid
 *   field carries its documented default so a corrupt file degrades field by
 *   field instead of resetting everything.
 */
export function normalizeModelConfig(raw) {
  const errors = [];
  const warnings = [];
  const value = defaultModelConfig();
  if (raw === undefined || raw === null) {
    warnings.push('model-config is empty; using defaults');
    return { ok: true, value, errors, warnings };
  }
  if (!isPlainObject(raw)) {
    errors.push('model-config must be a JSON object');
    return { ok: false, value, errors, warnings };
  }
  if (hasOwn(raw, 'version') && raw.version !== MODEL_CONFIG_VERSION) {
    warnings.push(
      `unsupported version ${JSON.stringify(raw.version)} (expected ${MODEL_CONFIG_VERSION}); known fields were read with defaults`,
    );
  }
  for (const key of Object.keys(raw)) {
    if (!['version', 'translation', 'notes'].includes(key)) warnings.push(`unknown key "${key}" ignored`);
  }

  const translation = readSection(
    raw,
    'translation',
    'translation',
    ['provider', 'model', 'reasoningEffort', 'batchChars', 'batchBlocks', 'concurrency', 'stageReasoning'],
    errors,
    warnings,
  );
  if (translation) {
    value.translation.provider = readName(translation, 'provider', 'translation.provider', errors);
    value.translation.model = readName(translation, 'model', 'translation.model', errors);
    value.translation.reasoningEffort = readEffort(
      translation, 'reasoningEffort', 'translation.reasoningEffort', errors, warnings,
    );
    value.translation.batchChars = readInteger(
      translation, 'batchChars', 'translation.batchChars', MODEL_LIMITS.translation.batchChars, errors,
    );
    value.translation.batchBlocks = readInteger(
      translation, 'batchBlocks', 'translation.batchBlocks', MODEL_LIMITS.translation.batchBlocks, errors,
    );
    value.translation.concurrency = readInteger(
      translation, 'concurrency', 'translation.concurrency', MODEL_LIMITS.translation.concurrency, errors,
    );
    const stages = readSection(
      translation, 'stageReasoning', 'translation.stageReasoning', STAGE_NAMES, errors, warnings,
    );
    if (stages) {
      for (const stage of STAGE_NAMES) {
        value.translation.stageReasoning[stage] = readEffort(
          stages, stage, `translation.stageReasoning.${stage}`, errors, warnings,
        );
      }
    }
  }

  const notes = readSection(
    raw,
    'notes',
    'notes',
    ['provider', 'model', 'reasoningEffort', 'context', 'turnTimeoutMinutes'],
    errors,
    warnings,
  );
  if (notes) {
    value.notes.provider = readName(notes, 'provider', 'notes.provider', errors);
    value.notes.model = readName(notes, 'model', 'notes.model', errors);
    value.notes.reasoningEffort = readEffort(notes, 'reasoningEffort', 'notes.reasoningEffort', errors, warnings);
    const context = readSection(notes, 'context', 'notes.context', ['graph', 'edge', 'article', 'attachments'], errors, warnings);
    if (context) {
      for (const block of ['graph', 'edge', 'article', 'attachments']) {
        value.notes.context[block] = readInteger(
          context, block, `notes.context.${block}`, MODEL_LIMITS.notes.context[block], errors,
        );
      }
    }
    value.notes.turnTimeoutMinutes = readInteger(
      notes, 'turnTimeoutMinutes', 'notes.turnTimeoutMinutes', MODEL_LIMITS.notes.turnTimeoutMinutes, errors,
    );
  }

  return { ok: errors.length === 0, value, errors, warnings };
}

/**
 * Deep-merge a partial settings patch onto the current effective value.
 *
 * Only known keys are merged (unknown keys are reported as warnings and never
 * reach the persisted document); the merged result is then run through
 * {@link normalizeModelConfig}, so type/range validation stays in one place.
 *
 * @param {object} current current valid settings
 * @param {unknown} patch partial update from a PUT body
 * @returns {{value: object, errors: string[], warnings: string[]}}
 */
export function mergeModelConfig(current, patch) {
  const errors = [];
  const warnings = [];
  const value = cloneJson(normalizeModelConfig(current).value);
  if (patch === undefined || patch === null) {
    return { value, errors, warnings };
  }
  if (!isPlainObject(patch)) {
    errors.push('model settings body must be a JSON object');
    return { value, errors, warnings };
  }
  for (const key of Object.keys(patch)) {
    if (!['translation', 'notes'].includes(key)) {
      warnings.push(key === 'version' ? '"version" is managed by the plugin and is ignored' : `unknown key "${key}" ignored`);
    }
  }
  const translation = readSection(
    patch,
    'translation',
    'translation',
    ['provider', 'model', 'reasoningEffort', 'batchChars', 'batchBlocks', 'concurrency', 'stageReasoning'],
    errors,
    warnings,
  );
  if (translation) {
    for (const key of ['provider', 'model', 'reasoningEffort', 'batchChars', 'batchBlocks', 'concurrency']) {
      if (hasOwn(translation, key)) value.translation[key] = translation[key];
    }
    const stages = readSection(
      translation, 'stageReasoning', 'translation.stageReasoning', STAGE_NAMES, errors, warnings,
    );
    if (stages) {
      for (const stage of STAGE_NAMES) {
        if (hasOwn(stages, stage)) value.translation.stageReasoning[stage] = stages[stage];
      }
    }
  }
  const notes = readSection(
    patch,
    'notes',
    'notes',
    ['provider', 'model', 'reasoningEffort', 'context', 'turnTimeoutMinutes'],
    errors,
    warnings,
  );
  if (notes) {
    for (const key of ['provider', 'model', 'reasoningEffort', 'turnTimeoutMinutes']) {
      if (hasOwn(notes, key)) value.notes[key] = notes[key];
    }
    const context = readSection(notes, 'context', 'notes.context', ['graph', 'edge', 'article', 'attachments'], errors, warnings);
    if (context) {
      for (const block of ['graph', 'edge', 'article', 'attachments']) {
        if (hasOwn(context, block)) value.notes.context[block] = context[block];
      }
    }
  }
  return { value, errors, warnings };
}

/* --------------------------------------------------------------- error type */

/** A 400-semantics settings failure the Host route can forward verbatim. */
export class ModelSettingsError extends Error {
  /**
   * @param {string} message user-facing summary
   * @param {{code?: string, status?: number, errors?: string[]}} [options]
   */
  constructor(message, { code = 'models/invalid-config', status = 400, errors = [] } = {}) {
    super(message);
    this.name = 'ModelSettingsError';
    this.code = code;
    this.status = status;
    this.errors = Array.isArray(errors) ? errors.slice() : [];
  }
}

/* ------------------------------------------------------------------ catalog */

function normalizeCatalogReasoning(raw) {
  if (!isPlainObject(raw)) return null;
  const efforts = [];
  const seen = new Set();
  for (const entry of Array.isArray(raw.efforts) ? raw.efforts : []) {
    if (!isPlainObject(entry)) continue;
    const id = typeof entry.id === 'string' ? entry.id.trim() : '';
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const effort = { id, name: typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim() : id };
    if (typeof entry.description === 'string' && entry.description.trim()) {
      effort.description = entry.description.trim().slice(0, 500);
    }
    efforts.push(effort);
  }
  if (efforts.length === 0) return null;
  const reasoning = { efforts };
  const defaultEffort = typeof raw.defaultEffort === 'string' ? raw.defaultEffort.trim() : '';
  if (defaultEffort && efforts.some((effort) => effort.id === defaultEffort)) reasoning.defaultEffort = defaultEffort;
  return reasoning;
}

function normalizeCatalogModel(raw) {
  if (!isPlainObject(raw)) return null;
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!id) return null;
  const model = { id, name: typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : id };
  if (typeof raw.description === 'string' && raw.description.trim()) {
    model.description = raw.description.trim().slice(0, 1000);
  }
  const reasoning = normalizeCatalogReasoning(raw.reasoning);
  if (reasoning) model.reasoning = reasoning;
  if (isPlainObject(raw.badge)) model.badge = cloneJson(raw.badge);
  return model;
}

function normalizeCatalogProvider(raw) {
  if (!isPlainObject(raw)) return null;
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!id) return null;
  const models = [];
  const seen = new Set();
  for (const entry of Array.isArray(raw.models) ? raw.models : []) {
    const model = normalizeCatalogModel(entry);
    if (model && !seen.has(model.id)) {
      seen.add(model.id);
      models.push(model);
    }
  }
  return { id, name: typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : id, models };
}

function normalizeDefaultSelection(raw) {
  if (!isPlainObject(raw)) return null;
  const provider = typeof raw.provider === 'string' ? raw.provider.trim() : '';
  const model = typeof raw.model === 'string' ? raw.model.trim() : '';
  if (!provider || !model) return null;
  const selection = { provider, model };
  // The DSH default selection is a read-only projection: keep whatever effort id
  // the catalog advertises (the plugin's own four-tier setting is validated
  // separately by readEffort).
  const effort = typeof raw.reasoningEffort === 'string' ? raw.reasoningEffort.trim().toLowerCase() : '';
  if (effort) selection.reasoningEffort = effort;
  return selection;
}

/**
 * Project the live DSH model catalog (or an already-normalized catalog, or a
 * test stub) onto the contract shape:
 * `{defaultSelection, providers:[{id,name,models:[{id,name,description?,
 * reasoning?:{efforts:[{id,name,description?}],defaultEffort?}}]}], failures}`.
 *
 * Accepts the deployed DSH catalog shape (`{default, routableProviders, groups,
 * failures}`), returned by `modelController.catalog()` on DSH 0.3.0+ (the
 * `models` Remote namespace) and by the legacy
 * `sessionController.modelCatalog()`; the contract shape itself
 * (`{defaultSelection, providers}`), and a bare `{providers:[...]}`. Never
 * throws; a non-object input is reported as an unavailable catalog.
 *
 * @param {unknown} raw catalog source
 * @returns {{defaultSelection: object|null, providers: object[], failures: object[],
 *   unavailable: boolean, unavailableReason: string}}
 */
export function normalizeModelCatalog(raw) {
  if (!isPlainObject(raw)) {
    return {
      defaultSelection: null,
      providers: [],
      failures: [],
      unavailable: true,
      unavailableReason: 'the model catalog source returned no data',
    };
  }
  const nested = isPlainObject(raw.catalog) ? raw.catalog : null;
  const groups = Array.isArray(raw.groups)
    ? raw.groups
    : Array.isArray(raw.providers)
      ? raw.providers
      : nested && Array.isArray(nested.providers)
        ? nested.providers
        : [];
  const failuresRaw = Array.isArray(raw.failures)
    ? raw.failures
    : nested && Array.isArray(nested.failures)
      ? nested.failures
      : [];
  const defaultRaw = raw.default ?? raw.defaultSelection ?? (nested ? nested.defaultSelection : undefined);
  const providers = [];
  const seen = new Set();
  for (const entry of groups) {
    const provider = normalizeCatalogProvider(entry);
    if (provider && !seen.has(provider.id)) {
      seen.add(provider.id);
      providers.push(provider);
    }
  }
  const failures = [];
  const seenFailures = new Set();
  for (const entry of failuresRaw) {
    if (!isPlainObject(entry)) continue;
    const id = typeof entry.id === 'string' ? entry.id.trim() : '';
    if (!id || seenFailures.has(id)) continue;
    seenFailures.add(id);
    failures.push({
      id,
      name: typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim() : id,
      message: typeof entry.message === 'string' ? entry.message.slice(0, 500) : '',
    });
  }
  return {
    defaultSelection: normalizeDefaultSelection(defaultRaw),
    providers,
    failures,
    unavailable: false,
    unavailableReason: '',
  };
}

/* -------------------------------------------------------- API-key discovery */

function normalizeRef(value) {
  if (typeof value !== 'string') return '';
  const text = value.trim();
  return CREDENTIAL_REF_RE.test(text) ? text : '';
}

/** Normalize `llm.listConfigurableProviders()` entries to the fields we use. */
function normalizeCatalogProviderEntry(entry) {
  if (!isPlainObject(entry)) return null;
  const provider = typeof entry.provider === 'string' ? entry.provider.trim() : '';
  if (!provider) return null;
  const normalized = {
    provider,
    displayName: typeof entry.displayName === 'string' && entry.displayName.trim() ? entry.displayName.trim() : provider,
    settingsNs: typeof entry.settingsNs === 'string' ? entry.settingsNs : '',
    settingsPath: Array.isArray(entry.settingsPath) ? entry.settingsPath.filter((part) => typeof part === 'string') : [],
  };
  if (isPlainObject(entry.nativeAuth) && Array.isArray(entry.nativeAuth.env)) {
    normalized.nativeAuth = { env: entry.nativeAuth.env.filter((name) => typeof name === 'string') };
  }
  return normalized;
}

/**
 * Read an `apiKeyEnv` reference out of one profile object.
 *
 * Shapes accepted, in order: the `settingsPath` (when the catalog entry declares
 * one), the deployed llm-pi-ai `providers[provider]` map, a flat
 * `value[provider]` map, and finally the section root itself (single-provider
 * namespaces such as llm-deepseek). Only the reference *name* is returned.
 */
function readApiKeyEnv(profile, provider, settingsPath, allowRoot) {
  if (!isPlainObject(profile)) return '';
  const candidates = [];
  if (Array.isArray(settingsPath) && settingsPath.length > 0) {
    let node = profile;
    for (const part of settingsPath) node = isPlainObject(node) ? node[part] : undefined;
    candidates.push(node);
  }
  if (isPlainObject(profile.providers)) candidates.push(profile.providers[provider]);
  candidates.push(profile[provider]);
  // A section root that itself carries `apiKeyEnv` is a single-provider profile
  // (llm-deepseek style) or a flat `{provider: {apiKeyEnv}}` map. Only accept it
  // when the section is known to belong to this provider, otherwise one
  // provider's root reference would be attributed to every other provider.
  if (allowRoot) candidates.push(profile);
  for (const candidate of candidates) {
    if (!isPlainObject(candidate)) continue;
    const ref = normalizeRef(candidate.apiKeyEnv);
    if (ref) return ref;
  }
  return '';
}

/**
 * Normalize the `configuredProfiles` structures accepted by
 * {@link resolveApiKeyRef}. Supported inputs:
 *  - `[{ns, value}]` (the Host `settings.describe({redactSecrets:true})` shape);
 *  - `[{entry:{options:{id}}, inherited, override}]` (the
 *    `configEditor.configuration()` shape, merged override-over-inherited);
 *  - `{ [namespace]: value }` (e.g. `{'@deepseek-ai/dsh-llm-pi-ai': {...}}`);
 *  - `{ [provider]: {apiKeyEnv} }` (flat fallback).
 */
function normalizeProfileSections(input) {
  const sections = [];
  if (Array.isArray(input)) {
    for (const item of input) {
      if (!isPlainObject(item)) continue;
      if (typeof item.ns === 'string' && item.ns.trim()) {
        sections.push({ ns: item.ns.trim(), value: item.value });
        continue;
      }
      const entry = isPlainObject(item.entry) ? item.entry : null;
      const id = entry && isPlainObject(entry.options) && typeof entry.options.id === 'string'
        ? entry.options.id
        : typeof item.id === 'string'
          ? item.id
          : '';
      if (!id.trim()) continue;
      if (hasOwn(item, 'inherited') || hasOwn(item, 'override')) {
        sections.push({ ns: id.trim(), value: mergePlainObjects(item.inherited, item.override) });
      } else if (hasOwn(item, 'value')) {
        sections.push({ ns: id.trim(), value: item.value });
      }
    }
    return sections;
  }
  if (isPlainObject(input)) {
    for (const [ns, value] of Object.entries(input)) {
      if (isPlainObject(value)) sections.push({ ns, value });
    }
  }
  return sections;
}

/** Shallow-recursive merge for config-editor inherited/override layers. */
function mergePlainObjects(under, over) {
  if (!isPlainObject(under) && !isPlainObject(over)) return undefined;
  if (!isPlainObject(under)) return isPlainObject(over) ? cloneJson(over) : undefined;
  const value = cloneJson(under);
  if (!isPlainObject(over)) return value;
  for (const [key, next] of Object.entries(over)) {
    value[key] = isPlainObject(value[key]) && isPlainObject(next) ? mergePlainObjects(value[key], next) : next;
  }
  return value;
}

/**
 * Resolve the credential-reference *name* a provider uses, without ever reading
 * a value (contract §4.2).
 *
 * Order:
 *  1. the effective DSH configuration: llm-pi-ai's
 *     `providers[provider].apiKeyEnv` (via `configuredProfiles`);
 *  2. the provider entry's `nativeAuth.env[0]`
 *     (`llm.listConfigurableProviders()`);
 *  3. none → `{ref:null, account:false}`.
 *
 * `deepseek-account` needs no key and always returns `{ref:null, account:true}`.
 *
 * @param {{provider?: string, catalogProviders?: unknown[], configuredProfiles?: unknown}} input
 * @returns {{ref: string|null, account: boolean}}
 */
export function resolveApiKeyRef({ provider, catalogProviders = [], configuredProfiles = [] } = {}) {
  const id = String(provider ?? '').trim();
  if (!id) return { ref: null, account: false };
  const entries = (Array.isArray(catalogProviders) ? catalogProviders : [])
    .map(normalizeCatalogProviderEntry)
    .filter(Boolean);
  const entry = entries.find((candidate) => candidate.provider === id) || null;
  if (id === 'deepseek-account' || (entry && entry.provider === 'deepseek-account')) {
    return { ref: null, account: true };
  }
  const sections = normalizeProfileSections(configuredProfiles);
  // The provider's own namespace first, then any llm-pi-ai profile (the shipped
  // provider catalog lives there even when settingsPath is not reported), then
  // every other section as a last resort.
  const ordered = [];
  const append = (list) => {
    for (const section of list) if (!ordered.includes(section)) ordered.push(section);
  };
  if (entry && entry.settingsNs) append(sections.filter((section) => section.ns === entry.settingsNs));
  append(sections.filter((section) => /llm-pi-ai/i.test(section.ns)));
  append(sections);
  for (const section of ordered) {
    const allowRoot = section.ns === id
      || Boolean(entry && entry.settingsNs && section.ns === entry.settingsNs);
    const ref = readApiKeyEnv(section.value, id, entry ? entry.settingsPath : [], allowRoot);
    if (ref) return { ref, account: false };
  }
  if (entry && entry.nativeAuth) {
    for (const envName of entry.nativeAuth.env) {
      const ref = normalizeRef(envName);
      if (ref) return { ref, account: false };
    }
  }
  return { ref: null, account: false };
}

function safeService(ctx, name) {
  if (!ctx || typeof ctx.get !== 'function') return undefined;
  try {
    return ctx.get(name);
  } catch {
    return undefined;
  }
}

/**
 * Keep only credential-reference *names* from one settings profile section.
 * Everything else (including any API-key value a raw config might carry) is
 * dropped before a pure function or an HTTP response can see it.
 */
function sanitizeProfileSection(value) {
  if (!isPlainObject(value)) return null;
  const section = {};
  const rootRef = normalizeRef(value.apiKeyEnv);
  if (rootRef) section.apiKeyEnv = rootRef;
  if (isPlainObject(value.providers)) {
    const providers = {};
    for (const [provider, profile] of Object.entries(value.providers)) {
      if (!isPlainObject(profile)) continue;
      const ref = normalizeRef(profile.apiKeyEnv);
      if (ref) providers[provider] = { apiKeyEnv: ref };
    }
    if (Object.keys(providers).length > 0) section.providers = providers;
  }
  for (const [key, profile] of Object.entries(value)) {
    if (key === 'providers' || key === 'apiKeyEnv') continue;
    if (!isPlainObject(profile)) continue;
    const ref = normalizeRef(profile.apiKeyEnv);
    if (ref) section[key] = { apiKeyEnv: ref };
  }
  return Object.keys(section).length > 0 ? section : null;
}

/**
 * Collect the non-sensitive provider profiles needed to resolve an
 * `apiKeyEnv` reference.
 *
 * Prefers the Host `settings` service (`describe({redactSecrets:true})`, whose
 * values never carry secret fields) and falls back to
 * `configEditor.configuration()` with the same sanitizer, so no API-key value
 * can leave this function even when the settings service is absent.
 *
 * @param {object} ctx Host plugin context
 * @returns {Array<{ns: string, value: object}>} sanitized `{ns, value}` sections
 */
export function collectConfiguredProfiles(ctx) {
  const settings = safeService(ctx, 'settings');
  if (settings && typeof settings.describe === 'function') {
    try {
      const descriptors = settings.describe({ redactSecrets: true });
      if (Array.isArray(descriptors)) {
        const sections = [];
        for (const descriptor of descriptors) {
          if (!isPlainObject(descriptor) || typeof descriptor.ns !== 'string' || !descriptor.ns.trim()) continue;
          const value = sanitizeProfileSection(descriptor.value);
          if (value) sections.push({ ns: descriptor.ns.trim(), value });
        }
        if (sections.length > 0) return sections;
      }
    } catch {
      /* fall through to the config editor */
    }
  }
  const editor = safeService(ctx, 'configEditor');
  if (editor && typeof editor.configuration === 'function') {
    try {
      const rows = editor.configuration();
      if (Array.isArray(rows)) {
        const sections = [];
        for (const row of rows) {
          if (!isPlainObject(row) || !isPlainObject(row.entry)) continue;
          const options = isPlainObject(row.entry.options) ? row.entry.options : {};
          const ns = typeof options.id === 'string' ? options.id : typeof row.entry.id === 'string' ? row.entry.id : '';
          if (!ns.trim()) continue;
          const merged = hasOwn(row, 'inherited') || hasOwn(row, 'override')
            ? mergePlainObjects(row.inherited, row.override)
            : isPlainObject(options.config) ? options.config : undefined;
          const value = sanitizeProfileSection(merged);
          if (value) sections.push({ ns: ns.trim(), value });
        }
        return sections;
      }
    } catch {
      /* config editor unavailable */
    }
  }
  return [];
}

/**
 * Normalize `llm.listConfigurableProviders()` from a Host context.
 * @param {object} ctx Host plugin context
 * @returns {object[]} normalized configurable-provider entries (never throws)
 */
export function collectCatalogProviders(ctx) {
  const llm = safeService(ctx, 'llm');
  if (!llm || typeof llm.listConfigurableProviders !== 'function') return [];
  try {
    const entries = llm.listConfigurableProviders();
    if (!Array.isArray(entries)) return [];
    return entries.map(normalizeCatalogProviderEntry).filter(Boolean);
  } catch {
    return [];
  }
}

/**
 * One read of the non-sensitive inputs behind API-key discovery.
 * @param {object} ctx Host plugin context
 * @returns {{catalogProviders: object[], configuredProfiles: Array<{ns:string,value:object}>}}
 */
export function readProviderKeyContext(ctx) {
  return {
    catalogProviders: collectCatalogProviders(ctx),
    configuredProfiles: collectConfiguredProfiles(ctx),
  };
}

/* ------------------------------------------------------------ report helper */

function defaultBaseRoute(ctx) {
  const selectionService = safeService(ctx, 'agentDefaultModel');
  let selection;
  try {
    selection = selectionService && typeof selectionService.currentSelection === 'function'
      ? selectionService.currentSelection()
      : undefined;
  } catch {
    selection = undefined;
  }
  if (isPlainObject(selection) && typeof selection.provider === 'string' && selection.provider
    && typeof selection.model === 'string' && selection.model) {
    const route = { provider: selection.provider, model: selection.model };
    if (typeof selection.reasoningEffort === 'string' && selection.reasoningEffort) {
      route.reasoningEffort = selection.reasoningEffort;
    }
    return route;
  }
  return { provider: 'deepseek-official', model: 'deepseek-flash' };
}

async function describeProviderKey(credentials, key) {
  if (key.account) {
    return { configured: true, writable: false, ref: null, source: 'account', account: true };
  }
  if (!key.ref) return { configured: false, writable: false, ref: null };
  let info = null;
  if (credentials && typeof credentials.describe === 'function') {
    try {
      info = await credentials.describe(key.ref);
    } catch {
      info = null;
    }
  }
  const apiKey = { configured: Boolean(info && info.configured), writable: Boolean(info && info.writable), ref: key.ref };
  if (info && typeof info.source === 'string' && info.source) apiKey.source = info.source;
  return apiKey;
}

/**
 * Build the read-only payload shared by `GET /models` and the health snapshot.
 *
 * The Host route wraps it as `{ok:true, version:1, ...report}` (and adds
 * `changed` for PUT/reset). It never contains a credential value: `apiKey.ref`
 * is a reference name, and configured/writable/source come from the Host
 * `credentials.describe()` view.
 *
 * @param {object} ctx Host plugin context (`settings`, `llm`, `credentials`, optional `sessionController`)
 * @param {ReturnType<typeof createModelSettings>} modelSettings live settings instance
 * @param {{baseRoute?: object}} [options] the real base route (`llm.resolveRoute(ctx, config)`);
 *   omit it in tests or when the DSH default selection is enough.
 * @returns {Promise<{settings: object, effective: object, catalog: object,
 *   providers: object[], limits: object}>}
 */
export async function collectModelReport(ctx, modelSettings, options = {}) {
  if (!modelSettings || typeof modelSettings.load !== 'function' || typeof modelSettings.catalog !== 'function') {
    throw new TypeError('collectModelReport: a createModelSettings() instance is required');
  }
  const settings = await modelSettings.load();
  const catalog = await modelSettings.catalog();
  const baseRoute = isPlainObject(options.baseRoute) ? options.baseRoute : defaultBaseRoute(ctx);
  const translationRoute = modelSettings.translationRoute(baseRoute);
  const translationOverridden = Boolean(
    settings.translation.provider || settings.translation.model || settings.translation.reasoningEffort,
  );
  const noteRoute = modelSettings.noteRoute();
  const notesOverridden = Boolean(noteRoute);
  const notes = noteRoute || {};
  const effective = {
    translation: {
      provider: typeof translationRoute.provider === 'string' ? translationRoute.provider : '',
      model: typeof translationRoute.model === 'string' ? translationRoute.model : '',
      reasoningEffort: typeof translationRoute.reasoningEffort === 'string' ? translationRoute.reasoningEffort : '',
      source: translationOverridden ? 'plugin' : 'dsh-default',
    },
    notes: {
      provider: typeof notes.provider === 'string' && notes.provider
        ? notes.provider
        : typeof baseRoute.provider === 'string' ? baseRoute.provider : '',
      model: typeof notes.model === 'string' && notes.model
        ? notes.model
        : typeof baseRoute.model === 'string' ? baseRoute.model : '',
      reasoningEffort: typeof notes.reasoningEffort === 'string' && notes.reasoningEffort
        ? notes.reasoningEffort
        : typeof baseRoute.reasoningEffort === 'string' ? baseRoute.reasoningEffort : '',
      source: notesOverridden ? 'plugin' : 'dsh-default',
    },
  };

  const configurable = collectCatalogProviders(ctx);
  const providerNames = new Map();
  const addProvider = (id, name) => {
    const key = typeof id === 'string' ? id.trim() : '';
    if (!key || providerNames.has(key)) return;
    providerNames.set(key, typeof name === 'string' && name.trim() ? name.trim() : key);
  };
  for (const provider of Array.isArray(catalog.providers) ? catalog.providers : []) addProvider(provider.id, provider.name);
  for (const failure of Array.isArray(catalog.failures) ? catalog.failures : []) addProvider(failure.id, failure.name);
  for (const entry of configurable) addProvider(entry.provider, entry.displayName);

  const credentials = safeService(ctx, 'credentials');
  const configuredProfiles = collectConfiguredProfiles(ctx);
  const providers = [];
  for (const [id, name] of providerNames) {
    const key = resolveApiKeyRef({ provider: id, catalogProviders: configurable, configuredProfiles });
    providers.push({ id, name, apiKey: await describeProviderKey(credentials, key) });
  }

  return {
    settings,
    effective,
    catalog,
    providers,
    limits: MODEL_LIMITS,
    // PT-17 §3.1: the report also advertises the selectable effort tiers and the
    // "generous" preset values so the panel never has to hard-code them.
    reasoningEfforts: [...MODEL_LIMITS.reasoningEfforts],
    presets: cloneJson(MODEL_LIMITS.presets),
  };
}

/* -------------------------------------------------------------- persistence */

/**
 * Route-override validation against the live catalog (contract §3.1).
 *
 * PT-17: reasoning effort is no longer checked against what the model
 * advertises — the settings panel always offers the four standard tiers
 * (`''|low|high|max`) and saving one must not be refused just because the
 * catalog does not list efforts for a model. Provider/model existence is still
 * enforced, and an effort without an explicit model/provider override stays
 * rejected (it would otherwise silently apply to the base route).
 */
function validateRoutesAgainstCatalog(value, catalog) {
  const errors = [];
  const providers = catalog && Array.isArray(catalog.providers) ? catalog.providers : [];
  const failures = catalog && Array.isArray(catalog.failures) ? catalog.failures : [];
  for (const section of ['translation', 'notes']) {
    const label = section;
    const entry = value[section];
    if (!entry.provider) {
      if (entry.model) errors.push(`${label}.model requires ${label}.provider`);
      continue;
    }
    const provider = providers.find((candidate) => candidate.id === entry.provider);
    if (!provider) {
      const failure = failures.find((candidate) => candidate.id === entry.provider);
      errors.push(failure
        ? `${label}.provider "${entry.provider}" is not available right now (${failure.message || 'model listing failed'})`
        : `${label}.provider "${entry.provider}" is not available in the model catalog`);
      continue;
    }
    if (!entry.model) {
      if (entry.reasoningEffort) errors.push(`${label}.reasoningEffort requires ${label}.model`);
      continue;
    }
    const model = provider.models.find((candidate) => candidate.id === entry.model);
    if (!model) {
      errors.push(`${label}.model "${entry.model}" is not available for provider "${entry.provider}"`);
      continue;
    }
    // §3.1: the effort tier itself was validated by readEffort (four tiers); the
    // catalog's advertised efforts are informational only and never gate a save.
  }
  return errors;
}

function configEquals(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

/**
 * Create the one model-settings instance owned by the plugin.
 *
 * @param {object} options
 * @param {string} options.stateRoot absolute plugin state directory
 *   (`<workspace>/.dsh-paper-translator`); `model-config.json` lives directly
 *   under it.
 * @param {object} [options.config] merged plugin YAML config. Reserved: the
 *   effective base route is supplied by the caller (`llm.resolveRoute`), so an
 *   empty setting always means "follow that base route".
 * @param {(message: string) => void} [options.log]
 * @param {object} [options.ctx] Host plugin context, used by `catalog()` through
 *   `modelController.catalog()` (DSH 0.3.0+) with a
 *   `sessionController.modelCatalog()` fallback, and by {@link collectModelReport}.
 * @param {() => Promise<unknown>} [options.catalogProvider] optional explicit
 *   catalog source (tests, or a Host without either catalog service).
 * @param {() => number} [options.now] clock injection for the catalog cache
 *   (tests).
 * @returns {object} the contract §4.1 API
 */
export function createModelSettings({
  stateRoot,
  config = {},
  log = () => {},
  ctx = null,
  catalogProvider = null,
  now = Date.now,
} = {}) {
  const root = String(stateRoot ?? '').trim();
  if (!root) throw new TypeError('createModelSettings: stateRoot is required');
  const filePath = path.join(root, MODEL_CONFIG_FILE);
  const clock = typeof now === 'function' ? now : Date.now;
  const logLine = (message) => {
    try {
      if (typeof log === 'function') log(`model-settings: ${message}`);
    } catch {
      /* logging must never break settings handling */
    }
  };
  // `config` is part of the contract signature; the effective route always comes
  // from the base route the caller passes in, so nothing here re-derives it.
  void config;

  let loaded = null;
  let loading = null;
  let loadedFromFile = false;
  let catalogCache = { at: 0, value: null };
  let catalogInflight = null;

  async function readFromDisk() {
    let raw;
    let fromFile = false;
    try {
      const stat = await fsp.stat(filePath);
      if (!stat.isFile()) throw new Error('path is not a regular file');
      if (stat.size > MAX_CONFIG_BYTES) throw new Error(`file is ${stat.size} bytes (limit ${MAX_CONFIG_BYTES})`);
      raw = JSON.parse(await fsp.readFile(filePath, 'utf8'));
      fromFile = true;
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        // First run: the defaults are the normal state, not a problem to log.
        loaded = defaultModelConfig();
        loadedFromFile = false;
        return;
      }
      logLine(`${MODEL_CONFIG_FILE} could not be used (${String(error.message ?? error).slice(0, 300)}); falling back to defaults`);
    }
    const normalized = normalizeModelConfig(raw);
    for (const warning of normalized.warnings) logLine(warning);
    for (const problem of normalized.errors) logLine(`invalid stored setting: ${problem}`);
    if (normalized.ok && isLegacyDefaultModelConfig(normalized.value)) {
      logLine('untouched PT-16 default budgets upgraded to the PT-17 unlimited defaults; press Reset to persist the new defaults explicitly');
      loaded = defaultModelConfig();
    } else {
      loaded = normalized.value;
    }
    loadedFromFile = fromFile;
  }

  async function load() {
    if (loaded) return cloneJson(loaded);
    if (!loading) loading = readFromDisk().finally(() => { loading = null; });
    await loading;
    return cloneJson(loaded || defaultModelConfig());
  }

  function get() {
    return cloneJson(loaded || defaultModelConfig());
  }

  async function writeConfigFile(value) {
    const text = `${JSON.stringify(value, null, 2)}\n`;
    await fsp.mkdir(root, { recursive: true });
    const tempPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    try {
      await fsp.writeFile(tempPath, text, 'utf8');
      await fsp.rename(tempPath, filePath);
      return;
    } catch {
      await fsp.rm(tempPath, { force: true }).catch(() => {});
      try {
        await fsp.writeFile(filePath, text, 'utf8');
      } catch (error) {
        throw new ModelSettingsError(
          `could not persist ${MODEL_CONFIG_FILE}: ${String(error && error.message ? error.message : error).slice(0, 300)}`,
          { code: 'models/write-failed', status: 500 },
        );
      }
    }
  }

  async function save(patch) {
    const current = await load();
    if (!isPlainObject(patch)) {
      throw new ModelSettingsError('model settings body must be a JSON object', { code: 'models/invalid-body' });
    }
    const merged = mergeModelConfig(current, patch);
    if (merged.errors.length > 0) {
      throw new ModelSettingsError(merged.errors[0], { code: 'models/invalid-config', errors: merged.errors });
    }
    const normalized = normalizeModelConfig(merged.value);
    for (const warning of merged.warnings) logLine(warning);
    for (const warning of normalized.warnings) logLine(warning);
    if (!normalized.ok) {
      throw new ModelSettingsError(normalized.errors[0], { code: 'models/invalid-config', errors: normalized.errors });
    }
    const needsCatalog = Boolean(
      normalized.value.translation.provider || normalized.value.translation.model
      || normalized.value.notes.provider || normalized.value.notes.model,
    );
    let catalogValue = null;
    if (needsCatalog) {
      catalogValue = await catalog();
      if (!catalogValue || catalogValue.unavailable) {
        throw new ModelSettingsError(
          `the model catalog is unavailable, so the provider/model settings cannot be validated: ${catalogValue && catalogValue.unavailableReason ? catalogValue.unavailableReason : 'unknown reason'}`,
          { code: 'models/catalog-unavailable' },
        );
      }
    }
    const routeErrors = validateRoutesAgainstCatalog(normalized.value, catalogValue);
    if (routeErrors.length > 0) {
      throw new ModelSettingsError(routeErrors[0], { code: 'models/invalid-config', errors: routeErrors });
    }
    const changed = !configEquals(current, normalized.value);
    if (changed) await writeConfigFile(normalized.value);
    loaded = normalized.value;
    loadedFromFile = true;
    return { value: cloneJson(loaded), changed };
  }

  async function reset() {
    const current = await load();
    const value = defaultModelConfig();
    const changed = !configEquals(current, value);
    await writeConfigFile(value);
    loaded = value;
    loadedFromFile = true;
    return { value: cloneJson(value), changed };
  }

  async function readCatalogRaw() {
    if (typeof catalogProvider === 'function') return catalogProvider();
    // DSH 0.3.0 published the deployment catalog under the `models` Remote
    // namespace, backed by the Host `modelController` service (`catalog()`).
    // `sessionController.modelCatalog()` is the pre-0.3.0 Host API and remains
    // as a fallback for older compositions.
    const models = safeService(ctx, 'modelController');
    if (models && typeof models.catalog === 'function') return models.catalog();
    const controller = safeService(ctx, 'sessionController');
    if (controller && typeof controller.modelCatalog === 'function') return controller.modelCatalog();
    throw new Error('modelController.catalog() / sessionController.modelCatalog() is unavailable');
  }

  /**
   * Live model catalog (contract §4.2), cached for 30 s; an unavailable catalog
   * is retried after 5 s so a late Host service can recover. Never throws: the
   * result carries `unavailable:true` and `unavailableReason` instead, and
   * `save()` turns that into a 400 `models/catalog-unavailable`.
   *
   * @param {{refresh?: boolean}} [options] `refresh:true` bypasses the cache
   */
  async function catalog(options = {}) {
    const refresh = Boolean(options && options.refresh);
    const cached = catalogCache.value;
    if (!refresh && cached) {
      const ttl = cached.unavailable ? CATALOG_FAILURE_TTL_MS : CATALOG_TTL_MS;
      if (Number(clock()) - catalogCache.at < ttl) return cloneJson(cached);
    }
    if (catalogInflight) {
      await catalogInflight;
      return cloneJson(catalogCache.value);
    }
    catalogInflight = (async () => {
      try {
        return normalizeModelCatalog(await readCatalogRaw());
      } catch (error) {
        const reason = String(error && error.message ? error.message : error).slice(0, 300);
        logLine(`model catalog unavailable: ${reason}`);
        const value = normalizeModelCatalog(null);
        value.unavailableReason = reason;
        return value;
      }
    })();
    try {
      const value = await catalogInflight;
      catalogCache = { at: Number(clock()) || 0, value };
    } finally {
      catalogInflight = null;
    }
    return cloneJson(catalogCache.value);
  }

  /** Override `baseRoute` with the configured translation route ('' never overrides). */
  function translationRoute(baseRoute) {
    const route = isPlainObject(baseRoute) ? { ...baseRoute } : {};
    const settings = get().translation;
    if (settings.provider) route.provider = settings.provider;
    if (settings.model) route.model = settings.model;
    if (settings.reasoningEffort) route.reasoningEffort = settings.reasoningEffort;
    return route;
  }

  /**
   * Per-stage reasoning override; the empty setting leaves the route untouched
   * (same semantics as `lib/llm.js` `routeForStage`, inlined here so this module
   * stays dependency-free).
   */
  function stageRoute(baseRoute, stage) {
    const route = isPlainObject(baseRoute) ? baseRoute : {};
    const key = String(stage ?? '').trim().toLowerCase();
    if (!STAGE_NAMES.includes(key)) return route;
    const effort = get().translation.stageReasoning[key];
    if (!effort || route.reasoningEffort === effort) return route;
    return { ...route, reasoningEffort: effort };
  }

  /**
   * `{batchChars,batchBlocks,concurrency}` for `translatePaper`.
   * A budget of `0` means "unlimited" and is returned as-is; the caller maps it
   * to `Infinity` for `lib/llm.js` (§3.2).
   */
  function translationOptions() {
    const settings = get().translation;
    return {
      batchChars: settings.batchChars,
      batchBlocks: settings.batchBlocks,
      concurrency: settings.concurrency,
    };
  }

  /** `{provider,model,reasoningEffort}` when an explicit note model is set, else null. */
  function noteRoute() {
    const settings = get().notes;
    if (!settings.provider && !settings.model && !settings.reasoningEffort) return null;
    return {
      provider: settings.provider,
      model: settings.model,
      reasoningEffort: settings.reasoningEffort,
    };
  }

  /**
   * Context-injection byte budgets for the note graph/article/attachment blocks.
   * A budget of `0` means "unlimited" (inject the whole block), not "off".
   */
  function noteContextBudgets() {
    return { ...get().notes.context };
  }

  /**
   * Note turn timeout in milliseconds (minutes × 60000).
   * `0` means "no timeout" (only a manual stop ends the turn); the caller must
   * therefore skip its timeout race instead of arming a 0 ms timer (§3.2).
   */
  function noteTurnTimeoutMs() {
    return get().notes.turnTimeoutMinutes * 60 * 1000;
  }

  /**
   * Finite non-negative budget number or `0` (unlimited). Defensive only: values
   * from `get()` are normalized, so this keeps health/report JSON free of
   * `Infinity`/`NaN` even if a future caller stores one (§3.1).
   */
  function budgetNumber(value) {
    const number = Number(value);
    return Number.isFinite(number) && number >= 0 ? number : 0;
  }

  /** Static, non-sensitive summary for `/api/health` (no key material, no paths). */
  function healthSummary() {
    const settings = get();
    const cached = catalogCache.value;
    return {
      version: MODEL_CONFIG_VERSION,
      configFile: MODEL_CONFIG_FILE,
      loaded: Boolean(loaded),
      source: loadedFromFile ? 'file' : 'default',
      // PT-17 §3.1: 0 = unlimited everywhere; the report never carries Infinity.
      reasoningEfforts: [...MODEL_LIMITS.reasoningEfforts],
      presets: cloneJson(MODEL_LIMITS.presets),
      translation: {
        configured: Boolean(
          settings.translation.provider || settings.translation.model || settings.translation.reasoningEffort,
        ),
        provider: settings.translation.provider,
        model: settings.translation.model,
        reasoningEffort: settings.translation.reasoningEffort,
        batchChars: budgetNumber(settings.translation.batchChars),
        batchBlocks: budgetNumber(settings.translation.batchBlocks),
        concurrency: budgetNumber(settings.translation.concurrency),
        stageReasoning: { ...settings.translation.stageReasoning },
      },
      notes: {
        configured: Boolean(settings.notes.provider || settings.notes.model || settings.notes.reasoningEffort),
        provider: settings.notes.provider,
        model: settings.notes.model,
        reasoningEffort: settings.notes.reasoningEffort,
        context: {
          graph: budgetNumber(settings.notes.context.graph),
          edge: budgetNumber(settings.notes.context.edge),
          article: budgetNumber(settings.notes.context.article),
          attachments: budgetNumber(settings.notes.context.attachments),
        },
        turnTimeoutMinutes: budgetNumber(settings.notes.turnTimeoutMinutes),
      },
      catalog: cached
        ? {
          available: !cached.unavailable,
          providers: Array.isArray(cached.providers) ? cached.providers.length : 0,
          models: Array.isArray(cached.providers)
            ? cached.providers.reduce((total, provider) => total
              + (Array.isArray(provider.models) ? provider.models.length : 0), 0)
            : 0,
        }
        : { available: false, providers: 0, models: 0 },
    };
  }

  return {
    filePath,
    load,
    get,
    save,
    reset,
    catalog,
    translationRoute,
    stageRoute,
    translationOptions,
    noteRoute,
    noteContextBudgets,
    noteTurnTimeoutMs,
    healthSummary,
  };
}
