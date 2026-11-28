/**
 * PT-15 §4.1 unit tests: note-scoped article access.
 *
 *   node tools/test_article.mjs
 *
 * Pure functions only: a hand-built synthetic ReaderModelV2 (11 blocks, 4 pages,
 * source/target sentences + pairs, Chinese target, non-text blocks) exercises
 * the article index, every segmentForSeed match priority, bounded read
 * pagination, two-side search (case/whitespace insensitive), the outline, the
 * strict UTF-8 prompt budget, null tolerance and the four agent tool definitions.
 *
 * No DSH Host, no job directory, no `.dsh-paper-translator` state is touched.
 */
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import {
  ARTICLE_CONTEXT_BUDGET,
  ARTICLE_CONTEXT_HEADER,
  ARTICLE_TOOL_NAMES,
  articleOutline,
  articleRead,
  articleSearch,
  buildArticleContext,
  buildArticleIndex,
  segmentForSeed,
} from '../lib/article.js';
import { articleToolDefinitions } from '../lib/note-article-tools.js';

let checks = 0;
function check(condition, message) {
  checks += 1;
  if (!condition) throw new Error(`test_article: ${message}`);
}

const byteLength = (text) => Buffer.byteLength(text, 'utf8');
const padSentence = 'Padding sentence. ';

/* ------------------------------------------------------------------ */
/* Synthetic reader model (ReaderModelV2 shape, both sides + pairs)    */
/* ------------------------------------------------------------------ */

const longBlockSource = 'We evaluate seven open models and four closed models on a controlled multi-document question answering task. '
  + padSentence.repeat(250)
  + 'The needle phrase sits in the middle of a long block. '
  + 'Trailing sentence. '.repeat(250);

const reader = {
  version: 2,
  jobId: 'paper-test-article',
  docId: 'doc-testarticle001',
  title: '长上下文研究',
  sourceTitle: 'A Study of Long Context',
  sourceLang: 'en',
  targetLang: 'zh-CN',
  counts: { pages: 4, blocks: 11, figures: 1, tables: 0, equations: 1 },
  blocks: [
    {
      id: 'b0001',
      kind: 'title',
      page: 1,
      source: 'A Study of Long Context',
      target: '长上下文研究',
      sentences: { source: [{ id: 's0001', text: 'A Study of Long Context' }], target: [{ id: 't0001', text: '长上下文研究' }] },
      pairs: [{ id: 'p0001', source: ['s0001'], target: ['t0001'] }],
    },
    {
      id: 'b0002',
      kind: 'abstract',
      page: 1,
      source: 'Large language models process long input contexts. We study how they use information at different positions.',
      target: '大语言模型处理长输入上下文。我们研究它们如何利用不同位置的信息。',
      sentences: {
        source: [
          { id: 's0002', text: 'Large language models process long input contexts.' },
          { id: 's0003', text: 'We study how they use information at different positions.' },
        ],
        target: [
          { id: 't0002', text: '大语言模型处理长输入上下文。' },
          { id: 't0003', text: '我们研究它们如何利用不同位置的信息。' },
        ],
      },
      pairs: [
        { id: 'p0002', source: ['s0002'], target: ['t0002'] },
        { id: 'p0003', source: ['s0003'], target: ['t0003'] },
      ],
    },
    {
      id: 'b0003',
      kind: 'heading',
      page: 1,
      level: 1,
      source: '1 Introduction',
      target: '1 引言',
      sentences: { source: [{ id: 's0004', text: '1 Introduction' }], target: [{ id: 't0004', text: '1 引言' }] },
      pairs: [{ id: 'p0004', source: ['s0004'], target: ['t0004'] }],
    },
    {
      id: 'b0004',
      kind: 'paragraph',
      page: 2,
      source: 'The key finding is that language models use the beginning and the end of the input context best. '
        + 'Performance drops sharply when the relevant information is placed in the middle. '
        + 'This effect is consistent across model families and context lengths.',
      target: '关键发现是语言模型最善于利用输入上下文的开头和结尾。当相关信息位于中间时，性能会急剧下降。这一效应在不同模型系列与上下文长度上保持一致。',
      sentences: {
        source: [
          { id: 's0005', text: 'The key finding is that language models use the beginning and the end of the input context best.' },
          { id: 's0006', text: 'Performance drops sharply when the relevant information is placed in the middle.' },
          { id: 's0007', text: 'This effect is consistent across model families and context lengths.' },
        ],
        target: [
          { id: 't0005', text: '关键发现是语言模型最善于利用输入上下文的开头和结尾。' },
          { id: 't0006', text: '当相关信息位于中间时，性能会急剧下降。' },
          { id: 't0007', text: '这一效应在不同模型系列与上下文长度上保持一致。' },
        ],
      },
      pairs: [
        { id: 'p0005', source: ['s0005'], target: ['t0005'] },
        { id: 'p0006', source: ['s0006'], target: ['t0006'] },
        { id: 'p0007', source: ['s0007'], target: ['t0007'] },
      ],
    },
    {
      id: 'b0005',
      kind: 'figure',
      page: 2,
      source: '',
      target: '',
      captionSource: 'Figure 1: Accuracy versus position of the relevant information.',
      captionTarget: '图 1：准确率与相关信息位置的关系。',
      sentences: { source: [], target: [] },
      pairs: [],
    },
    {
      id: 'b0006',
      kind: 'heading',
      page: 2,
      level: 2,
      source: '2.1 Experimental setup',
      target: '2.1 实验设置',
      sentences: { source: [{ id: 's0008', text: '2.1 Experimental setup' }], target: [{ id: 't0008', text: '2.1 实验设置' }] },
      pairs: [{ id: 'p0008', source: ['s0008'], target: ['t0008'] }],
    },
    {
      id: 'b0007',
      kind: 'paragraph',
      page: 3,
      source: longBlockSource,
      target: '',
      sentences: { source: [{ id: 's0009', text: 'We evaluate seven open models and four closed models on a controlled multi-document question answering task.' }], target: [] },
      pairs: [],
    },
    {
      id: 'b0008',
      kind: 'equation',
      page: 3,
      source: '',
      target: '',
      latex: 'E = mc^2',
      sentences: { source: [], target: [] },
      pairs: [],
    },
    {
      id: 'b0009',
      kind: 'heading',
      page: 4,
      level: 1,
      source: '3 Results',
      target: '3 结果',
      sentences: { source: [{ id: 's0010', text: '3 Results' }], target: [{ id: 't0010', text: '3 结果' }] },
      pairs: [{ id: 'p0010', source: ['s0010'], target: ['t0010'] }],
    },
    {
      id: 'b0010',
      kind: 'code',
      page: 4,
      source: '',
      target: '',
      text: 'print("long context")',
      codeLang: 'python',
      sentences: { source: [], target: [] },
      pairs: [],
    },
    {
      id: 'b0011',
      kind: 'paragraph',
      page: 4,
      source: 'The retrieval baseline outperforms the model on every position.',
      target: '检索基线在每一个位置上都优于该模型。',
      sentences: {
        source: [{ id: 's0011', text: 'The retrieval baseline outperforms the model on every position.' }],
        target: [{ id: 't0011', text: '检索基线在每一个位置上都优于该模型。' }],
      },
      pairs: [{ id: 'p0011', source: ['s0011'], target: ['t0011'] }],
    },
  ],
};

