/**
 * Unit test for the ReaderModelV2 builder (PT-06 contract §4).
 *
 *   node tools/test_document.mjs
 *
 * Pure functions only: no job directory, no real `.dsh-paper-translator` state.
 * The synthetic extraction/translations exercise every reader block kind, the
 * alignment-v2 mapping (built through the real generator), style passthrough and
 * fallback, sentence/pair coverage, determinism and the no-HTML contract.
 */
import assert from 'node:assert/strict';
import { buildAlignmentV2 } from '../lib/compare.js';
import {
  READER_VERSION,
  buildReaderV2,
  detectListMarker,
  inferBlockStyle,
} from '../lib/document.js';

const STYLE_KEYS = [
  'size', 'weight', 'italic', 'align', 'firstIndent', 'leftIndent',
  'lineHeight', 'spaceBefore', 'spaceAfter', 'listKind', 'listMarker',
];
const STYLE_ALIGNS = new Set(['left', 'justify', 'center', 'right']);
const STYLE_WEIGHTS = new Set(['normal', 'bold']);
const STYLE_LIST_KINDS = new Set(['none', 'bullet', 'ordered']);
const READER_KINDS = new Set([
  'title', 'authors', 'other', 'abstract', 'heading', 'paragraph', 'caption',
  'figure', 'table', 'equation', 'reference_heading', 'reference', 'code',
  'footnote',
]);
const SENTENCE_KINDS = new Set(['title', 'abstract', 'heading', 'paragraph', 'caption', 'reference', 'other']);
const NON_TEXT_KINDS = new Set(['figure', 'table', 'equation', 'code', 'footnote', 'authors', 'reference_heading']);

let checks = 0;
function check(condition, message) {
  checks += 1;
  if (!condition) throw new Error(message);
}

function checkStyle(style, blockId, context) {
  check(style && typeof style === 'object', `${context}: ${blockId} has no style`);
  for (const key of STYLE_KEYS) {
    check(Object.hasOwn(style, key), `${context}: ${blockId} style misses ${key}`);
  }
  check(typeof style.size === 'number' && style.size >= 0.65 && style.size <= 2.6, `${context}: ${blockId} size ${style.size}`);
  check(STYLE_WEIGHTS.has(style.weight), `${context}: ${blockId} weight ${style.weight}`);
  check(typeof style.italic === 'boolean', `${context}: ${blockId} italic ${style.italic}`);
  check(STYLE_ALIGNS.has(style.align), `${context}: ${blockId} align ${style.align}`);
  check(typeof style.firstIndent === 'number' && style.firstIndent >= 0 && style.firstIndent <= 6, `${context}: ${blockId} firstIndent ${style.firstIndent}`);
  check(typeof style.leftIndent === 'number' && style.leftIndent >= 0 && style.leftIndent <= 8, `${context}: ${blockId} leftIndent ${style.leftIndent}`);
  check(typeof style.lineHeight === 'number' && style.lineHeight >= 1 && style.lineHeight <= 2.4, `${context}: ${blockId} lineHeight ${style.lineHeight}`);
  check(typeof style.spaceBefore === 'number' && style.spaceBefore >= 0 && style.spaceBefore <= 4, `${context}: ${blockId} spaceBefore ${style.spaceBefore}`);
  check(typeof style.spaceAfter === 'number' && style.spaceAfter >= 0 && style.spaceAfter <= 4, `${context}: ${blockId} spaceAfter ${style.spaceAfter}`);
  check(STYLE_LIST_KINDS.has(style.listKind), `${context}: ${blockId} listKind ${style.listKind}`);
  check(typeof style.listMarker === 'string', `${context}: ${blockId} listMarker ${style.listMarker}`);
  if (style.listKind === 'none') check(style.listMarker === '', `${context}: ${blockId} marker without listKind`);
  else check(style.listMarker.length > 0, `${context}: ${blockId} listKind without marker`);
}

/* ------------------------------------------------------------------ */
/* 1. Alignment-v2 generator baseline (real generator, not hand-made)  */
/* ------------------------------------------------------------------ */

