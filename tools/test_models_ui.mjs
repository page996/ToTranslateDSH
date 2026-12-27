#!/usr/bin/env node
/**
 * PT-16 §4.4 unit test: model settings panel (client.js).
 *
 *   node tools/test_models_ui.mjs
 *
 * The client plugin is loaded in a `vm` context with a tiny React shim (no
 * browser, no Host, no DOM — `React.createElement` just builds plain trees).
 * The module's `__test__` surface exposes the pure helpers used by the panel
 * plus `ModelPanel` itself, so this test covers:
 *
 *   - settings → control values (selects/inputs) and catalog option lists;
 *   - provider/model/stage reset semantics;
 *   - API-key status badge mapping and "never echo a key" rendering;
 *   - dirty detection and the PUT save payload shape;
 *   - 400 errors[] flattening and per-line rendering;
 *   - graceful degradation when the Host API is missing (404/405/501);
 *   - static sidebar wiring (tab order, label/icon, request routes).
 *
 * Exit code 0 = every assertion passed.
 */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const repoRoot = new URL('../', import.meta.url);
const read = (relative) => readFile(new URL(relative, repoRoot), 'utf8').then((text) => text.replace(/\r\n/g, '\n'));
const plain = (value) => JSON.parse(JSON.stringify(value));

/* --------------------------------------------------------------- React shim */
/*
 * Elements are `{ type, props }`; function components are invoked lazily by the
 * tree walker below. Hooks are inert: ModelPanel is a pure renderer, so only
 * initial values are needed. Kept intentionally tiny — no dependency on React
 * or a DOM implementation.
 */
const ReactShim = {
  createElement(type, config, ...children) {
    const props = { ...(config || {}) };
    if (children.length > 0) props.children = children.length === 1 ? children[0] : children;
    return { type, props };
  },
  useState(initial) {
    return [typeof initial === 'function' ? initial() : initial, () => {}];
  },
  useEffect() {},
  useMemo(factory) { return factory(); },
  useCallback(fn) { return fn; },
  useRef(initial) { return { current: initial }; },
};

/* ------------------------------------------------------------- client module */
const source = await read('client.js');
let captured = null;
const sandbox = {
  window: {
    __ModuleLoader__: {
      load(spec) { captured = spec; },
    },
  },
  navigator: { language: 'en' },
  console,
};
vm.createContext(sandbox);
vm.runInContext(source, sandbox, { filename: 'client.js' });

assert.ok(captured, 'client.js must register through window.__ModuleLoader__.load');
assert.equal(captured.id, '@page996/dsh-paper-translator');
assert.equal(typeof captured.factory, 'function');

const plugin = captured.factory((id) => {
  assert.equal(id, 'react', 'the client plugin may only require react');
  return ReactShim;
});
assert.deepEqual([...plugin.inject], ['slots', 'locale']);
assert.equal(typeof plugin.apply, 'function');
assert.ok(plugin.__test__, 'client.js must expose the __test__ surface used by this test');

const ui = plugin.__test__;
const dict = ui.DICT;
const tEn = (key) => (dict.en[key] !== undefined ? dict.en[key] : key);

/* -------------------------------------------------------------- fixtures */
/*
 * PT-17 fixture: budgets mix 0 (= unlimited) and explicit caps so one render
 * exercises both the checked and unchecked "Unlimited" controls.
 */
const SAMPLE_SETTINGS = {
  translation: {
    provider: 'opencode', model: 'gpt-x', reasoningEffort: 'high',
    batchChars: 70000, batchBlocks: 60, concurrency: 4,
    stageReasoning: { glossary: '', translate: '', equation: 'low', qa: 'max' },
  },
  notes: {
    provider: 'other', model: 'm1', reasoningEffort: 'low',
    context: { graph: 0, edge: 200000, article: 1000, attachments: 0 },
    turnTimeoutMinutes: 0,
  },
};

const SAMPLE_DATA = {
  ok: true,
  version: 1,
  settings: SAMPLE_SETTINGS,
  effective: {
    translation: { provider: 'opencode', model: 'gpt-x', reasoningEffort: 'high', source: 'plugin' },
    notes: { provider: '', model: '', reasoningEffort: '', source: 'dsh-default' },
  },
  catalog: {
    defaultSelection: {},
    providers: [
      {
        id: 'opencode',
        name: { zh: 'OpenCode', en: 'OpenCode' },
        models: [
          {
            id: 'gpt-x',
            name: 'GPT-X',
            reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }], defaultEffort: 'low' },
          },
          { id: 'gpt-y', name: 'GPT-Y' },
        ],
      },
      { id: 'other', name: 'Other', models: [{ id: 'm1', name: 'M1' }] },
    ],
  },
  providers: [
    {
      id: 'opencode',
      name: 'OpenCode',
      apiKey: { configured: true, source: 'env', writable: true, ref: 'OPENCODE_GO_API_KEY' },
    },
    {
      id: 'other',
      name: 'Other',
      apiKey: { configured: false, source: '', writable: true, ref: 'OTHER_API_KEY' },
    },
  ],
  // Real Host shape: lib/model-settings' MODEL_LIMITS (nested sections, per-block
  // context ranges, 0 = unlimited, plus the generous presets).
  limits: {
    translation: {
      batchChars: { min: 0, max: 1000000, default: 0 },
      batchBlocks: { min: 0, max: 1000, default: 0 },
      concurrency: { min: 1, max: 32, default: 8 },
    },
    notes: {
      context: {
        graph: { min: 0, max: 1000000, default: 0 },
        edge: { min: 0, max: 1000000, default: 0 },
        article: { min: 0, max: 1000000, default: 0 },
        attachments: { min: 0, max: 1000000, default: 0 },
      },
      turnTimeoutMinutes: { min: 0, max: 1440, default: 0 },
    },
    reasoningEfforts: ['', 'low', 'high', 'max'],
    stages: ['glossary', 'translate', 'equation', 'qa'],
    presets: {
      translation: { batchChars: 60000, batchBlocks: 100, concurrency: 8 },
      notes: {
        context: { graph: 200000, edge: 200000, article: 200000, attachments: 100000 },
        turnTimeoutMinutes: 120,
      },
    },
  },
};

/* ------------------------------------------------------- test render helper */
/*
 * Build a plain `{ type, props }` tree by invoking function components. This is
 * enough for the pure renderers under test: no hooks, no DOM, no effects.
 */
function collectTree(tree) {
  const elements = [];
  const texts = [];
  const walk = (node) => {
    if (node === null || node === undefined || node === true || node === false) return;
    if (Array.isArray(node)) { node.forEach(walk); return; }
    if (typeof node === 'string' || typeof node === 'number') { texts.push(String(node)); return; }
    if (typeof node !== 'object') return;
    if (typeof node.type === 'function') { walk(node.type(node.props || {})); return; }
    elements.push(node);
    walk(node.props ? node.props.children : null);
  };
  walk(tree);
  return { elements, texts };
}