const index = buildArticleIndex(reader, { docId: 'doc-testarticle001', jobId: 'paper-test-article' });

/* ------------------------------------------------------------------ */
/* 1. buildArticleIndex                                                */
/* ------------------------------------------------------------------ */

checks += 1;
assert.equal(index.version, 1, 'index version must be 1');
assert.equal(index.title, '长上下文研究', 'title must come from the reader title');
assert.equal(index.sourceTitle, 'A Study of Long Context');
assert.equal(index.sourceLang, 'en');
assert.equal(index.targetLang, 'zh-CN');
assert.equal(index.pages, 4, 'index pages must come from reader.counts.pages');
assert.equal(index.blockCount, 11, 'index blockCount must count reader blocks');
assert.equal(index.docId, 'doc-testarticle001');
assert.equal(index.jobId, 'paper-test-article');
assert.equal(index.order.length, 11);
check(index.byId instanceof Map, 'byId must be a Map');
assert.equal(index.byId.size, 11);
assert.equal(index.byId.get('b0004').page, 2);
assert.equal(index.byId.get('b0004').kind, 'paragraph');
assert.ok(index.byId.get('b0004').source.startsWith('The key finding'), 'block source text must be indexed');
assert.ok(index.byId.get('b0004').target.startsWith('关键发现'), 'block target text must be indexed');
check(index.sentences instanceof Map, 'sentences must be a Map');
assert.equal(index.sentences.get('s0006').blockId, 'b0004');
assert.equal(index.sentences.get('s0006').side, 'source');
assert.equal(index.sentences.get('t0006').side, 'target');
assert.equal(index.sentences.size, 21, `sentences map size is ${index.sentences.size}`);
check(index.pairs instanceof Map, 'pairs must be a Map');
assert.equal(index.pairs.get('p0006').blockId, 'b0004');
assert.deepEqual(index.pairs.get('p0006').target, ['t0006']);
assert.deepEqual(index.pairsBySentence.get('s0006'), ['p0006'], 'pairs must be reachable from their sentences');
// Per-block sentences/pairs keep the reader payload intact.
assert.equal(index.byId.get('b0004').sentences.source.length, 3);
assert.equal(index.byId.get('b0004').pairs.length, 3);
// Non-text blocks are still reachable: captions/latex/code become searchable text.
assert.ok(index.byId.get('b0005').source.includes('Figure 1'), 'figure caption must become source text');
assert.ok(index.byId.get('b0005').target.includes('图 1'), 'figure caption target must become target text');
assert.equal(index.byId.get('b0008').source, 'E = mc^2', 'equation latex must become source text');
assert.equal(index.byId.get('b0010').source, 'print("long context")', 'code text must become source text');
// Outline headings: heading/reference_heading blocks only, document order.
assert.equal(index.headings.length, 3, `headings are ${JSON.stringify(index.headings)}`);
assert.deepEqual(index.headings.map((heading) => heading.id), ['b0003', 'b0006', 'b0009']);
assert.deepEqual(index.headings.map((heading) => heading.level), [1, 2, 1]);
assert.deepEqual(index.headings.map((heading) => heading.page), [1, 2, 4]);
assert.equal(index.headings[0].text, '1 Introduction');

