/**
 * Runtime store for the plugin-internal code-writing skills.
 *
 * The bundle ships five seed skills in `dsh-paper-translator-v8/skills/`, but at
 * runtime the editable source of truth is `<stateRoot>/skills/skills.json`
 * (`<stateRoot>` = `<workspace>/.dsh-paper-translator`). The bundle files are
 * read-only seeds: they are imported once when the runtime store does not exist
 * and are never written back. This module is deliberately independent of the
 * Host: it is pure Node fs + JSON, with atomic replacement and a serialized write
 * chain so two concurrent UI saves cannot lose an update.
 *
 * Store shape (version 1):
 *   { version: 1, updatedAt, skills: [Skill] }
 * Skill:
 *   { id, title, description, scope:'base'|'workflow', enabled, order,
 *     content, references:[{name, content}], builtin, createdAt, updatedAt }
 *
 * Corrupt recovery: a malformed `skills.json` is restored from `skills.json.bak`
 * (kept on every successful write); if the backup is unusable too, the corrupt
 * file is quarantined as `skills.corrupt-<ts>.json` and the store is rebuilt from
 * the bundle seeds. None of this ever touches the bundle itself.
 */
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { nowIso } from './util.js';

export const STORE_VERSION = 1;
export const SKILL_SCOPES = ['base', 'workflow'];
// PT-07 §B1: the runtime store imposes no practical skill/injection limit. The
// caps below are disk-safety guards only (an 8 MiB serialized store, a 200 000
// character skill body); the note assistant injects skills in full with no
// character budget.
export const MAX_SKILLS = 200;
export const MAX_STORE_BYTES = 8 * 1024 * 1024;
export const MAX_CONTENT_CHARS = 200000;
export const MAX_DESCRIPTION_CHARS = 1000;
export const MAX_TITLE_CHARS = 120;
export const MAX_REFERENCES = 32;
export const MAX_REFERENCE_NAME_CHARS = 120;
export const MAX_REFERENCE_CONTENT_CHARS = 40000;
export const SKILL_ID_PATTERN = /^[a-z0-9][a-z0-9-]{1,63}$/;

/** Seed import order and reference files, mirroring `skills/README.md`. */
export const SEED_SKILLS = [
  { id: 'delivery-base', references: ['references/task-card-template.md'] },
  { id: 'delivery-build', references: [] },
  { id: 'delivery-verify', references: ['references/test-policy.md'] },
  { id: 'delivery-revise', references: [] },
  { id: 'docs-owner', references: ['references/doc-rules.md'] },
];

const EDITABLE_FIELDS = ['title', 'description', 'scope', 'enabled', 'order', 'content', 'references'];

function storeError(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function cloneSkill(skill) {
  return {
    ...skill,
    references: Array.isArray(skill.references) ? skill.references.map((reference) => ({ ...reference })) : [],
  };
}

/** Parse YAML-ish front matter (`title`/`name`/`description` single-line keys). */
export function parseFrontMatter(text) {
  const raw = String(text ?? '');
  const match = raw.match(/^---\s*\r?\n([\s\S]*?)\r?\n---\s*(?:\r?\n|$)/);
  if (!match) return { meta: {}, body: raw };
  const meta = {};
  for (const line of match[1].split(/\r?\n/)) {
    const pair = line.match(/^([A-Za-z0-9_-]+):\s*(.+)$/);
    if (pair) meta[pair[1]] = pair[2].trim();
  }
  return { meta, body: raw.slice(match[0].length) };
}

/** Deterministic id from a display title, always matching SKILL_ID_PATTERN. */
export function slugifySkillId(title) {
  const slug = String(title ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 63);
  if (SKILL_ID_PATTERN.test(slug)) return slug;
  return `skill-${crypto.randomBytes(3).toString('hex')}`;
}

function boundedString(value, { field, min = 0, max, required = false }) {
  if (value === undefined || value === null) {
    if (required) throw storeError(400, `${field} is required`);
    return '';
  }
  if (typeof value !== 'string') throw storeError(400, `${field} must be a string`);
  const text = value.trim();
  if (required && text.length < Math.max(1, min)) throw storeError(400, `${field} must not be empty`);
  if (text.length < min) throw storeError(400, `${field} must be at least ${min} characters`);
  if (text.length > max) throw storeError(400, `${field} exceeds ${max} characters`);
  return text;
}

function normalizeReferences(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw storeError(400, 'references must be an array');
  if (value.length > MAX_REFERENCES) throw storeError(400, `references supports at most ${MAX_REFERENCES} entries`);
  return value.map((entry, index) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw storeError(400, `references[${index}] must be an object`);
    }
    return {
      name: boundedString(entry.name, { field: `references[${index}].name`, min: 1, max: MAX_REFERENCE_NAME_CHARS, required: true }),
      content: boundedString(entry.content, { field: `references[${index}].content`, max: MAX_REFERENCE_CONTENT_CHARS }),
    };
  });
}