function renderPanel(overrides) {
  const calls = [];
  const props = {
    t: tEn,
    lang: 'en',
    data: SAMPLE_DATA,
    draft: ui.modelsDraftFromSettings(SAMPLE_SETTINGS),
    dirty: false,
    busy: false,
    errors: [],
    error: '',
    notice: '',
    apiKey: { provider: 'opencode', value: '' },
    stageOpen: false,
    onField: (...args) => calls.push(['field', ...args]),
    onProviderChange: (...args) => calls.push(['provider', ...args]),
    onModelChange: (...args) => calls.push(['model', ...args]),
    onStageChange: (...args) => calls.push(['stage', ...args]),
    onToggleStage: (...args) => calls.push(['toggleStage', ...args]),
    onPreset: (...args) => calls.push(['preset', ...args]),
    onApiKeyProvider: (...args) => calls.push(['keyProvider', ...args]),
    onApiKeyValue: (...args) => calls.push(['keyValue', ...args]),
    onSave: (...args) => calls.push(['save', ...args]),
    onReset: (...args) => calls.push(['reset', ...args]),
    onRefresh: (...args) => calls.push(['refresh', ...args]),
    onSaveKey: (...args) => calls.push(['saveKey', ...args]),
    onClearKey: (...args) => calls.push(['clearKey', ...args]),
    ...overrides,
  };
  const tree = ui.ModelPanel(props);
  const { elements, texts } = collectTree(tree);
  const byId = (id) => elements.find((element) => element.props && element.props.id === id) || null;
  const byClass = (name) => elements.filter((element) => typeof element.props?.className === 'string'
    && element.props.className.split(/\s+/).includes(name));
  return { tree, props, calls, elements, texts, byId, byClass };
};

const optionValues = (select) => {
  assert.ok(select, 'expected a rendered <select>');
  const children = Array.isArray(select.props.children) ? select.props.children : [select.props.children];
  return children.filter(Boolean).map((option) => option.props.value);
};

/* ============================================================== static wiring */

assert.deepEqual([...ui.SIDEBAR_TABS], ['library', 'translate', 'jobs', 'models', 'skills', 'env']);
assert.match(source, /const SIDEBAR_TABS = \['library', 'translate', 'jobs', 'models', 'skills', 'env'\];/);
assert.ok(source.includes("if (tabId === 'models') return t('models');"), 'the sidebar tab label must resolve t("models")');
assert.ok(source.includes("tabId === 'models' ? 'models'"), 'the sidebar tab must use the models icon');
assert.ok(source.includes('h(ModelPanel, {'), 'the sidebar must render the ModelPanel component');
assert.ok(source.includes("type: 'password'"), 'the API-key input must be a password field');
assert.ok(source.includes("autoComplete: 'new-password'"), 'the API-key input must not be autofilled by the browser');
// The panel styles live in the existing <style> block and reuse theme tokens
// (no new CSS file / no external dependency).
for (const marker of [
  '.pt-models{', '.pt-models-section{', '.pt-models-grid{', '.pt-models-badge.ok{', '.pt-models-errors{',
  '.pt-models-budget-row{', '.pt-models-check{', '.pt-models-preset-row{',
]) {
  assert.ok(source.includes(marker), `client.js CSS is missing ${marker}`);
}
assert.ok(!source.includes('<link rel="stylesheet"'), 'the model panel must not add an external stylesheet');
// PT-17 §3.3 wiring: the panel receives the preset handler from Page.
assert.ok(source.includes('onPreset: applyModelsPreset'), 'the sidebar must pass the preset handler to ModelPanel');

assert.deepEqual(plain(ui.MODELS_API), {
  root: '/paper-translator/api/models',
  reset: '/paper-translator/api/models/reset',
  apiKey: '/paper-translator/api/models/api-key',
});

// Request shapes (§4.2): GET snapshot/refresh, PUT save, POST reset, POST/DELETE
// API key. A guard on the exact call shape catches route-method drift.
assert.ok(source.includes("request(MODELS_API.root + (refresh ? '?refresh=1' : ''))"), 'GET /api/models request is missing');
assert.ok(
  source.includes("request(MODELS_API.root, { method: 'PUT', body: JSON.stringify(payload) })"),
  'PUT /api/models request is missing',
);
assert.ok(source.includes("request(MODELS_API.reset, { method: 'POST' })"), 'POST /api/models/reset request is missing');
assert.ok(
  source.includes("request(MODELS_API.apiKey, { method: 'POST', body: JSON.stringify({ provider, apiKey: value }) })"),
  'POST /api/models/api-key request is missing',
);
assert.ok(
  source.includes("request(MODELS_API.apiKey + '?provider=' + encodeURIComponent(provider), { method: 'DELETE' })"),
  'DELETE /api/models/api-key request is missing',
);
assert.ok((source.match(/void refreshHealth\(\);/g) || []).length >= 2, 'save/reset must refresh the health summary');

/* ------------------------------------------------------- dictionary parity */
{
  const zhKeys = Object.keys(dict['zh-CN']).filter((key) => key.startsWith('models'));
  const enKeys = Object.keys(dict.en).filter((key) => key.startsWith('models'));
  assert.ok(zhKeys.length >= 60, `expected at least 60 models* keys, saw ${zhKeys.length}`);
  assert.equal(zhKeys.length, enKeys.length, 'ZH/EN models* dictionaries must have the same key count');
  for (const key of zhKeys) {
    assert.equal(typeof dict.en[key], 'string', `missing EN translation for ${key}`);
    assert.ok(dict.en[key].length > 0, `empty EN translation for ${key}`);
  }
  for (const key of enKeys) {
    assert.equal(typeof dict['zh-CN'][key], 'string', `missing ZH translation for ${key}`);
    assert.ok(dict['zh-CN'][key].length > 0, `empty ZH translation for ${key}`);
  }
  // Keys the panel renders unconditionally must exist in both languages.
  for (const key of [
    'models', 'modelsTitle', 'modelsSub', 'modelsTranslation', 'modelsNotes', 'modelsApiKeys',
    'modelsProvider', 'modelsModel', 'modelsReasoning', 'modelsDefault', 'modelsFollowDsh',
    'modelsEffortLow', 'modelsEffortHigh', 'modelsEffortMax', 'modelsEffortReported',
    'modelsStage', 'modelsStageGlossary', 'modelsStageTranslate', 'modelsStageEquation', 'modelsStageQa',
    'modelsBatchChars', 'modelsBatchBlocks', 'modelsConcurrency', 'modelsRange',
    'modelsUnlimited', 'modelsPreset', 'modelsPresetHint',
    'modelsNotesHint', 'modelsContext', 'modelsContextGraph', 'modelsContextEdge',
    'modelsContextArticle', 'modelsContextAttachments', 'modelsTurnTimeout', 'modelsTurnTimeoutHint',
    'modelsKeyProvider', 'modelsKeySave', 'modelsKeyClear', 'modelsKeyPlaceholder',
    'modelsKeyConfigured', 'modelsKeyMissing', 'modelsKeyReadOnly', 'modelsKeyNoKeyNeeded',
    'modelsKeyUnavailable', 'modelsKeyUnknown', 'modelsKeySource', 'modelsKeyRef',
    'modelsSave', 'modelsReset', 'modelsRefresh', 'modelsDirty', 'modelsLoading',
    'modelsUnavailable', 'modelsUnavailableHint', 'modelsErrorTitle', 'modelsNoCatalog',
    'modelsEffective', 'modelsEffectivePlugin', 'modelsEffectiveDsh',
  ]) {
    assert.ok(dict['zh-CN'][key] && dict.en[key], `dictionary key ${key} is missing`);
  }
  // PT-17: the four reasoning tiers are labelled in both dictionaries.
  assert.equal(dict.en.modelsEffortLow, 'Low');
  assert.equal(dict.en.modelsEffortHigh, 'High');
  assert.equal(dict.en.modelsEffortMax, 'Max');
}
assert.equal(ui.modelsLocalized({ zh: '中文', en: 'English' }, 'zh-CN'), '中文');
assert.equal(ui.modelsLocalized({ zh: '中文', en: 'English' }, 'en'), 'English');
assert.equal(ui.modelsLocalized('plain', 'en'), 'plain');
assert.equal(ui.modelsLocalized(null, 'en'), '');