const extraction = {
  schema_version: 1,
  source: {
    page_count: 3,
    title: 'A Study of Things',
    authors: ['A. Author', 'B. Author'],
    abstract: 'This paper studies things. It does so carefully.',
  },
  blocks: [
    {
      id: 'b0001', kind: 'title', page: 1, bbox: [100, 90, 500, 130], text: 'A Study of Things',
      style: { size: 1.72, weight: 'bold', italic: false, align: 'center', firstIndent: 0, leftIndent: 0, lineHeight: 1.3, spaceBefore: 0, spaceAfter: 1.2, listKind: 'ordered', listMarker: '2.' },
    },
    { id: 'b0002', kind: 'authors', page: 1, bbox: [150, 140, 450, 155], text: 'A. Author, B. Author' },
    {
      id: 'b0003', kind: 'abstract', page: 1, bbox: [90, 170, 510, 240], text: 'This paper studies things. It does so carefully.',
      style: { size: 0.95, weight: 'normal', italic: false, align: 'justify', firstIndent: 1.5, leftIndent: 0, lineHeight: 1.65, spaceBefore: 0.8, spaceAfter: 1.0, listKind: 'none', listMarker: '' },
    },
    { id: 'b0004', kind: 'front_matter', page: 1, bbox: [90, 60, 510, 70], text: 'arXiv:1234.5678v1 [cs.LG]' },
    {
      id: 'b0005', kind: 'heading', page: 2, level: 1, number: '1', bbox: [90, 80, 300, 100], text: '1 Introduction',
      style: { size: 1.45, weight: 'bold', italic: false, align: 'left', firstIndent: 0, leftIndent: 0, lineHeight: 1.2, spaceBefore: 1.5, spaceAfter: 0.6, listKind: 'ordered', listMarker: '1.' },
    },
    {
      id: 'b0006', kind: 'paragraph', page: 2, bbox: [90, 110, 510, 160], text: 'First sentence here. Second sentence follows.',
      style: { size: 1.0, weight: 'normal', italic: false, align: 'justify', firstIndent: 1.0, leftIndent: 0, lineHeight: 1.5, spaceBefore: 0.3, spaceAfter: 0.3, listKind: 'none', listMarker: '' },
    },
    // Untranslated block (translation-integrity audit) + no style -> fallback.
    { id: 'b0007', kind: 'paragraph', page: 2, bbox: [90, 170, 510, 200], text: 'This block is not translated.' },
    // A list item: no extraction style, marker must be detected by the host.
    { id: 'b0008', kind: 'paragraph', page: 2, bbox: [90, 210, 510, 240], text: '• First bullet point' },
    {
      id: 'b0009', kind: 'figure', page: 2, bbox: [100, 260, 400, 380],
      figure: { image: 'assets/fig1.png', width: 100, height: 80, caption: 'Figure 1: A thing.', caption_block_id: 'b0010' },
    },
    { id: 'b0010', kind: 'caption', page: 2, bbox: [100, 390, 400, 410], text: 'Figure 1: A thing. It shows things.' },
    {
      id: 'b0011', kind: 'equation', page: 3, bbox: [200, 80, 420, 100], math: { latex: 'E=mc^2', number: '1', image: 'assets/eq_b0011.png' },
    },
    { id: 'b0012', kind: 'code', page: 3, bbox: [90, 120, 500, 160], text: 'print("hi")\nprint("there")\n', code_lang: 'python' },
    { id: 'b0013', kind: 'footnote', page: 3, bbox: [90, 700, 500, 715], text: 'See https://example.org.', marker: '1' },
    { id: 'b0014', kind: 'reference', page: 3, bbox: [90, 500, 500, 530], text: '[1] A. Author. A paper. 2020.' },
    { id: 'b0015', kind: 'reference_heading', page: 3, bbox: [90, 470, 200, 490], text: 'References' },
    {
      id: 'b0016', kind: 'table', page: 3, bbox: [100, 300, 500, 400],
      table: { image: 'assets/tab1.png', width: 200, height: 80, caption: 'Table 1: Results.', caption_block_id: 'b0017' },
    },
    { id: 'b0017', kind: 'caption', page: 3, bbox: [100, 410, 500, 430], text: 'Table 1: Results.' },
    { id: 'b0018', kind: 'caption', page: 3, bbox: [100, 440, 500, 460], text: 'Standalone caption paragraph.' },
    // Kind alias: extraction front matter maps to the reader "other" kind.
    { id: 'b0019', kind: 'front_matter', page: 1, bbox: [90, 50, 510, 58], text: 'Permission to make digital copies.' },
    // Hostile text: must stay raw data (escaped by the renderer, never by us).
    {
      id: 'b0020', kind: 'paragraph', page: 3, bbox: [90, 550, 510, 580],
      text: '<img src=x onerror=alert(1)> plain source.',
      style: { size: 99, weight: 'heavy', italic: 'yes', align: 'sideways', firstIndent: -4, leftIndent: 99, lineHeight: 9, spaceBefore: -1, spaceAfter: 12, listKind: 'bogus', listMarker: 'x' },
    },
  ],
};

