/**
 * B8 mocked tests for the runtime skill store + skill injection builders.
 *
 * Everything happens in OS temp directories (never in the real
 * `.dsh-paper-translator` state and never in the bundle `skills/` seed files).
 * The bundle seed directory is only read.
 *
 *   node tools/test_skills.mjs
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MAX_CONTENT_CHARS,
  MAX_REFERENCE_CONTENT_CHARS,
  MAX_REFERENCES,
  MAX_SKILLS,
  MAX_STORE_BYTES,
  SEED_SKILLS,
  SKILL_ID_PATTERN,
  createSkillStore,
  parseFrontMatter,
  readSeedSkills,
  slugifySkillId,
} from '../lib/skill-store.js';
import {
  MAX_SELECTED_SKILLS,
  assertSkillSelection,
  buildCodeSystemPrompt,
  buildSkillContext,
  loadSkillCatalog,
  loadSkillContext,
} from '../lib/skills.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const seedDir = path.join(path.resolve(here, '..'), 'skills');
const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'pt-skills-'));
const emptySeed = path.join(root, 'empty-seed');
await fsp.mkdir(emptySeed, { recursive: true });

function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

/** Snapshot the read-only bundle seeds so we can prove they are never written. */
const bundleBefore = new Map();
for (const seed of SEED_SKILLS) {
  bundleBefore.set(seed.id, sha256(await fsp.readFile(path.join(seedDir, seed.id, 'SKILL.md'), 'utf8')));
}

function freshStore(name, { withSeeds = true } = {}) {
  const dir = path.join(root, name);
  const logs = [];
  const store = createSkillStore({
    dir,
    seedDir: withSeeds ? seedDir : emptySeed,
    log: (line) => logs.push(line),
  });
  return { store, dir, logs };
}

function section(title) {
  console.log(`\n[test_skills] ${title}`);
}

/* ------------------------------------------------------------------ helpers */
section('helpers: front matter / slug / seed reader');
{
  const parsed = parseFrontMatter('---\nname: demo\ntitle: Demo Skill\ndescription: demo desc\n---\n\n# Body\n');
  assert.equal(parsed.meta.name, 'demo');
  assert.equal(parsed.meta.title, 'Demo Skill');
  assert.equal(parsed.body.trim(), '# Body');
  assert.equal(slugifySkillId('Hello World!'), 'hello-world');
  assert.match(slugifySkillId('中文标题'), SKILL_ID_PATTERN);
  assert.match(slugifySkillId(''), SKILL_ID_PATTERN);
  const seeds = await readSeedSkills(seedDir);
  assert.equal(seeds.length, 5);
  assert.deepEqual(seeds.map((skill) => skill.id), SEED_SKILLS.map((skill) => skill.id));
  assert.ok(seeds.every((skill) => skill.builtin === true && skill.scope === 'workflow' && skill.enabled === true));
  assert.ok(seeds.every((skill) => skill.content.length > 100 && skill.title && skill.description));
  assert.equal(seeds.find((skill) => skill.id === 'delivery-base').references.length, 1);
  assert.equal(seeds.find((skill) => skill.id === 'delivery-base').references[0].name, 'references/task-card-template.md');
  assert.deepEqual(await readSeedSkills(path.join(root, 'missing-seed')), []);

  // PT-07 §B1: seed content/reference are imported verbatim — a seed larger than
  // the old (24000 / 8000) caps must not be sliced.
  const bigSeedDir = path.join(root, 'big-seed');
  const bigReferenceBody = 'R'.repeat(MAX_REFERENCE_CONTENT_CHARS + 5000);
  await fsp.mkdir(path.join(bigSeedDir, 'delivery-base', 'references'), { recursive: true });
  await fsp.writeFile(
    path.join(bigSeedDir, 'delivery-base', 'SKILL.md'),
    `---\ntitle: Huge seed\ndescription: big seed\n---\n\n${'S'.repeat(MAX_CONTENT_CHARS + 5000)}`,
    'utf8',
  );
  await fsp.writeFile(
    path.join(bigSeedDir, 'delivery-base', 'references', 'task-card-template.md'),
    bigReferenceBody,
    'utf8',
  );
  const bigSeed = (await readSeedSkills(bigSeedDir)).find((skill) => skill.id === 'delivery-base');
  assert.ok(bigSeed, 'the oversized seed must still be imported');
  assert.equal(bigSeed.content.length, MAX_CONTENT_CHARS + 5000, 'seed content must not be sliced');
  assert.equal(bigSeed.references[0].content.length, bigReferenceBody.length, 'seed reference content must not be sliced');
}