/* ================================================= settings → control values */

{
  const draft = ui.modelsDraftFromSettings(SAMPLE_SETTINGS);
  assert.deepEqual(plain(draft), {
    translation: {
      provider: 'opencode', model: 'gpt-x', reasoningEffort: 'high',
      batchChars: '70000', batchBlocks: '60', concurrency: '4',
      stageReasoning: { glossary: '', translate: '', equation: 'low', qa: 'max' },
    },
    notes: {
      provider: 'other', model: 'm1', reasoningEffort: 'low',
      context: { graph: '0', edge: '200000', article: '1000', attachments: '0' },
      turnTimeoutMinutes: '0',
    },
  });

  // Missing/corrupt settings fall back to the documented defaults: 0 = unlimited
  // for every budget, concurrency 8.
  const fallback = ui.modelsDraftFromSettings(null);
  assert.equal(fallback.translation.batchChars, '0');
  assert.equal(fallback.translation.batchBlocks, '0');
  assert.equal(fallback.translation.concurrency, '8');
  assert.equal(fallback.notes.turnTimeoutMinutes, '0');
  assert.deepEqual(plain(fallback.notes.context), { graph: '0', edge: '0', article: '0', attachments: '0' });
  assert.deepEqual(plain(fallback.translation.stageReasoning), { glossary: '', translate: '', equation: '', qa: '' });

  // Malformed numbers never leak NaN/undefined into a controlled input.
  const corrupt = ui.modelsDraftFromSettings({
    translation: { batchChars: 'abc', batchBlocks: null, concurrency: '3' },
    notes: { context: { graph: 'x' }, turnTimeoutMinutes: undefined },
  });
  assert.equal(corrupt.translation.batchChars, '0');
  assert.equal(corrupt.translation.batchBlocks, '0');
  assert.equal(corrupt.translation.concurrency, '3');
  assert.equal(corrupt.notes.context.graph, '0');
  assert.equal(corrupt.notes.turnTimeoutMinutes, '0');

  // PT-17 migration: legacy 'off'/'default' efforts render as the default tier.
  const legacyEfforts = ui.modelsDraftFromSettings({
    translation: { reasoningEffort: 'off', stageReasoning: { glossary: 'OFF', translate: 'default', equation: 'low' } },
    notes: { reasoningEffort: 'Default' },
  });
  assert.equal(legacyEfforts.translation.reasoningEffort, '');
  assert.equal(legacyEfforts.notes.reasoningEffort, '');
  assert.deepEqual(plain(legacyEfforts.translation.stageReasoning), {
    glossary: '', translate: '', equation: 'low', qa: '',
  });
  assert.equal(ui.modelsEffortText('off'), '');
  assert.equal(ui.modelsEffortText('default'), '');
  assert.equal(ui.modelsEffortText('MAX'), 'max');

  assert.deepEqual(plain(ui.modelsDraftFromResponse({ settings: SAMPLE_SETTINGS })), plain(draft));
  assert.deepEqual(plain(ui.modelsDraftFromResponse(null)), plain(fallback));
}

/* ============================================ provider/model/stage resets */

{
  const draft = ui.modelsDraftFromSettings(SAMPLE_SETTINGS);

  // Provider switch: dependent model + reasoning + (translation) stage resets.
  const switched = ui.modelsWithProvider(draft, 'translation', 'other');
  assert.equal(switched.translation.provider, 'other');
  assert.equal(switched.translation.model, '');
  assert.equal(switched.translation.reasoningEffort, '');
  assert.deepEqual(plain(switched.translation.stageReasoning), { glossary: '', translate: '', equation: '', qa: '' });
  // …and only the translation group is touched.
  assert.equal(switched.notes.provider, 'other');
  assert.equal(switched.notes.model, 'm1');

  // Selecting the same provider is a no-op (stable object, dirty stays false).
  assert.equal(ui.modelsWithProvider(draft, 'translation', 'opencode'), draft);
  assert.equal(ui.modelsWithProvider(draft, 'bogus', 'other'), draft);

  // Switching away and back does not restore the old model: the draft keeps the
  // reset (the user must re-select it), which is what the panel renders.
  assert.equal(ui.modelsWithProvider(ui.modelsWithProvider(draft, 'notes', 'opencode'), 'notes', 'other').notes.model, '');

  // Model switch resets the effort because efforts are model-declared.
  const modelChanged = ui.modelsWithModel(draft, 'translation', 'gpt-y');
  assert.equal(modelChanged.translation.model, 'gpt-y');
  assert.equal(modelChanged.translation.reasoningEffort, '');
  assert.equal(ui.modelsWithModel(draft, 'translation', 'gpt-x'), draft);
  assert.equal(ui.modelsWithModel(draft, 'nope', 'x'), draft);

  // Stage overrides are independent of provider/model resets when unchanged.
  const stageChanged = ui.modelsWithStage(draft, 'translate', 'max');
  assert.equal(stageChanged.translation.stageReasoning.translate, 'max');
  assert.equal(stageChanged.translation.stageReasoning.glossary, '');
  assert.equal(ui.modelsWithStage(draft, 'bogus', 'low'), draft);
  // A legacy 'off' stage value normalizes to the default tier, never stored raw.
  assert.equal(ui.modelsWithStage(draft, 'equation', 'off').translation.stageReasoning.equation, '');

  // Immutability: helpers never mutate their input.
  assert.deepEqual(plain(draft), plain(ui.modelsDraftFromSettings(SAMPLE_SETTINGS)));
}

/* =================================================================== dirty */

