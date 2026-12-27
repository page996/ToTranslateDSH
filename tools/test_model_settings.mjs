#!/usr/bin/env node
/**
 * PT-16/PT-17 mocked tests for `lib/model-settings.js` (contract §3.1 / §3.2).
 *
 * PT-17 focus: every budget defaults to `0` = **unlimited** (not "off"), the
 * "generous" presets are advertised, reasoning effort accepts the four tiers
 * `''|low|high|max` (with `off`/`default` legacy migration), saving an effort no
 * model advertises is allowed, and health/report JSON never contains
 * `Infinity`/`NaN`.
 *
 * Everything runs in OS temp directories (never in the real
 * `.dsh-paper-translator` state). The model catalog and the Host context are
 * injected stubs, so no live DSH service is needed.
 *
 *   node tools/test_model_settings.mjs
 */
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  CATALOG_FAILURE_TTL_MS,
  CATALOG_TTL_MS,
  MODEL_CONFIG_FILE,
  MODEL_LIMITS,
  ModelSettingsError,
  collectConfiguredProfiles,
  collectModelReport,
  createModelSettings,
  defaultModelConfig,
  mergeModelConfig,
  normalizeModelCatalog,
  normalizeModelConfig,
  readProviderKeyContext,
  resolveApiKeyRef,
} from '../lib/model-settings.js';

const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'pt-model-settings-'));
let sectionCount = 0;

function section(title) {
  sectionCount += 1;
  console.log(`\n[test_model_settings] ${title}`);
}

function makeSettings(name, options = {}) {
  const dir = path.join(root, name);
  const logs = [];
  const settings = createModelSettings({
    stateRoot: dir,
    log: (line) => logs.push(line),
    ...options,
  });
  return { settings, dir, logs };
}

function configFile(dir) {
  return path.join(dir, MODEL_CONFIG_FILE);
}

async function readFileOrNull(file) {
  try {
    return await fsp.readFile(file, 'utf8');
  } catch {
    return null;
  }
}

async function writeConfig(dir, value) {
  await fsp.mkdir(dir, { recursive: true });
  const text = typeof value === 'string' ? value : `${JSON.stringify(value, null, 2)}\n`;
  await fsp.writeFile(configFile(dir), text, 'utf8');
  return text;
}

/**
 * Assert a JSON projection contains no `Infinity`/`NaN` number anywhere.
 * `JSON.stringify` would silently turn them into `null`, so walk the object.
 */
function assertNoNonFiniteNumbers(value, label, seen = new Set()) {
  if (typeof value === 'number') {
    assert.ok(Number.isFinite(value), `${label} must not contain Infinity/NaN (saw ${value})`);
    return;
  }
  if (!value || typeof value !== 'object') return;
  if (seen.has(value)) return;
  seen.add(value);
  for (const [key, child] of Object.entries(value)) assertNoNonFiniteNumbers(child, `${label}.${key}`, seen);
}

/** The expected default document, written out independently of MODEL_LIMITS. */
function expectedDefaults() {
  return {
    version: 1,
    translation: {
      provider: '',
      model: '',
      reasoningEffort: '',
      batchChars: 0,
      batchBlocks: 0,
      concurrency: 8,
      stageReasoning: { glossary: '', translate: '', equation: '', qa: '' },
    },
    notes: {
      provider: '',
      model: '',
      reasoningEffort: '',
      context: { graph: 0, edge: 0, article: 0, attachments: 0 },
      turnTimeoutMinutes: 0,
    },
  };
}

/** The "generous" presets the settings panel offers (§3.1). */
const EXPECTED_PRESETS = {
  translation: { batchChars: 60000, batchBlocks: 100, concurrency: 8 },
  notes: {
    context: { graph: 200000, edge: 200000, article: 200000, attachments: 100000 },
    turnTimeoutMinutes: 120,
  },
};

/**
 * The Host model catalog shape (a test stub): DSH 0.3.0+ returns it from
 * `modelController.catalog()`; pre-0.3.0 Hosts returned the same shape from
 * `sessionController.modelCatalog()`.
 */
function dshCatalog() {
  return {
    default: { provider: 'alpha', model: 'alpha-pro', reasoningEffort: 'low' },
    routableProviders: ['alpha', 'beta', 'deepseek-account'],
    groups: [
      {
        id: 'alpha',
        name: 'Alpha',
        models: [
          {
            id: 'alpha-pro',
            name: 'Alpha Pro',
            description: 'flagship',
            reasoning: {
              efforts: [
                { id: 'off', name: 'Off' },
                { id: 'low', name: 'Low' },
                { id: 'high', name: 'High', description: 'deep' },
                { id: 'max', name: 'Max' },
              ],
              defaultEffort: 'low',
            },
            badge: { text: { en: 'New', zh: '新' }, tone: 'info' },
          },
          { id: 'alpha-lite', name: 'Alpha Lite' },
        ],
      },
      {
        id: 'beta',
        name: 'Beta',
        models: [{ id: 'beta-1', name: 'Beta One', reasoning: { efforts: [{ id: 'high', name: 'High' }] } }],
      },
      {
        id: 'deepseek-account',
        name: 'DeepSeek Account',
        models: [{ id: 'account-model', name: 'Account Model' }],
      },
    ],
    failures: [{ id: 'broken', name: 'Broken', message: 'no credentials' }],
  };
}

const catalogStub = async () => dshCatalog();

async function expectSaveError(settings, patch, code = 'models/invalid-config') {
  await assert.rejects(settings.save(patch), (error) => {
    assert.ok(error instanceof ModelSettingsError, `expected ModelSettingsError, got ${error && error.stack}`);
    assert.equal(error.code, code);
    assert.equal(error.status, 400);
    if (code === 'models/invalid-config') {
      assert.ok(Array.isArray(error.errors) && error.errors.length > 0, 'errors[] must explain the refusal');
    }
    return true;
  });
}

/* ------------------------------------------------------------ defaults + load */
section('defaults: 0 = unlimited everywhere, concurrency 8, presets advertised');
{
  const { settings, dir, logs } = makeSettings('defaults');
  assert.deepEqual(settings.get(), defaultModelConfig());
  assert.deepEqual(defaultModelConfig(), expectedDefaults());
  assert.equal(settings.noteRoute(), null);
  assert.deepEqual(settings.noteContextBudgets(), { graph: 0, edge: 0, article: 0, attachments: 0 });
  assert.equal(settings.noteTurnTimeoutMs(), 0, '0 must mean "no timeout", not a 0 ms timer');
  assert.deepEqual(settings.translationOptions(), { batchChars: 0, batchBlocks: 0, concurrency: 8 });
  assert.deepEqual(
    MODEL_LIMITS.reasoningEfforts,
    ['', 'low', 'high', 'max'],
    'the four selectable reasoning tiers',
  );
  assert.deepEqual(MODEL_LIMITS.presets, EXPECTED_PRESETS);

  const value = await settings.load();
  assert.deepEqual(value, defaultModelConfig());
  assert.equal(await readFileOrNull(configFile(dir)), null, 'load() must never create the settings file');
  assert.deepEqual(logs, [], 'a missing file is the normal first-run case and is not logged as a problem');

  const health = settings.healthSummary();
  assert.equal(health.loaded, true);
  assert.equal(health.source, 'default');
  assert.equal(health.translation.batchChars, 0);
  assert.equal(health.translation.batchBlocks, 0);
  assert.equal(health.translation.concurrency, 8);
  assert.deepEqual(health.notes.context, { graph: 0, edge: 0, article: 0, attachments: 0 });
  assert.equal(health.notes.turnTimeoutMinutes, 0);
  assert.deepEqual(health.reasoningEfforts, ['', 'low', 'high', 'max']);
  assert.deepEqual(health.presets, EXPECTED_PRESETS);
  assert.deepEqual(health.catalog, { available: false, providers: 0, models: 0 });
  assert.equal(JSON.stringify(health).includes('apiKey'), false);
  assertNoNonFiniteNumbers(health, 'healthSummary');

  assert.throws(() => createModelSettings({}), /stateRoot is required/);
}