/* ------------------------------------------------------------- seed import */
section('seed import on first run (bundle read-only)');
const main = freshStore('main');
{
  await main.store.initialize();
  const counts = await main.store.summary();
  assert.deepEqual(counts, { count: 5, base: 0, workflow: 5, enabled: 5, builtin: 5 });
  const status = await main.store.status();
  assert.equal(status.exists, true);
  assert.equal(status.directory, path.resolve(main.dir));
  assert.ok(main.store.file.startsWith(main.dir), 'store file must live in the runtime state dir');
  const raw = JSON.parse(await fsp.readFile(main.store.file, 'utf8'));
  assert.equal(raw.version, 1);
  assert.equal(typeof raw.updatedAt, 'string');
  assert.deepEqual(raw.skills.map((skill) => skill.id), SEED_SKILLS.map((skill) => skill.id));
  assert.deepEqual(raw.skills.map((skill) => skill.order), [0, 1, 2, 3, 4]);
  for (const skill of raw.skills) {
    assert.equal(skill.scope, 'workflow');
    assert.equal(skill.enabled, true);
    assert.equal(skill.builtin, true);
    assert.ok(skill.createdAt && skill.updatedAt);
    assert.ok(skill.content && skill.content.length <= MAX_CONTENT_CHARS);
    assert.ok(Array.isArray(skill.references));
  }
  const catalog = await loadSkillCatalog({ store: main.store });
  assert.deepEqual(catalog.map((skill) => skill.name), SEED_SKILLS.map((skill) => skill.id));
  assert.ok(catalog.every((skill) => skill.name === skill.id && skill.enabled === true));
  // A second store instance on the same directory reads the same state.
  const reopened = createSkillStore({ dir: main.dir, seedDir, log: () => {} });
  assert.equal((await reopened.summary()).count, 5);
  assert.equal((await reopened.get('docs-owner')).title, 'docs-owner');
  const summary = reopened.toSummary(await reopened.get('delivery-base'));
  assert.equal(summary.name, 'delivery-base');
  assert.equal(Object.hasOwn(summary, 'content'), false, 'summaries must not carry content');
  assert.ok(summary.bytes > 1000);
}

/* -------------------------------------------------------------------- CRUD */
section('CRUD + validation + persistence');
{
  const store = main.store;
  const base = await store.create({
    title: 'Style Guide',
    description: 'House style for code suggestions.',
    scope: 'base',
    content: 'Always answer in Chinese. Keep code blocks minimal.',
    references: [{ name: 'refs/style.md', content: 'REF-STYLE-CONTENT' }],
  });
  assert.equal(base.id, 'style-guide');
  assert.equal(base.builtin, false);
  assert.equal(base.enabled, true);
  assert.equal(base.order, 5, 'new skills append after the seed order');
  assert.equal(base.references.length, 1);

  const explicit = await store.create({
    id: 'wf-second',
    title: 'Second workflow',
    scope: 'workflow',
    order: 2,
    content: 'WF-SECOND-CONTENT',
  });
  assert.equal(explicit.id, 'wf-second');
  assert.equal(explicit.order, 2);

  await assert.rejects(() => store.create({ id: 'wf-second', title: 'dup', content: 'x' }), (error) => error.status === 409);
  await assert.rejects(() => store.create({ id: 'Bad_ID', title: 'bad', content: 'x' }), (error) => error.status === 400);
  await assert.rejects(() => store.create({ id: 'a', title: 'bad', content: 'x' }), (error) => error.status === 400);

  const patched = await store.update('wf-second', {
    title: 'Second workflow (renamed)',
    description: 'patched',
    order: 0,
    enabled: false,
    content: 'WF-SECOND-PATCHED',
    references: [{ name: 'refs/wf.md', content: 'WF-REF' }],
  });
  assert.equal(patched.title, 'Second workflow (renamed)');
  assert.equal(patched.enabled, false);
  assert.equal(patched.order, 0);
  assert.equal(patched.content, 'WF-SECOND-PATCHED');
  assert.equal(patched.createdAt, explicit.createdAt);
  assert.equal(patched.id, 'wf-second');
  await assert.rejects(() => store.update('wf-second', {}), (error) => error.status === 400);
  await assert.rejects(() => store.update('wf-second', { id: 'other' }), (error) => error.status === 400);
  await assert.rejects(() => store.update('missing', { title: 'x' }), (error) => error.status === 404);
  assert.equal(await store.get('missing'), null);

  // Persistence: a new store instance sees every mutation.
  const reopened = createSkillStore({ dir: main.dir, seedDir, log: () => {} });
  assert.equal((await reopened.get('style-guide')).content.includes('Always answer in Chinese'), true);
  assert.equal((await reopened.get('wf-second')).enabled, false);
  assert.equal((await reopened.summary()).count, 7);

  // .bak holds the previous state (valid JSON) and survives.
  const bak = JSON.parse(await fsp.readFile(`${main.store.file}.bak`, 'utf8'));
  assert.equal(bak.version, 1);
  assert.ok(Array.isArray(bak.skills));
  const entries = await fsp.readdir(main.dir);
  assert.ok(!entries.some((entry) => entry.endsWith('.tmp')), `leftover temp files: ${entries.join(',')}`);
  assert.deepEqual(JSON.parse(store.serialize()).version, 1);

  // Delete persists too.
  await store.remove('wf-second');
  assert.equal(await store.get('wf-second'), null);
  await assert.rejects(() => store.remove('wf-second'), (error) => error.status === 404);
  const afterDelete = createSkillStore({ dir: main.dir, seedDir, log: () => {} });
  assert.equal(await afterDelete.get('wf-second'), null);
  assert.equal((await afterDelete.summary()).count, 6);
}