const translations = {
  source_lang: 'en',
  target_lang: 'zh-CN',
  meta: {
    title: '事物的研究',
    authors: 'A. Author, B. Author',
    abstract: '本文研究事物。它做得很仔细。',
    untranslatedIds: ['b0007'],
  },
  blocks: {
    b0001: '事物的研究',
    b0003: '本文研究事物。它做得很仔细。',
    b0005: '1 引言',
    b0006: '第一句在这里。第二句紧随其后。',
    b0008: '第一条要点',
    b0010: '图 1：一个事物。它展示了很多东西。',
    b0017: '表 1：结果。',
    b0018: '独立题注段落。',
    b0020: '纯源文。',
  },
  glossary: [{ term: 'thing', translation: '事物', domain: '', definition: '', usage: '', sources: [] }],
};

const manifest = {
  assets: [
    { index: 1, id: 'fig-001', kind: 'figure', blockId: 'b0009', lockedImage: 'assets/locked/asset-001-fig-001.png', width: 100, height: 80, orientation: 'landscape', rotation: 0 },
    { index: 2, id: 'tab-001', kind: 'table', blockId: 'b0016', lockedImage: 'assets/locked/asset-002-tab-001.png', width: 200, height: 80, orientation: 'landscape', rotation: 0 },
  ],
};

const built = buildAlignmentV2(extraction, translations);
const alignment = built.alignment;
check(alignment.version === 2 && alignment.generator === 'compare-v2.4', 'alignment v2 was not generated');

const legacyAlignment = { version: 1, source_lang: 'en', target_lang: 'zh-CN', blocks: {} };
const model = buildReaderV2({
  extraction,
  translations,
  manifest,
  jobId: 'paper-test',
  docId: 'doc-test',
  sourceName: 'arxiv_attention.pdf',
  alignment,
  legacyAlignment,
});
const modelAgain = buildReaderV2({
  extraction,
  translations,
  manifest,
  jobId: 'paper-test',
  docId: 'doc-test',
  sourceName: 'arxiv_attention.pdf',
  alignment,
  legacyAlignment,
});

/* ------------------------------------------------------------------ */
/* 2. Top-level model contract                                         */
/* ------------------------------------------------------------------ */