/* --------------------------------------------------------- corrupt fallbacks */
section('load: corrupt / invalid / oversized files fall back to defaults and are not rewritten');
{
  const corrupt = makeSettings('load-corrupt');
  const corruptText = await writeConfig(corrupt.dir, '{ not json');
  const corruptValue = await corrupt.settings.load();
  assert.deepEqual(corruptValue, defaultModelConfig());
  assert.ok(corrupt.logs.some((line) => line.includes('could not be used')), corrupt.logs.join('\n'));
  assert.equal(await fsp.readFile(configFile(corrupt.dir), 'utf8'), corruptText, 'load() must not rewrite the file');

  const nonObject = makeSettings('load-non-object');
  await writeConfig(nonObject.dir, [1, 2, 3]);
  assert.deepEqual(await nonObject.settings.load(), defaultModelConfig());
  assert.ok(nonObject.logs.some((line) => line.includes('must be a JSON object')));

  const nullFile = makeSettings('load-null');
  await writeConfig(nullFile.dir, 'null');
  assert.deepEqual(await nullFile.settings.load(), defaultModelConfig());

  const partial = makeSettings('load-partial');
  await writeConfig(partial.dir, { translation: { batchChars: -1, concurrency: '7' } });
  const partialValue = await partial.settings.load();
  assert.equal(partialValue.translation.batchChars, 0, 'out-of-range field falls back to its new default (0)');
  assert.equal(partialValue.translation.concurrency, 7, 'numeric strings are accepted');
  assert.ok(partial.logs.some((line) => line.includes('translation.batchChars')), partial.logs.join('\n'));

  const oversized = makeSettings('load-oversized');
  await fsp.mkdir(oversized.dir, { recursive: true });
  await fsp.writeFile(configFile(oversized.dir), 'x'.repeat(300 * 1024), 'utf8');
  assert.deepEqual(await oversized.settings.load(), defaultModelConfig());
  assert.ok(oversized.logs.some((line) => line.includes('could not be used')));

  // Loading never consults the catalog: a saved route must load even when the
  // live catalog is unavailable at startup.
  const savedRoute = makeSettings('load-saved-route');
  await writeConfig(savedRoute.dir, { translation: { provider: 'alpha', model: 'alpha-pro', reasoningEffort: 'high' } });
  const savedValue = await savedRoute.settings.load();
  assert.equal(savedValue.translation.provider, 'alpha');
  assert.equal(savedValue.translation.model, 'alpha-pro');
  assert.equal(savedValue.translation.reasoningEffort, 'high');
  assert.equal(savedRoute.settings.translationOptions().batchChars, 0, 'missing budget fields use the new default 0');
}

/* ------------------------------------------------ PT-17 legacy file migration */
section('legacy file migration: old positive budgets are respected, off/default → "", missing fields → new limits');
{
  // An untouched PT-16 file: every old default is a legal PT-17 positive budget,
  // so it is preserved verbatim (the user can press "reset" to get 0 = unlimited).
  const legacy = makeSettings('legacy-values');
  await writeConfig(legacy.dir, {
    version: 1,
    translation: {
      provider: 'alpha',
      model: 'alpha-pro',
      reasoningEffort: 'off',
      batchChars: 6000,
      batchBlocks: 8,
      concurrency: 5,
      stageReasoning: { glossary: 'off', translate: 'default', equation: 'high', qa: '' },
    },
    notes: {
      provider: '',
      model: '',
      reasoningEffort: 'off',
      context: { graph: 5000, edge: 4000, article: 2200, attachments: 1200 },
      turnTimeoutMinutes: 10,
    },
  });
  const migrated = await legacy.settings.load();
  assert.equal(migrated.translation.batchChars, 6000, 'an existing positive batchChars is preserved');
  assert.equal(migrated.translation.batchBlocks, 8);
  assert.equal(migrated.translation.concurrency, 5);
  assert.deepEqual(migrated.notes.context, { graph: 5000, edge: 4000, article: 2200, attachments: 1200 });
  assert.equal(migrated.notes.turnTimeoutMinutes, 10);
  // Legacy effort aliases are normalized with a warning for the old 'off' tier.
  assert.equal(migrated.translation.reasoningEffort, '');
  assert.equal(migrated.notes.reasoningEffort, '');
  assert.equal(migrated.translation.stageReasoning.glossary, '');
  assert.equal(migrated.translation.stageReasoning.translate, '');
  assert.equal(migrated.translation.stageReasoning.equation, 'high');
  const offWarnings = legacy.logs.filter((line) => line.includes('legacy value "off"'));
  assert.equal(offWarnings.length, 3, `translation/notes/glossary "off" warnings: ${legacy.logs.join('\n')}`);
  assert.deepEqual(legacy.settings.translationOptions(), { batchChars: 6000, batchBlocks: 8, concurrency: 5 });
  assert.deepEqual(legacy.settings.noteContextBudgets(), { graph: 5000, edge: 4000, article: 2200, attachments: 1200 });
  assert.equal(legacy.settings.noteTurnTimeoutMs(), 10 * 60 * 1000);

  // A file that still holds *exactly* the untouched PT-16 defaults is upgraded
  // once to the new "unlimited" defaults (no conscious tuning to preserve).
  const untouched = makeSettings('legacy-untouched-defaults');
  await writeConfig(untouched.dir, {
    version: 1,
    translation: {
      provider: '',
      model: '',
      reasoningEffort: '',
      batchChars: 6000,
      batchBlocks: 8,
      concurrency: 5,
      stageReasoning: { glossary: '', translate: '', equation: '', qa: '' },
    },
    notes: {
      provider: '',
      model: '',
      reasoningEffort: '',
      context: { graph: 5000, edge: 4000, article: 2200, attachments: 1200 },
      turnTimeoutMinutes: 10,
    },
  });
  const untouchedLoaded = await untouched.settings.load();
  assert.deepEqual(untouchedLoaded, defaultModelConfig(), 'untouched PT-16 defaults upgrade to PT-17 defaults');
  assert.ok(untouched.logs.some((line) => line.includes('untouched PT-16 default budgets upgraded')),
    untouched.logs.join('\n'));

  // A partially written file gets the *new* defaults for missing fields.
  const partialLegacy = makeSettings('legacy-partial');
  await writeConfig(partialLegacy.dir, { translation: { provider: 'alpha' }, notes: { context: { article: 777 } } });
  const partialMigrated = await partialLegacy.settings.load();
  assert.equal(partialMigrated.translation.batchChars, 0);
  assert.equal(partialMigrated.translation.batchBlocks, 0);
  assert.equal(partialMigrated.translation.concurrency, 8);
  assert.deepEqual(partialMigrated.notes.context, { graph: 0, edge: 0, article: 777, attachments: 0 });
  assert.equal(partialMigrated.notes.turnTimeoutMinutes, 0);
}

