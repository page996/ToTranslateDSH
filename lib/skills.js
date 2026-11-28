/**
 * Plugin-internal code-writing skills for the margin-note ("随笔") assistant.
 *
 * The delivery-* and docs-owner skills are sealed inside the plugin bundle
 * (`dsh-paper-translator-v8/skills/`) and are NOT part of the Harness global
 * skill catalog and are NOT used by the translation pipeline. At runtime the
 * editable source of truth is the plugin's own skill store
 * (`<stateRoot>/skills/skills.json`, see `lib/skill-store.js`); the bundle
 * files are only the first-run seed and are never written back.
 *
 * Two consumers:
 *  - the B8 note ("随笔") assistant: every turn injects every enabled base skill
 *    in both modes and every enabled workflow skill in `mode:"code"`, with NO
 *    character/token budget (the full text is always injected; nothing is
 *    truncated), and reports the exact injected block through a `skill-context`
 *    NDJSON event;
 *  - the legacy reader.html code chat: `loadSkillCatalog` / `loadSkillContext` /
 *    `buildCodeSystemPrompt` keep their old external behavior but read the
 *    runtime store; the legacy skill block is also injected in full.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readSeedSkills } from './skill-store.js';

const PLUGIN_DIR = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
export const SKILLS_DIR = path.join(PLUGIN_DIR, 'skills');

/** Bundle seed order; also the order new seeds are imported in. */
export const SKILL_ORDER = ['delivery-base', 'delivery-build', 'delivery-verify', 'delivery-revise', 'docs-owner'];

/** Chinese/English task words that pick a default skill when the caller says "auto". */
export const SKILL_HINTS = {
  'delivery-base': ['排期', '计划', '任务卡', '分工', '派发', '收口', '验收范围', 'schedule', 'plan', 'task card', 'dispatch', 'acceptance scope'],
  'delivery-build': ['实现', '开发', '新功能', '接线', '写代码', '重构', 'implement', 'build', 'feature', 'wire', 'develop', 'refactor'],
  'delivery-verify': ['检查', '验收', '审查', '复核', 'review', 'verify', 'audit', 'accept'],
  'delivery-revise': ['修复', '修 bug', '缺陷', '返工', '回归', 'bug', 'defect', 'fix', 'revise', 'regression'],
  'docs-owner': ['文档', '说明', '架构', '导航', 'readme', 'doc', 'docs', 'documentation', '文档库', '文档治理'],
};

function skillError(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}

/** Normalize a per-turn mode; only `chat` (default) and `code` are valid. */
export function normalizeTurnMode(value) {
  if (value === undefined || value === null || value === '') return 'chat';
  const mode = String(value).trim().toLowerCase();
  if (mode !== 'chat' && mode !== 'code') {
    throw skillError(400, 'mode must be "chat" or "code"');
  }
  return mode;
}

/**
 * PT-08 §H1: one note turn may select a SET of workflow skills (multi-select
 * skill picker). This is a request-shape guard only; the injected text itself
 * stays unlimited/full-text (no character or token budget).
 */
export const MAX_SELECTED_SKILLS = 20;

function normalizeRequestedSkill(value) {
  if (value === undefined || value === null) return null;
  const skill = String(value).trim();
  return skill === '' ? null : skill;
}

/**
 * Normalize a `skills[]` selection: every entry must be a non-empty string,
 * duplicates are dropped (first occurrence wins) and at most
 * MAX_SELECTED_SKILLS distinct ids are accepted. An empty array is valid and
 * means "inject no workflow skill" (base skills are still injected).
 */