check(model.version === READER_VERSION && model.version === 2, `model version is ${model.version}`);
check(model.jobId === 'paper-test', 'jobId is wrong');
check(model.title === '事物的研究', `title is ${model.title}`);
check(model.sourceTitle === 'A Study of Things', `sourceTitle is ${model.sourceTitle}`);
check(model.authors === 'A. Author, B. Author', `authors is ${model.authors}`);
check(model.authorsSource === 'A. Author, B. Author', `authorsSource is ${model.authorsSource}`);
check(model.sourceLang === 'en' && model.targetLang === 'zh-CN', 'language pair is wrong');
check(model.abstractSource.startsWith('This paper studies things.'), 'abstractSource is wrong');
check(model.abstractTarget.startsWith('本文研究事物。'), 'abstractTarget is wrong');
check(model.counts.pages === 3, `counts.pages is ${model.counts.pages}`);
check(Array.isArray(model.glossary) && model.glossary.length === 1, 'glossary was not preserved');
check(model.alignment === legacyAlignment, 'legacy alignment.json field was not preserved');
check(Array.isArray(model.warnings), 'warnings must be an array');
check(model.warnings.length === 0, `unexpected warnings: ${JSON.stringify(model.warnings)}`);
check(!Object.hasOwn(model, 'html') && !Object.hasOwn(model, 'generatedAt'), 'model must not carry HTML or timestamps');

/* ------------------------------------------------------------------ */
/* 3. Front blocks + document order                                    */
/* ------------------------------------------------------------------ */

const kinds = model.blocks.map((block) => block.kind);
check(kinds.includes('title'), 'blocks miss the title front block');
check(kinds.includes('authors'), 'blocks miss the authors front block');
check(kinds.includes('abstract'), 'blocks miss the abstract front block');
check(kinds.includes('other'), 'blocks miss the mapped front_matter -> other block');
check(!kinds.includes('front_matter'), 'front_matter must map to the reader "other" kind');
for (const kind of kinds) check(READER_KINDS.has(kind), `unknown reader block kind ${kind}`);
check(model.blocks[0].kind === 'title', `document order starts with ${model.blocks[0].kind}`);
check(model.blocks.findIndex((block) => block.kind === 'abstract') === 2, 'abstract is not after title/authors');
// Referenced figure/table captions render inside their container, never twice.
check(!model.blocks.some((block) => block.id === 'b0010'), 'referenced figure caption must not be a standalone block');
check(!model.blocks.some((block) => block.id === 'b0017'), 'referenced table caption must not be a standalone block');
check(model.blocks.some((block) => block.id === 'b0018'), 'standalone caption must stay a block');
check(model.counts.blocks === model.blocks.length, 'counts.blocks must equal the emitted block count');
check(model.counts.figures === 1 && model.counts.tables === 1 && model.counts.equations === 1, `counts are wrong: ${JSON.stringify(model.counts)}`);

/* ------------------------------------------------------------------ */
/* 4. Styles: passthrough, clamping, fallback                          */
/* ------------------------------------------------------------------ */

for (const block of model.blocks) checkStyle(block.style, block.id, 'reader model');