/* ------------------------------------------------------- normalizeModelConfig */
section('normalizeModelConfig: 0 = unlimited boundaries, four effort tiers, unknown keys, version');
{
  assert.deepEqual(normalizeModelConfig(undefined), {
    ok: true, value: defaultModelConfig(), errors: [], warnings: ['model-config is empty; using defaults'],
  });
  const empty = normalizeModelConfig({});
  assert.equal(empty.ok, true);
  assert.deepEqual(empty.value, defaultModelConfig());
  assert.deepEqual(empty.errors, []);
  assert.deepEqual(empty.warnings, []);

  const full = normalizeModelConfig(defaultModelConfig());
  assert.equal(full.ok, true);
  assert.deepEqual(full.value, defaultModelConfig());
  assert.deepEqual(full.errors, []);

  // 0 is the legal "unlimited" end of every budget range; 0 is NOT out of range.
  const zero = normalizeModelConfig({
    translation: { batchChars: 0, batchBlocks: 0, concurrency: 1 },
    notes: { context: { graph: 0, edge: 0, article: 0, attachments: 0 }, turnTimeoutMinutes: 0 },
  });
  assert.equal(zero.ok, true, JSON.stringify(zero.errors));
  assert.equal(zero.value.translation.batchChars, 0);
  assert.equal(zero.value.translation.batchBlocks, 0);
  assert.equal(zero.value.translation.concurrency, 1);
  assert.deepEqual(zero.value.notes.context, { graph: 0, edge: 0, article: 0, attachments: 0 });
  assert.equal(zero.value.notes.turnTimeoutMinutes, 0);

  // Each range's upper bound is accepted.
  const upper = normalizeModelConfig({
    translation: { batchChars: 1000000, batchBlocks: 1000, concurrency: 32 },
    notes: {
      context: { graph: 1000000, edge: 1000000, article: 1000000, attachments: 1000000 },
      turnTimeoutMinutes: 1440,
    },
  });
  assert.equal(upper.ok, true, JSON.stringify(upper.errors));
  assert.equal(upper.value.translation.batchChars, 1000000);
  assert.equal(upper.value.translation.batchBlocks, 1000);
  assert.equal(upper.value.translation.concurrency, 32);
  assert.deepEqual(upper.value.notes.context, {
    graph: 1000000, edge: 1000000, article: 1000000, attachments: 1000000,
  });
  assert.equal(upper.value.notes.turnTimeoutMinutes, 1440);

  /** Assert one invalid scalar is reported and the field keeps its default. */
  function expectInvalid(patch, needle) {
    const result = normalizeModelConfig(patch);
    assert.equal(result.ok, false, `expected invalid: ${JSON.stringify(patch)}`);
    assert.ok(
      result.errors.some((line) => line.includes(needle)),
      `errors ${JSON.stringify(result.errors)} should mention ${needle}`,
    );
    return result;
  }

  for (const bad of [-1, 1000001, 1.5, 'abc', null, true]) {
    const result = expectInvalid({ translation: { batchChars: bad } }, 'translation.batchChars');
    assert.equal(result.value.translation.batchChars, 0);
  }
  assert.equal(normalizeModelConfig({ translation: { batchChars: 6000.5 } }).ok, false);
  assert.equal(normalizeModelConfig({ translation: { batchChars: '6000' } }).value.translation.batchChars, 6000);
  assert.equal(normalizeModelConfig({ translation: { batchChars: ' 1200 ' } }).value.translation.batchChars, 1200);
  assert.equal(normalizeModelConfig({ translation: { batchBlocks: 0 } }).ok, true);
  expectInvalid({ translation: { batchBlocks: -1 } }, 'translation.batchBlocks');
  expectInvalid({ translation: { batchBlocks: 1001 } }, 'translation.batchBlocks');
  expectInvalid({ translation: { concurrency: 0 } }, 'translation.concurrency');
  expectInvalid({ translation: { concurrency: 33 } }, 'translation.concurrency');
  assert.equal(normalizeModelConfig({ notes: { turnTimeoutMinutes: 0 } }).ok, true);
  expectInvalid({ notes: { turnTimeoutMinutes: -1 } }, 'notes.turnTimeoutMinutes');
  expectInvalid({ notes: { turnTimeoutMinutes: 1441 } }, 'notes.turnTimeoutMinutes');
  expectInvalid({ notes: { context: { graph: -1 } } }, 'notes.context.graph');
  expectInvalid({ notes: { context: { edge: 1000001 } } }, 'notes.context.edge');

  // Reasoning effort: four tiers, case-insensitive; 'default' and 'off' are
  // legacy aliases normalized to '' (only 'off' warns).
  assert.equal(normalizeModelConfig({ translation: { reasoningEffort: 'HIGH' } }).value.translation.reasoningEffort, 'high');
  const defaultAlias = normalizeModelConfig({ translation: { reasoningEffort: 'default' } });
  assert.equal(defaultAlias.ok, true, JSON.stringify(defaultAlias.errors));
  assert.equal(defaultAlias.value.translation.reasoningEffort, '');
  assert.deepEqual(defaultAlias.warnings, [], '"default" is a silent alias for ""');
  const offAlias = normalizeModelConfig({
    translation: { reasoningEffort: ' OFF ', stageReasoning: { qa: 'Off' } },
    notes: { reasoningEffort: 'off' },
  });
  assert.equal(offAlias.ok, true, JSON.stringify(offAlias.errors));
  assert.equal(offAlias.value.translation.reasoningEffort, '');
  assert.equal(offAlias.value.translation.stageReasoning.qa, '');
  assert.equal(offAlias.value.notes.reasoningEffort, '');
  assert.equal(offAlias.warnings.filter((line) => line.includes('legacy value "off"')).length, 3,
    JSON.stringify(offAlias.warnings));
  expectInvalid({ translation: { reasoningEffort: 'medium' } }, 'translation.reasoningEffort');
  expectInvalid({ translation: { reasoningEffort: 42 } }, 'translation.reasoningEffort');
  expectInvalid({ translation: { stageReasoning: { equation: 'huge' } } }, 'translation.stageReasoning.equation');
  expectInvalid({ notes: { reasoningEffort: 'huge' } }, 'notes.reasoningEffort');

  expectInvalid({ translation: { provider: 7 } }, 'translation.provider');
  expectInvalid({ translation: { provider: 'a\u0001b' } }, 'translation.provider');
  expectInvalid({ translation: { provider: 'x'.repeat(201) } }, 'translation.provider');

  const unknown = normalizeModelConfig({
    extra: true,
    translation: { batchChars: 7000, what: 1, stageReasoning: { glossary: 'low', bogus: 'high' } },
    notes: { context: { graph: 10, nope: 2 } },
  });
  assert.equal(unknown.ok, true);
  assert.equal(unknown.value.translation.batchChars, 7000);
  assert.equal(unknown.value.translation.stageReasoning.glossary, 'low');
  assert.equal('what' in unknown.value.translation, false);
  assert.equal('bogus' in unknown.value.translation.stageReasoning, false);
  assert.equal('nope' in unknown.value.notes.context, false);
  assert.ok(unknown.warnings.filter((line) => line.includes('unknown key')).length >= 4, JSON.stringify(unknown.warnings));

  const versionTwo = normalizeModelConfig({ version: 2, notes: { turnTimeoutMinutes: 20 } });
  assert.equal(versionTwo.ok, true);
  assert.equal(versionTwo.value.notes.turnTimeoutMinutes, 20);
  assert.ok(versionTwo.warnings.some((line) => line.includes('unsupported version')));
  assert.deepEqual(normalizeModelConfig({ version: 1 }).warnings, []);

  expectInvalid([], 'must be a JSON object');
  expectInvalid('model-config', 'must be a JSON object');
  expectInvalid({ translation: 'nope' }, 'translation must be an object');
  expectInvalid({ notes: { context: [] } }, 'notes.context must be an object');
}

/* ------------------------------------------------------------- mergeModelConfig */
section('mergeModelConfig: deep merge, unknown keys, invalid patch shape');
{
  const merged = mergeModelConfig(defaultModelConfig(), {
    translation: { batchChars: 7000, stageReasoning: { equation: 'max' } },
    notes: { context: { graph: 0 } },
  });
  assert.deepEqual(merged.errors, []);
  assert.equal(merged.value.translation.batchChars, 7000);
  assert.equal(merged.value.translation.stageReasoning.equation, 'max');
  assert.equal(merged.value.translation.stageReasoning.glossary, '');
  assert.equal(merged.value.notes.context.graph, 0);
  assert.equal(merged.value.notes.context.edge, 0, 'missing merged fields keep the new default 0');
  assert.equal(merged.value.translation.concurrency, 8);

  const unknown = mergeModelConfig(defaultModelConfig(), { nope: 1, translation: { what: 2 } });
  assert.ok(unknown.warnings.some((line) => line.includes('"nope"')));
  assert.ok(unknown.warnings.some((line) => line.includes('translation.what')));
  assert.equal('nope' in unknown.value, false);

  const version = mergeModelConfig(defaultModelConfig(), { version: 9 });
  assert.ok(version.warnings.some((line) => line.includes('managed by the plugin')));

  assert.ok(mergeModelConfig(defaultModelConfig(), 'x').errors.length > 0);
  assert.ok(mergeModelConfig(defaultModelConfig(), []).errors.length > 0);
}