/* --------------------------------------------------------- field validation */
section('field validation boundaries');
{
  const store = main.store;
  const bad = [
    [{ title: '', content: 'x' }, /title/],
    [{ title: 'x'.repeat(121), content: 'x' }, /title/],
    [{ title: 'ok', description: 'x'.repeat(1001), content: 'x' }, /description/],
    [{ title: 'ok', scope: 'other', content: 'x' }, /scope/],
    [{ title: 'ok', enabled: 'yes', content: 'x' }, /enabled/],
    [{ title: 'ok', order: -1, content: 'x' }, /order/],
    [{ title: 'ok', order: 10001, content: 'x' }, /order/],
    [{ title: 'ok', order: 1.5, content: 'x' }, /order/],
    [{ title: 'ok', content: '' }, /content/],
    [{ title: 'ok', content: 'x'.repeat(MAX_CONTENT_CHARS + 1) }, /content/],
    [{ title: 'ok', content: 'x', references: 'nope' }, /references/],
    [{ title: 'ok', content: 'x', references: [{}] }, /references/],
    [{ title: 'ok', content: 'x', references: [{ name: '', content: 'x' }] }, /references/],
    [{ title: 'ok', content: 'x', references: [{ name: 'n', content: 'x'.repeat(MAX_REFERENCE_CONTENT_CHARS + 1) }] }, /references/],
    [{ title: 'ok', content: 'x', references: Array.from({ length: MAX_REFERENCES + 1 }, (_v, i) => ({ name: `r${i}`, content: 'x' })) }, /references/],
  ];
  for (const [payload, pattern] of bad) {
    await assert.rejects(() => store.create(payload), (error) => {
      assert.equal(error.status, 400, `expected 400 for ${JSON.stringify(payload).slice(0, 80)}: ${error.message}`);
      assert.match(error.message, pattern);
      return true;
    });
  }
  assert.equal((await store.summary()).count, 6, 'rejected creates must not change the store');
  // A max-size content and a max reference set are accepted (PT-07 new caps).
  const maxed = await store.create({
    title: 'Maxed',
    content: 'x'.repeat(MAX_CONTENT_CHARS),
    references: Array.from({ length: MAX_REFERENCES }, (_v, i) => ({ name: `r${i}`, content: 'y'.repeat(MAX_REFERENCE_CONTENT_CHARS) })),
  });
  assert.equal(maxed.content.length, MAX_CONTENT_CHARS);
  assert.equal(maxed.references.length, MAX_REFERENCES);
  await store.remove(maxed.id);
}

/* ------------------------------------------------------------- skill limit */
section(`skill count limit (${MAX_SKILLS})`);
{
  const limit = freshStore('limit', { withSeeds: false });
  await limit.store.initialize();
  assert.equal((await limit.store.summary()).count, 0);
  for (let index = 0; index < MAX_SKILLS; index += 1) {
    await limit.store.create({ title: `skill ${index}`, content: `content-${index}` });
  }
  assert.equal((await limit.store.summary()).count, MAX_SKILLS);
  await assert.rejects(() => limit.store.create({ title: 'overflow', content: 'x' }), (error) => error.status === 400);
  await limit.store.remove('skill-0');
  const replacement = await limit.store.create({ title: 'replacement', content: 'x' });
  assert.equal((await limit.store.summary()).count, MAX_SKILLS);
  assert.ok(replacement.id);
}

/* -------------------------------------------------------------- store size */
section(`serialized store size cap (${Math.round(MAX_STORE_BYTES / (1024 * 1024))} MiB)`);
{
  const sizeDir = path.join(root, 'size-store');
  await fsp.mkdir(sizeDir, { recursive: true });
  const bigSkills = Array.from({ length: 45 }, (_v, index) => ({
    id: `big-${index}`,
    title: `Big ${index}`,
    description: '',
    scope: 'workflow',
    enabled: true,
    order: index,
    content: 'x'.repeat(MAX_CONTENT_CHARS),
    references: [],
    builtin: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  }));
  const raw = `${JSON.stringify({ version: 1, updatedAt: '2026-01-01T00:00:00.000Z', skills: bigSkills })}\n`;
  assert.ok(Buffer.byteLength(raw) > MAX_STORE_BYTES, 'fixture must exceed the cap');
  await fsp.writeFile(path.join(sizeDir, 'skills.json'), raw, 'utf8');
  const sizeStore = createSkillStore({ dir: sizeDir, seedDir: emptySeed, log: () => {} });
  assert.equal((await sizeStore.summary()).count, 45);
  await assert.rejects(() => sizeStore.create({ title: 'one more', content: 'x' }), (error) => error.status === 400);
  assert.equal((await sizeStore.summary()).count, 45, 'rejected write must not mutate in-memory state');
}