// Tolerant build: malformed blocks/fields are skipped, never thrown on.
const messy = buildArticleIndex({
  title: null,
  sourceTitle: 'Messy',
  blocks: [
    null,
    'not-a-block',
    { id: '', kind: 'paragraph', source: 'no id' },
    { id: 'b0001', kind: 'paragraph', page: '2', source: 'kept', target: null, sentences: 'bad', pairs: [{ id: '', source: null }] },
    { id: 'b0001', kind: 'other', source: 'duplicate id' },
    { id: 'b0002', kind: 'heading', page: 'not-a-number', level: 'x', source: 'Heading text', sentences: { source: [null, { id: 's0001', text: 'Heading text' }] } },
  ],
});
assert.equal(messy.blockCount, 2, 'only blocks with an id (first copy) are indexed');
assert.equal(messy.byId.get('b0001').source, 'kept', 'malformed target/sentences/pairs must degrade to empty');
assert.equal(messy.byId.get('b0001').page, 2);
assert.equal(messy.byId.get('b0001').sentences.source.length, 0);
assert.equal(messy.byId.get('b0001').pairs.length, 0);
assert.equal(messy.byId.get('b0002').page, null);
assert.equal(messy.headings.length, 1);
assert.equal(messy.headings[0].level, 1, 'a heading without a level defaults to 1');
assert.equal(messy.pages, 2, 'pages are derived from blocks when the reader does not declare them');

const noReaderIndex = buildArticleIndex(null);
assert.equal(noReaderIndex.version, 1);
assert.equal(noReaderIndex.blockCount, 0);
assert.equal(noReaderIndex.pages, 0);
check(noReaderIndex.byId instanceof Map && noReaderIndex.sentences instanceof Map, 'empty index must still expose Maps');
assert.deepEqual(noReaderIndex.headings, []);
assert.deepEqual(buildArticleIndex(undefined).blocks, []);

/* ------------------------------------------------------------------ */
/* 2. segmentForSeed: match priority + quote matching                  */
/* ------------------------------------------------------------------ */

function segmentText(segment) {
  return `${segment.sourceText}\n---\n${segment.targetText}`;
}

// (a) sentenceIds wins over every lower-priority field present in the seed.
const seedAll = {
  sentenceIds: ['s0006'],
  pairId: 'p0001',
  sentenceId: 's0001',
  blockId: 'b0001',
  page: 1,
  text: 'unmatched zzz quote',
};
const bySentenceIds = segmentForSeed(index, seedAll);
assert.equal(bySentenceIds.matchedBy, 'sentenceIds', 'sentenceIds must have the highest priority');
assert.deepEqual(bySentenceIds.blockIds, ['b0004']);
assert.deepEqual(bySentenceIds.pages, [2]);
assert.ok(bySentenceIds.sentenceIds.includes('s0006'));
assert.ok(bySentenceIds.sentenceIds.includes('t0006'), 'the paired counterpart sentence must enrich the slice');
assert.ok(bySentenceIds.pairIds.includes('p0006'));
assert.ok(bySentenceIds.sourceText.includes('Performance drops sharply'), 'source sentence text must be used');
assert.ok(bySentenceIds.targetText.includes('性能会急剧下降'), 'target counterpart text must be used');
assert.equal(bySentenceIds.bytes, byteLength(`${bySentenceIds.sourceText}\n${bySentenceIds.targetText}`));
check(bySentenceIds.bytes > 0, 'a matched segment must report bytes');

// (b) unknown sentenceIds fall through to pairId (reader without that alignment).
const byPairId = segmentForSeed(index, {
  sentenceIds: ['missing-sentence'],
  pairId: 'p0001',
  sentenceId: 's0001',
  blockId: 'b0001',
  page: 1,
});
assert.equal(byPairId.matchedBy, 'pairId');
assert.deepEqual(byPairId.blockIds, ['b0001']);
assert.deepEqual(byPairId.pages, [1]);
assert.ok(byPairId.sourceText.includes('A Study of Long Context'));
assert.ok(byPairId.targetText.includes('长上下文研究'));
assert.deepEqual(byPairId.sentenceIds, ['s0001', 't0001']);
assert.deepEqual(byPairId.pairIds, ['p0001']);

// (c) sentenceId wins over blockId/page.
const bySentenceId = segmentForSeed(index, { sentenceId: 's0009', blockId: 'b0001', page: 1, text: 'We evaluate' });
assert.equal(bySentenceId.matchedBy, 'sentenceId');
assert.deepEqual(bySentenceId.blockIds, ['b0007']);
assert.deepEqual(bySentenceId.pages, [3]);
assert.ok(bySentenceId.sourceText.startsWith('We evaluate seven open models'));
assert.equal(bySentenceId.targetText, '', 'an untranslated sentence keeps an empty target');
assert.deepEqual(bySentenceId.pairIds, []);

// (d) blockId wins over page and text.
const byBlockId = segmentForSeed(index, { blockId: 'b0003', page: 2, text: 'We evaluate' });
assert.equal(byBlockId.matchedBy, 'blockId');
assert.deepEqual(byBlockId.blockIds, ['b0003']);
assert.deepEqual(byBlockId.pages, [1], 'pages come from the matched block, not the seed field');
assert.ok(byBlockId.sourceText.includes('1 Introduction'));
assert.ok(byBlockId.targetText.includes('1 引言'));
assert.ok(byBlockId.sentenceIds.includes('s0004'));

// blockIds array is accepted (still matchedBy blockId).
const byBlockIds = segmentForSeed(index, { blockIds: ['b0001', 'b0002'] });
assert.equal(byBlockIds.matchedBy, 'blockId');
assert.deepEqual(byBlockIds.blockIds, ['b0001', 'b0002']);
assert.equal(byBlockIds.bytes, byteLength(`${byBlockIds.sourceText}\n${byBlockIds.targetText}`));