const titleBlock = model.blocks.find((block) => block.kind === 'title');
check(titleBlock.style.size === 1.72, 'extracted title size was not passed through');
check(titleBlock.style.align === 'center' && titleBlock.style.weight === 'bold', 'extracted title alignment/weight were not passed through');
const headingBlock = model.blocks.find((block) => block.kind === 'heading');
check(headingBlock.style.size === 1.45 && headingBlock.style.spaceBefore === 1.5, 'extracted heading style was not passed through');
// No extraction style -> kind fallback (§4.3 rule 2).
const authorsBlock = model.blocks.find((block) => block.kind === 'authors');
check(authorsBlock.style.align === 'center' && authorsBlock.style.size === 1.0, `authors fallback style is ${JSON.stringify(authorsBlock.style)}`);
const captionBlock = model.blocks.find((block) => block.id === 'b0018');
check(captionBlock.style.size === 0.82 && captionBlock.style.align === 'center' && captionBlock.style.italic === true, 'caption fallback style is wrong');
const untranslatedBlock = model.blocks.find((block) => block.id === 'b0007');
check(untranslatedBlock.style.align === 'justify', 'paragraph fallback alignment must be justify');
// Invalid extraction values are clamped/completed (rule 1), never trusted.
const hostileBlock = model.blocks.find((block) => block.id === 'b0020');
check(hostileBlock.style.size === 2.6, `hostile size not clamped: ${hostileBlock.style.size}`);
check(hostileBlock.style.weight === 'normal', 'invalid weight must fall back');
check(hostileBlock.style.italic === false, 'non-boolean italic must fall back');
check(hostileBlock.style.align === 'justify', 'invalid align must fall back to the paragraph style');
check(hostileBlock.style.firstIndent === 0 && hostileBlock.style.leftIndent === 8, 'out-of-range indents were not clamped');
check(hostileBlock.style.lineHeight === 2.4, 'lineHeight was not clamped');
check(hostileBlock.style.spaceBefore === 0 && hostileBlock.style.spaceAfter === 4, 'spacing was not clamped');
check(hostileBlock.style.listKind === 'none', 'invalid listKind must fall back');
// Host detection fills a missing list marker (rule 3).
const listBlock = model.blocks.find((block) => block.id === 'b0008');
check(listBlock.style.listKind === 'bullet' && listBlock.style.listMarker === '•', `list fallback is ${JSON.stringify(listBlock.style)}`);
// Contract §4.3 rule 3: list recognition is a paragraph/other whitelist. The
// extraction style of the title/heading below deliberately claims ordered list
// markers; the host must strip them (a "2." title is an ordinal, not a list).
check(titleBlock.style.listKind === 'none' && titleBlock.style.listMarker === '', `title must not be a list: ${JSON.stringify(titleBlock.style)}`);
check(headingBlock.style.listKind === 'none' && headingBlock.style.listMarker === '', `heading must not be a list: ${JSON.stringify(headingBlock.style)}`);
for (const block of model.blocks) {
  if (block.kind === 'paragraph' || block.kind === 'other') continue;
  check(block.style.listKind === 'none', `${block.kind} block ${block.id} must not have listKind ${block.style.listKind}`);
  check(block.style.listMarker === '', `${block.kind} block ${block.id} must not have listMarker ${block.style.listMarker}`);
}

/* ------------------------------------------------------------------ */
/* 5. Sentences / pairs coverage                                       */
/* ------------------------------------------------------------------ */

const sentenceBearing = model.blocks.filter((block) => SENTENCE_KINDS.has(block.kind));
check(sentenceBearing.length > 0, 'no sentence-bearing blocks');
const sentenceIdSet = new Set(alignment.sentences.map((sentence) => sentence.id));
for (const block of sentenceBearing) {
  check(block.sentences && Array.isArray(block.sentences.source) && Array.isArray(block.sentences.target), `${block.id} misses sentences`);
  check(Array.isArray(block.pairs), `${block.id} misses pairs`);
  for (const sentence of [...block.sentences.source, ...block.sentences.target]) {
    check(typeof sentence.id === 'string' && sentence.id.length > 0, `${block.id} sentence id is missing`);
    check(typeof sentence.text === 'string', `${block.id} sentence text is missing`);
    check(sentenceIdSet.has(sentence.id), `${block.id} sentence ${sentence.id} is not an alignment-v2 sentence`);
  }
  if (block.untranslated) {
    check(block.pairs.length === 0, `${block.id} is untranslated but carries pairs`);
    continue;
  }
  const coveredSource = [];
  const coveredTarget = [];
  for (const pair of block.pairs) {
    check(typeof pair.id === 'string' && pair.id.length > 0, `${block.id} pair id is missing`);
    check(['1:1', '1:N', 'N:M', 'unpaired'].includes(pair.kind), `${block.id} pair kind ${pair.kind}`);
    check(typeof pair.approximate === 'boolean', `${block.id} pair approximate is not boolean`);
    check(typeof pair.untranslated === 'boolean', `${block.id} pair untranslated is not boolean`);
    coveredSource.push(...pair.source);
    coveredTarget.push(...pair.target);
  }
  // Every sentence of the block is covered by its pairs exactly once.
  assert.deepEqual(
    coveredSource.slice().sort(),
    block.sentences.source.map((sentence) => sentence.id).sort(),
    `${block.id} source sentences are not covered exactly once by pairs`,
  );
  assert.deepEqual(
    coveredTarget.slice().sort(),
    block.sentences.target.map((sentence) => sentence.id).sort(),
    `${block.id} target sentences are not covered exactly once by pairs`,
  );
}
// Title/abstract pairs come from the dedicated alignment front blocks.
check(titleBlock.sentences.source.length === 1 && titleBlock.pairs.length === 1, 'title sentences/pairs are not mapped from front:title');
check(titleBlock.sentences.source[0].text === 'A Study of Things', `title sentence text is ${titleBlock.sentences.source[0]?.text}`);
const abstractBlock = model.blocks.find((block) => block.kind === 'abstract');
check(abstractBlock.sentences.source.length === 2 && abstractBlock.pairs.length === 2, 'abstract sentences/pairs are not mapped from front:abstract');
check(abstractBlock.approx === false, 'matching sentence counts must not be approximate');
// Untranslated block: honest flags, no fabricated pair.
check(untranslatedBlock.untranslated === true, 'untranslated block was not flagged');
check(untranslatedBlock.sentences.source.length === 1 && untranslatedBlock.sentences.target.length === 0, 'untranslated block sentences are wrong');
check(untranslatedBlock.pairs.length === 0, 'untranslated block must not carry pairs');
// Non-text blocks never get sentences.
for (const kind of NON_TEXT_KINDS) {
  const block = model.blocks.find((entry) => entry.kind === kind);
  check(block, `missing ${kind} block`);
  check(block.sentences.source.length === 0 && block.sentences.target.length === 0, `${kind} block must not carry sentences`);
  check(block.pairs.length === 0, `${kind} block must not carry pairs`);
  check(block.approx === false && block.untranslated === false, `${kind} block flags are wrong`);
}