function normalizeScope(value, fallback = 'workflow') {
  if (value === undefined || value === null) return fallback;
  const scope = String(value).trim();
  if (!SKILL_SCOPES.includes(scope)) throw storeError(400, `scope must be one of ${SKILL_SCOPES.join(', ')}`);
  return scope;
}

function normalizeEnabled(value, fallback = true) {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'boolean') throw storeError(400, 'enabled must be a boolean');
  return value;
}

function normalizeOrder(value, fallback) {
  if (value === undefined || value === null) return fallback;
  const order = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  if (!Number.isInteger(order) || order < 0 || order > 10000) {
    throw storeError(400, 'order must be an integer between 0 and 10000');
  }
  return order;
}

function normalizeId(value) {
  if (typeof value !== 'string') throw storeError(400, 'id must be a string');
  const id = value.trim();
  if (!SKILL_ID_PATTERN.test(id)) {
    throw storeError(400, 'id must match ^[a-z0-9][a-z0-9-]{1,63}$');
  }
  return id;
}

function validateTimestamps(entry, fallback) {
  const valid = (value) => typeof value === 'string' && value.trim() !== '';
  return {
    createdAt: valid(entry.createdAt) ? entry.createdAt : fallback,
    updatedAt: valid(entry.updatedAt) ? entry.updatedAt : fallback,
  };
}

/** Strict validation for one persisted/created skill object. Returns a clone. */
function validateSkill(entry, { nextOrder = 0, fallbackTime = nowIso() } = {}) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw storeError(400, 'skill must be an object');
  }
  const timestamps = validateTimestamps(entry, fallbackTime);
  return {
    id: normalizeId(entry.id),
    title: boundedString(entry.title, { field: 'title', min: 1, max: MAX_TITLE_CHARS, required: true }),
    description: boundedString(entry.description, { field: 'description', max: MAX_DESCRIPTION_CHARS }),
    scope: normalizeScope(entry.scope),
    enabled: normalizeEnabled(entry.enabled),
    order: normalizeOrder(entry.order, nextOrder),
    content: boundedString(entry.content, { field: 'content', min: 1, max: MAX_CONTENT_CHARS, required: true }),
    references: normalizeReferences(entry.references),
    builtin: entry.builtin === true,
    createdAt: timestamps.createdAt,
    updatedAt: timestamps.updatedAt,
  };
}

function serialize(skills) {
  return `${JSON.stringify({ version: STORE_VERSION, updatedAt: nowIso(), skills }, null, 2)}\n`;
}

/**
 * Read the bundle seed skills (read-only). Missing files are skipped so a
 * partial bundle never prevents the plugin from starting.
 * @param {string} seedDir absolute path of `<plugin>/skills`
 */