// (e) page wins over the quoted text.
const byPage = segmentForSeed(index, { page: 2, text: 'We evaluate seven open models' });
assert.equal(byPage.matchedBy, 'page');
assert.deepEqual(byPage.blockIds, ['b0004', 'b0005', 'b0006']);
assert.deepEqual(byPage.pages, [2]);

// (f) quote (via the reader selection `text` field, case/whitespace insensitive).
const byQuote = segmentForSeed(index, { text: 'LANGUAGE   models\nuse the beginning' });
assert.equal(byQuote.matchedBy, 'quote');
assert.deepEqual(byQuote.blockIds, ['b0004']);
assert.ok(byQuote.sourceText.includes('The key finding'), 'a quote hit returns the containing block context');
assert.ok(byQuote.targetText.includes('关键发现'), 'a quote hit returns the containing block translation');
assert.ok(byQuote.sentenceIds.includes('s0005'));

// quote (via the older `quote` field) exactly matching a title block.
const byExactQuote = segmentForSeed(index, { quote: 'A Study of Long Context' });
assert.equal(byExactQuote.matchedBy, 'quote');
assert.deepEqual(byExactQuote.blockIds, ['b0001']);

// (g) a quote that spans two blocks is matched across the document.
const spanningQuote = 'Long Context Large language models process long input contexts.';
const bySpanningQuote = segmentForSeed(index, { text: spanningQuote });
assert.equal(bySpanningQuote.matchedBy, 'quote');
assert.deepEqual(bySpanningQuote.blockIds, ['b0001', 'b0002'], 'a multi-block quote must return every touched block');

// (h) a quote found only on the target side returns target block context.
const byTargetQuote = segmentForSeed(index, { text: '大语言模型处理长输入上下文' });
assert.equal(byTargetQuote.matchedBy, 'quote');
assert.deepEqual(byTargetQuote.blockIds, ['b0002']);
assert.ok(byTargetQuote.targetText.includes('我们研究它们如何利用不同位置的信息'));

// (i) a bare string seed is treated as quoted text.
const byStringSeed = segmentForSeed(index, 'A Study of Long Context');
assert.equal(byStringSeed.matchedBy, 'quote');
assert.deepEqual(byStringSeed.blockIds, ['b0001']);

// (j) unmatched / missing seeds return the empty `none` segment (never throw).
for (const seed of [
  { text: 'zzz this text does not appear in the article zzz' },
  { quote: '' },
  {},
  null,
  undefined,
  { sentenceIds: 'not-an-array', pairId: 42, page: 'x' },
]) {
  const segment = segmentForSeed(index, seed);
  assert.equal(segment.matchedBy, 'none', `unmatched seed ${JSON.stringify(seed)} must be "none"`);
  assert.deepEqual(segment.blockIds, []);
  assert.deepEqual(segment.pages, []);
  assert.deepEqual(segment.sentenceIds, []);
  assert.deepEqual(segment.pairIds, []);
  assert.equal(segment.sourceText, '');
  assert.equal(segment.targetText, '');
  assert.equal(segment.bytes, 0);
}
assert.equal(segmentForSeed(null, { blockId: 'b0001' }).matchedBy, 'none');
assert.equal(segmentForSeed(undefined, null).matchedBy, 'none');

/* ------------------------------------------------------------------ */
/* 3. articleRead: pagination, next, limit, byte budget                */
/* ------------------------------------------------------------------ */

const readDefault = articleRead(index);
assert.equal(readDefault.blocks.length, 3, 'default read returns 3 blocks');
assert.deepEqual(readDefault.blocks.map((block) => block.id), ['b0001', 'b0002', 'b0003']);
assert.deepEqual(readDefault.next, { blockId: 'b0004' });
assert.equal(readDefault.total, 11, 'total is the whole article block count');
check(readDefault.bytes > 0, 'read must report bytes');
assert.equal(readDefault.truncated, true, 'truncated mirrors "more blocks remain"');
assert.ok(Array.isArray(readDefault.blocks[1].sentences.source), 'read blocks carry sentence ids/text');

const readLimit1 = articleRead(index, { limit: 1 });
assert.deepEqual(readLimit1.blocks.map((block) => block.id), ['b0001']);
assert.deepEqual(readLimit1.next, { blockId: 'b0002' });

const readFromBlock = articleRead(index, { blockId: 'b0007', limit: 2 });
assert.deepEqual(readFromBlock.blocks.map((block) => block.id), ['b0007']);
assert.deepEqual(readFromBlock.next, { blockId: 'b0008' });
assert.equal(readFromBlock.truncated, true);
// The returned block carries only a source side: bytes is that exact size.
assert.equal(readFromBlock.bytes, byteLength(readFromBlock.blocks[0].source));

const readFromPage = articleRead(index, { page: 3, limit: 1 });
assert.deepEqual(readFromPage.blocks.map((block) => block.id), ['b0007']);
assert.deepEqual(readFromPage.next, { blockId: 'b0008' });

const readFromOrdinal = articleRead(index, { from: 2, limit: 1 });
assert.deepEqual(readFromOrdinal.blocks.map((block) => block.id), ['b0003']);
const readFromId = articleRead(index, { from: 'b0006', limit: 1 });
assert.deepEqual(readFromId.blocks.map((block) => block.id), ['b0006']);

// limit clamps: 0/negative -> 1, huge -> READ_MAX_LIMIT (20).
assert.equal(articleRead(index, { limit: 0 }).blocks.length, 1);
assert.equal(articleRead(index, { limit: -5 }).blocks.length, 1);
assert.equal(articleRead(index, { limit: 999 }).blocks.length, 6, 'the batch byte budget stops the read before the oversized block');
assert.deepEqual(articleRead(index, { limit: 999 }).next, { blockId: 'b0007' });