/* ------------------------------------------------------------------ */
/* 6. Kind-specific payloads                                           */
/* ------------------------------------------------------------------ */

const figureBlock = model.blocks.find((block) => block.id === 'b0009');
check(figureBlock.asset?.url.includes('/paper-translator/api/file?job=paper-test'), `figure asset url is ${figureBlock.asset?.url}`);
check(figureBlock.asset.url.includes('assets%2Flocked%2Fasset-001-fig-001.png') || figureBlock.asset.url.includes('assets/locked/asset-001-fig-001.png'), 'figure asset must use the locked manifest image');
check(figureBlock.asset.width === 100 && figureBlock.asset.height === 80 && figureBlock.asset.rotation === 0, 'figure asset metadata is wrong');
check(figureBlock.captionSource.startsWith('Figure 1: A thing.'), 'figure captionSource is wrong');
check(figureBlock.captionTarget.startsWith('图 1：一个事物。'), 'figure captionTarget is wrong');
check(figureBlock.source === '' && figureBlock.target === '', 'figure block must not carry source/target text');
const tableBlock = model.blocks.find((block) => block.id === 'b0016');
check(tableBlock.asset?.url.includes('asset-002-tab-001.png'), 'table asset must use the locked manifest image');
check(tableBlock.captionTarget === '表 1：结果。', 'table captionTarget is wrong');
const equationBlock = model.blocks.find((block) => block.kind === 'equation');
check(equationBlock.latex === 'E=mc^2', 'equation latex is wrong');
check(equationBlock.eqNumber === '1', 'equation number is wrong');
check(equationBlock.eqImage.includes('assets%2Feq_b0011.png') || equationBlock.eqImage.includes('assets/eq_b0011.png'), 'equation image url is wrong');
check(equationBlock.source === '' && equationBlock.target === '', 'equation block must not carry source/target text');
const codeBlock = model.blocks.find((block) => block.kind === 'code');
check(codeBlock.text.includes('\n') && codeBlock.codeLang === 'python', 'code block payload is wrong');
check(codeBlock.source === '' && codeBlock.target === '', 'code block must not carry source/target text');
const footnoteBlock = model.blocks.find((block) => block.kind === 'footnote');
check(footnoteBlock.marker === '1' && footnoteBlock.text.startsWith('See https://'), 'footnote payload is wrong');
const referenceBlock = model.blocks.find((block) => block.kind === 'reference');
check(referenceBlock.source.startsWith('[1] A. Author.'), 'reference source is wrong');
const otherBlock = model.blocks.find((block) => block.id === 'b0004');
check(otherBlock.kind === 'other' && otherBlock.source.startsWith('arXiv:'), 'front_matter was not mapped to other');
const headingEntry = model.blocks.find((block) => block.kind === 'heading');
check(headingEntry.level === 1 && headingEntry.number === '1', 'heading level/number are wrong');

