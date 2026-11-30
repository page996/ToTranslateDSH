/**
 * Sentence alignment for the bilingual reader viewport.
 *
 * The comparison view needs per-block sentence pairs *before* the job finishes:
 * the display-equation repair stage dominates the wall clock, so the translation
 * text is final long before the job is.  The host builds this alignment right
 * after the translate stage (and rebuilds it from the final translations at
 * settlement); `assets/reader.html` consumes it instead of re-splitting the text
 * in the browser.
 *
 * The splitter is the same deterministic rule used by the reader (abbreviations,
 * decimals, closing quotes, inline-math spans kept intact) so the two sides stay
 * in lockstep and the sentence counts agree.
 */

const MATH_RE = /\\\([\s\S]*?\\\)|\\\[[\s\S]*?\\\]|\$\$[\s\S]*?\$\$|\$[^$\n]+\$/g;
const ABBREV = new Set((
  'fig figs eq eqs tab tabl table ref refs sec secs ch chap app appx no nos ' +
  'vol pp p al cf vs etc resp approx inc ltd co corp dr mr mrs ms prof st jr sr ' +
  'eg ie min max avg dev std para eqn sect'
).split(' '));
const CLOSING_RE = /[”’」』）)\]"']/;
const CJK_CHAR = /[\u3000-\u9fff\uf900-\ufaff\uff00-\uffef]/;

export function splitSentences(raw) {
  const text0 = String(raw == null ? '' : raw).replace(/[\u00a0\u2009\u202f]/g, ' ');
  if (!text0.trim()) return [];
  const maths = [];
  const text = text0.replace(MATH_RE, (match) => {
    maths.push(match);
    return `\u0000${maths.length - 1}\u0000`;
  });
  const out = [];
  const n = text.length;
  let start = 0;
  let i = 0;
  const push = (end) => {
    const sentence = text.slice(start, end).trim();
    if (sentence) out.push(sentence);
    start = end;
  };
  const restore = (sentence) => sentence.replace(/\u0000(\d+)\u0000/g, (match, index) => maths[Number(index)]);

  while (i < n) {
    const ch = text[i];
    if (ch === '。' || ch === '！' || ch === '？') {
      let end = i + 1;
      while (end < n && CLOSING_RE.test(text[end])) end += 1;
      push(end);
      i = end;
      continue;
    }
    if (ch === '.' || ch === '!' || ch === '?') {
      if (ch === '.') {
        const prev = i > 0 ? text[i - 1] : '';
        const next = i + 1 < n ? text[i + 1] : '';
        if (/[0-9]/.test(prev) && /[0-9]/.test(next)) { i += 1; continue; }
        if (next === '.') { i += 1; continue; }
        const before = text.slice(Math.max(0, i - 16), i);
        const match = before.match(/([A-Za-z][A-Za-z.]*)$/);
        const token = match ? match[1] : '';
        if (token) {
          const low = token.toLowerCase().replace(/\.+$/, '');
          if (ABBREV.has(low)) { i += 1; continue; }
          if (/^[A-Z]$/.test(token)) { i += 1; continue; }
        }
      }
      let end = i + 1;
      while (end < n && CLOSING_RE.test(text[end])) end += 1;
      let k = end;
      while (k < n && /\s/.test(text[k])) k += 1;
      if (k === n) { push(k); i = k; continue; }
      const nextChar = text[k];
      const boundary = k > end && (/[A-Z0-9(\["'\u0000]/.test(nextChar) || CJK_CHAR.test(nextChar));
      if (boundary) { push(end); i = end; continue; }
      i += 1;
      continue;
    }
    i += 1;
  }
  if (start < n) push(n);
  return out.map(restore);
}

const ALIGN_KINDS = new Set(['heading', 'paragraph', 'caption', 'other', 'abstract', 'title', 'toc_entry']);

/**
 * Build the bilingual alignment payload.
 *
 * @param {object} extraction   extraction.json payload
 * @param {object} translations translations.json payload (blocks map used)
 * @returns {object} alignment payload (JSON-serialisable)
 */
export function buildSentenceAlignment(extraction, translations, options = {}) {
  const targetLang = String(
    options.targetLang ?? translations?.target_lang ?? extraction?.source?.language ?? 'zh-CN',
  );
  const sourceLang = String(
    options.sourceLang ?? translations?.source_lang ?? extraction?.source?.language ?? 'en',
  );
  const translationBlocks = translations?.blocks && typeof translations.blocks === 'object'
    ? translations.blocks
    : {};
  const blocks = {};
  let alignedBlocks = 0;
  let flowBlocks = 0;
  let sourceSentences = 0;
  let targetSentences = 0;
  for (const block of extraction?.blocks ?? []) {
    const kind = String(block?.kind ?? '');
    if (!ALIGN_KINDS.has(kind)) continue;
    const sourceText = String(block?.text ?? '').trim();
    const targetText = String(translationBlocks[block.id] ?? '').trim();
    if (!sourceText && !targetText) continue;
    const source = sourceText ? splitSentences(sourceText) : [];
    const target = targetText ? splitSentences(targetText) : [];
    let status = 'untranslated';
    if (!target.length) status = 'untranslated';
    else if (!source.length) status = 'source-missing';
    else if (source.length === target.length) status = 'aligned';
    else status = 'flow';
    const pairs = status === 'aligned'
      ? source.map((_, index) => [index, index])
      : [];
    if (status === 'aligned') alignedBlocks += 1;
    else if (status === 'flow') flowBlocks += 1;
    sourceSentences += source.length;
    targetSentences += target.length;
    blocks[block.id] = {
      status,
      page: block.page ?? null,
      kind,
      source,
      target,
      pairs,
    };
  }
  return {
    version: 1,
    generatedAt: new Date().toISOString(),
    sourceLang,
    targetLang,
    blocks,
    totals: {
      blocks: Object.keys(blocks).length,
      sourceSentences,
      targetSentences,
      alignedBlocks,
      flowBlocks,
    },
  };
}

/** Compact summary stored on the live job / public payload. */
export function summarizeAlignment(alignment) {
  const totals = alignment?.totals ?? {};
  return {
    generatedAt: alignment?.generatedAt ?? '',
    blocks: Number(totals.blocks ?? 0),
    alignedBlocks: Number(totals.alignedBlocks ?? 0),
    flowBlocks: Number(totals.flowBlocks ?? 0),
    sourceSentences: Number(totals.sourceSentences ?? 0),
    targetSentences: Number(totals.targetSentences ?? 0),
    sentencePairs: Number(totals.alignedBlocks ?? 0) > 0,
  };
}