// The batch byte budget stops a read even below the requested limit: one
// oversized block is still returned alone, with `next` naming the following one.
const bigBatch = articleRead(index, { blockId: 'b0007', limit: 20 });
assert.equal(bigBatch.blocks.length, 1, 'an oversized block ends the batch alone');
assert.ok(bigBatch.bytes > 8000, 'the returned block is larger than the batch byte budget');
assert.deepEqual(bigBatch.next, { blockId: 'b0008' });

// Unknown start / page past the end return an empty batch, not an error.
for (const options of [{ blockId: 'b9999' }, { page: 99 }, { from: 'b9999' }]) {
  const read = articleRead(index, options);
  assert.deepEqual(read.blocks, []);
  assert.equal(read.next, null);
  assert.equal(read.total, 11);
  assert.equal(read.truncated, false);
}
// Walking `next.blockId` covers every block exactly once, in document order.
const walked = [];
let cursor = articleRead(index, { limit: 2 });
while (cursor.blocks.length) {
  walked.push(...cursor.blocks.map((block) => block.id));
  if (!cursor.next) break;
  cursor = articleRead(index, { blockId: cursor.next.blockId, limit: 2 });
}
assert.deepEqual(walked, index.order, 'reading through next.blockId must cover the document in order');
assert.equal(cursor.next, null);
assert.equal(cursor.truncated, false);

// Null tolerance.
for (const value of [null, undefined, {}, { blocks: 'nope' }]) {
  const read = articleRead(value);
  assert.deepEqual(read.blocks, []);
  assert.equal(read.next, null);
  assert.equal(read.total, 0);
  assert.equal(read.truncated, false);
  assert.equal(read.bytes, 0);
}
assert.deepEqual(articleRead(index, null).blocks.map((block) => block.id), ['b0001', 'b0002', 'b0003']);

/* ------------------------------------------------------------------ */
/* 4. articleSearch: both sides, normalisation, snippets, sentenceIds  */
/* ------------------------------------------------------------------ */

const searchLower = articleSearch(index, 'long context');
const searchUpper = articleSearch(index, 'LONG CONTEXT');
assert.equal(searchLower.total, searchUpper.total, 'search must be case-insensitive');
check(searchLower.total >= 2, `"long context" must hit several blocks (${searchLower.total})`);
check(searchLower.hits.length > 0, 'search must return hits');
assert.ok(searchLower.hits.every((hit) => ['source', 'target'].includes(hit.side)));
assert.ok(searchLower.hits.every((hit) => typeof hit.blockId === 'string' && index.byId.has(hit.blockId)));
assert.ok(searchLower.hits.every((hit) => Number.isFinite(hit.page)));
assert.ok(searchLower.hits.every((hit) => typeof hit.kind === 'string' && hit.kind.length > 0));
assert.ok(searchLower.hits.every((hit) => typeof hit.snippet === 'string' && hit.snippet.length > 0));
assert.ok(searchLower.hits.every((hit) => Array.isArray(hit.sentenceIds)));
const titleHit = searchLower.hits.find((hit) => hit.blockId === 'b0001' && hit.side === 'source');
check(Boolean(titleHit), 'the title block source must be searchable');

// Whitespace runs (including newlines) normalise to one space.
const searchSpaced = articleSearch(index, '  language\n\t models   ');
assert.equal(searchSpaced.query, 'language\n\t models', 'the query is echoed trimmed (internal whitespace kept)');
check(searchSpaced.total >= 2, 'whitespace-normalised search must hit multiple blocks');
assert.ok(searchSpaced.hits.every((hit) => /language models/i.test(hit.snippet)));

// Chinese target-side search + sentenceIds best effort.
const searchTarget = articleSearch(index, '上下文');
assert.ok(searchTarget.total >= 2, `Chinese target search must hit (${searchTarget.total})`);
assert.ok(searchTarget.hits.every((hit) => hit.side === 'target'), 'this query only exists on the target side');
const targetSentences = searchTarget.hits.flatMap((hit) => hit.sentenceIds);
assert.ok(targetSentences.length > 0, 'target-side hits must carry sentenceIds when alignment exists');
assert.ok(targetSentences.every((id) => index.sentences.has(id)));
assert.ok(searchTarget.hits.every((hit) => hit.snippet.includes('上下文')));

// sentenceIds point at the sentence containing the match.
const searchSentence = articleSearch(index, 'Performance drops');
assert.equal(searchSentence.total, 1);
assert.equal(searchSentence.hits[0].blockId, 'b0004');
assert.equal(searchSentence.hits[0].side, 'source');
assert.ok(searchSentence.hits[0].sentenceIds.includes('s0006'), `sentenceIds=${JSON.stringify(searchSentence.hits[0].sentenceIds)}`);
assert.ok(searchSentence.hits[0].sentenceIds.every((id) => index.sentences.has(id)));

// Non-text payloads are searchable (captions/latex/code).
const figureHit = articleSearch(index, 'Accuracy versus position');
assert.equal(figureHit.hits[0].blockId, 'b0005');
assert.equal(figureHit.hits[0].kind, 'figure');
const equationHit = articleSearch(index, 'mc^2');
assert.equal(equationHit.hits[0].blockId, 'b0008');
assert.equal(equationHit.hits[0].kind, 'equation');
const codeHit = articleSearch(index, 'print("long context")');
assert.equal(codeHit.hits[0].blockId, 'b0010');
assert.equal(codeHit.hits[0].kind, 'code');