{
  const draft = ui.modelsDraftFromSettings(SAMPLE_SETTINGS);
  const baseline = ui.modelsDraftSignature(draft);
  assert.equal(ui.modelsIsDirty(draft, baseline), false);

  const edited = ui.modelsSetPath(draft, 'translation.batchChars', '80000');
  assert.equal(edited.translation.batchChars, '80000');
  assert.equal(ui.modelsIsDirty(edited, baseline), true);

  // Numeric text with the same value is not a real edit (no false dirty).
  assert.equal(ui.modelsIsDirty(ui.modelsSetPath(draft, 'translation.batchChars', '070000'), baseline), false);
  assert.equal(ui.modelsIsDirty(ui.modelsSetPath(draft, 'notes.context.graph', '0'), baseline), false);
  assert.equal(ui.modelsIsDirty(ui.modelsSetPath(draft, 'notes.context.edge', '200000'), baseline), false);

  // 0 = unlimited is a real, serializable state: re-checking "Unlimited" on a
  // capped field, or clearing a cap, flips the dirty flag.
  assert.equal(ui.modelsValueUnlimited('0'), true);
  assert.equal(ui.modelsValueUnlimited(''), true);
  assert.equal(ui.modelsValueUnlimited('200000'), false);
  assert.equal(ui.modelsIsDirty(ui.modelsSetPath(draft, 'notes.context.edge', '0'), baseline), true);
  assert.equal(ui.modelsIsDirty(ui.modelsSetPath(draft, 'notes.context.graph', '200000'), baseline), true);

  // Nested paths create new nodes and keep the previous draft intact.
  const nested = ui.modelsSetPath(draft, 'notes.context.article', '0');
  assert.equal(nested.notes.context.article, '0');
  assert.equal(draft.notes.context.article, '1000');

  assert.equal(ui.modelsSetPath(draft, '', 'x'), draft);
  assert.equal(ui.modelsSetPath(draft, 'missing.path', 'x'), draft);
}

/* ============================================================= save payload */

{
  const draft = ui.modelsDraftFromSettings(SAMPLE_SETTINGS);
  const payload = ui.modelsDraftToPayload(draft);
  assert.deepEqual(plain(payload), {
    translation: {
      provider: 'opencode', model: 'gpt-x', reasoningEffort: 'high',
      batchChars: 70000, batchBlocks: 60, concurrency: 4,
      stageReasoning: { glossary: '', translate: '', equation: 'low', qa: 'max' },
    },
    notes: {
      provider: 'other', model: 'm1', reasoningEffort: 'low',
      context: { graph: 0, edge: 200000, article: 1000, attachments: 0 },
      turnTimeoutMinutes: 0,
    },
  });
  // Only the two contract groups are sent; numbers are numbers.
  assert.deepEqual(Object.keys(plain(payload)), ['translation', 'notes']);
  for (const key of ['batchChars', 'batchBlocks', 'concurrency']) {
    assert.equal(typeof payload.translation[key], 'number', `${key} must be numeric in the payload`);
  }
  for (const key of ['graph', 'edge', 'article', 'attachments']) {
    assert.equal(typeof payload.notes.context[key], 'number');
  }
  assert.equal(typeof payload.notes.turnTimeoutMinutes, 'number');

  // Invalid numeric text is forwarded verbatim so the Host can report a 400.
  const invalid = ui.modelsDraftToPayload(ui.modelsSetPath(draft, 'translation.concurrency', 'lots'));
  assert.equal(invalid.translation.concurrency, 'lots');
  // An emptied number field means 0 = unlimited.
  const emptied = ui.modelsDraftToPayload(ui.modelsSetPath(draft, 'translation.batchChars', ''));
  assert.equal(emptied.translation.batchChars, 0);
  // Empty provider/model/reasoning stay empty strings ("follow default").
  const defaulted = ui.modelsDraftToPayload(ui.modelsDraftFromSettings(null));
  assert.equal(defaulted.translation.provider, '');
  assert.equal(defaulted.notes.reasoningEffort, '');
  // PT-17 defaults serialize as 0 (unlimited) / concurrency 8.
  assert.deepEqual(plain({
    batchChars: defaulted.translation.batchChars,
    batchBlocks: defaulted.translation.batchBlocks,
    concurrency: defaulted.translation.concurrency,
    context: defaulted.notes.context,
    turnTimeoutMinutes: defaulted.notes.turnTimeoutMinutes,
    stageReasoning: defaulted.translation.stageReasoning,
  }), {
    batchChars: 0,
    batchBlocks: 0,
    concurrency: 8,
    context: { graph: 0, edge: 0, article: 0, attachments: 0 },
    turnTimeoutMinutes: 0,
    stageReasoning: { glossary: '', translate: '', equation: '', qa: '' },
  });
  // A legacy 'off' effort never reaches the Host as an unknown tier.
  const legacyPayload = ui.modelsDraftToPayload(ui.modelsDraftFromSettings({
    translation: { reasoningEffort: 'off' }, notes: { reasoningEffort: 'default' },
  }));
  assert.equal(legacyPayload.translation.reasoningEffort, '');
  assert.equal(legacyPayload.notes.reasoningEffort, '');
}

/* ======================================================= generous presets */

{
  const draft = ui.modelsDraftFromSettings(SAMPLE_SETTINGS);

  // Host-advertised presets are what the two buttons apply.
  const presets = ui.modelsPresetsOf(SAMPLE_DATA);
  assert.deepEqual(plain(presets), plain(ui.MODELS_PRESET_FALLBACK));
  assert.deepEqual(plain(ui.modelsPresetsOf(null)), plain(ui.MODELS_PRESET_FALLBACK));

  // 'batch' preset: batchChars/batchBlocks/concurrency (60000/100/8).
  const batch = ui.modelsApplyPreset(draft, 'batch', presets);
  assert.equal(batch.translation.batchChars, '60000');
  assert.equal(batch.translation.batchBlocks, '100');
  assert.equal(batch.translation.concurrency, '8');
  // …and the route fields are untouched.
  assert.equal(batch.translation.provider, 'opencode');
  assert.equal(batch.translation.model, 'gpt-x');
  const batchPayload = ui.modelsDraftToPayload(batch);
  assert.deepEqual(plain({
    batchChars: batchPayload.translation.batchChars,
    batchBlocks: batchPayload.translation.batchBlocks,
    concurrency: batchPayload.translation.concurrency,
  }), { batchChars: 60000, batchBlocks: 100, concurrency: 8 });

  // 'notes' preset: four context budgets + the 120 min timeout.
  const notes = ui.modelsApplyPreset(draft, 'notes', presets);
  assert.deepEqual(plain(notes.notes.context), {
    graph: '200000', edge: '200000', article: '200000', attachments: '100000',
  });
  assert.equal(notes.notes.turnTimeoutMinutes, '120');
  assert.equal(notes.notes.provider, 'other', 'the notes route is untouched');
  const notesPayload = ui.modelsDraftToPayload(notes);
  assert.deepEqual(plain(notesPayload.notes.context), {
    graph: 200000, edge: 200000, article: 200000, attachments: 100000,
  });
  assert.equal(notesPayload.notes.turnTimeoutMinutes, 120);

  // A fresh (missing-file) draft presets from the fallback values.
  const fromDefaults = ui.modelsDraftToPayload(ui.modelsApplyPreset(ui.modelsDraftFromSettings(null), 'batch'));
  assert.deepEqual(plain({
    batchChars: fromDefaults.translation.batchChars,
    batchBlocks: fromDefaults.translation.batchBlocks,
    concurrency: fromDefaults.translation.concurrency,
  }), { batchChars: 60000, batchBlocks: 100, concurrency: 8 });

  // The host report wins over the fallback; an unknown kind is a no-op.
  const hostPresets = ui.modelsApplyPreset(draft, 'batch', {
    translation: { batchChars: 12345, batchBlocks: 7, concurrency: 9 },
  });
  assert.equal(hostPresets.translation.batchChars, '12345');
  assert.equal(hostPresets.translation.concurrency, '9');
  assert.equal(ui.modelsApplyPreset(draft, 'bogus', presets), draft);
  assert.deepEqual(plain(ui.modelsPresetsOf({ limits: { presets: { translation: { batchChars: 999 } } } }).translation), {
    batchChars: 999,
    batchBlocks: ui.MODELS_PRESET_FALLBACK.translation.batchBlocks,
    concurrency: ui.MODELS_PRESET_FALLBACK.translation.concurrency,
  });
}