/* ------------------------------------------------------------------ */
/* 7. Determinism + no HTML injection                                  */
/* ------------------------------------------------------------------ */

assert.deepEqual(model, modelAgain, 'buildReaderV2 is not deterministic');
const serialized = JSON.stringify(model);
check(!serialized.includes('<script'), 'model must not contain script HTML');
check(!serialized.includes('innerHTML'), 'model must not build HTML');
// Text is data: hostile markup survives byte-for-byte so the renderer escapes it.
check(hostileBlock.source === '<img src=x onerror=alert(1)> plain source.', 'source text must not be HTML-escaped or stripped by the host');
check(hostileBlock.target === '纯源文。', 'target text must be passed through as plain data');
check(!Object.values(model).some((value) => typeof value === 'string' && /<[a-z][^>]*>/i.test(value) && /innerHTML|onerror=/i.test(value)), 'model carries generated HTML');

/* ------------------------------------------------------------------ */
/* 8. Alignment failure: text renders, sentences empty + warning       */
/* ------------------------------------------------------------------ */

const noAlignment = buildReaderV2({
  extraction,
  translations,
  manifest,
  jobId: 'paper-no-alignment',
  sourceName: '',
  alignment: null,
  legacyAlignment: null,
});
check(noAlignment.version === 2, 'model without alignment must stay v2');
check(noAlignment.warnings.length === 1 && /alignment/i.test(noAlignment.warnings[0]), `alignment warning missing: ${JSON.stringify(noAlignment.warnings)}`);
check(noAlignment.blocks.find((block) => block.id === 'b0006').source.startsWith('First sentence here.'), 'text must still render without alignment');
check(noAlignment.blocks.every((block) => block.sentences.source.length === 0 && block.sentences.target.length === 0), 'no sentences may be invented without alignment');
check(noAlignment.blocks.every((block) => block.pairs.length === 0), 'no pairs may be invented without alignment');
check(noAlignment.alignment === null, 'legacy alignment field must be null when absent');

/* ------------------------------------------------------------------ */
/* 9. Older extraction without block styles                            */
/* ------------------------------------------------------------------ */

const legacyExtraction = {
  source: { page_count: 1, title: 'Old Paper', abstract: 'Old abstract.' },
  blocks: [
    { id: 'b0001', kind: 'title', page: 1, text: 'Old Paper' },
    { id: 'b0002', kind: 'heading', page: 1, level: 2, text: '2 Methods' },
    { id: 'b0003', kind: 'paragraph', page: 1, text: 'Body text only.' },
  ],
};
const legacyModel = buildReaderV2({
  extraction: legacyExtraction,
  translations: { meta: { title: '旧论文', abstract: '旧摘要。' }, blocks: { b0003: '仅正文。' } },
  manifest: { assets: [] },
  jobId: 'paper-legacy',
});
check(legacyModel.warnings.some((warning) => /style/i.test(warning)), `legacy extraction warning missing: ${JSON.stringify(legacyModel.warnings)}`);
for (const block of legacyModel.blocks) checkStyle(block.style, block.id, 'legacy model');
check(legacyModel.blocks.find((block) => block.id === 'b0002').style.size === 1.2, 'legacy heading level-2 fallback size must be 1.2');
check(legacyModel.blocks.find((block) => block.id === 'b0003').style.align === 'justify', 'legacy paragraph fallback alignment must be justify');

/* ------------------------------------------------------------------ */
/* 10. Synthetic front blocks for metadata-only extractions            */
/* ------------------------------------------------------------------ */