export async function readSeedSkills(seedDir, { log } = {}) {
  const logLine = typeof log === 'function' ? log : () => {};
  if (!seedDir) return [];
  const out = [];
  const seen = new Set();
  const stamp = nowIso();
  for (const [index, seed] of SEED_SKILLS.entries()) {
    if (seen.has(seed.id)) continue;
    let raw;
    try {
      raw = await fsp.readFile(path.join(seedDir, seed.id, 'SKILL.md'), 'utf8');
    } catch {
      continue; // a missing seed must not break the store
    }
    const { meta, body } = parseFrontMatter(raw);
    const references = [];
    for (const relative of seed.references ?? []) {
      try {
        const content = await fsp.readFile(path.join(seedDir, seed.id, relative), 'utf8');
        // PT-07 §B1: seeds are imported verbatim (no content/reference truncation).
        references.push({ name: relative, content: content.trim() });
      } catch {
        /* keep the course text only */
      }
    }
    const content = body.trim();
    if (!content) {
      logLine(`skills: seed ${seed.id} has an empty body; skipped`);
      continue;
    }
    const title = (meta.title || meta.name || seed.id).trim().slice(0, MAX_TITLE_CHARS) || seed.id;
    seen.add(seed.id);
    out.push({
      id: seed.id,
      title,
      description: String(meta.description ?? '').trim().slice(0, MAX_DESCRIPTION_CHARS),
      scope: 'workflow',
      enabled: true,
      order: index,
      content,
      references,
      builtin: true,
      createdAt: stamp,
      updatedAt: stamp,
    });
  }
  return out;
}

function parseStore(raw) {
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  if (data.version !== STORE_VERSION || !Array.isArray(data.skills)) return null;
  if (data.skills.length > MAX_SKILLS) return null;
  const skills = [];
  const seen = new Set();
  for (const entry of data.skills) {
    let skill;
    try {
      skill = validateSkill(entry);
    } catch {
      return null;
    }
    if (seen.has(skill.id)) return null;
    seen.add(skill.id);
    skills.push(skill);
  }
  return { skills };
}

/**
 * Create the runtime skill store.
 * All mutating methods are serialized through one promise chain and every write
 * is atomic (tmp + rename) with the previous file kept as `.bak`.
 *
 * @param {{dir: string, seedDir: string, log?: (line: string) => void}} options
 */