// Mid-block match: snippet shows ±120 code points with ellipses on both sides.
const needleHit = articleSearch(index, 'needle phrase');
assert.equal(needleHit.total, 1);
const needleSnippet = needleHit.hits[0].snippet;
assert.ok(needleSnippet.startsWith('…'), `a middle-of-block snippet starts with an ellipsis: ${needleSnippet.slice(0, 30)}`);
assert.ok(needleSnippet.endsWith('…'), 'a middle-of-block snippet ends with an ellipsis');
assert.equal(needleSnippet.replace(/^…|…$/g, '').length, 240 + 'needle phrase'.length, 'the snippet is the match plus 120 code points on each side');
assert.equal(needleSnippet.length, 240 + 'needle phrase'.length + 2, 'both ellipses are present');

// limit caps hits but total stays honest; one hit per (block, side).
const limited = articleSearch(index, 'context', { limit: 2 });
assert.equal(limited.hits.length, 2);
assert.ok(limited.total > limited.hits.length, `total (${limited.total}) must exceed the limited hit count`);
assert.ok(articleSearch(index, 'context', { limit: 999 }).hits.length <= 40);
const allContextHits = articleSearch(index, 'context', { limit: 40 });
const contextKeys = allContextHits.hits.map((hit) => `${hit.blockId}:${hit.side}`);
assert.equal(new Set(contextKeys).size, contextKeys.length, 'hits must be unique per block/side');

// Misses and empty queries.
for (const query of ['zzz-not-in-the-article-zzz', '', '   ', null, undefined]) {
  const miss = articleSearch(index, query);
  assert.equal(miss.total, 0);
  assert.deepEqual(miss.hits, []);
}
assert.equal(articleSearch(null, 'context').total, 0);
assert.equal(articleSearch(index, 'context', { limit: 0 }).hits.length, 1);

/* ------------------------------------------------------------------ */
/* 5. articleOutline                                                   */
/* ------------------------------------------------------------------ */

const outline = articleOutline(index);
assert.equal(outline.title, '长上下文研究');
assert.equal(outline.sourceTitle, 'A Study of Long Context');
assert.equal(outline.pages, 4);
assert.equal(outline.blockCount, 11);
assert.equal(outline.headings.length, 3);
assert.deepEqual(outline.headings.map((heading) => heading.id), ['b0003', 'b0006', 'b0009']);
assert.deepEqual(outline.headings.map((heading) => heading.level), [1, 2, 1]);
assert.deepEqual(outline.headings.map((heading) => heading.page), [1, 2, 4]);
assert.equal(outline.headings[1].text, '2.1 Experimental setup');
assert.ok(outline.headings.every((heading) => typeof heading.text === 'string'));
const emptyOutline = articleOutline(null);
assert.equal(emptyOutline.title, '');
assert.equal(emptyOutline.pages, 0);
assert.equal(emptyOutline.blockCount, 0);
assert.deepEqual(emptyOutline.headings, []);
assert.deepEqual(articleOutline({}).headings, []);

/* ------------------------------------------------------------------ */
/* 6. buildArticleContext: header facts + strict UTF-8 budget          */
/* ------------------------------------------------------------------ */

function checkContext(result, budget) {
  check(result && typeof result === 'object', 'context must be an object');
  check(typeof result.text === 'string' && result.text.length > 0, 'context text must be non-empty');
  assert.equal(result.bytes, byteLength(result.text), 'context bytes must equal Buffer.byteLength(text)');
  check(result.bytes <= budget, `context bytes ${result.bytes} must not exceed the budget ${budget}`);
  assert.equal(typeof result.truncated, 'boolean');
  assert.ok(Array.isArray(result.blockIds));
  assert.ok(Array.isArray(result.pages));
}

// Default budget, a normal slice: full source + target, all required facts.
const slice = segmentForSeed(index, { blockId: 'b0004' });
const context = buildArticleContext(index, slice);
checkContext(context, ARTICLE_CONTEXT_BUDGET);
assert.equal(context.text.startsWith(ARTICLE_CONTEXT_HEADER), true, 'context must start with the exact header');
assert.ok(context.text.includes('文档: 长上下文研究（en → zh-CN，4 页 / 11 块）'), 'context must state title/lang/pages/blocks');
assert.ok(context.text.includes('本节点来源片段: block=b0004 page=2 matchedBy=blockId'), 'context must state the node slice');
assert.ok(context.text.includes(slice.sourceText), 'a short source excerpt must be included in full');
assert.ok(context.text.includes(slice.targetText), 'a short translation excerpt must be included in full');
assert.ok(context.text.includes('可用工具: article_segment'), 'tool line must be present');
for (const toolName of ARTICLE_TOOL_NAMES) {
  assert.ok(context.text.includes(toolName), `tool line must mention ${toolName}`);
}
assert.ok(context.text.includes('[[block:<blockId>]]'), 'block citation marker must be present');
assert.ok(context.text.includes('[ev:<evidenceId>]'), 'evidence citation marker must be present');
assert.ok(context.text.includes('[[file:<相对路径>]]'), 'file citation marker must be present');
assert.equal(context.truncated, false, 'a 2200-byte slice must not be marked truncated');
assert.deepEqual(context.blockIds, slice.blockIds);
assert.deepEqual(context.pages, slice.pages);
assert.ok(context.text.indexOf('可用工具:') > context.text.indexOf('原文:'), 'the source excerpt precedes the tool line');