/* --------------------------------------------------------------------- save */
section('save: validation against the catalog, persistence, changed flag, no partial writes');
{
  const { settings, dir, logs } = makeSettings('save', { catalogProvider: catalogStub });

  const first = await settings.save({
    translation: { provider: 'alpha', model: 'alpha-pro', reasoningEffort: 'high' },
  });
  assert.equal(first.changed, true);
  assert.equal(first.value.translation.provider, 'alpha');
  assert.equal(first.value.translation.model, 'alpha-pro');
  assert.equal(first.value.translation.reasoningEffort, 'high');
  assert.equal(first.value.translation.batchChars, 0, 'unrelated defaults stay (0 = unlimited)');
  assert.equal(first.value.notes.turnTimeoutMinutes, 0);
  const persisted = JSON.parse(await fsp.readFile(configFile(dir), 'utf8'));
  assert.deepEqual(persisted, first.value);
  assert.deepEqual(await settings.load(), first.value);
  assert.deepEqual(settings.get(), first.value);
  const leftover = (await fsp.readdir(dir)).filter((name) => name.endsWith('.tmp'));
  assert.deepEqual(leftover, [], 'atomic write must not leave temp files');

  const again = await settings.save({ translation: { provider: 'alpha', model: 'alpha-pro', reasoningEffort: 'high' } });
  assert.equal(again.changed, false);

  const before = await fsp.readFile(configFile(dir), 'utf8');
  const expectedRejects = [
    [{ translation: { provider: 'nope' } }, 'not available in the model catalog'],
    [{ translation: { provider: 'alpha', model: 'nope' } }, 'not available for provider'],
    [{ notes: { provider: 'nope', model: 'x' } }, 'notes.provider'],
    [{ translation: { batchChars: 1000001 } }, 'translation.batchChars'],
    [{ translation: { batchBlocks: 1001 } }, 'translation.batchBlocks'],
    [{ translation: { concurrency: 33 } }, 'translation.concurrency'],
    [{ notes: { turnTimeoutMinutes: 1441 } }, 'notes.turnTimeoutMinutes'],
  ];
  for (const [patch, needle] of expectedRejects) {
    let failure = null;
    try {
      await settings.save(patch);
    } catch (error) {
      failure = error;
    }
    assert.ok(failure, `save should reject: ${JSON.stringify(patch)}`);
    assert.ok(failure instanceof ModelSettingsError);
    assert.equal(failure.code, 'models/invalid-config');
    assert.ok(failure.errors.some((line) => line.includes(needle)), JSON.stringify(failure.errors));
    assert.equal(await fsp.readFile(configFile(dir), 'utf8'), before, `failed save must not touch the file: ${JSON.stringify(patch)}`);
  }

  // PT-17 §3.1: the four effort tiers are always accepted — a model that does
  // not advertise them (or advertises none at all) must not block the save.
  const lite = await settings.save({
    translation: { provider: 'alpha', model: 'alpha-lite', reasoningEffort: 'max' },
  });
  assert.equal(lite.changed, true);
  assert.equal(settings.get().translation.model, 'alpha-lite');
  assert.equal(settings.get().translation.reasoningEffort, 'max');
  const beta = await settings.save({
    translation: { provider: 'beta', model: 'beta-1', reasoningEffort: 'low' },
  });
  assert.equal(beta.changed, true);
  assert.equal(settings.get().translation.reasoningEffort, 'low');

  // A legacy 'off' effort is migrated to '' on save with a warning (not a 400).
  const offSave = await settings.save({ translation: { provider: 'alpha', model: 'alpha-pro', reasoningEffort: 'off' } });
  assert.equal(offSave.value.translation.reasoningEffort, '');
  assert.ok(logs.some((line) => line.includes('legacy value "off"')), logs.join('\n'));
  await settings.save({ translation: { reasoningEffort: 'default' } });
  assert.equal(settings.get().translation.reasoningEffort, '');

  // 0 = unlimited round-trips through the file.
  await settings.save({
    translation: { batchChars: 0, batchBlocks: 0, concurrency: 8 },
    notes: { context: { graph: 0, edge: 0, article: 0, attachments: 0 }, turnTimeoutMinutes: 0 },
  });
  const unlimited = JSON.parse(await fsp.readFile(configFile(dir), 'utf8'));
  assert.deepEqual(unlimited.translation.batchChars, 0);
  assert.deepEqual(unlimited.translation.batchBlocks, 0);
  assert.deepEqual(unlimited.notes.context, { graph: 0, edge: 0, article: 0, attachments: 0 });
  assert.equal(unlimited.notes.turnTimeoutMinutes, 0);
  assert.deepEqual(settings.translationOptions(), { batchChars: 0, batchBlocks: 0, concurrency: 8 });
  assert.equal(settings.noteTurnTimeoutMs(), 0);

  // A model without a provider is meaningless on a fresh default document too.
  for (const patch of [
    { translation: { model: 'alpha-pro' } },
    { notes: { model: 'beta-1' } },
    { translation: { provider: 'alpha', reasoningEffort: 'high' } },
  ]) {
    const fresh = makeSettings(`save-model-no-provider-${Object.keys(patch)[0]}`, { catalogProvider: catalogStub });
    let failure = null;
    try {
      await fresh.settings.save(patch);
    } catch (error) {
      failure = error;
    }
    assert.ok(failure instanceof ModelSettingsError, `save should reject ${JSON.stringify(patch)}`);
    assert.ok(failure.errors.some((line) => line.includes('requires')), JSON.stringify(failure.errors));
    assert.equal(await readFileOrNull(configFile(fresh.dir)), null);
  }

  // The provider whose model listing failed is reported as unavailable, not unknown.
  let brokenError = null;
  try {
    await settings.save({ translation: { provider: 'broken' } });
  } catch (error) {
    brokenError = error;
  }
  assert.ok(brokenError instanceof ModelSettingsError);
  assert.ok(brokenError.errors.some((line) => line.includes('not available right now')), JSON.stringify(brokenError.errors));
  await expectSaveError(settings, { translation: 'nope' });
  await expectSaveError(settings, 'not an object', 'models/invalid-body');
  await expectSaveError(settings, null, 'models/invalid-body');

  // A valid note route saves independently of the translation route.
  const notesSave = await settings.save({ notes: { provider: 'beta', model: 'beta-1', reasoningEffort: 'high' } });
  assert.equal(notesSave.changed, true);
  assert.equal(notesSave.value.notes.provider, 'beta');
  assert.equal(notesSave.value.translation.provider, 'alpha');

  // Deep merge keeps unrelated fields; stage overrides merge one stage at a time.
  await settings.save({ translation: { concurrency: 7 } });
  assert.equal(settings.get().translation.concurrency, 7);
  assert.equal(settings.get().translation.provider, 'alpha');
  await settings.save({ translation: { stageReasoning: { equation: 'max' } } });
  assert.equal(settings.get().translation.stageReasoning.equation, 'max');
  assert.equal(settings.get().translation.stageReasoning.glossary, '');

  // Unknown-only patches are accepted as a no-op and never create the file.
  const unknownOnly = makeSettings('save-unknown-only', { catalogProvider: catalogStub });
  const noop = await unknownOnly.settings.save({ nope: 1 });
  assert.equal(noop.changed, false);
  assert.equal(await readFileOrNull(configFile(unknownOnly.dir)), null);
  assert.ok(unknownOnly.logs.some((line) => line.includes('unknown key "nope"')), unknownOnly.logs.join('\n'));
}