/* ============================================================ api-key badge */

{
  assert.deepEqual(plain(ui.modelsApiKeyBadge({
    id: 'a', apiKey: { configured: true, source: 'env', writable: true, ref: 'A_KEY' },
  })), { tone: 'ok', key: 'modelsKeyConfigured', source: 'env', configured: true, writable: true, account: false });

  assert.deepEqual(plain(ui.modelsApiKeyBadge({
    id: 'a', apiKey: { configured: true, writable: false, ref: 'A_KEY' },
  })), { tone: 'ok', key: 'modelsKeyReadOnly', source: '', configured: true, writable: false, account: false });

  assert.deepEqual(plain(ui.modelsApiKeyBadge({
    id: 'a', apiKey: { configured: false, writable: true, ref: 'A_KEY' },
  })), { tone: 'warn', key: 'modelsKeyMissing', source: '', configured: false, writable: true, account: false });

  assert.deepEqual(plain(ui.modelsApiKeyBadge({
    id: 'a', apiKey: { configured: false, writable: false, ref: null },
  })), { tone: 'warn', key: 'modelsKeyUnavailable', source: '', configured: false, writable: false, account: false });

  // deepseek-account: nothing to configure, nothing to write.
  assert.deepEqual(plain(ui.modelsApiKeyBadge({
    id: 'deepseek-account', apiKey: { configured: true, account: true, writable: false, ref: null },
  })), { tone: 'ok', key: 'modelsKeyNoKeyNeeded', source: '', configured: true, writable: false, account: true });

  assert.deepEqual(plain(ui.modelsApiKeyBadge(null)), {
    tone: 'muted', key: 'modelsKeyUnknown', source: '', configured: false, writable: false, account: false,
  });
  assert.deepEqual(plain(ui.modelsApiKeyBadge({ id: 'a' })), {
    tone: 'muted', key: 'modelsKeyUnknown', source: '', configured: false, writable: false, account: false,
  });

  // The API-key provider stays on a catalog-known provider after a refresh.
  assert.equal(ui.modelsDefaultApiKeyProvider([{ id: 'a' }, { id: 'b' }], 'b'), 'b');
  assert.equal(ui.modelsDefaultApiKeyProvider([{ id: 'a' }, { id: 'b' }], 'gone'), 'a');
  assert.equal(ui.modelsDefaultApiKeyProvider([], 'a'), '');
  assert.equal(ui.modelsDefaultApiKeyProvider(null, ''), '');
  assert.equal(ui.modelsDefaultApiKeyProvider([{ id: 'a' }, null, { id: '' }], ''), 'a');

  // The mapping only carries booleans/source — never a credential value.
  const badge = ui.modelsApiKeyBadge({
    id: 'a', apiKey: { configured: true, writable: true, source: 'env', ref: 'A_KEY', value: 'sk-leak' },
  });
  assert.ok(!JSON.stringify(badge).includes('sk-leak'));
}

/* ==================================================== errors / degradation */

{
  assert.deepEqual(plain(ui.modelsErrorsOf({ status: 400, data: { errors: ['a', 'b'] } })), ['a', 'b']);
  assert.deepEqual(plain(ui.modelsErrorsOf({
    status: 400,
    data: { errors: [{ path: 'translation.batchChars', message: 'out of range' }] },
  })), ['translation.batchChars: out of range']);
  assert.deepEqual(plain(ui.modelsErrorsOf({ status: 400, message: 'bad request' })), ['bad request']);
  assert.deepEqual(plain(ui.modelsErrorsOf({ data: { error: 'fallback message' } })), ['fallback message']);
  assert.deepEqual(plain(ui.modelsErrorsOf(null)), []);

  assert.equal(ui.modelsUnavailable({ status: 404 }), true);
  assert.equal(ui.modelsUnavailable({ status: 405 }), true);
  assert.equal(ui.modelsUnavailable({ status: 501 }), true);
  assert.equal(ui.modelsUnavailable({ status: 400 }), false);
  assert.equal(ui.modelsUnavailable({ status: 500 }), false);
  assert.equal(ui.modelsUnavailable(null), false);

  // null/partial snapshot means "host API not enabled" rather than a crash.
  const missing = ui.modelsViewModel(null);
  assert.equal(missing.unavailable, true);
  assert.deepEqual(plain(missing.catalogProviders), []);
  assert.deepEqual(plain(missing.limits.batchChars), { min: 0, max: 1000000, step: 100 });
  assert.equal(ui.modelsViewModel({ unavailable: true, message: 'HTTP 404' }).message, 'HTTP 404');
  // A present-but-unavailable Host catalog (neither modelController.catalog()
  // nor the legacy sessionController.modelCatalog() is live) degrades with the
  // Host-provided reason instead of showing empty dropdowns.
  const catalogDown = ui.modelsViewModel({
    catalog: {
      providers: [],
      unavailable: true,
      unavailableReason: 'modelController.catalog() / sessionController.modelCatalog() is unavailable',
    },
  });
  assert.equal(catalogDown.unavailable, true);
  assert.equal(catalogDown.message, 'modelController.catalog() / sessionController.modelCatalog() is unavailable');
  assert.equal(ui.modelsViewModel(SAMPLE_DATA).unavailable, false);
  assert.deepEqual(plain(ui.modelsViewModel(SAMPLE_DATA).catalogProviders.map((provider) => provider.id)),
    ['opencode', 'other']);
}

/* ============================================== limits / response merging */