/* ---------------------------------------------------------------- restore */
section('built-in restore (never overwrite edits)');
{
  const store = main.store;
  await store.remove('delivery-build');
  assert.equal(await store.get('delivery-build'), null);
  let restored = await store.restore({ id: 'delivery-build' });
  assert.deepEqual(restored.restored, ['delivery-build']);
  assert.equal((await store.get('delivery-build')).builtin, true);
  restored = await store.restore({ id: 'delivery-build' });
  assert.deepEqual(restored.restored, [], 'existing skill must not be overwritten');
  await assert.rejects(() => store.restore({ id: 'not-a-builtin' }), (error) => error.status === 404);

  const edited = await store.update('docs-owner', { title: 'Docs owner (edited)' });
  assert.equal(edited.title, 'Docs owner (edited)');
  await store.remove('delivery-verify');
  restored = await store.restore();
  assert.deepEqual(restored.restored, ['delivery-verify']);
  assert.equal((await store.get('docs-owner')).title, 'Docs owner (edited)', 'restore must not overwrite edited skills');
  assert.deepEqual(await store.restore(), { restored: [] });
  assert.equal((await store.summary()).count, 6);
}

/* ------------------------------------------------------- corrupt recovery */
section('corrupt store -> .bak recovery -> quarantine + reseed');
{
  const corrupt = freshStore('corrupt');
  await corrupt.store.initialize();
  await corrupt.store.update('delivery-base', { title: 'Delivery Base (runtime edit)' });
  await fsp.writeFile(corrupt.store.file, '{ this is not json', 'utf8');
  const recoverLogs = [];
  const recovered = createSkillStore({ dir: corrupt.dir, seedDir, log: (line) => recoverLogs.push(line) });
  assert.equal((await recovered.summary()).count, 5);
  // .bak is the checkpoint before the last write, so recovery restores that state.
  assert.equal((await recovered.get('delivery-base')).title, 'delivery-base');
  assert.ok(recoverLogs.some((line) => line.includes('recovered')), recoverLogs.join('\n'));
  assert.equal(JSON.parse(await fsp.readFile(corrupt.store.file, 'utf8')).version, 1);

  // Both files unusable: quarantine the corrupt file and rebuild from seeds.
  await fsp.writeFile(corrupt.store.file, '{"version":1,"skills":[]', 'utf8');
  await fsp.writeFile(`${corrupt.store.file}.bak`, 'not json either', 'utf8');
  const rebuildLogs = [];
  const rebuilt = createSkillStore({ dir: corrupt.dir, seedDir, log: (line) => rebuildLogs.push(line) });
  assert.equal((await rebuilt.summary()).count, 5);
  assert.equal((await rebuilt.get('delivery-base')).title, 'delivery-base');
  const quarantined = (await fsp.readdir(corrupt.dir)).filter((entry) => /^skills\.corrupt-\d+\.json$/.test(entry));
  assert.equal(quarantined.length, 1, `expected one quarantined file, got ${quarantined.join(',')}`);
  assert.ok(rebuildLogs.some((line) => line.includes('quarantined')), rebuildLogs.join('\n'));

  // Version mismatch is treated as corruption too (bak has the good state).
  const versioned = freshStore('versioned');
  await versioned.store.initialize();
  await versioned.store.update('delivery-revise', { title: 'Revise (edited)' });
  await fsp.writeFile(versioned.store.file, JSON.stringify({ version: 2, skills: [] }), 'utf8');
  const versionRecovered = createSkillStore({ dir: versioned.dir, seedDir, log: () => {} });
  assert.equal((await versionRecovered.summary()).count, 5);
  assert.equal((await versionRecovered.get('delivery-revise')).title, 'delivery-revise');
}

/* --------------------------------------------------------- write serialization */
section('serialized concurrent writes');
{
  const concurrent = freshStore('concurrent', { withSeeds: false });
  await concurrent.store.initialize();
  const created = await Promise.all(
    Array.from({ length: 10 }, (_v, index) => concurrent.store.create({ id: `c-${index}`, title: `C ${index}`, content: `c${index}` })),
  );
  assert.equal(created.length, 10);
  assert.equal((await concurrent.store.summary()).count, 10);
  const reloaded = createSkillStore({ dir: concurrent.dir, seedDir: emptySeed, log: () => {} });
  assert.equal((await reloaded.summary()).count, 10);
  assert.ok(JSON.parse(await fsp.readFile(concurrent.store.file, 'utf8')).skills.length === 10);

  const titles = ['one', 'two', 'three', 'four', 'five'];
  await Promise.all(titles.map((title) => concurrent.store.update('c-0', { title })));
  const final = await concurrent.store.get('c-0');
  assert.ok(titles.includes(final.title), `unexpected title ${final.title}`);
  const reloadedAgain = createSkillStore({ dir: concurrent.dir, seedDir: emptySeed, log: () => {} });
  assert.ok(titles.includes((await reloadedAgain.get('c-0')).title));
  assert.deepEqual((await concurrent.store.summary()).count, 10);
}