section('save: catalog unavailable refuses route settings and writes nothing');
{
  const { settings, dir, logs } = makeSettings('save-no-catalog', {
    catalogProvider: async () => {
      throw new Error('modelController.catalog() is unavailable');
    },
  });
  let failure = null;
  try {
    await settings.load();
    await settings.save({ translation: { provider: 'alpha', model: 'alpha-pro' } });
  } catch (error) {
    failure = error;
  }
  assert.ok(failure, 'save must reject when the catalog is unavailable');
  assert.ok(failure instanceof ModelSettingsError);
  assert.equal(failure.code, 'models/catalog-unavailable');
  assert.equal(failure.status, 400);
  assert.ok(failure.message.includes('catalog is unavailable'), failure.message);
  assert.equal(await readFileOrNull(configFile(dir)), null);
  assert.ok(logs.some((line) => line.includes('model catalog unavailable')));

  // Numeric-only saves still validate the merged route, so a document that
  // already carries a route cannot be saved while the catalog is unavailable
  // (documented limitation, retried after 5 s).
  let catalogMode = 'ok';
  const flaky = makeSettings('save-flaky', {
    catalogProvider: async () => {
      if (catalogMode === 'fail') throw new Error('catalog went away');
      return dshCatalog();
    },
  });
  await flaky.settings.save({ translation: { provider: 'alpha', model: 'alpha-pro' } });
  catalogMode = 'fail';
  await flaky.settings.catalog({ refresh: true });
  await assert.rejects(flaky.settings.save({ translation: { batchChars: 7000 } }), (error) => {
    assert.equal(error.code, 'models/catalog-unavailable');
    return true;
  });
  assert.equal(flaky.settings.get().translation.batchChars, 0, 'the failed save did not persist');
  assert.equal(flaky.settings.get().translation.provider, 'alpha');

  // A catalog-less instance can still change pure numeric settings when no
  // route is configured (nothing needs validation).
  const numericOnly = makeSettings('save-numeric-no-route', { catalogProvider: async () => { throw new Error('nope'); } });
  const saved = await numericOnly.settings.save({ translation: { batchChars: 9000 }, notes: { context: { graph: 0 } } });
  assert.equal(saved.changed, true);
  assert.equal(saved.value.translation.batchChars, 9000);
  assert.equal(saved.value.notes.context.graph, 0);
}

/* ------------------------------------------------------------------- routes */
section('translationRoute / stageRoute: empty settings never override the base route');
{
  const { settings } = makeSettings('routes', { catalogProvider: catalogStub });
  const base = { provider: 'base-provider', model: 'base-model', reasoningEffort: 'low', usage: { calls: 0 } };
  const untouched = settings.translationRoute(base);
  assert.deepEqual(untouched, base);
  assert.equal(untouched.usage, base.usage, 'base route extras (e.g. the usage meter) are preserved');

  await settings.save({ translation: { provider: 'alpha', model: 'alpha-pro' } });
  const overridden = settings.translationRoute(base);
  assert.equal(overridden.provider, 'alpha');
  assert.equal(overridden.model, 'alpha-pro');
  assert.equal(overridden.reasoningEffort, 'low', 'empty reasoningEffort keeps the base effort');
  assert.equal(overridden.usage, base.usage);

  await settings.save({ translation: { reasoningEffort: 'max' } });
  const reasoningOnly = settings.translationRoute(base);
  assert.equal(reasoningOnly.provider, 'alpha');
  assert.equal(reasoningOnly.reasoningEffort, 'max');

  // Per-stage overrides: only a non-empty, valid stage value replaces the effort.
  await settings.save({ translation: { stageReasoning: { glossary: 'high', translate: 'low' } } });
  assert.deepEqual(settings.stageRoute(base, 'glossary'), { ...base, reasoningEffort: 'high' });
  assert.deepEqual(settings.stageRoute(base, 'translate'), { ...base, reasoningEffort: 'low' });
  assert.deepEqual(settings.stageRoute(base, 'qa'), base);
  assert.deepEqual(settings.stageRoute(base, 'unknown-stage'), base);
  assert.deepEqual(settings.stageRoute(base, ''), base);
  assert.equal(settings.stageRoute(base, 'qa'), base, 'no override returns the caller object untouched');
  // stageRoute over an already-overridden route only changes the effort field.
  const withUsage = settings.stageRoute({ ...base }, 'glossary');
  assert.equal(withUsage.usage, base.usage);

  // A legacy 'off' stage override is migrated to '' and no longer overrides.
  await settings.save({ translation: { stageReasoning: { translate: 'off' } } });
  assert.equal(settings.get().translation.stageReasoning.translate, '');
  assert.deepEqual(settings.stageRoute(base, 'translate'), base);

  // Clearing a stage override restores the default behavior.
  await settings.save({ translation: { stageReasoning: { glossary: '' } } });
  assert.equal(settings.stageRoute(base, 'glossary'), base);
}

/* ----------------------------------------------------------------- noteRoute */
section('noteRoute: null until anything is configured, clone-safe budgets, timeout');
{
  const { settings } = makeSettings('notes', { catalogProvider: catalogStub });
  assert.equal(settings.noteRoute(), null);

  await settings.save({ notes: { reasoningEffort: 'low' } });
  assert.deepEqual(settings.noteRoute(), { provider: '', model: '', reasoningEffort: 'low' });

  await settings.save({ notes: { provider: 'beta', model: 'beta-1', reasoningEffort: 'high' } });
  assert.deepEqual(settings.noteRoute(), { provider: 'beta', model: 'beta-1', reasoningEffort: 'high' });

  const budgets = settings.noteContextBudgets();
  budgets.graph = 1;
  assert.equal(settings.noteContextBudgets().graph, 0, 'noteContextBudgets returns a detached copy (0 default)');

  await settings.save({ notes: { context: { graph: 0, edge: 0, article: 0, attachments: 0 }, turnTimeoutMinutes: 30 } });
  assert.deepEqual(settings.noteContextBudgets(), { graph: 0, edge: 0, article: 0, attachments: 0 });
  assert.equal(settings.noteTurnTimeoutMs(), 30 * 60 * 1000);
  const budgetsAfter = settings.noteContextBudgets();
  budgetsAfter.article = 99;
  assert.equal(settings.noteContextBudgets().article, 0);

  await assert.rejects(settings.save({ notes: { provider: 'beta', model: 'nope' } }), (error) => {
    assert.ok(error.errors.some((line) => line.includes('notes.model')));
    return true;
  });
}