{
  const merged = ui.modelsMergeResponse(
    { version: 1, catalog: { providers: [{ id: 'a' }] }, providers: [{ id: 'a' }], settings: SAMPLE_SETTINGS },
    { settings: { notes: { turnTimeoutMinutes: 9 } }, changed: true },
  );
  assert.equal(merged.changed, true);
  assert.equal(merged.settings.notes.turnTimeoutMinutes, 9);
  // A partial PUT/POST response must not blank the catalog or the key status.
  assert.deepEqual(plain(merged.catalog), { providers: [{ id: 'a' }] });
  assert.deepEqual(plain(merged.providers), [{ id: 'a' }]);
  assert.equal(merged.unavailable, false);

  assert.equal(ui.modelsMergeResponse({ unavailable: true }, { catalog: { providers: [] } }).unavailable, false);

  const limits = ui.modelsLimitsOf({
    limits: { batchChars: { min: 100, max: 200 }, concurrency: [2, 4] },
  });
  assert.deepEqual(plain(limits.batchChars), { min: 100, max: 200, step: 100 });
  assert.deepEqual(plain(limits.concurrency), { min: 2, max: 4, step: 1 });
  assert.deepEqual(plain(ui.modelsLimitsOf(null).concurrency), { min: 1, max: 32, step: 1 });
  // Flat legacy context range applies to every block; missing ranges fall back
  // to the Host bound (1000000 bytes, not an arbitrary client number).
  assert.deepEqual(plain(ui.modelsLimitsOf(null).context.graph), { min: 0, max: 1000000, step: 100 });
  assert.deepEqual(plain(ui.modelsLimitsOf(null).batchChars), { min: 0, max: 1000000, step: 100 });
  assert.deepEqual(plain(ui.modelsLimitsOf(null).turnTimeoutMinutes), { min: 0, max: 1440, step: 1 });
  const flatContext = ui.modelsLimitsOf({ limits: { context: { min: 0, max: 65536 } } });
  assert.deepEqual(plain(flatContext.context.attachments), { min: 0, max: 65536, step: 100 });

  // Host MODEL_LIMITS shape: nested translation/notes sections, per-block
  // context ranges (lib/model-settings.js is the source of truth).
  const hostLimits = ui.modelsLimitsOf(SAMPLE_DATA);
  assert.deepEqual(plain(hostLimits.batchChars), { min: 0, max: 1000000, step: 100 });
  assert.deepEqual(plain(hostLimits.batchBlocks), { min: 0, max: 1000, step: 1 });
  assert.deepEqual(plain(hostLimits.concurrency), { min: 1, max: 32, step: 1 });
  assert.deepEqual(plain(hostLimits.context.graph), { min: 0, max: 1000000, step: 100 });
  assert.deepEqual(plain(hostLimits.turnTimeoutMinutes), { min: 0, max: 1440, step: 1 });
  assert.deepEqual(plain(hostLimits.presets), {
    translation: { batchChars: 60000, batchBlocks: 100, concurrency: 8 },
    notes: {
      context: { graph: 200000, edge: 200000, article: 200000, attachments: 100000 },
      turnTimeoutMinutes: 120,
    },
  });
  const perBlock = ui.modelsLimitsOf({ limits: { notes: { context: { edge: { min: 0, max: 5000 } } } } });
  assert.deepEqual(plain(perBlock.context.edge), { min: 0, max: 5000, step: 100 });
  assert.deepEqual(plain(perBlock.context.graph), { min: 0, max: 1000000, step: 100 });

  const modelsFor = ui.modelsModelsFor(SAMPLE_DATA, 'opencode').map((model) => model.id);
  assert.deepEqual(plain(modelsFor), ['gpt-x', 'gpt-y']);
  assert.deepEqual(plain(ui.modelsModelsFor(SAMPLE_DATA, '')), []);
  assert.deepEqual(plain(ui.modelsModelsFor(SAMPLE_DATA, 'nope')), []);
  const efforts = ui.modelsEffortsFor(SAMPLE_DATA, 'opencode', 'gpt-x');
  assert.deepEqual(plain(efforts.efforts.map((effort) => effort.id)), ['low', 'high']);
  assert.equal(efforts.defaultEffort, 'low');
  assert.deepEqual(plain(ui.modelsEffortsFor(SAMPLE_DATA, 'opencode', 'gpt-y').efforts), []);
}

/* ==================================================== panel: settings → DOM */