/* -------------------------------------------------------------- injection */
section('injection: base vs workflow, explicit skill, ordering');
const inject = freshStore('inject', { withSeeds: false });
{
  const store = inject.store;
  await store.initialize();
  const alpha = await store.create({ id: 'alpha', title: 'Alpha', scope: 'workflow', order: 5, content: 'ALPHA-CONTENT' });
  const zeta = await store.create({ id: 'zeta', title: 'Zeta', scope: 'workflow', order: 5, content: 'ZETA-CONTENT' });
  const beta = await store.create({ id: 'beta', title: 'Beta', scope: 'workflow', order: 1, content: 'BETA-CONTENT' });
  const b1 = await store.create({ id: 'b-one', title: 'Base one', scope: 'base', order: 2, content: 'BASE-ONE-CONTENT' });
  const b2 = await store.create({ id: 'b-two', title: 'Base two', scope: 'base', order: 2, content: 'BASE-TWO-CONTENT' });
  const disabled = await store.create({ id: 'gamma', title: 'Gamma', scope: 'workflow', order: 0, content: 'GAMMA-CONTENT', enabled: false });
  assert.ok(alpha && zeta && beta && b1 && b2 && disabled);

  // chat mode: base only, sorted order then id, workflow tier reported as none.
  const chat = await buildSkillContext(store, { mode: 'chat' });
  assert.ok(chat.text.startsWith('[skill-context]'));
  assert.equal(chat.mode, 'chat');
  assert.equal(chat.text.split('\n')[1], 'mode: chat');
  assert.equal(chat.text.split('\n')[2], 'base: b-one,b-two');
  assert.equal(chat.text.split('\n')[3], 'workflow: none');
  assert.ok(chat.text.includes('## Skill: b-one (base)'));
  assert.ok(chat.text.includes('BASE-ONE-CONTENT'));
  assert.ok(chat.text.includes('## Skill: b-two (base)'));
  assert.ok(!chat.text.includes('ALPHA-CONTENT'));
  assert.deepEqual(chat.skills.map((entry) => entry.id), ['b-one', 'b-two']);
  assert.equal(chat.bytes, Buffer.byteLength(chat.text, 'utf8'));
  // PT-07 §B1: no character budget — maxChars 0 = unlimited, never clipped.
  assert.equal(chat.budget.maxChars, 0);
  assert.equal(chat.budget.usedChars, chat.text.length);
  assert.equal(chat.budget.clipped, false);
  assert.equal(chat.budget.unlimited, true);

  // code mode: base + every enabled workflow (gamma disabled is excluded),
  // ordered by order then id.
  const code = await buildSkillContext(store, { mode: 'code' });
  assert.equal(code.text.split('\n')[3], 'workflow: beta,alpha,zeta');
  assert.ok(code.text.includes('## Skill: beta (workflow)'));
  assert.ok(code.text.includes('## Skill: alpha (workflow)'));
  assert.ok(code.text.includes('## Skill: zeta (workflow)'));
  assert.ok(!code.text.includes('GAMMA-CONTENT'));
  assert.deepEqual(code.skills.map((entry) => entry.id), ['b-one', 'b-two', 'beta', 'alpha', 'zeta']);

  // explicit skill: only that enabled workflow skill is injected (base stays).
  const explicit = await buildSkillContext(store, { mode: 'code', skill: 'zeta' });
  assert.equal(explicit.text.split('\n')[3], 'workflow: zeta');
  assert.ok(explicit.text.includes('ZETA-CONTENT'));
  assert.ok(!explicit.text.includes('ALPHA-CONTENT'));
  assert.ok(explicit.text.includes('BASE-ONE-CONTENT'));

  // validation: invalid mode, unknown/disabled/base explicit skill.
  await assert.rejects(() => assertSkillSelection(store, { mode: 'reading' }), (error) => error.status === 400);
  await assert.rejects(() => assertSkillSelection(store, { mode: 'code', skill: 'nope' }), (error) => error.status === 400);
  await assert.rejects(() => assertSkillSelection(store, { mode: 'code', skill: 'gamma' }), (error) => error.status === 400);
  await assert.rejects(() => assertSkillSelection(store, { mode: 'code', skill: 'b-one' }), (error) => error.status === 400);
  await assert.rejects(() => buildSkillContext(store, { mode: 'code', skill: 'nope' }), (error) => error.status === 400);
  const defaults = await assertSkillSelection(store, {});
  assert.deepEqual(defaults, { mode: 'chat', skill: null });

  // references are appended as "### Reference: <name>".
  const withRef = await store.create({
    id: 'with-ref',
    title: 'With reference',
    scope: 'base',
    content: 'REF-BODY',
    references: [{ name: 'refs/guide.md', content: 'REFERENCE-CONTENT' }],
    order: 9,
  });
  const refContext = await buildSkillContext(store, { mode: 'chat' });
  assert.ok(refContext.text.includes('### Reference: refs/guide.md'));
  assert.ok(refContext.text.includes('REFERENCE-CONTENT'));
  assert.ok(refContext.skills.some((entry) => entry.id === withRef.id));
  await store.remove('with-ref');
}