const metadataOnly = buildReaderV2({
  extraction: {
    source: { page_count: 2, title: 'Metadata Title', abstract: 'Metadata abstract.', authors: ['C. Author'] },
    blocks: [{ id: 'b0001', kind: 'heading', page: 2, level: 1, text: '1 Intro' }],
  },
  translations: { meta: { title: '元数据标题', abstract: '元数据摘要。' }, blocks: {} },
  manifest: { assets: [] },
  jobId: 'paper-metadata',
});
check(metadataOnly.blocks[0].kind === 'title' && metadataOnly.blocks[0].source === 'Metadata Title', 'synthetic title front block missing');
check(metadataOnly.blocks[1].kind === 'authors', 'synthetic authors front block missing');
check(metadataOnly.blocks[2].kind === 'abstract', 'synthetic abstract front block missing');
check(metadataOnly.blocks[0].target === '元数据标题', 'synthetic title target must use translations.meta.title');
check(metadataOnly.blocks[2].target === '元数据摘要。', 'synthetic abstract target must use translations.meta.abstract');
check(metadataOnly.title === '元数据标题', 'top-level title must prefer the translated title');

/* ------------------------------------------------------------------ */
/* 11. inferBlockStyle / detectListMarker exports                      */
/* ------------------------------------------------------------------ */

assert.deepEqual(inferBlockStyle('title'), inferBlockStyle('title'));
check(inferBlockStyle('title').size === 1.9 && inferBlockStyle('title').align === 'center' && inferBlockStyle('title').weight === 'bold', 'title inference is wrong');
check(inferBlockStyle('authors').align === 'center', 'authors inference is wrong');
check(inferBlockStyle('abstract').lineHeight === 1.65 && inferBlockStyle('abstract').align === 'left', 'abstract inference is wrong');
for (const [level, size, spaceBefore] of [[1, 1.45, 1.6], [2, 1.2, 1.2], [3, 1.05, 0.9], [4, 1.0, 0.7]]) {
  const style = inferBlockStyle('heading', level);
  check(style.size === size && style.weight === 'bold' && style.spaceBefore === spaceBefore, `heading level ${level} inference is ${JSON.stringify(style)}`);
}
check(inferBlockStyle('heading', 99).size === 1.0, 'heading levels must clamp to 4');
check(inferBlockStyle('paragraph').align === 'justify', 'paragraph inference is wrong');
check(inferBlockStyle('caption').italic === true && inferBlockStyle('caption').align === 'center', 'caption inference is wrong');
check(inferBlockStyle('reference').size === 0.8, 'reference inference is wrong');
check(inferBlockStyle('footnote').size === 0.78, 'footnote inference is wrong');
check(inferBlockStyle('equation').align === 'center', 'equation inference is wrong');
check(inferBlockStyle('figure').align === 'center' && inferBlockStyle('table').align === 'center', 'float inference is wrong');
check(inferBlockStyle('other').size === 1.0, 'other inference is wrong');

for (const [text, expectedKind, expectedMarker] of [
  ['• bullet', 'bullet', '•'],
  ['▪ square bullet', 'bullet', '▪'],
  ['— em dash bullet', 'bullet', '—'],
  ['1. ordered', 'ordered', '1.'],
  ['2) ordered', 'ordered', '2)'],
  ['(3) ordered', 'ordered', '(3)'],
  ['a. ordered', 'ordered', 'a.'],
  ['(a) ordered', 'ordered', '(a)'],
  ['plain paragraph text', 'none', ''],
  ['P. Sharma, U. S. Prashanth', 'none', ''],
  ['A. Author. A paper.', 'none', ''],
  ['', 'none', ''],
]) {
  const detected = detectListMarker(text);
  check(detected.listKind === expectedKind, `detectListMarker(${JSON.stringify(text)}) kind=${detected.listKind}`);
  check(detected.listMarker === expectedMarker, `detectListMarker(${JSON.stringify(text)}) marker=${detected.listMarker}`);
}

console.log(`test_document: PASS (${checks} checks)`);
