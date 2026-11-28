/**
 * PT-15 §4.2 — pure naming helpers for the note graph.
 *
 * The Host derives a one-line node title ("what this task is / did") and an
 * edge relation label ("how the child relates to its parent") from a bounded
 * model request after every successful note turn. This module is deliberately
 * IO-free so it can be unit-tested and reused by the host routes:
 *
 *   fallbackNodeTitle(task)                 deterministic title (model failure)
 *   fallbackEdgeLabel(parent, child)        deterministic edge label
 *   buildTitleRequest({task, answer, ...})  {system, user} for the title call
 *   parseTitle(text)                        {title} | {title:null}
 *   buildEdgeLabelRequest({...})            {system, user} for the label call
 *   parseEdgeLabel(text)                    {label} | {label:null}
 *   shouldAutoRename(note)                  manual titles are never overwritten
 *
 * Titles and labels are bounded by CODE POINTS (not UTF-16 units), so a CJK or
 * emoji title can never exceed the documented budget. Parsing tolerates the
 * usual model noise: JSON, quoted lines, "标题:" prefixes and markdown.
 */

/** PT-15 §4.2: final title bound (code points, ellipsis included). */
export const NODE_TITLE_MAX = 40;
/** PT-15 §4.2: final edge-label bound (code points, ellipsis included). */
export const EDGE_LABEL_MAX = 120;

const DEFAULT_TITLE_MAX = 28;
const DEFAULT_EDGE_MAX = 30;
const ELLIPSIS = '\u2026';