/* --------------------------------- multi-select workflow injection (PT-08) */
section('multi-select: skills[] workflow selection (PT-08 §H1)');
{
  const store = inject.store;
  // code mode + explicit subset: base skills stay, only the selected workflow
  // skills are injected in store order (order then id), not request order.
  const subset = await buildSkillContext(store, { mode: 'code', skills: ['zeta', 'beta'] });
  assert.equal(subset.text.split('\n')[3], 'workflow: beta,zeta');
  assert.ok(subset.text.includes('BETA-CONTENT'));
  assert.ok(subset.text.includes('ZETA-CONTENT'));
  assert.ok(!subset.text.includes('ALPHA-CONTENT'));
  assert.ok(subset.text.includes('BASE-ONE-CONTENT'));
  assert.deepEqual(subset.skills.map((entry) => entry.id), ['b-one', 'b-two', 'beta', 'zeta']);

  // duplicates are deduplicated (first occurrence wins, dedupe precedes lookup).
  const deduped = await buildSkillContext(store, { mode: 'code', skills: ['alpha', 'alpha', 'zeta', 'alpha'] });
  assert.equal(deduped.text.split('\n')[3], 'workflow: alpha,zeta');
  assert.deepEqual(deduped.skills.filter((entry) => entry.scope === 'workflow').map((entry) => entry.id), ['alpha', 'zeta']);
  const repeated = Array.from({ length: MAX_SELECTED_SKILLS + 5 }, () => 'alpha');
  assert.deepEqual((await assertSkillSelection(store, { mode: 'code', skills: repeated })).skills, ['alpha']);

  // [] => no workflow skill at all; base skills are still injected.
  const empty = await buildSkillContext(store, { mode: 'code', skills: [] });
  assert.equal(empty.text.split('\n')[3], 'workflow: none');
  assert.deepEqual(empty.skills.map((entry) => entry.id), ['b-one', 'b-two']);
  assert.ok(!empty.text.includes('## Skill: alpha (workflow)'));

  // chat mode validates the same selection but never injects workflow skills.
  const chatSelected = await buildSkillContext(store, { mode: 'chat', skills: ['alpha', 'beta'] });
  assert.equal(chatSelected.mode, 'chat');
  assert.equal(chatSelected.text.split('\n')[3], 'workflow: none');
  assert.deepEqual(chatSelected.skills.map((entry) => entry.id), ['b-one', 'b-two']);
  assert.ok(!chatSelected.text.includes('ALPHA-CONTENT'));

  // `skill` (legacy single) still narrows exactly like before.
  const legacySingle = await buildSkillContext(store, { mode: 'code', skill: 'alpha' });
  assert.equal(legacySingle.text.split('\n')[3], 'workflow: alpha');
  // a one-element `skills` array is the same single selection in the new shape.
  const oneElement = await buildSkillContext(store, { mode: 'code', skills: ['zeta'] });
  assert.equal(oneElement.text.split('\n')[3], 'workflow: zeta');
  assert.deepEqual(oneElement.skills.filter((entry) => entry.scope === 'workflow').map((entry) => entry.id), ['zeta']);

  // Selection shape: the legacy call keeps the old shape, `skills` calls expose
  // the normalized set ([] is meaningful, so it must not be dropped).
  assert.deepEqual(await assertSkillSelection(store, {}), { mode: 'chat', skill: null });
  assert.deepEqual(await assertSkillSelection(store, { mode: 'code', skills: ['alpha'] }), { mode: 'code', skill: null, skills: ['alpha'] });
  assert.deepEqual(await assertSkillSelection(store, { mode: 'code', skills: [] }), { mode: 'code', skill: null, skills: [] });

  // preview and the real injection run the same builder: same state => equal result.
  assert.deepEqual(await buildSkillContext(store, { mode: 'code', skills: ['zeta', 'beta'] }), subset);

  // negatives: bad shape, unknown/disabled/base ids, conflicting fields, limit.
  await assert.rejects(
    () => buildSkillContext(store, { mode: 'code', skills: 'alpha' }),
    (error) => error.status === 400 && /skills must be an array of workflow skill ids/.test(error.message),
  );
  await assert.rejects(
    () => buildSkillContext(store, { mode: 'code', skills: ['alpha', 42] }),
    (error) => error.status === 400 && /skills must be an array of workflow skill ids/.test(error.message),
  );
  await assert.rejects(
    () => buildSkillContext(store, { mode: 'code', skills: ['alpha', '  '] }),
    (error) => error.status === 400 && /skills must be an array of workflow skill ids/.test(error.message),
  );
  await assert.rejects(
    () => buildSkillContext(store, { mode: 'code', skills: ['nope'] }),
    (error) => error.status === 400 && /unknown or disabled skill: nope/.test(error.message),
  );
  await assert.rejects(
    () => buildSkillContext(store, { mode: 'code', skills: ['gamma'] }),
    (error) => error.status === 400 && /unknown or disabled skill: gamma/.test(error.message),
  );
  await assert.rejects(
    () => buildSkillContext(store, { mode: 'code', skills: ['b-one'] }),
    (error) => error.status === 400 && /skill "b-one" is not a workflow skill/.test(error.message),
  );
  // skill + skills are mutually exclusive, even with an empty skills array.
  await assert.rejects(
    () => buildSkillContext(store, { mode: 'code', skill: 'alpha', skills: [] }),
    (error) => error.status === 400 && /provide either skill or skills, not both/.test(error.message),
  );
  await assert.rejects(
    () => assertSkillSelection(store, { mode: 'code', skill: 'alpha', skills: ['zeta'] }),
    (error) => error.status === 400 && /provide either skill or skills, not both/.test(error.message),
  );
  // > MAX_SELECTED_SKILLS distinct ids is rejected (before any per-id lookup).
  const tooMany = Array.from({ length: MAX_SELECTED_SKILLS + 1 }, (_v, index) => `wf-${index}`);
  await assert.rejects(
    () => buildSkillContext(store, { mode: 'code', skills: tooMany }),
    (error) => error.status === 400 && /at most 20 workflow skills may be selected/.test(error.message),
  );
  await assert.rejects(
    () => buildSkillContext(store, { mode: 'code', skills: ['no-such-skill', 'also-missing'] }),
    (error) => error.status === 400,
  );
  // chat mode performs the same legality checks even though it injects nothing.
  await assert.rejects(
    () => buildSkillContext(store, { mode: 'chat', skills: ['nope'] }),
    (error) => error.status === 400 && /unknown or disabled skill: nope/.test(error.message),
  );
  await assert.rejects(
    () => buildSkillContext(store, { mode: 'chat', skills: ['b-one'] }),
    (error) => error.status === 400 && /is not a workflow skill/.test(error.message),
  );
}