{
  const rendered = renderPanel({});
  assert.equal(rendered.byId('pt-models-provider').props.value, 'opencode');
  assert.equal(rendered.byId('pt-models-model').props.value, 'gpt-x');
  assert.equal(rendered.byId('pt-models-reasoning').props.value, 'high');
  assert.deepEqual(plain(optionValues(rendered.byId('pt-models-provider'))), ['', 'opencode', 'other']);
  assert.deepEqual(plain(optionValues(rendered.byId('pt-models-model'))), ['', 'gpt-x', 'gpt-y']);
  // PT-17 §3.3: four tiers, regardless of what the model advertises.
  assert.deepEqual(plain(optionValues(rendered.byId('pt-models-reasoning'))), ['', 'low', 'high', 'max']);
  assert.deepEqual(plain(optionValues(rendered.byId('pt-models-notes-reasoning'))), ['', 'low', 'high', 'max']);

  assert.equal(rendered.byId('pt-models-batch-chars').props.value, '70000');
  assert.equal(rendered.byId('pt-models-batch-chars').props.min, 0);
  assert.equal(rendered.byId('pt-models-batch-chars').props.max, 1000000);
  assert.equal(rendered.byId('pt-models-batch-chars').props.disabled, false);
  assert.equal(rendered.byId('pt-models-batch-chars-unlimited').props.checked, false);
  assert.equal(rendered.byId('pt-models-batch-blocks').props.value, '60');
  assert.equal(rendered.byId('pt-models-batch-blocks').props.min, 0);
  assert.equal(rendered.byId('pt-models-batch-blocks').props.max, 1000);
  assert.equal(rendered.byId('pt-models-concurrency').props.value, '4');
  assert.equal(rendered.byId('pt-models-concurrency').props.min, 1);
  assert.equal(rendered.byId('pt-models-concurrency').props.max, 32);
  assert.equal(rendered.byId('pt-models-concurrency-unlimited'), null, 'concurrency is a parallelism setting, not a budget');
  assert.equal(rendered.byId('pt-models-notes-provider').props.value, 'other');
  assert.equal(rendered.byId('pt-models-notes-model').props.value, 'm1');
  assert.equal(rendered.byId('pt-models-notes-reasoning').props.value, 'low');

  // A 0 budget renders checked "Unlimited" and disables the numeric input;
  // a positive budget renders the opposite.
  assert.equal(rendered.byId('pt-models-context-graph').props.value, '0');
  assert.equal(rendered.byId('pt-models-context-graph').props.min, 0);
  assert.equal(rendered.byId('pt-models-context-graph').props.max, 1000000);
  assert.equal(rendered.byId('pt-models-context-graph').props.disabled, true);
  assert.equal(rendered.byId('pt-models-context-graph-unlimited').props.checked, true);
  assert.equal(rendered.byId('pt-models-context-edge').props.value, '200000');
  assert.equal(rendered.byId('pt-models-context-edge').props.disabled, false);
  assert.equal(rendered.byId('pt-models-context-edge-unlimited').props.checked, false);
  assert.equal(rendered.byId('pt-models-context-article').props.value, '1000');
  assert.equal(rendered.byId('pt-models-context-attachments').props.value, '0');
  assert.equal(rendered.byId('pt-models-context-attachments').props.disabled, true);
  assert.equal(rendered.byId('pt-models-context-attachments-unlimited').props.checked, true);
  assert.equal(rendered.byId('pt-models-turn-timeout').props.value, '0');
  assert.equal(rendered.byId('pt-models-turn-timeout').props.min, 0);
  assert.equal(rendered.byId('pt-models-turn-timeout').props.max, 1440);
  assert.equal(rendered.byId('pt-models-turn-timeout').props.disabled, true);
  assert.equal(rendered.byId('pt-models-turn-timeout-unlimited').props.checked, true);

  // "Generous preset" buttons exist for both budget groups.
  assert.ok(rendered.byId('pt-models-preset-batch'), 'the translation batch preset button must render');
  assert.ok(rendered.byId('pt-models-preset-notes'), 'the notes budget preset button must render');
  assert.ok(rendered.texts.join('\n').includes(tEn('modelsPreset')), 'the preset label must render');

  // Effective route summary + range hints are rendered from host data.
  const text = rendered.texts.join('\n');
  assert.ok(text.includes(tEn('modelsEffective')), 'the effective-route summary must render');
  assert.ok(text.includes('opencode/gpt-x'), 'the effective translation route must render');
  assert.ok(text.includes(tEn('modelsRange').replace('{min}', '0').replace('{max}', '1000000')));
  assert.ok(text.includes(tEn('modelsNotesHint')));
  // Reported efforts are a hint, not a filter (fixture declares low/high only).
  assert.ok(text.includes(tEn('modelsEffortReported').replace('{efforts}', 'low, high')));

  // API key section: configured badge, ref and source, password input only.
  assert.ok(rendered.byClass('pt-models-badge').some((badge) => badge.props.children === tEn('modelsKeyConfigured')));
  const keyInput = rendered.byId('pt-models-key-input');
  assert.ok(keyInput, 'API-key input must exist');
  assert.equal(keyInput.props.type, 'password');
  assert.equal(keyInput.props.autoComplete, 'new-password');
  assert.equal(keyInput.props.value, '');
  assert.ok(text.includes(tEn('modelsKeyRef').replace('{ref}', 'OPENCODE_GO_API_KEY')));
  assert.ok(text.includes(tEn('modelsKeySource').replace('{source}', 'env')));

  // The save button follows dirty state.
  assert.equal(rendered.byId('pt-models-save').props.disabled, true);
  assert.equal(renderPanel({ dirty: true }).byId('pt-models-save').props.disabled, false);

  // A fresh default draft shows every budget as unlimited and concurrency 8.
  const defaulted = renderPanel({ draft: ui.modelsDraftFromSettings(null) });
  for (const id of [
    'pt-models-batch-chars', 'pt-models-batch-blocks',
    'pt-models-context-graph', 'pt-models-context-edge',
    'pt-models-context-article', 'pt-models-context-attachments',
    'pt-models-turn-timeout',
  ]) {
    assert.equal(defaulted.byId(id).props.value, '0', `${id} default value is 0`);
    assert.equal(defaulted.byId(id + '-unlimited').props.checked, true, `${id} is unlimited by default`);
  }
  assert.equal(defaulted.byId('pt-models-concurrency').props.value, '8');

  // Event wiring: selects/inputs/checkboxes/presets call the semantic handlers.
  rendered.byId('pt-models-provider').props.onChange({ target: { value: 'other' } });
  rendered.byId('pt-models-model').props.onChange({ target: { value: 'gpt-y' } });
  rendered.byId('pt-models-reasoning').props.onChange({ target: { value: 'low' } });
  rendered.byId('pt-models-notes-reasoning').props.onChange({ target: { value: 'max' } });
  rendered.byId('pt-models-batch-chars').props.onChange({ target: { value: '80000' } });
  rendered.byId('pt-models-batch-chars-unlimited').props.onChange({ target: { checked: true } });
  rendered.byId('pt-models-context-edge-unlimited').props.onChange({ target: { checked: false } });
  rendered.byId('pt-models-context-graph').props.onChange({ target: { value: '5000' } });
  rendered.byId('pt-models-turn-timeout-unlimited').props.onChange({ target: { checked: false } });
  rendered.byId('pt-models-preset-batch').props.onClick();
  rendered.byId('pt-models-preset-notes').props.onClick();
  rendered.byId('pt-models-key-provider').props.onChange({ target: { value: 'other' } });
  rendered.byId('pt-models-key-input').props.onChange({ target: { value: 'sk-typed' } });
  rendered.byId('pt-models-stage-toggle').props.onClick();
  rendered.byId('pt-models-save').props.onClick();
  rendered.byId('pt-models-reset').props.onClick();
  rendered.byId('pt-models-refresh').props.onClick();
  rendered.byId('pt-models-key-save').props.onClick();
  assert.deepEqual(plain(rendered.calls), [
    ['provider', 'translation', 'other'],
    ['model', 'translation', 'gpt-y'],
    ['field', 'translation.reasoningEffort', 'low'],
    ['field', 'notes.reasoningEffort', 'max'],
    ['field', 'translation.batchChars', '80000'],
    // Checking "Unlimited" stores the literal 0.
    ['field', 'translation.batchChars', '0'],
    // Unchecking seeds the generous preset instead of a confusing small cap.
    ['field', 'notes.context.edge', '200000'],
    ['field', 'notes.context.graph', '5000'],
    ['field', 'notes.turnTimeoutMinutes', '120'],
    ['preset', 'batch'],
    ['preset', 'notes'],
    ['keyProvider', 'other'],
    ['keyValue', 'sk-typed'],
    ['toggleStage'],
    ['save'],
    ['reset'],
    ['refresh'],
    ['saveKey'],
  ]);

  // Stage overrides are behind the collapsed section; the collapsed state still
  // shows the toggle and its hint.
  assert.equal(rendered.byId('pt-models-stage-glossary'), null);
  assert.ok(text.includes(tEn('modelsStageHint')));
  const expanded = renderPanel({ stageOpen: true });
  assert.equal(expanded.byId('pt-models-stage-toggle').props['aria-expanded'], 'true');
  assert.equal(expanded.byId('pt-models-stage-glossary').props.value, '');
  assert.equal(expanded.byId('pt-models-stage-translate').props.value, '');
  assert.equal(expanded.byId('pt-models-stage-equation').props.value, 'low');
  assert.equal(expanded.byId('pt-models-stage-qa').props.value, 'max');
  assert.deepEqual(plain(optionValues(expanded.byId('pt-models-stage-qa'))), ['', 'low', 'high', 'max']);
}

/* ============================================== panel: 400 errors rendering */