/* ------------------------------------------------------------ resolveApiKeyRef */
section('resolveApiKeyRef: config → nativeAuth.env[0] → null, account special case, no secret leak');
{
  const catalogProviders = [
    {
      provider: 'alpha',
      displayName: 'Alpha',
      settingsNs: 'llm-pi-ai',
      settingsPath: ['providers', 'alpha'],
      nativeAuth: { env: ['ALPHA_NATIVE_KEY'], oauth: false },
    },
    {
      provider: 'beta',
      displayName: 'Beta',
      settingsNs: 'llm-pi-ai',
      settingsPath: ['providers', 'beta'],
    },
    {
      provider: 'gamma',
      displayName: 'Gamma',
      settingsNs: 'llm-gamma',
      settingsPath: [],
      nativeAuth: { env: ['GAMMA_ENV_KEY'], oauth: true },
    },
    { provider: 'deepseek-account', displayName: 'DeepSeek Account', settingsNs: '', settingsPath: [] },
  ];
  const configuredProfiles = [
    {
      ns: 'llm-pi-ai',
      value: { providers: { alpha: { apiKeyEnv: 'ALPHA_KEY' }, beta: { apiKeyEnv: 'BETA_KEY', apiKey: 'sk-live-never-return' } } },
    },
    { ns: 'llm-gamma', value: { apiKeyEnv: 'GAMMA_ROOT_KEY' } },
  ];

  // 1. The effective configuration wins over native auth.
  assert.deepEqual(
    resolveApiKeyRef({ provider: 'alpha', catalogProviders, configuredProfiles }),
    { ref: 'ALPHA_KEY', account: false },
  );
  // A section root `apiKeyEnv` is accepted only for the provider that owns it.
  assert.deepEqual(
    resolveApiKeyRef({ provider: 'gamma', catalogProviders, configuredProfiles }),
    { ref: 'GAMMA_ROOT_KEY', account: false },
  );
  // 2. nativeAuth.env[0] is the fallback.
  assert.deepEqual(
    resolveApiKeyRef({ provider: 'gamma', catalogProviders }),
    { ref: 'GAMMA_ENV_KEY', account: false },
  );
  assert.deepEqual(
    resolveApiKeyRef({ provider: 'alpha', catalogProviders }),
    { ref: 'ALPHA_NATIVE_KEY', account: false },
  );
  // A provider without any declared reference resolves to null.
  assert.deepEqual(resolveApiKeyRef({ provider: 'beta', catalogProviders }), { ref: null, account: false });
  assert.deepEqual(resolveApiKeyRef({ provider: 'deepseek-account', catalogProviders, configuredProfiles }), {
    ref: null, account: true,
  });
  assert.deepEqual(resolveApiKeyRef({ provider: 'deepseek-account' }), { ref: null, account: true });
  assert.deepEqual(resolveApiKeyRef({ provider: 'unknown-provider', catalogProviders }), { ref: null, account: false });
  assert.deepEqual(resolveApiKeyRef({}), { ref: null, account: false });

  // Contract's `{'@deepseek-ai/dsh-llm-pi-ai': {...}}` namespace map shape.
  assert.deepEqual(
    resolveApiKeyRef({
      provider: 'alpha',
      configuredProfiles: { '@deepseek-ai/dsh-llm-pi-ai': { providers: { alpha: { apiKeyEnv: 'NS_ALPHA' } } } },
    }),
    { ref: 'NS_ALPHA', account: false },
  );
  // Flat `{provider: {apiKeyEnv}}` map: each provider keeps its own reference.
  assert.deepEqual(
    resolveApiKeyRef({
      provider: 'alpha',
      configuredProfiles: { alpha: { apiKeyEnv: 'FLAT_ALPHA' }, beta: { apiKeyEnv: 'FLAT_BETA' } },
    }),
    { ref: 'FLAT_ALPHA', account: false },
  );
  assert.deepEqual(
    resolveApiKeyRef({
      provider: 'beta',
      configuredProfiles: { alpha: { apiKeyEnv: 'FLAT_ALPHA' }, beta: { apiKeyEnv: 'FLAT_BETA' } },
    }),
    { ref: 'FLAT_BETA', account: false },
  );
  // configEditor.configuration() row shape (override over inherited).
  assert.deepEqual(
    resolveApiKeyRef({
      provider: 'alpha',
      catalogProviders,
      configuredProfiles: [
        { entry: { options: { id: 'llm-pi-ai' } }, inherited: { providers: { alpha: { apiKeyEnv: 'INHERITED_KEY' } } }, override: {} },
      ],
    }),
    { ref: 'INHERITED_KEY', account: false },
  );
  // An invalid reference name is not a credential reference.
  assert.deepEqual(
    resolveApiKeyRef({ provider: 'alpha', configuredProfiles: [{ ns: 'llm-pi-ai', value: { providers: { alpha: { apiKeyEnv: 'not a ref' } } } }] }),
    { ref: null, account: false },
  );
  // Never returns key material.
  const resolved = resolveApiKeyRef({ provider: 'beta', catalogProviders, configuredProfiles });
  assert.equal(resolved.ref, 'BETA_KEY');
  assert.equal(JSON.stringify(resolved).includes('sk-live'), false);
  assert.equal('apiKey' in resolved, false);
}

section('collectConfiguredProfiles: redacted settings first, sanitized config-editor fallback');
{
  const settingsCtx = {
    get(name) {
      if (name !== 'settings') return undefined;
      return {
        describe: ({ redactSecrets }) => {
          assert.equal(redactSecrets, true);
          return [
            {
              ns: 'llm-pi-ai',
              value: { providers: { alpha: { apiKeyEnv: 'ALPHA_KEY', apiKey: 'sk-live-settings' } } },
            },
            { ns: 'llm-deepseek', value: { apiKeyEnv: 'DEEPSEEK_KEY', apiKey: 'sk-live-deepseek' } },
            { ns: 'unrelated', value: { model: 'x' } },
          ];
        },
      };
    },
  };
  const sections = collectConfiguredProfiles(settingsCtx);
  assert.equal(sections.length, 2);
  assert.deepEqual(sections[0], { ns: 'llm-pi-ai', value: { providers: { alpha: { apiKeyEnv: 'ALPHA_KEY' } } } });
  assert.deepEqual(sections[1], { ns: 'llm-deepseek', value: { apiKeyEnv: 'DEEPSEEK_KEY' } });
  assert.equal(JSON.stringify(sections).includes('sk-live'), false);

  const editorCtx = {
    get(name) {
      if (name !== 'configEditor') return undefined;
      return {
        configuration: () => [
          {
            entry: { options: { id: 'llm-pi-ai' } },
            inherited: { providers: { alpha: { apiKeyEnv: 'INHERITED_KEY' } } },
            override: { providers: { beta: { apiKeyEnv: 'OVERRIDE_KEY', apiKey: 'sk-live-editor' } } },
          },
        ],
      };
    },
  };
  const editorSections = collectConfiguredProfiles(editorCtx);
  assert.equal(editorSections.length, 1);
  assert.equal(editorSections[0].ns, 'llm-pi-ai');
  assert.deepEqual(editorSections[0].value.providers, {
    alpha: { apiKeyEnv: 'INHERITED_KEY' },
    beta: { apiKeyEnv: 'OVERRIDE_KEY' },
  });
  assert.equal(JSON.stringify(editorSections).includes('sk-live'), false);

  const brokenCtx = { get() { throw new Error('ctx is not ready'); } };
  assert.deepEqual(collectConfiguredProfiles(brokenCtx), []);
  assert.deepEqual(collectConfiguredProfiles(null), []);
  assert.deepEqual(readProviderKeyContext(null), { catalogProviders: [], configuredProfiles: [] });
}