/* ------------------------------------- unlimited injection (no budget at all) */
section('full-text injection: no character budget, no truncation');
const unlimited = freshStore('unlimited', { withSeeds: false });
{
  const store = unlimited.store;
  await store.initialize();

  // Two skills whose injected blocks together exceed the old 12000-char total
  // budget: both are injected in full (base + workflow, code mode).
  const largeBase = await store.create({
    id: 'large-base',
    title: 'Large base',
    scope: 'base',
    order: 0,
    content: `BASE-START\n${'B'.repeat(9000)}\nBASE-END`,
  });
  const largeWorkflow = await store.create({
    id: 'large-workflow',
    title: 'Large workflow',
    scope: 'workflow',
    order: 1,
    content: `WF-START\n${'W'.repeat(9000)}\nWF-END`,
  });
  assert.ok(largeBase && largeWorkflow);
  const code = await buildSkillContext(store, { mode: 'code' });
  assert.ok(code.text.length > 12000, `two large skills must exceed the old 12000-char cap (got ${code.text.length})`);
  assert.ok(code.text.includes('BASE-START') && code.text.includes('BASE-END'), 'the base skill must be injected in full');
  assert.ok(code.text.includes('WF-START'), 'the workflow skill must be injected in full');
  assert.ok(code.text.endsWith('WF-END'), 'the last workflow skill must not be truncated');
  assert.equal(code.budget.clipped, false);
  assert.equal(code.budget.maxChars, 0);
  assert.equal(code.budget.unlimited, true);
  assert.equal(code.budget.usedChars, code.text.length);
  assert.equal(code.bytes, Buffer.byteLength(code.text, 'utf8'));
  assert.deepEqual(code.skills.map((entry) => entry.id), ['large-base', 'large-workflow']);
  assert.deepEqual(code.skills.map((entry) => entry.scope), ['base', 'workflow']);
  for (const entry of code.skills) assert.ok(entry.chars > 9000, `skill ${entry.id} chars ${entry.chars}`);

  // Chat mode keeps only base skills, but still injects them in full.
  const chat = await buildSkillContext(store, { mode: 'chat' });
  assert.deepEqual(chat.skills.map((entry) => entry.id), ['large-base']);
  assert.ok(chat.text.includes('BASE-END'));
  assert.equal(chat.budget.maxChars, 0);
  assert.equal(chat.budget.clipped, false);

  // A single skill larger than the old 24000-char content cap can be created and
  // is injected verbatim (the tail after 30000 chars is present).
  const hugeTail = 'HUGE-TAIL';
  const huge = await store.create({
    id: 'huge-skill',
    title: 'Huge skill',
    scope: 'base',
    order: 2,
    content: `${'H'.repeat(30000)}${hugeTail}`,
  });
  assert.equal(huge.content.length, 30000 + hugeTail.length);
  const withHuge = await buildSkillContext(store, { mode: 'code' });
  assert.ok(withHuge.text.includes(hugeTail), 'a >24000-char skill must be injected in full');
  assert.ok(withHuge.text.length > 24000);
  assert.equal(withHuge.budget.maxChars, 0);
  assert.equal(withHuge.budget.clipped, false);
  const hugeEntry = withHuge.skills.find((entry) => entry.id === 'huge-skill');
  assert.ok(hugeEntry && hugeEntry.chars > 30000, `unexpected chars ${hugeEntry?.chars}`);

  // Explicit skill still narrows the workflow tier to that one (injected in full).
  const explicit = await buildSkillContext(store, { mode: 'code', skill: 'large-workflow' });
  assert.equal(explicit.text.split('\n')[3], 'workflow: large-workflow');
  assert.ok(explicit.text.endsWith('WF-END'));
  assert.deepEqual(explicit.skills.filter((entry) => entry.scope === 'workflow').map((entry) => entry.id), ['large-workflow']);

  // An empty selection still reports the unlimited budget shape.
  const noneStore = freshStore('no-skills', { withSeeds: false });
  await noneStore.store.initialize();
  assert.deepEqual(await buildSkillContext(noneStore.store, { mode: 'code' }), {
    mode: 'code',
    skills: [],
    text: '',
    bytes: 0,
    budget: { maxChars: 0, usedChars: 0, clipped: false, unlimited: true },
  });

  // Preview-style repeat calls are deterministic (text/bytes/skills/budget
  // equal) even with a huge block: preview and the real per-turn injection call
  // this exact builder, so identical state => byte-identical result.
  assert.deepEqual(await buildSkillContext(store, { mode: 'code' }), withHuge);
  const preview = await buildSkillContext(store, { mode: 'code' });
  assert.equal(preview.bytes, withHuge.bytes);
  assert.equal(preview.text, withHuge.text);
  assert.deepEqual(preview.skills, withHuge.skills);
  assert.deepEqual(preview.budget, withHuge.budget);
}