// A huge slice is clipped on code-point boundaries and ends with the marker.
const bigSlice = segmentForSeed(index, { blockId: 'b0007' });
check(bigSlice.bytes > ARTICLE_CONTEXT_BUDGET, 'the fixture long block must exceed the default budget');
const bigContext = buildArticleContext(index, bigSlice);
checkContext(bigContext, ARTICLE_CONTEXT_BUDGET);
assert.equal(bigContext.truncated, true);
assert.ok(bigContext.text.endsWith('\n…[truncated]'), 'a clipped context must end with the truncation marker');
assert.equal(bigContext.bytes, ARTICLE_CONTEXT_BUDGET, 'a clipped context uses the whole budget exactly');
assert.ok(bigContext.text.includes('原文: '), 'the source label survives truncation');
assert.ok(bigContext.text.includes('可用工具: article_segment'), 'the tool line survives truncation');
assert.ok(bigContext.text.includes('引用原文用 [[block:<blockId>]]'), 'the citation line survives truncation');
// UTF-8 clipping never splits a multi-byte code point: the clipped text is valid.
assert.equal(Buffer.from(bigContext.text, 'utf8').toString('utf8'), bigContext.text);

// Custom budgets.
for (const budget of [600, 900, 1024]) {
  const built = buildArticleContext(index, bigSlice, { budget });
  checkContext(built, budget);
  assert.equal(built.truncated, true);
  assert.ok(built.text.endsWith('\n…[truncated]'));
}
const generous = buildArticleContext(index, bigSlice, { budget: 20000 });
checkContext(generous, 20000);
assert.equal(generous.truncated, false);
assert.ok(generous.text.includes(bigSlice.sourceText), 'a generous budget includes the whole source excerpt');

// No matched segment: the block still grounds the node and advertises the tools.
const noneContext = buildArticleContext(index, segmentForSeed(index, { text: 'no such text anywhere' }));
checkContext(noneContext, ARTICLE_CONTEXT_BUDGET);
assert.equal(noneContext.truncated, false);
assert.ok(noneContext.text.includes('block=无 page=无 matchedBy=none'), 'the none slice keeps the block/page/matchedBy keys');
assert.ok(noneContext.text.includes('可用工具: article_segment'));
assert.deepEqual(noneContext.blockIds, []);
assert.deepEqual(noneContext.pages, []);

// Null tolerance: no index, no segment, no options.
const nullContext = buildArticleContext(null, null);
checkContext(nullContext, ARTICLE_CONTEXT_BUDGET);
assert.ok(nullContext.text.includes('文档: 未命名文档'), 'a missing index must still render a doc line');
assert.ok(nullContext.text.includes('0 页 / 0 块'));
assert.equal(nullContext.truncated, false);
assert.equal(buildArticleContext(undefined, undefined).text.startsWith(ARTICLE_CONTEXT_HEADER), true);
const noOptions = buildArticleContext(index, slice, null);
checkContext(noOptions, ARTICLE_CONTEXT_BUDGET);

// Tiny budgets: the structural lines cannot fit, but the block never exceeds
// the budget, keeps the header first and still ends with the marker.
for (const budget of [120, 200, 300, 32, 16, 1]) {
  const tiny = buildArticleContext(index, bigSlice, { budget });
  assert.ok(Array.isArray(tiny.text) === false);
  assert.equal(tiny.bytes, byteLength(tiny.text), `tiny budget ${budget}: bytes must be exact`);
  assert.ok(tiny.bytes <= budget, `tiny budget ${budget}: ${tiny.bytes} bytes must fit`);
  assert.equal(tiny.truncated, true);
  if (budget > 32) {
    assert.ok(tiny.text.startsWith('[article-context]'), `tiny budget ${budget}: ${JSON.stringify(tiny.text)}`);
  }
  if (budget >= 32) assert.ok(tiny.text.endsWith('…[truncated]'), `tiny budget ${budget}: marker must fit`);
}
// Invalid budgets fall back to the documented default.
const fallbackBudget = buildArticleContext(index, bigSlice, { budget: 0 });
checkContext(fallbackBudget, ARTICLE_CONTEXT_BUDGET);
assert.equal(buildArticleContext(index, bigSlice, { budget: 'nope' }).bytes, fallbackBudget.bytes);

/* ------------------------------------------------------------------ */
/* 7. Tool definitions (lib/note-article-tools.js)                     */
/* ------------------------------------------------------------------ */

const defs = articleToolDefinitions({
  getArticle: async () => ({ index }),
  noteId: 'note-abcdef',
  seed: { blockId: 'b0004' },
});
assert.ok(Array.isArray(defs));
assert.equal(defs.length, 4, 'four article tools must be exposed');
assert.deepEqual(defs.map((definition) => definition.name), ARTICLE_TOOL_NAMES, 'tool names/order follow the contract');
for (const definition of defs) {
  assert.equal(typeof definition.description, 'string');
  assert.ok(definition.description.includes('这是本文原文（source）与译文（target）访问入口'), `${definition.name}: scope note must be Chinese`);
  assert.ok(definition.description.includes('只有本文档，不要臆造内容'), `${definition.name}: "do not invent" note must be present`);
  assert.equal(definition.parameters.type, 'object');
  assert.equal(definition.parameters.additionalProperties, false);
  assert.equal(definition.output.schema.type, 'object');
  assert.equal(typeof definition.output.render, 'function');
  assert.equal(typeof definition.execute, 'function');
  const rendered = definition.output.render({}, { hello: 'world' });
  assert.deepEqual(rendered, [{ type: 'text', text: '{"hello":"world"}' }]);
  const bigRender = definition.output.render({}, { payload: 'x'.repeat(20000) });
  assert.equal(bigRender[0].type, 'text');
  assert.ok(bigRender[0].text.length <= 6000, `${definition.name}: render must cap the JSON text`);
}
const readParameters = defs.find((definition) => definition.name === 'article_read').parameters.properties;
for (const key of ['blockId', 'page', 'from', 'limit']) check(Boolean(readParameters[key]), `article_read must expose ${key}`);
const searchDefinition = defs.find((definition) => definition.name === 'article_search');
assert.deepEqual(searchDefinition.parameters.required, ['query']);
assert.deepEqual(defs.find((definition) => definition.name === 'article_segment').parameters.properties, {});
assert.deepEqual(defs.find((definition) => definition.name === 'article_outline').parameters.properties, {});