/* ------------------------------------------------------------- catalog cache */
section('catalog: normalization from the Host catalog shape and the 30 s cache');
{
  let calls = 0;
  let clock = 1000;
  const { settings } = makeSettings('catalog-cache', {
    now: () => clock,
    catalogProvider: async () => {
      calls += 1;
      return dshCatalog();
    },
  });
  const catalog = await settings.catalog();
  assert.equal(calls, 1);
  assert.equal(catalog.unavailable, false);
  assert.deepEqual(catalog.defaultSelection, { provider: 'alpha', model: 'alpha-pro', reasoningEffort: 'low' });
  assert.equal(catalog.providers.length, 3);
  assert.deepEqual(catalog.providers.map((provider) => provider.id), ['alpha', 'beta', 'deepseek-account']);
  const alphaPro = catalog.providers[0].models[0];
  assert.equal(alphaPro.id, 'alpha-pro');
  assert.equal(alphaPro.description, 'flagship');
  assert.deepEqual(alphaPro.reasoning.efforts.map((effort) => effort.id), ['off', 'low', 'high', 'max']);
  assert.equal(alphaPro.reasoning.efforts[2].description, 'deep');
  assert.equal(alphaPro.reasoning.defaultEffort, 'low');
  assert.deepEqual(alphaPro.badge, { text: { en: 'New', zh: '新' }, tone: 'info' });
  assert.equal(catalog.providers[0].models[1].reasoning, undefined);
  assert.deepEqual(catalog.failures, [{ id: 'broken', name: 'Broken', message: 'no credentials' }]);

  await settings.catalog();
  assert.equal(calls, 1, 'the catalog is reused inside the 30 s window');
  clock += CATALOG_TTL_MS + 1;
  await settings.catalog();
  assert.equal(calls, 2, 'the catalog is refetched after 30 s');
  await settings.catalog({ refresh: true });
  assert.equal(calls, 3, 'refresh bypasses the cache');

  // Concurrent readers share one in-flight fetch.
  let slowCalls = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const concurrent = makeSettings('catalog-inflight', {
    catalogProvider: async () => {
      slowCalls += 1;
      await gate;
      return dshCatalog();
    },
  });
  const pending = [concurrent.settings.catalog(), concurrent.settings.catalog()];
  release();
  const [one, two] = await Promise.all(pending);
  assert.equal(slowCalls, 1);
  assert.deepEqual(one, two);

  // An empty but successful catalog is available with zero providers.
  const emptyCatalog = makeSettings('catalog-empty', { catalogProvider: async () => ({ groups: [] }) });
  const empty = await emptyCatalog.settings.catalog();
  assert.equal(empty.unavailable, false);
  assert.deepEqual(empty.providers, []);

  // Non-object input and a rejected provider are reported as unavailable.
  assert.equal(normalizeModelCatalog(null).unavailable, true);
  assert.equal(normalizeModelCatalog('nope').unavailable, true);
  // The DSH default selection is a projection: keep whatever effort id it
  // advertises (the plugin's own setting is restricted separately).
  assert.deepEqual(
    normalizeModelCatalog({ default: { provider: 'p', model: 'm', reasoningEffort: 'OFF' }, groups: [] }).defaultSelection,
    { provider: 'p', model: 'm', reasoningEffort: 'off' },
  );
  const noSource = makeSettings('catalog-no-source');
  const unavailable = await noSource.settings.catalog();
  assert.equal(unavailable.unavailable, true);
  assert.ok(unavailable.unavailableReason.includes('unavailable'), unavailable.unavailableReason);
  assert.deepEqual(unavailable.providers, []);

  // A failing catalog is cached for the shorter failure TTL only.
  let failCalls = 0;
  let failClock = 0;
  const failing = makeSettings('catalog-failure', {
    now: () => failClock,
    catalogProvider: async () => {
      failCalls += 1;
      throw new Error('boom');
    },
  });
  const firstFailure = await failing.settings.catalog();
  assert.equal(firstFailure.unavailable, true);
  assert.ok(firstFailure.unavailableReason.includes('boom'));
  assert.equal(failCalls, 1);
  failClock += CATALOG_FAILURE_TTL_MS - 1;
  await failing.settings.catalog();
  assert.equal(failCalls, 1);
  failClock += 2;
  await failing.settings.catalog();
  assert.equal(failCalls, 2);

  // healthSummary only reports cached counts.
  const health = settings.healthSummary();
  assert.deepEqual(health.catalog, { available: true, providers: 3, models: 4 });
}

/* ------------------------------------- 0.3.0 / legacy catalog service selection */
section('catalog: modelController.catalog() preferred, sessionController.modelCatalog() fallback');
{
  const calls = [];
  const bothCtx = {
    get(name) {
      if (name === 'modelController') {
        return {
          catalog: async () => {
            calls.push('modelController');
            return dshCatalog();
          },
        };
      }
      if (name === 'sessionController') {
        return {
          modelCatalog: async () => {
            calls.push('sessionController');
            return dshCatalog();
          },
        };
      }
      return undefined;
    },
  };

  const modern = makeSettings('catalog-model-controller', { ctx: bothCtx });
  const modernCatalog = await modern.settings.catalog();
  assert.equal(modernCatalog.unavailable, false);
  assert.deepEqual(modernCatalog.defaultSelection, { provider: 'alpha', model: 'alpha-pro', reasoningEffort: 'low' });
  assert.deepEqual(calls, ['modelController'], 'DSH 0.3.0 modelController.catalog() must win when both services exist');

  // Route settings validate against that same 0.3.0 catalog.
  const modernSave = makeSettings('catalog-model-controller-save', { ctx: bothCtx });
  await modernSave.settings.save({ translation: { provider: 'alpha', model: 'alpha-lite' } });
  assert.equal(modernSave.settings.get().translation.provider, 'alpha');
  assert.equal(modernSave.settings.get().translation.model, 'alpha-lite');
  assert.deepEqual(calls, ['modelController', 'modelController']);

  // A modelController without catalog() falls back to the legacy method.
  const partialCtx = {
    get(name) {
      if (name === 'modelController') return {};
      if (name === 'sessionController') {
        return {
          modelCatalog: async () => {
            calls.push('sessionController-fallback');
            return dshCatalog();
          },
        };
      }
      return undefined;
    },
  };
  const partial = makeSettings('catalog-model-controller-partial', { ctx: partialCtx });
  assert.equal((await partial.settings.catalog()).unavailable, false);
  assert.deepEqual(calls.slice(-1), ['sessionController-fallback']);

  // Pre-0.3.0 Hosts only expose sessionController.modelCatalog().
  const legacyCalls = [];
  const legacyCtx = {
    get(name) {
      if (name === 'sessionController') {
        return {
          modelCatalog: async () => {
            legacyCalls.push('sessionController');
            return dshCatalog();
          },
        };
      }
      return undefined;
    },
  };
  const legacy = makeSettings('catalog-legacy-service', { ctx: legacyCtx });
  const legacyCatalog = await legacy.settings.catalog();
  assert.equal(legacyCatalog.unavailable, false);
  assert.equal(legacyCatalog.providers.length, 3);
  assert.deepEqual(legacyCalls, ['sessionController']);
  await legacy.settings.save({ notes: { provider: 'beta', model: 'beta-1' } });
  assert.equal(legacy.settings.get().notes.model, 'beta-1');

  // Neither service: the reason names both APIs so the Models panel can explain it.
  const none = makeSettings('catalog-no-service');
  const noneCatalog = await none.settings.catalog();
  assert.equal(noneCatalog.unavailable, true);
  assert.equal(noneCatalog.unavailableReason, 'modelController.catalog() / sessionController.modelCatalog() is unavailable');
  assert.deepEqual(noneCatalog.providers, []);
}

/* --------------------------------------------------------------- reset/save */
section('reset: writes the defaults back and reports changed');
{
  const { settings, dir } = makeSettings('reset', { catalogProvider: catalogStub });
  await settings.save({
    translation: { provider: 'alpha', model: 'alpha-pro', batchChars: 7000 },
    notes: { provider: 'beta', model: 'beta-1', context: { graph: 0 }, turnTimeoutMinutes: 20 },
  });
  assert.notDeepEqual(settings.get(), defaultModelConfig());
  const result = await settings.reset();
  assert.equal(result.changed, true);
  assert.deepEqual(result.value, defaultModelConfig());
  assert.deepEqual(settings.get(), defaultModelConfig());
  assert.deepEqual(JSON.parse(await fsp.readFile(configFile(dir), 'utf8')), defaultModelConfig());
  assert.deepEqual(await settings.load(), defaultModelConfig());
  const second = await settings.reset();
  assert.equal(second.changed, false);
}