const TRAILING_PUNCT = /[。．.!！?？;；:：,，、]+$/;
const LEADING_MARK = /^(?:[-*+•]+|\d+[.)、]|#{1,6})\s*/;
const PREAMBLE = /^(?:好的|以下是|标题|题目|总结|摘要|关系|标签|title|summary|label|relation)\s*[:：]?$/i;
// Intro-only lines the model likes to emit before the actual answer. Only a
// whole line that carries no content after its label is skipped.
const INTRO_LINE = /^(?:(?:好的|当然|没问题)[，,。.!！\s]*)?(?:以下是|下面是|如下是|如下所示|标题如下|题目如下|答案如下|here(?:'s| is))[^。.!！?？]*$/i;
const LABEL_ONLY = /^(?:标题|题目|总结|摘要|关系|标签|node title|title|summary|label|relation)\s*[:：]\s*$/i;
const EMPTY_LABEL = new Set(['', '无', '没有', '空', 'none', 'null', 'n/a', 'na', '-', '—', '无标签']);

/** Collapse every whitespace run (including newlines) to one trimmed line. */
function singleLine(value) {
  return String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
}

/**
 * Clip to `max` CODE POINTS including the ellipsis. Never returns more than
 * `max` code points; a shorter value is returned unchanged.
 */
function clipPoints(value, max) {
  const text = String(value == null ? '' : value);
  const points = Array.from(text);
  if (points.length <= max) return text;
  if (max <= 1) return ELLIPSIS.slice(0, Math.max(0, max));
  return `${points.slice(0, max - 1).join('').trimEnd()}${ELLIPSIS}`;
}

/** Remove surrounding quotes (ASCII and CJK) from both ends. */
function stripQuotes(value) {
  let text = String(value == null ? '' : value).trim();
  const pairs = [['"', '"'], ["'", "'"], ['“', '”'], ['‘', '’'], ['「', '」'], ['『', '』'], ['《', '》']];
  let changed = true;
  while (changed && text.length >= 2) {
    changed = false;
    for (const [open, close] of pairs) {
      if (text.startsWith(open) && text.endsWith(close) && text.length > open.length + close.length - 1) {
        text = text.slice(open.length, text.length - close.length).trim();
        changed = true;
      }
    }
  }
  return text;
}

/**
 * Clean a model/user supplied title or label: one line, no leading markdown
 * bullet/heading, no inline emphasis/backticks, no quotes and no trailing
 * sentence punctuation.
 */
function cleanLine(value) {
  let text = singleLine(value);
  if (!text) return '';
  // Strip a single surrounding fenced-code marker (`text` or ```text```).
  text = text.replace(/^`+([\s\S]*?)`+$/, '$1').trim();
  text = text.replace(/^\*\*([\s\S]*?)\*\*$/, '$1').trim();
  text = text.replace(/^__([\s\S]*?)__$/, '$1').trim();
  text = text.replace(/^_{1,2}([\s\S]*?)_{1,2}$/, '$1').trim();
  text = text.replace(LEADING_MARK, '');
  text = text.replace(/\*\*([^*]+)\*\*/g, '$1');
  text = text.replace(/__([^_]+)__/g, '$1');
  text = text.replace(/`([^`]+)`/g, '$1');
  text = text.replace(/\s*#{1,6}\s*$/g, '');
  text = stripQuotes(text);
  text = text.replace(/\s+/g, ' ').trim();
  text = text.replace(TRAILING_PUNCT, '').trim();
  return text;
}

/** Strip a leading "标题:" / "关系:" style field prefix from one candidate. */
function stripFieldPrefix(value, fields) {
  const text = singleLine(value);
  if (!text) return '';
  const pattern = new RegExp(`^(?:${fields.join('|')})\\s*[:：]\\s*`, 'i');
  return text.replace(pattern, '').trim();
}

/** First meaningful line of a multi-line model answer, cleaned. */
function firstMeaningfulLine(text) {
  const lines = String(text == null ? '' : text).split(/\r?\n/);
  for (const line of lines) {
    const plain = String(line).trim();
    if (!plain) continue;
    if (INTRO_LINE.test(plain) || LABEL_ONLY.test(plain)) continue;
    const cleaned = cleanLine(plain);
    if (!cleaned) continue;
    if (PREAMBLE.test(cleaned)) continue;
    return cleaned;
  }
  return '';
}

/** Extract `"title": "..."` / `"label": "..."` from a broken JSON-ish string. */
function regexField(text, field) {
  const pattern = new RegExp(`"${field}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"`, 'i');
  const match = pattern.exec(String(text == null ? '' : text));
  if (!match) return '';
  try {
    return JSON.parse(`"${match[1]}"`);
  } catch {
    return match[1];
  }
}

/** Parse a JSON object out of a possibly fenced/prefixed model answer. */
function parseJsonObject(text) {
  const raw = String(text == null ? '' : text).trim();
  if (!raw) return null;
  const candidates = [raw];
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(raw);
  if (fence) candidates.push(fence[1].trim());
  const brace = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (brace >= 0 && end > brace) candidates.push(raw.slice(brace, end + 1));
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch {
      // try the next candidate
    }
  }
  return null;
}

function clampMax(value, fallback, hardMax) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.max(2, Math.min(Math.trunc(number), hardMax));
}

/**
 * Deterministic node title when the model call failed/timed out: the first line
 * of the task, stripped of markdown/quotes, clipped to `max` code points.
 */
export function fallbackNodeTitle(task, { max = DEFAULT_TITLE_MAX } = {}) {
  const limit = clampMax(max, DEFAULT_TITLE_MAX, NODE_TITLE_MAX);
  const first = firstMeaningfulLine(task);
  const cleaned = first || cleanLine(task);
  return clipPoints(cleaned, limit);
}

/**
 * Deterministic edge relation label: "<parent> → <child>", clipped to `max`
 * code points. Returns null when either title is missing (the caller leaves the
 * label empty instead of inventing a relation).
 */
export function fallbackEdgeLabel(parentTitle, childTitle, { max = DEFAULT_EDGE_MAX } = {}) {
  const limit = clampMax(max, DEFAULT_EDGE_MAX, EDGE_LABEL_MAX);
  const parent = cleanLine(parentTitle);
  const child = cleanLine(childTitle);
  if (!parent || !child) return null;
  return clipPoints(`${parent} → ${child}`, limit);
}

const LANGUAGE_HINT = '中文（简体）优先，用户用英文提问时用英文';

/** Build the bounded model request for the one-line node title. */
export function buildTitleRequest({ task, answer, parentTitle, previousTitle } = {}) {
  const system = [
    '你是论文阅读工具的节点命名助手。',
    `用一句话（${LANGUAGE_HINT}）概括这次任务要做什么 / 做了什么，写成节点标题。`,
    '要求：单行；中文 ≤28 个汉字，英文 ≤60 个字符；',
    '不要引号、不要句末标点、不要 markdown、不要编号、不要解释；只输出标题本身。',
  ].join('');
  const lines = [
    '请为下面这个论文阅读节点生成标题。',
    '',
    `[任务]\n${clipPoints(singleLine(task) || '(空)', 1200)}`,
    `[本轮回答摘要]\n${clipPoints(singleLine(answer) || '(空)', 1200)}`,
    `[父节点标题]\n${clipPoints(cleanLine(parentTitle) || '(无)', 200)}`,
    `[节点当前标题]\n${clipPoints(cleanLine(previousTitle) || '(无)', 200)}`,
    '',
    '只输出一行标题。',
  ];
  return { system, user: lines.join('\n') };
}

/**
 * Tolerant title parser: accepts JSON (`{"title":"..."}`), fenced JSON, a
 * quoted first line, or a plain "标题: ..." prefix. Returns `{title:null}` when
 * nothing usable is present.
 */
export function parseTitle(text) {
  const raw = String(text == null ? '' : text).trim();
  if (!raw) return { title: null };
  const object = parseJsonObject(raw);
  let candidate = '';
  if (object) {
    // A JSON object is authoritative: a null/non-string title means "no title"
    // instead of echoing the raw JSON back as a title.
    const value = typeof object.title === 'string' ? object.title
      : (typeof object.nodeTitle === 'string' ? object.nodeTitle : '');
    candidate = cleanLine(value);
    if (!candidate) {
      candidate = stripFieldPrefix(cleanLine(regexField(raw, 'title')), ['标题', '题目', '一句话总结', '总结', '节点标题', 'title', 'node title']);
      if (!candidate) return { title: null };
    }
  } else {
    candidate = cleanLine(regexField(raw, 'title'));
    if (!candidate) candidate = firstMeaningfulLine(raw);
  }
  candidate = stripFieldPrefix(candidate, ['标题', '题目', '一句话总结', '总结', '节点标题', 'title', 'node title']);
  if (!candidate) return { title: null };
  const title = clipPoints(candidate, NODE_TITLE_MAX);
  return title ? { title } : { title: null };
}

/** Build the bounded model request for the parent→child relation label. */
export function buildEdgeLabelRequest({
  parentTitle, parentObjective, childTitle, childTask, childAnswer,
} = {}) {
  const system = [
    '你是论文阅读工具的图谱标注助手。',
    `用一句自然的${LANGUAGE_HINT}说明"子节点相对父节点是什么关系 / 从父节点传递了什么"，写成边的标签。`,
    '要求：单行；中文 ≤30 个汉字，英文 ≤60 个字符；',
    '不要引号、不要句末标点、不要 markdown、不要编号、不要解释；只输出标签本身。',
  ].join('');
  const lines = [
    '请为下面这条父子关系生成标签。',
    '',
    `[父节点标题]\n${clipPoints(cleanLine(parentTitle) || '(无)', 200)}`,
    `[父节点目标]\n${clipPoints(singleLine(parentObjective) || '(空)', 800)}`,
    `[子节点标题]\n${clipPoints(cleanLine(childTitle) || '(无)', 200)}`,
    `[子节点任务]\n${clipPoints(singleLine(childTask) || '(空)', 1200)}`,
    `[子节点回答摘要]\n${clipPoints(singleLine(childAnswer) || '(空)', 1200)}`,
    '',
    '只输出一行标签。',
  ];
  return { system, user: lines.join('\n') };
}

/**
 * Tolerant edge-label parser: JSON (`{"label":"..."}`), fenced JSON, quoted
 * line, or a plain "关系: ..." prefix. Empty/placeholder values parse to null.
 */
export function parseEdgeLabel(text) {
  const raw = String(text == null ? '' : text).trim();
  if (!raw) return { label: null };
  const object = parseJsonObject(raw);
  let candidate = '';
  if (object) {
    const value = typeof object.label === 'string' ? object.label
      : (typeof object.relation === 'string' ? object.relation : '');
    candidate = cleanLine(value);
    if (!candidate) {
      candidate = stripFieldPrefix(cleanLine(regexField(raw, 'label')), ['关系标签', '关系', '标签', '边标签', 'label', 'relation', 'edge label']);
      if (!candidate) return { label: null };
    }
  } else {
    candidate = cleanLine(regexField(raw, 'label'));
    if (!candidate) candidate = firstMeaningfulLine(raw);
  }
  candidate = stripFieldPrefix(candidate, ['关系标签', '关系', '标签', '边标签', 'label', 'relation', 'edge label']);
  if (!candidate) return { label: null };
  const value = singleLine(candidate);
  if (EMPTY_LABEL.has(value.toLowerCase())) return { label: null };
  const label = clipPoints(value, EDGE_LABEL_MAX);
  return label ? { label } : { label: null };
}

/**
 * A node title may be auto-renamed only when it was not manually set. Legacy
 * notes without a `titleSource` keep their title (conservative), and tombstones
 * are never renamed.
 */
export function shouldAutoRename(note) {
  if (!note || typeof note !== 'object') return false;
  if (note.deleted === true) return false;
  const source = singleLine(note.titleSource);
  if (!source) return false;
  return source !== 'manual';
}