export function createSkillStore({ dir, seedDir, log } = {}) {
  if (!dir || typeof dir !== 'string') throw new Error('createSkillStore: dir is required');
  const logLine = typeof log === 'function' ? log : () => {};
  const rootDir = path.resolve(dir);
  const file = path.join(rootDir, 'skills.json');
  const bakFile = `${file}.bak`;
  const state = { loaded: false, exists: false, skills: [] };
  let loadPromise = null;
  let writeChain = Promise.resolve();

  async function renameWithRetry(from, to) {
    let lastError = null;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        await fsp.rename(from, to);
        return;
      } catch (error) {
        lastError = error;
        if (!['EPERM', 'EBUSY', 'EACCES'].includes(error?.code)) throw error;
        await new Promise((resolve) => setTimeout(resolve, 15 * (attempt + 1)));
      }
    }
    throw lastError;
  }

  async function atomicWrite(text) {
    if (Buffer.byteLength(text, 'utf8') > MAX_STORE_BYTES) {
      throw storeError(400, `skills store exceeds ${MAX_STORE_BYTES} bytes`);
    }
    await fsp.mkdir(rootDir, { recursive: true });
    const tmp = path.join(rootDir, `.skills-${process.pid}-${crypto.randomBytes(4).toString('hex')}.tmp`);
    await fsp.writeFile(tmp, text, 'utf8');
    try {
      try {
        await fsp.copyFile(file, bakFile);
      } catch (error) {
        if (error?.code !== 'ENOENT') logLine(`skills: could not refresh skills.json.bak: ${error?.message ?? error}`);
      }
      await renameWithRetry(tmp, file);
    } catch (error) {
      await fsp.rm(tmp, { force: true }).catch(() => {});
      throw error;
    }
    state.exists = true;
  }

  function persist() {
    const snapshot = serialize(state.skills);
    const next = writeChain
      .catch(() => {})
      .then(() => atomicWrite(snapshot));
    writeChain = next.catch(() => {});
    return next;
  }

  /** Reject a mutation whose serialized result would exceed the size cap. */
  function assertStoreSize(skills) {
    const text = serialize(skills);
    if (Buffer.byteLength(text, 'utf8') > MAX_STORE_BYTES) {
      throw storeError(400, `skills store exceeds ${MAX_STORE_BYTES} bytes`);
    }
  }

  async function load() {
    await fsp.mkdir(rootDir, { recursive: true });
    let raw = null;
    try {
      raw = await fsp.readFile(file, 'utf8');
    } catch (error) {
      if (error?.code !== 'ENOENT') logLine(`skills: could not read ${file}: ${error?.message ?? error}`);
    }
    if (raw === null) {
      const seeded = await readSeedSkills(seedDir, { log: logLine });
      state.skills = seeded;
      state.loaded = true;
      state.exists = false;
      try {
        await atomicWrite(serialize(seeded));
      } catch (error) {
        logLine(`skills: could not initialize ${file}: ${error?.message ?? error}`);
      }
      if (seeded.length) logLine(`skills: seeded ${seeded.length} built-in skill(s) into the runtime store`);
      return state;
    }
    const parsed = parseStore(raw);
    if (parsed) {
      state.skills = parsed.skills;
      state.exists = true;
      state.loaded = true;
      return state;
    }
    const bakRaw = await fsp.readFile(bakFile, 'utf8').catch(() => null);
    const bakParsed = bakRaw === null ? null : parseStore(bakRaw);
    if (bakParsed) {
      logLine('skills: skills.json is corrupt; recovered the previous store from skills.json.bak');
      state.skills = bakParsed.skills;
      state.loaded = true;
      try {
        await atomicWrite(serialize(state.skills));
      } catch (error) {
        logLine(`skills: could not rewrite recovered store: ${error?.message ?? error}`);
      }
      return state;
    }
    const quarantine = path.join(rootDir, `skills.corrupt-${Date.now()}.json`);
    try {
      await fsp.rename(file, quarantine);
      logLine(`skills: unusable skills.json quarantined as ${path.basename(quarantine)}; rebuilding from bundle seeds`);
    } catch (error) {
      logLine(`skills: could not quarantine the corrupt store: ${error?.message ?? error}`);
    }
    const seeded = await readSeedSkills(seedDir, { log: logLine });
    state.skills = seeded;
    state.loaded = true;
    await atomicWrite(serialize(seeded)).catch((error) => {
      logLine(`skills: could not rebuild the runtime store: ${error?.message ?? error}`);
    });
    return state;
  }

  async function ensureLoaded() {
    if (state.loaded) return state;
    if (!loadPromise) {
      loadPromise = load().finally(() => {
        loadPromise = null;
      });
    }
    return loadPromise;
  }

  function nextOrder() {
    let max = -1;
    for (const skill of state.skills) max = Math.max(max, Number(skill.order) || 0);
    return Math.min(10000, max + 1);
  }

  function uniqueId(base) {
    let candidate = base;
    let suffix = 1;
    const taken = new Set(state.skills.map((skill) => skill.id));
    while (taken.has(candidate)) {
      suffix += 1;
      const tail = `-${suffix}`;
      candidate = `${base.slice(0, 63 - tail.length)}${tail}`;
    }
    return candidate;
  }

  function toSummary(skill) {
    return {
      name: skill.id,
      id: skill.id,
      title: skill.title,
      description: skill.description,
      scope: skill.scope,
      enabled: skill.enabled,
      order: skill.order,
      builtin: skill.builtin,
      bytes: Buffer.byteLength(skill.content, 'utf8'),
      updatedAt: skill.updatedAt,
    };
  }

  /** Public metadata list (no content), sorted by order then id. */
  async function list() {
    await ensureLoaded();
    return state.skills.map(cloneSkill);
  }

  async function get(id) {
    await ensureLoaded();
    const skill = state.skills.find((item) => item.id === id);
    return skill ? cloneSkill(skill) : null;
  }

  async function summary() {
    await ensureLoaded();
    const counts = { count: state.skills.length, base: 0, workflow: 0, enabled: 0, builtin: 0 };
    for (const skill of state.skills) {
      if (skill.scope === 'base') counts.base += 1;
      else counts.workflow += 1;
      if (skill.enabled) counts.enabled += 1;
      if (skill.builtin) counts.builtin += 1;
    }
    return counts;
  }

  async function status() {
    await ensureLoaded();
    let exists = state.exists;
    try {
      await fsp.access(file);
      exists = true;
    } catch {
      exists = false;
    }
    return { directory: rootDir, file, exists };
  }

  async function create(input = {}) {
    await ensureLoaded();
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw storeError(400, 'skill payload must be an object');
    }
    const title = boundedString(input.title, { field: 'title', min: 1, max: MAX_TITLE_CHARS, required: true });
    let id;
    if (input.id === undefined || input.id === null || String(input.id).trim() === '') {
      id = uniqueId(slugifySkillId(title));
    } else {
      id = normalizeId(input.id);
      if (state.skills.some((skill) => skill.id === id)) throw storeError(409, `skill "${id}" already exists`);
    }
    if (state.skills.length >= MAX_SKILLS) throw storeError(400, `the store supports at most ${MAX_SKILLS} skills`);
    const stamp = nowIso();
    const skill = validateSkill({
      id,
      title,
      description: input.description,
      scope: input.scope,
      enabled: input.enabled,
      order: input.order,
      content: input.content,
      references: input.references,
      builtin: false,
      createdAt: stamp,
      updatedAt: stamp,
    }, { nextOrder: nextOrder(), fallbackTime: stamp });
    const next = [...state.skills, skill];
    assertStoreSize(next);
    state.skills = next;
    await persist();
    return cloneSkill(skill);
  }

  async function update(id, patch = {}) {
    await ensureLoaded();
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw storeError(400, 'skill patch must be an object');
    }
    const index = state.skills.findIndex((skill) => skill.id === id);
    if (index === -1) throw storeError(404, `unknown skill: ${id}`);
    if (Object.hasOwn(patch, 'id') && String(patch.id) !== id) {
      throw storeError(400, 'id cannot be changed; create a new skill instead');
    }
    const present = EDITABLE_FIELDS.filter((field) => Object.hasOwn(patch, field));
    if (!present.length) throw storeError(400, 'no editable field was provided');
    const current = state.skills[index];
    const stamp = nowIso();
    const merged = validateSkill({
      ...current,
      ...Object.fromEntries(present.map((field) => [field, patch[field]])),
      id: current.id,
      builtin: current.builtin,
      createdAt: current.createdAt,
      updatedAt: stamp,
    }, { nextOrder: current.order, fallbackTime: stamp });
    const next = [...state.skills];
    next[index] = merged;
    assertStoreSize(next);
    state.skills = next;
    await persist();
    return cloneSkill(merged);
  }

  async function remove(id) {
    await ensureLoaded();
    const index = state.skills.findIndex((skill) => skill.id === id);
    if (index === -1) throw storeError(404, `unknown skill: ${id}`);
    const next = [...state.skills];
    next.splice(index, 1);
    state.skills = next;
    await persist();
    return { id };
  }

  async function restore({ id } = {}) {
    await ensureLoaded();
    const seeds = await readSeedSkills(seedDir, { log: logLine });
    const wanted = id === undefined || id === null || String(id).trim() === '' ? null : String(id).trim();
    if (wanted !== null && !seeds.some((seed) => seed.id === wanted)) {
      throw storeError(404, `unknown built-in skill: ${wanted}`);
    }
    const existing = new Set(state.skills.map((skill) => skill.id));
    const restored = [];
    const additions = [];
    for (const seed of seeds) {
      if (wanted !== null && seed.id !== wanted) continue;
      if (existing.has(seed.id)) continue; // never overwrite an edited skill
      const stamp = nowIso();
      const skill = validateSkill({
        ...seed,
        builtin: true,
        enabled: true,
        order: seed.order,
        createdAt: stamp,
        updatedAt: stamp,
      }, { nextOrder: nextOrder(), fallbackTime: stamp });
      additions.push(skill);
      restored.push(skill.id);
    }
    if (!additions.length) return { restored: [] };
    if (state.skills.length + additions.length > MAX_SKILLS) {
      throw storeError(400, `restoring would exceed the ${MAX_SKILLS}-skill limit`);
    }
    const next = [...state.skills, ...additions];
    assertStoreSize(next);
    state.skills = next;
    await persist();
    return { restored };
  }

  return {
    dir: rootDir,
    file,
    initialize: () => ensureLoaded(),
    list,
    get,
    summary,
    status,
    toSummary,
    create,
    update,
    remove,
    restore,
    serialize: () => serialize(state.skills),
  };
}