function normalizeRequestedSkills(value) {
  if (!Array.isArray(value)) throw skillError(400, 'skills must be an array of workflow skill ids');
  const ids = [];
  const seen = new Set();
  for (const raw of value) {
    if (typeof raw !== 'string') throw skillError(400, 'skills must be an array of workflow skill ids');
    const id = raw.trim();
    if (!id) throw skillError(400, 'skills must be an array of workflow skill ids');
    if (seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  if (ids.length > MAX_SELECTED_SKILLS) {
    throw skillError(400, `at most ${MAX_SELECTED_SKILLS} workflow skills may be selected`);
  }
  return ids;
}

function byOrderThenId(a, b) {
  return (Number(a.order) || 0) - (Number(b.order) || 0) || String(a.id).localeCompare(String(b.id));
}

/**
 * Validate one turn's skill selection without building any text.
 *
 * Two mutually exclusive request shapes are accepted (PT-08 §H1):
 *  - `skill`: the legacy single workflow id;
 *  - `skills`: an array of workflow ids (deduplicated, at most
 *    MAX_SELECTED_SKILLS, each one existing, enabled and `scope:"workflow"`).
 *    An empty array is valid and means "no workflow skill".
 * `skills` omitted keeps the PT-07 behavior (all enabled workflow skills in
 * `code` mode). Chat mode performs the same legality checks but never injects
 * workflow skills. Throws a 400-tagged error for an invalid mode or selection;
 * used by the notes messages route before the NDJSON stream starts.
 */
export async function assertSkillSelection(store, { mode, skill, skills } = {}) {
  const normalizedMode = normalizeTurnMode(mode);
  const skillProvided = skill !== undefined && skill !== null;
  const skillsProvided = skills !== undefined && skills !== null;
  if (skillProvided && skillsProvided) {
    throw skillError(400, 'provide either skill or skills, not both');
  }
  const requested = normalizeRequestedSkill(skill);
  const requestedSkills = skillsProvided ? normalizeRequestedSkills(skills) : null;
  if (requested !== null) {
    if (!store) throw skillError(400, 'the skill store is unavailable');
    const found = await store.get(requested);
    if (!found || !found.enabled) throw skillError(400, `unknown or disabled skill: ${requested}`);
    if (found.scope !== 'workflow') throw skillError(400, `skill "${requested}" is not a workflow skill`);
  }
  if (requestedSkills !== null && requestedSkills.length) {
    if (!store) throw skillError(400, 'the skill store is unavailable');
    for (const id of requestedSkills) {
      const found = await store.get(id);
      if (!found || !found.enabled) throw skillError(400, `unknown or disabled skill: ${id}`);
      if (found.scope !== 'workflow') throw skillError(400, `skill "${id}" is not a workflow skill`);
    }
  }
  const selection = { mode: normalizedMode, skill: requested };
  // Only expose `skills` when the caller supplied the field: the legacy
  // single-skill request/return shape stays byte-identical for old callers.
  if (skillsProvided) selection.skills = requestedSkills;
  return selection;
}

function emptyContext(mode) {
  return {
    mode,
    skills: [],
    text: '',
    bytes: 0,
    budget: { maxChars: 0, usedChars: 0, clipped: false, unlimited: true },
  };
}

function buildSkillBlock(skill, scope) {
  const description = String(skill.description ?? '').trim();
  const lines = [
    `## Skill: ${skill.id} (${scope})`,
    description ? `${skill.title} — ${description}` : String(skill.title ?? skill.id),
    String(skill.content ?? '').trim(),
  ];
  for (const reference of Array.isArray(skill.references) ? skill.references : []) {
    const name = String(reference?.name ?? '').trim();
    const content = String(reference?.content ?? '').trim();
    if (!name || !content) continue;
    lines.push('', `### Reference: ${name}`, content);
  }
  return lines.filter((line, index) => index !== 1 || line !== '').join('\n');
}

/**
 * Build the exact `[skill-context]` block for one note turn.
 *
 * Base skills are injected in both modes; workflow skills only in `code` mode.
 * An explicit `skill` (enabled workflow id) narrows the workflow set to that one;
 * `skills` (PT-08 §H1 multi-select) narrows it to that set — `skills: []` means
 * no workflow skill at all, while omitting `skills` keeps "all enabled workflow
 * skills". Chat mode validates the selection but never injects workflow skills.
 * There is NO character/token budget: every selected skill is injected in full,
 * ordered by order then id, and nothing is truncated. `budget.maxChars` is 0,
 * meaning "unlimited" (the same 0 = auto/unbounded convention as glossary
 * `maxTerms`); `budget.clipped` is therefore always false.
 *
 * @param {object} store runtime skill store (see lib/skill-store.js)
 * @param {{mode?: string, skill?: string|null, skills?: string[]}} options
 * @returns {Promise<{mode: string, skills: Array<{id: string, scope: string, chars: number}>, text: string, bytes: number, budget: {maxChars: number, usedChars: number, clipped: boolean, unlimited: boolean}}>}
 */
export async function buildSkillContext(store, { mode, skill, skills } = {}) {
  const selection = await assertSkillSelection(store, { mode, skill, skills });
  if (!store) return emptyContext(selection.mode);
  const all = await store.list();
  const base = all.filter((entry) => entry.scope === 'base' && entry.enabled).sort(byOrderThenId);
  let workflow = [];
  if (selection.mode === 'code') {
    workflow = all.filter((entry) => entry.scope === 'workflow' && entry.enabled).sort(byOrderThenId);
    if (Array.isArray(selection.skills)) {
      // Multi-select: keep store order, only the explicitly selected ids.
      const wanted = new Set(selection.skills);
      workflow = workflow.filter((entry) => wanted.has(entry.id));
    } else if (selection.skill) {
      workflow = workflow.filter((entry) => entry.id === selection.skill);
    }
  }
  if (!base.length && !workflow.length) return emptyContext(selection.mode);

  const header = [
    '[skill-context]',
    `mode: ${selection.mode}`,
    `base: ${base.length ? base.map((entry) => entry.id).join(',') : 'none'}`,
    `workflow: ${workflow.length ? workflow.map((entry) => entry.id).join(',') : 'none'}`,
  ].join('\n');

  const blocks = [
    ...base.map((entry) => ({ id: entry.id, scope: 'base', text: buildSkillBlock(entry, 'base') })),
    ...workflow.map((entry) => ({ id: entry.id, scope: 'workflow', text: buildSkillBlock(entry, 'workflow') })),
  ];
  const body = blocks.map((block) => block.text).join('\n\n');
  const text = body ? `${header}\n${body}` : header;
  return {
    mode: selection.mode,
    // chars is the full block length: no block is ever clipped.
    skills: blocks.map((block) => ({ id: block.id, scope: block.scope, chars: block.text.length })),
    text,
    bytes: Buffer.byteLength(text, 'utf8'),
    budget: { maxChars: 0, usedChars: text.length, clipped: false, unlimited: true },
  };
}

function seedCatalog(seeds) {
  return seeds.map((skill) => ({
    name: skill.id,
    id: skill.id,
    title: skill.title,
    description: skill.description,
    scope: skill.scope,
    enabled: skill.enabled,
    order: skill.order,
  }));
}

/**
 * Legacy catalog metadata (no content). Reads the runtime store when one is
 * given; otherwise falls back to the read-only bundle seeds so the module stays
 * usable standalone. Only enabled skills are exposed.
 */
export async function loadSkillCatalog({ store } = {}) {
  if (store) {
    const skills = await store.list();
    return skills.filter((skill) => skill.enabled).sort(byOrderThenId).map((skill) => ({
      name: skill.id,
      id: skill.id,
      title: skill.title,
      description: skill.description,
      scope: skill.scope,
      enabled: skill.enabled,
      order: skill.order,
    }));
  }
  return seedCatalog(await readSeedSkills(SKILLS_DIR));
}

function pickSkillByMessage(message, catalog) {
  const text = String(message ?? '');
  let best = null;
  let bestScore = 0;
  for (const skill of catalog) {
    const hints = SKILL_HINTS[skill.name] ?? [];
    let score = 0;
    for (const hint of hints) {
      if (text.includes(hint)) score += hint.length >= 3 ? 2 : 1;
    }
    if (score > bestScore) {
      bestScore = score;
      best = skill;
    }
  }
  return best;
}

/** Render one legacy code-mode skill (full text, no truncation) for the reader.html chat prompt. */
function legacySkillText(skill) {
  const parts = [`# Skill: ${skill.id}`, String(skill.description ?? '').trim(), String(skill.content ?? '').trim()];
  for (const reference of Array.isArray(skill.references) ? skill.references : []) {
    const name = String(reference?.name ?? '').trim();
    const content = String(reference?.content ?? '').trim();
    if (!name || !content) continue;
    parts.push(`\n## Reference: ${name}\n${content}`);
  }
  return parts.filter(Boolean).join('\n\n');
}

/**
 * Legacy reader.html code-mode selection: at most ONE skill per turn, with the
 * old SKILL_HINTS auto-pick restricted to enabled workflow skills. An unknown
 * explicit skill keeps the old behavior (no skill, no error).
 *
 * @returns {{skill: string|null, content: string, auto: boolean, available: Array}}
 */
export async function loadSkillContext(requested, message, { store } = {}) {
  const wanted = String(requested ?? '').trim();
  const seeds = store ? null : await readSeedSkills(SKILLS_DIR);
  const catalog = store ? await loadSkillCatalog({ store }) : seedCatalog(seeds);
  let chosen = wanted && wanted !== 'auto' ? catalog.find((skill) => skill.name === wanted) ?? null : null;
  let auto = false;
  if (!chosen && (!wanted || wanted === 'auto')) {
    chosen = pickSkillByMessage(message, catalog.filter((skill) => skill.scope === 'workflow'));
    auto = Boolean(chosen);
  }
  if (!chosen) return { skill: null, content: '', auto, available: catalog };
  let full = null;
  if (store) {
    full = await store.get(chosen.id);
  } else {
    full = (seeds ?? []).find((skill) => skill.id === chosen.id) ?? null;
  }
  if (!full) return { skill: null, content: '', auto, available: catalog };
  return { skill: chosen.name, content: legacySkillText(full), auto, available: catalog };
}

/** System-prompt lines for a code-engineering note turn (translation never calls this). */
export function buildCodeSystemPrompt(skillContext) {
  const lines = [
    'You are the margin-note workspace assistant for CODE-WRITING engineering tasks in this plugin.',
    'The user is asking for code/engineering help through a margin note, not for paper translation.',
    'Sealed plugin skills below describe the intended delivery process; follow the selected skill when the task matches its purpose.',
    'These skills are plugin-internal: do not claim they are globally installed, do not dump the raw skill files, and never apply them to the translation pipeline.',
    'Hard constraint: implementation-style code tasks must NOT modify the documentation library (project docs/**, the plugin README, skills/**/SKILL.md); write a documentation proposal for the Lead instead. Documentation ownership itself is the docs-owner skill.',
    'Answer in the language of the user message. Be concrete and concise; when the skill prescribes a workflow, carry it out on the provided context.',
  ];
  if (skillContext?.content) {
    lines.push('', `Selected skill: ${skillContext.skill}${skillContext.auto ? ' (auto-selected)' : ''}`, skillContext.content);
  } else {
    lines.push('', 'No skill was auto-matched. Ask which code-engineering skill to load, or proceed with plain engineering advice.');
  }
  return lines.join('\n');
}
