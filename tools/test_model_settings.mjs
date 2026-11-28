/**
 * PT-16 mocked tests for `lib/model-settings.js` (contract §4.1 / §4.2).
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

/** The deployed `sessionController.modelCatalog()` shape (a test stub). */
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
section('defaults: get() before load, load() without a file, static accessors');
{
  const { settings, dir, logs } = makeSettings('defaults');
  assert.deepEqual(settings.get(), defaultModelConfig());
  assert.equal(settings.noteRoute(), null);
  assert.deepEqual(settings.noteContextBudgets(), { graph: 5000, edge: 4000, article: 2200, attachments: 1200 });
  assert.equal(settings.noteTurnTimeoutMs(), 10 * 60 * 1000);
  assert.deepEqual(settings.translationOptions(), { batchChars: 6000, batchBlocks: 8, concurrency: 5 });

  const value = await settings.load();
  assert.deepEqual(value, defaultModelConfig());
  assert.equal(await readFileOrNull(configFile(dir)), null, 'load() must never create the settings file');
  assert.deepEqual(logs, [], 'a missing file is the normal first-run case and is not logged as a problem');

  const health = settings.healthSummary();
  assert.equal(health.loaded, true);
  assert.equal(health.source, 'default');
  assert.equal(health.translation.batchChars, 6000);
  assert.equal(health.notes.turnTimeoutMinutes, 10);
  assert.deepEqual(health.catalog, { available: false, providers: 0, models: 0 });
  assert.equal(JSON.stringify(health).includes('apiKey'), false);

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
  await writeConfig(partial.dir, { translation: { batchChars: 99, concurrency: '7' } });
  const partialValue = await partial.settings.load();
  assert.equal(partialValue.translation.batchChars, 6000, 'out-of-range field falls back to its default');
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
  assert.equal(savedRoute.settings.translationOptions().batchChars, 6000);
}

/* ------------------------------------------------------- normalizeModelConfig */
section('normalizeModelConfig: boundaries, enums, unknown keys, version, shape');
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

  const bounds = normalizeModelConfig({
    translation: { batchChars: 1000, batchBlocks: 1, concurrency: 10 },
    notes: { context: { graph: 0, edge: 100000, article: 0, attachments: 100000 }, turnTimeoutMinutes: 60 },
  });
  assert.equal(bounds.ok, true, JSON.stringify(bounds.errors));
  assert.equal(bounds.value.translation.batchChars, 1000);
  assert.equal(bounds.value.translation.batchBlocks, 1);
  assert.equal(bounds.value.translation.concurrency, 10);
  assert.deepEqual(bounds.value.notes.context, { graph: 0, edge: 100000, article: 0, attachments: 100000 });
  assert.equal(bounds.value.notes.turnTimeoutMinutes, 60);

  const upper = normalizeModelConfig({
    translation: { batchChars: 20000, batchBlocks: 20 },
    notes: { turnTimeoutMinutes: 1 },
  });
  assert.equal(upper.ok, true);
  assert.equal(upper.value.translation.batchChars, 20000);
  assert.equal(upper.value.translation.batchBlocks, 20);
  assert.equal(upper.value.notes.turnTimeoutMinutes, 1);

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

  for (const bad of [999, 20001, 1.5, 'abc', null, true]) {
    const result = expectInvalid({ translation: { batchChars: bad } }, 'translation.batchChars');
    assert.equal(result.value.translation.batchChars, 6000);
  }
  assert.equal(normalizeModelConfig({ translation: { batchChars: 6000.5 } }).ok, false);
  assert.equal(normalizeModelConfig({ translation: { batchChars: '6000' } }).value.translation.batchChars, 6000);
  assert.equal(normalizeModelConfig({ translation: { batchChars: ' 1200 ' } }).value.translation.batchChars, 1200);
  expectInvalid({ translation: { batchBlocks: 0 } }, 'translation.batchBlocks');
  expectInvalid({ translation: { batchBlocks: 21 } }, 'translation.batchBlocks');
  expectInvalid({ translation: { concurrency: 0 } }, 'translation.concurrency');
  expectInvalid({ translation: { concurrency: 11 } }, 'translation.concurrency');
  expectInvalid({ notes: { turnTimeoutMinutes: 0 } }, 'notes.turnTimeoutMinutes');
  expectInvalid({ notes: { turnTimeoutMinutes: 61 } }, 'notes.turnTimeoutMinutes');
  expectInvalid({ notes: { context: { graph: -1 } } }, 'notes.context.graph');
  expectInvalid({ notes: { context: { edge: 100001 } } }, 'notes.context.edge');

  assert.equal(normalizeModelConfig({ translation: { reasoningEffort: 'HIGH' } }).value.translation.reasoningEffort, 'high');
  expectInvalid({ translation: { reasoningEffort: 'medium' } }, 'translation.reasoningEffort');
  expectInvalid({ translation: { reasoningEffort: 42 } }, 'translation.reasoningEffort');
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
  assert.equal(merged.value.notes.context.edge, 4000);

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
  assert.equal(first.value.translation.batchChars, 6000, 'unrelated defaults stay');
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
    [{ translation: { provider: 'beta', model: 'beta-1', reasoningEffort: 'off' } }, 'not supported by beta/beta-1'],
    [{ translation: { provider: 'alpha', model: 'alpha-lite', reasoningEffort: 'high' } }, 'declares no reasoning efforts'],
    [{ notes: { provider: 'nope', model: 'x' } }, 'notes.provider'],
    [{ translation: { batchChars: 5 } }, 'translation.batchChars'],
    [{ notes: { turnTimeoutMinutes: 0 } }, 'notes.turnTimeoutMinutes'],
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
      throw new Error('sessionController.modelCatalog() is unavailable');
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
  assert.equal(flaky.settings.get().translation.batchChars, 6000, 'the failed save did not persist');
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
  await settings.save({ translation: { stageReasoning: { glossary: 'high', translate: 'off' } } });
  assert.deepEqual(settings.stageRoute(base, 'glossary'), { ...base, reasoningEffort: 'high' });
  assert.deepEqual(settings.stageRoute(base, 'translate'), { ...base, reasoningEffort: 'off' });
  assert.deepEqual(settings.stageRoute(base, 'qa'), base);
  assert.deepEqual(settings.stageRoute(base, 'unknown-stage'), base);
  assert.deepEqual(settings.stageRoute(base, ''), base);
  assert.equal(settings.stageRoute(base, 'qa'), base, 'no override returns the caller object untouched');
  // stageRoute over an already-overridden route only changes the effort field.
  const withUsage = settings.stageRoute({ ...base }, 'glossary');
  assert.equal(withUsage.usage, base.usage);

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
  assert.equal(settings.noteContextBudgets().graph, 5000, 'noteContextBudgets returns a detached copy');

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
section('catalog: normalization from the deployed DSH shape and the 30 s cache');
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
      if (name === 'sessionController') return { modelCatalog: async () => dshCatalog() };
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
  assert.deepEqual(report.limits.translation.batchChars, { min: 1000, max: 20000, default: 6000 });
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
  assert.equal(MODEL_LIMITS.notes.context.graph.max, 100000);
}

console.log(`\n[test_model_settings] ${sectionCount} sections passed`);

await fsp.rm(root, { recursive: true, force: true });