/* ------------------------------------------------------------- legacy API */
section('legacy reader.html code-mode API reads the runtime store');
{
  const legacy = freshStore('legacy');
  await legacy.store.initialize();
  const catalog = await loadSkillCatalog({ store: legacy.store });
  assert.equal(catalog.length, 5);
  assert.deepEqual(catalog.map((skill) => skill.name), SEED_SKILLS.map((skill) => skill.id));
  await legacy.store.update('docs-owner', { enabled: false });
  const enabledCatalog = await loadSkillCatalog({ store: legacy.store });
  assert.equal(enabledCatalog.length, 4);
  assert.ok(!enabledCatalog.some((skill) => skill.name === 'docs-owner'));

  const explicit = await loadSkillContext('delivery-build', 'whatever', { store: legacy.store });
  assert.equal(explicit.skill, 'delivery-build');
  assert.ok(explicit.content.includes('# Skill: delivery-build'));
  assert.ok(explicit.content.includes('delivery-build'));
  assert.equal(explicit.auto, false);
  const auto = await loadSkillContext('auto', '请帮我修复这个 bug', { store: legacy.store });
  assert.equal(auto.skill, 'delivery-revise');
  assert.equal(auto.auto, true);
  const autoEnglish = await loadSkillContext('auto', 'please implement the feature', { store: legacy.store });
  assert.equal(autoEnglish.skill, 'delivery-build');
  const none = await loadSkillContext('auto', '今天天气不错', { store: legacy.store });
  assert.equal(none.skill, null);
  assert.equal(none.content, '');
  const unknown = await loadSkillContext('not-a-skill', 'hi', { store: legacy.store });
  assert.equal(unknown.skill, null);
  assert.equal(unknown.content, '');
  const prompt = buildCodeSystemPrompt(explicit);
  assert.ok(prompt.includes('Selected skill: delivery-build'));
  assert.ok(prompt.includes('delivery-build'));

  // Bundle fallback (no runtime store configured) still works read-only.
  const fallbackCatalog = await loadSkillCatalog();
  assert.equal(fallbackCatalog.length, 5);
  const fallbackContext = await loadSkillContext('delivery-verify', 'review please');
  assert.equal(fallbackContext.skill, 'delivery-verify');
  assert.ok(fallbackContext.content.length > 100);

  // PT-07 §B1: the legacy reader.html block is injected in full too — no 24000
  // char cap and no 4000-char reference slice, no truncation marker.
  const legacyTail = 'LEGACY-TAIL';
  const referenceTail = 'REFERENCE-TAIL';
  const bigLegacy = await legacy.store.create({
    id: 'big-legacy',
    title: 'Big legacy',
    scope: 'workflow',
    content: `${'Q'.repeat(30000)}${legacyTail}`,
    references: [{ name: 'refs/big.md', content: `${'R'.repeat(8000)}${referenceTail}` }],
  });
  assert.ok(bigLegacy);
  const legacyBig = await loadSkillContext('big-legacy', '', { store: legacy.store });
  assert.equal(legacyBig.skill, 'big-legacy');
  assert.ok(legacyBig.content.includes(legacyTail), 'legacy skill content must not be truncated');
  assert.ok(legacyBig.content.endsWith(referenceTail), 'legacy reference content must not be sliced');
  assert.ok(!/truncated for token budget/.test(legacyBig.content));
  assert.ok(legacyBig.content.length > 37000, `legacy content is ${legacyBig.content.length} chars`);
}

/* -------------------------------------------------- store size / integrity */
section('store integrity + bundle untouched');
{
  const raw = JSON.parse(await fsp.readFile(main.store.file, 'utf8'));
  assert.equal(raw.version, 1);
  assert.ok(Buffer.byteLength(JSON.stringify(raw)) < MAX_STORE_BYTES);
  for (const seed of SEED_SKILLS) {
    const after = sha256(await fsp.readFile(path.join(seedDir, seed.id, 'SKILL.md'), 'utf8'));
    assert.equal(after, bundleBefore.get(seed.id), `bundle seed ${seed.id} must never be written back`);
  }
  const seedEntries = await fsp.readdir(seedDir);
  assert.deepEqual(seedEntries.sort(), ['README.md', ...SEED_SKILLS.map((seed) => seed.id)].sort());
}

await fsp.rm(root, { recursive: true, force: true });
console.log('\ntest_skills: PASS (seed import, CRUD/validation, relaxed limits, restore, corruption recovery, serialized writes, injection tiers/full-text-unlimited, multi-select skills[]/dedupe/limit/conflict, legacy API, bundle read-only)');
process.exit(0);