// Happy path: the tools answer from the injected article index.
const segmentResult = await defs[0].execute({});
assert.equal(segmentResult.ok, true);
assert.equal(segmentResult.segment.matchedBy, 'blockId');
assert.deepEqual(segmentResult.segment.blockIds, ['b0004']);

const readResult = await defs[1].execute({ blockId: 'b0004', limit: 1 });
assert.equal(readResult.ok, true);
assert.equal(readResult.blocks.length, 1);
assert.equal(readResult.blocks[0].id, 'b0004');
assert.deepEqual(readResult.next, { blockId: 'b0005' });
assert.equal(readResult.total, 11);

const searchResult = await defs[2].execute({ query: 'Performance drops' });
assert.equal(searchResult.ok, true);
assert.equal(searchResult.hits[0].blockId, 'b0004');
assert.ok(searchResult.hits[0].sentenceIds.includes('s0006'));

const outlineResult = await defs[3].execute({});
assert.equal(outlineResult.ok, true);
assert.equal(outlineResult.headings.length, 3);
assert.equal(outlineResult.blockCount, 11);
assert.equal(outlineResult.title, '长上下文研究');

// A note without a seed still exposes the tools; article_segment reports none.
const seedlessDefs = articleToolDefinitions({ getArticle: async () => ({ index }), seed: null });
const seedlessSegment = await seedlessDefs[0].execute({});
assert.equal(seedlessSegment.ok, true);
assert.equal(seedlessSegment.segment.matchedBy, 'none');

// Not-ready paths: null article, throwing resolver, missing resolver, raw index.
const notReadyDefs = articleToolDefinitions({ getArticle: async () => null, noteId: 'note-1' });
const throwingDefs = articleToolDefinitions({ getArticle: async () => { throw new Error('resolver exploded'); } });
const missingResolverDefs = articleToolDefinitions({ noteId: 'note-1' });
const rawIndexDefs = articleToolDefinitions({ getArticle: async () => index });
for (const definitions of [notReadyDefs, throwingDefs, missingResolverDefs]) {
  for (const definition of definitions) {
    const result = await definition.execute({ query: 'context', blockId: 'b0001' });
    assert.equal(result.ok, false, `${definition.name} must answer ok:false without an article`);
    assert.equal(result.reason, 'article-not-ready');
    assert.ok(result.message.includes('尚未就绪'), `${definition.name}: Chinese not-ready message`);
    assert.ok(/not ready/i.test(result.message), `${definition.name}: English not-ready message`);
  }
}
assert.equal((await rawIndexDefs[3].execute({})).ok, true, 'a resolver returning a raw index must be tolerated');

// Missing/invalid arguments never throw.
for (const args of [{}, { query: '' }, { query: '   ' }, null, undefined]) {
  const result = await defs[2].execute(args);
  assert.equal(result.ok, false, 'article_search must refuse an empty query');
  assert.equal(result.reason, 'missing-query');
  assert.equal(typeof result.message, 'string');
}
const defaultReadArgs = await defs[1].execute();
assert.equal(defaultReadArgs.ok, true);
assert.equal(defaultReadArgs.blocks.length, 3);
const unknownBlockRead = await defs[1].execute({ blockId: 'b9999' });
assert.equal(unknownBlockRead.ok, true);
assert.deepEqual(unknownBlockRead.blocks, []);
assert.equal(unknownBlockRead.next, null);

// Static contract: the two new modules are pure (no Host/IO imports).
const articleSource = await fsp.readFile(new URL('../lib/article.js', import.meta.url), 'utf8');
const toolSource = await fsp.readFile(new URL('../lib/note-article-tools.js', import.meta.url), 'utf8');
for (const [name, source] of [['lib/article.js', articleSource], ['lib/note-article-tools.js', toolSource]]) {
  check(!/from\s+['"]\.\/index\.js['"]/.test(source), `${name} must not import index.js`);
  check(!/from\s+['"]node:(fs|http|https|net|child_process)/.test(source), `${name} must stay IO-free`);
  check(!/\bTODO\b/.test(source), `${name} must not carry TODO placeholders`);
}
check(articleSource.includes("export const ARTICLE_CONTEXT_HEADER = '[article-context]\\n';"), 'header constant must be exact');
check(articleSource.includes("['article_segment', 'article_read', 'article_search', 'article_outline']"), 'tool name list must be exact');

console.log(`test_article: PASS (${checks} check() probes + assert.* assertions: index, segment priority, read pagination, search, outline, context budget, null tolerance, tool definitions)`);