/* -------------------------------------------------- collectModelReport (Host) */
section('collectModelReport: effective sources, provider apiKey status, safety');
{
  const ctx = {
    get(name) {
      // DSH 0.3.0+: the catalog comes from modelController.catalog().
      if (name === 'modelController') return { catalog: async () => dshCatalog() };
      if (name === 'llm') {
        return {
          listConfigurableProviders: () => [
            {
              provider: 'alpha',
              displayName: 'Alpha',
              settingsNs: 'llm-pi-ai',
              settingsPath: ['providers', 'alpha'],
              nativeAuth: { env: ['ALPHA_KEY'], oauth: false },
            },
            {
              provider: 'beta',
              displayName: 'Beta',
              settingsNs: 'llm-pi-ai',
              settingsPath: ['providers', 'beta'],
            },
            { provider: 'deepseek-account', displayName: 'DeepSeek Account', settingsNs: '', settingsPath: [] },
          ],
        };
      }
      if (name === 'settings') {
        return {
          describe: () => [
            {
              ns: 'llm-pi-ai',
              value: { providers: { alpha: { apiKeyEnv: 'ALPHA_KEY' }, beta: { apiKeyEnv: 'BETA_KEY' } } },
            },
          ],
        };
      }
      if (name === 'credentials') {
        return {
          describe: async (ref) => (ref === 'ALPHA_KEY'
            ? { configured: true, writable: true, source: 'environment', masked: 'sk-…' }
            : { configured: false, writable: false }),
        };
      }
      if (name === 'agentDefaultModel') {
        return { currentSelection: () => ({ provider: 'dsh-provider', model: 'dsh-model', reasoningEffort: 'low' }) };
      }
      return undefined;
    },
  };

  const { settings } = makeSettings('report', { ctx });
  const report = await collectModelReport(ctx, settings, {
    baseRoute: { provider: 'base-provider', model: 'base-model', reasoningEffort: 'high' },
  });
  assert.deepEqual(report.settings, defaultModelConfig());
  assert.equal(report.catalog.providers.length, 3);
  assert.deepEqual(report.limits.translation.batchChars, { min: 0, max: 1000000, default: 0 });
  assert.deepEqual(report.limits.translation.batchBlocks, { min: 0, max: 1000, default: 0 });
  assert.deepEqual(report.limits.translation.concurrency, { min: 1, max: 32, default: 8 });
  assert.deepEqual(report.limits.notes.turnTimeoutMinutes, { min: 0, max: 1440, default: 0 });
  assert.deepEqual(report.reasoningEfforts, ['', 'low', 'high', 'max']);
  assert.deepEqual(report.presets, EXPECTED_PRESETS);
  assertNoNonFiniteNumbers(report, 'collectModelReport');
  assert.equal(report.effective.translation.source, 'dsh-default');
  assert.equal(report.effective.translation.provider, 'base-provider');
  assert.equal(report.effective.translation.reasoningEffort, 'high');
  assert.equal(report.effective.notes.source, 'dsh-default');
  assert.equal(report.effective.notes.provider, 'base-provider');

  const byId = Object.fromEntries(report.providers.map((provider) => [provider.id, provider]));
  assert.deepEqual(Object.keys(byId).sort(), ['alpha', 'beta', 'broken', 'deepseek-account']);
  assert.deepEqual(byId.alpha.apiKey, { configured: true, writable: true, ref: 'ALPHA_KEY', source: 'environment' });
  assert.deepEqual(byId.beta.apiKey, { configured: false, writable: false, ref: 'BETA_KEY' });
  assert.deepEqual(byId['deepseek-account'].apiKey, {
    configured: true, writable: false, ref: null, source: 'account', account: true,
  });
  assert.deepEqual(byId.broken.apiKey, { configured: false, writable: false, ref: null });
  assert.equal(JSON.stringify(report).includes('sk-'), false, 'the report must never carry key material or a masked preview');
  assert.equal(JSON.stringify(report).includes('apiKeyEnv'), false);

  await settings.save({
    translation: { provider: 'alpha', model: 'alpha-pro', reasoningEffort: 'high' },
    notes: { provider: 'beta', model: 'beta-1' },
  });
  const configured = await collectModelReport(ctx, settings, {
    baseRoute: { provider: 'base-provider', model: 'base-model' },
  });
  assert.equal(configured.effective.translation.source, 'plugin');
  assert.equal(configured.effective.translation.provider, 'alpha');
  assert.equal(configured.effective.translation.model, 'alpha-pro');
  assert.equal(configured.effective.translation.reasoningEffort, 'high');
  assert.equal(configured.effective.notes.source, 'plugin');
  assert.equal(configured.effective.notes.provider, 'beta');
  assert.equal(configured.effective.notes.model, 'beta-1');
  assert.equal(configured.effective.notes.reasoningEffort, '', 'empty note effort keeps no base effort');

  // Without an explicit base route the DSH default selection is used.
  const fallback = await collectModelReport(ctx, settings);
  assert.equal(fallback.effective.translation.provider, 'alpha', 'the plugin route overrides the DSH default');
  const defaultSettings = makeSettings('report-default-base', { ctx });
  const fallbackDefaults = await collectModelReport(ctx, defaultSettings.settings);
  assert.equal(fallbackDefaults.effective.translation.source, 'dsh-default');
  assert.equal(fallbackDefaults.effective.translation.provider, 'dsh-provider');

  // `settings` unavailable: configEditor rows are sanitized before use.
  const editorCtx = {
    get(name) {
      // Legacy Host shape: collectModelReport must still work through the fallback.
      if (name === 'sessionController') return { modelCatalog: async () => dshCatalog() };
      if (name === 'llm') {
        return {
          listConfigurableProviders: () => [
            { provider: 'alpha', displayName: 'Alpha', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'alpha'] },
          ],
        };
      }
      if (name === 'configEditor') {
        return {
          configuration: () => [
            {
              entry: { options: { id: 'llm-pi-ai' } },
              inherited: {},
              override: { providers: { alpha: { apiKeyEnv: 'CFG_ALPHA', apiKey: 'sk-live-config' } } },
            },
          ],
        };
      }
      return undefined;
    },
  };
  const editorSettings = makeSettings('report-editor', { ctx: editorCtx });
  const editorReport = await collectModelReport(editorCtx, editorSettings.settings, {
    baseRoute: { provider: 'base', model: 'base' },
  });
  assert.equal(editorReport.providers.find((provider) => provider.id === 'alpha').apiKey.ref, 'CFG_ALPHA');
  assert.equal(JSON.stringify(editorReport).includes('sk-live-config'), false);
  assert.equal(JSON.stringify(editorReport).includes('sk-live'), false);
}

section('PT-17 §3.1: health never leaks Infinity/NaN, 0 = unlimited is reported verbatim');
{
  const { settings } = makeSettings('health-max', { catalogProvider: catalogStub });
  await settings.save({
    translation: { provider: 'alpha', model: 'alpha-pro', batchChars: 1000000, batchBlocks: 1000, concurrency: 32 },
    notes: {
      context: { graph: 1000000, edge: 1000000, article: 1000000, attachments: 1000000 },
      turnTimeoutMinutes: 1440,
    },
  });
  const health = settings.healthSummary();
  assert.equal(health.translation.batchChars, 1000000);
  assert.equal(health.notes.turnTimeoutMinutes, 1440);
  assert.deepEqual(health.reasoningEfforts, ['', 'low', 'high', 'max']);
  assert.deepEqual(health.presets, EXPECTED_PRESETS);
  assertNoNonFiniteNumbers(health, 'healthSummary(max)');

  await settings.save({
    translation: { batchChars: 0, batchBlocks: 0, concurrency: 8 },
    notes: { context: { graph: 0, edge: 0, article: 0, attachments: 0 }, turnTimeoutMinutes: 0 },
  });
  const unlimitedHealth = settings.healthSummary();
  assert.equal(unlimitedHealth.translation.batchChars, 0, '0 stays 0 in health (the consumer maps 0 to unlimited)');
  assert.equal(unlimitedHealth.translation.batchBlocks, 0);
  assert.equal(unlimitedHealth.notes.turnTimeoutMinutes, 0);
  assert.deepEqual(unlimitedHealth.notes.context, { graph: 0, edge: 0, article: 0, attachments: 0 });
  assertNoNonFiniteNumbers(unlimitedHealth, 'healthSummary(unlimited)');
  assert.equal(settings.noteTurnTimeoutMs(), 0, 'a 0-minute timeout stays 0 ms (no timeout), never NaN');
}

section('ModelSettingsError: shape the Host route forwards');
{
  const error = new ModelSettingsError('bad', { errors: ['a', 'b'] });
  assert.ok(error instanceof Error);
  assert.equal(error.name, 'ModelSettingsError');
  assert.equal(error.status, 400);
  assert.equal(error.code, 'models/invalid-config');
  assert.deepEqual(error.errors, ['a', 'b']);
  const custom = new ModelSettingsError('missing key ref', { code: 'models/no-api-key-ref', status: 400 });
  assert.equal(custom.code, 'models/no-api-key-ref');
  assert.equal(MODEL_LIMITS.notes.context.graph.max, 1000000);
  assert.deepEqual(MODEL_LIMITS.reasoningEfforts, ['', 'low', 'high', 'max']);
  assert.deepEqual(MODEL_LIMITS.presets, EXPECTED_PRESETS);
}

console.log(`\n[test_model_settings] ${sectionCount} sections passed`);

await fsp.rm(root, { recursive: true, force: true });