{
  const rendered = renderPanel({
    dirty: true,
    busy: true,
    notice: tEn('modelsSaved'),
    error: 'HTTP 500',
    errors: ['translation.batchChars: out of range', 'models/invalid-provider: unknown provider'],
  });
  const text = rendered.texts.join('\n');
  assert.ok(text.includes(tEn('modelsErrorTitle')), 'the error list header must render');
  assert.ok(text.includes('translation.batchChars: out of range'), 'each host error must render on its own line');
  assert.ok(text.includes('models/invalid-provider: unknown provider'));
  assert.ok(text.includes('HTTP 500'), 'a request-level error must render');
  assert.ok(text.includes(tEn('modelsSaved')), 'a success notice must render');
  assert.equal(rendered.byClass('pt-models-error').length, 2, 'one request-level and one list-level error box');
  const items = rendered.elements.filter((element) => element.type === 'li');
  assert.equal(items.length, 2);
  assert.ok(rendered.byClass('pt-models-errors').length === 1);
}

/* ======================================= panel: graceful host degradation */

{
  const rendered = renderPanel({ data: { unavailable: true, message: 'HTTP 404' }, error: 'HTTP 500' });
  const text = rendered.texts.join('\n');
  assert.ok(text.includes(tEn('modelsUnavailable')), 'the panel must explain the missing Host API');
  assert.ok(text.includes(tEn('modelsUnavailableHint')));
  assert.ok(text.includes('HTTP 404'), 'the underlying status must stay visible');
  assert.ok(text.includes('HTTP 500'), 'a non-404 failure must stay visible in the degraded view');
  assert.equal(rendered.byId('pt-models-save'), null, 'no editable form when the API is missing');
  assert.equal(rendered.byId('pt-models-key-input'), null);
  rendered.byId('pt-models-refresh-top').props.onClick();
  assert.deepEqual(plain(rendered.calls), [['refresh']]);
}

/* ============================================= panel: never echo the key */

{
  // Even if a host/caller mistakenly ships a key value, the panel must not
  // render it as text and the input starts empty.
  const leaky = JSON.parse(JSON.stringify(SAMPLE_DATA));
  leaky.providers[0].apiKey.value = 'sk-host-leak';
  leaky.settings.apiKey = 'sk-host-leak';
  const rendered = renderPanel({ data: leaky, apiKey: { provider: 'opencode', value: '' } });
  const text = rendered.texts.join('\n');
  assert.ok(!text.includes('sk-host-leak'), 'a key value must never be rendered as text');
  assert.equal(rendered.byId('pt-models-key-input').props.value, '');

  // A typed value lives only in the password input prop, never in the tree text.
  const typed = renderPanel({ apiKey: { provider: 'opencode', value: 'sk-typed' } });
  assert.equal(typed.byId('pt-models-key-input').props.value, 'sk-typed');
  assert.ok(!typed.texts.join('\n').includes('sk-typed'));
  // Save is enabled only with a writable configured provider and a value.
  assert.equal(typed.byId('pt-models-key-save').props.disabled, false);
  assert.equal(typed.byId('pt-models-key-clear').props.disabled, false);
}

/* ==================================== panel: account / read-only providers */

{
  const accountData = JSON.parse(JSON.stringify(SAMPLE_DATA));
  accountData.providers[0].apiKey = { configured: true, account: true, writable: false, ref: null };
  const rendered = renderPanel({ data: accountData, apiKey: { provider: 'opencode', value: '' } });
  const text = rendered.texts.join('\n');
  assert.ok(rendered.byClass('pt-models-badge').some((badge) => badge.props.children === tEn('modelsKeyNoKeyNeeded')));
  assert.ok(text.includes(tEn('modelsKeyAccountHint')));
  assert.equal(rendered.byId('pt-models-key-input').props.disabled, true);
  assert.equal(rendered.byId('pt-models-key-save').props.disabled, true);
  assert.equal(rendered.byId('pt-models-key-clear').props.disabled, true);

  const readOnly = JSON.parse(JSON.stringify(SAMPLE_DATA));
  readOnly.providers[0].apiKey = { configured: true, writable: false, ref: 'OPENCODE_GO_API_KEY' };
  const readOnlyPanel = renderPanel({ data: readOnly, apiKey: { provider: 'opencode', value: '' } });
  assert.ok(readOnlyPanel.byClass('pt-models-badge')
    .some((badge) => badge.props.children === tEn('modelsKeyReadOnly')));
  assert.equal(readOnlyPanel.byId('pt-models-key-input').props.disabled, true);
}

/* ------------------------------------------------ empty/unknown catalog UI */

{
  const empty = renderPanel({
    data: { ok: true, version: 1, settings: {}, catalog: { providers: [] }, providers: [] },
    draft: ui.modelsDraftFromSettings(null),
    apiKey: { provider: '', value: '' },
  });
  assert.ok(empty.texts.join('\n').includes(tEn('modelsNoCatalog')));
  assert.deepEqual(plain(optionValues(empty.byId('pt-models-provider'))), ['']);
  assert.deepEqual(plain(optionValues(empty.byId('pt-models-key-provider'))), ['']);

  // A stale selected value (e.g. the catalog shrank) still renders as an option
  // so the controlled select never shows a blank value.
  const stale = renderPanel({
    data: { ok: true, settings: SAMPLE_SETTINGS, catalog: { providers: [] }, providers: [] },
  });
  assert.ok(plain(optionValues(stale.byId('pt-models-provider'))).includes('opencode'));
}

/* ================================ Page integration smoke (models tab) */
/*
 * Renders the real Page component once with a sidebar tab initialised to
 * `models` (localStorage) and effects disabled. This catches wiring mistakes
 * (TDZ, undefined callbacks, broken sidebar branch) that a pure-function test
 * cannot see; the panel must degrade to the "host not enabled" notice because
 * no snapshot has been fetched yet.
 */
{
  sandbox.window.localStorage = {
    getItem(key) { return key === 'pt.sidebar.tab' ? 'models' : null; },
    setItem() {},
  };
  const page = ui.Page({ locale: undefined });
  const { elements, texts } = collectTree(page);
  const text = texts.join('\n');
  assert.ok(text.includes(dict.en.models), 'the sidebar must render the "Models" tab label');
  const tabButtons = elements.filter((element) => typeof element.props?.className === 'string'
    && element.props.className.split(/\s+/).includes('pt-sidebar-tab'));
  assert.equal(tabButtons.length, 6, 'all six sidebar tabs must render (library/translate/jobs/models/skills/env)');
  const modelsTab = tabButtons.find((element) => collectTree(element).texts.join(' ').includes(dict.en.models));
  assert.ok(modelsTab, 'the Models tab button must be rendered');
  assert.equal(modelsTab.props['aria-selected'], 'true');
  assert.ok(modelsTab.props.className.includes('active'));
  // No host snapshot yet → the panel degrades instead of throwing.
  assert.ok(text.includes(dict.en.modelsUnavailable), 'the panel must start in the degraded state');
  assert.equal(elements.some((element) => element.props?.id === 'pt-models-save'), false);
  // The sidebar tab icon comes from ICON_PATHS.models.
  assert.ok(text.includes(dict.en.modelsTitle) || text.includes(dict.en.models));
}

console.log('PASS test_models_ui: model panel draft mapping, provider resets, save payload, API-key status, 400 errors, degradation and sidebar wiring');
