/**
 * Unit test for the comparison model (deterministic alignment v2 + sentence rows v3).
 *
 *   node tools/test_compare.mjs
 *
 * PT-05 freeze (CONTRACT.md §3): the compare model is sentence-level. Every row
 * is either one alignment pair (`layout:"pair"`) or one shared non-text block
 * (`layout:"shared"`); text blocks never produce block-level "split" rows.
 */
import assert from 'node:assert/strict';
import { buildAlignmentV2, buildCompareModel, summarizeAlignmentV2 } from '../lib/compare.js';

const extraction = {
  source: { title: 'A Study of Things', abstract: 'This paper studies things. It does so carefully.', language: 'en', first_page: 1 },
  blocks: [
    { id: 'b0000', kind: 'title', page: 1, text: 'A Study of Things' },
    { id: 'b0001', kind: 'heading', page: 1, level: 1, number: '1.1', text: '1 Introduction' },
    { id: 'b0002', kind: 'paragraph', page: 1, text: 'First sentence here. Second sentence follows. Third sentence ends.' },
    { id: 'b0003', kind: 'paragraph', page: 1, text: 'One. Two.' },
    { id: 'b0004', kind: 'paragraph', page: 2, text: 'This block is not translated.' },
    { id: 'b0005', kind: 'figure', page: 2, number: '1', figure: { caption_block_id: 'b0006', image: 'assets/fig1.png', width: 100, height: 80 } },
    { id: 'b0006', kind: 'caption', page: 2, text: 'Figure 1. A nice figure. It shows things.' },
    { id: 'b0007', kind: 'equation', page: 2, math: { latex: 'E=mc^2', number: '1' } },
    { id: 'b0008', kind: 'code', page: 2, code_lang: 'python', text: 'print("hi")\n' },
    { id: 'b0009', kind: 'footnote', page: 2, text: 'See https://example.org.', marker: '1' },
    { id: 'b0010', kind: 'reference', page: 3, text: '[1] A. Author. A paper. 2020.' },
    { id: 'b0011', kind: 'table', page: 3, number: '1', table: { caption_block_id: 'b0012', image: 'assets/tab1.png' } },
    { id: 'b0012', kind: 'caption', page: 3, text: 'Table 1. Results.' },
    { id: 'b0013', kind: 'abstract', page: 1, text: 'This paper studies things. It does so carefully.' },
    { id: 'b0014', kind: 'authors', page: 1, text: 'A. Author, B. Author' },
    { id: 'b0015', kind: 'reference_heading', page: 3, text: 'References' },
    { id: 'b0016', kind: 'front_matter', page: 1, text: 'arXiv:1234.5678v1 [cs.LG]' },
    // Target-only block (no source text): each translation sentence must become
    // one unpaired row with an empty left cell (contract §3.1).
    { id: 'b0017', kind: 'paragraph', page: 4, text: '' },
  ],
};
const translations = {
  source_lang: 'en',
  target_lang: 'zh-CN',
  // Contract §2: block ids the translation-integrity audit could not translate.
  meta: { title: '事物研究', abstract: '本文研究事物。它做得非常仔细。', untranslatedIds: ['b0003'] },
  blocks: {
    b0001: '1 引言',
    b0002: '这里是第一句。第二句紧随其后。第三句结束。',
    b0003: '一。二。三。',
    b0006: '图 1。一张好图。它展示了事物。',
    b0012: '表 1。结果。',
    b0017: '仅有译文。',
  },
};
const manifest = {
  assets: [{ blockId: 'b0005', lockedImage: 'assets/locked/figure-1.png', width: 100, height: 80, index: 1, id: 'a1' }],
};

const built = buildAlignmentV2(extraction, translations);
const builtAgain = buildAlignmentV2(extraction, translations);
const alignment = built.alignment;
assert.equal(alignment.version, 2);
// PT-04: pairing/rows changed (untranslated flags, no empty-target pairs).
assert.equal(alignment.generator, 'compare-v2.4');
assert.ok(alignment.sentences.length > 0);
assert.equal(new Set(alignment.sentences.map((s) => s.id)).size, alignment.sentences.length);
assert.ok(alignment.sentences.every((s) => s.id.startsWith('s') || s.id.startsWith('t')));
assert.ok(alignment.pairs.every((p) => p.id && Array.isArray(p.source) && Array.isArray(p.target)));

// Determinism: ignore the wall-clock timestamp only.
const strip = (value) => JSON.parse(JSON.stringify(value, (key, item) => (key === 'generatedAt' ? undefined : item)));
assert.deepEqual(strip(alignment), strip(builtAgain.alignment));

// Document-level title/abstract blocks duplicate the front rows: they must not
// add a second copy of the same sentences.
assert.ok(!alignment.sentences.some((sentence) => sentence.blockId === 'b0000'));
assert.ok(!alignment.sentences.some((sentence) => sentence.blockId === 'b0013'));
assert.ok(alignment.sentences.some((sentence) => sentence.blockId === 'front:title'));
assert.ok(alignment.sentences.some((sentence) => sentence.blockId === 'front:abstract'));

// Aligned block: 3 vs 3 -> 1:1 pairs.
const alignedPairs = built.pairByBlock.get('b0002');
assert.equal(alignedPairs.length, 3);
assert.ok(alignedPairs.every((pair) => pair.kind === '1:1' && pair.confidence === 'high'));

// Flow block: 2 vs 3 -> proportional sentence-level pairs covering every
// sentence exactly once; unequal counts are flagged approximate.
const flowPairs = built.pairByBlock.get('b0003');
const flowSource = flowPairs.flatMap((pair) => pair.source).sort();
const flowTarget = flowPairs.flatMap((pair) => pair.target).sort();
assert.deepEqual(flowSource, built.sentenceByBlock.get('b0003').source.map((s) => s.id).sort());
assert.deepEqual(flowTarget, built.sentenceByBlock.get('b0003').target.map((s) => s.id).sort());
assert.ok(flowPairs.some((pair) => pair.kind === '1:N' || pair.source.length > 1));
assert.ok(flowPairs.some((pair) => pair.approximate === true), 'unequal sentence counts must be marked approximate');
assert.ok(flowPairs.every((pair) => pair.source.length >= 1 && pair.target.length >= 1));
// Pairs are sentence-level: every source/target sentence id appears exactly once.
assert.equal(flowSource.length, new Set(flowSource).size);
assert.equal(flowTarget.length, new Set(flowTarget).size);
assert.ok(alignment.totals.pairsApproximate >= 1);

// Untranslated block: source sentences stay unpaired (no empty yellow pair) and
// are flagged `untranslated` for the reader/compare UI (contract §2/E).
const untranslated = built.pairByBlock.get('b0004');
assert.equal(untranslated.length, 0);
const untranslatedSentences = built.sentenceByBlock.get('b0004');
assert.ok(untranslatedSentences.source.length > 0);
assert.equal(untranslatedSentences.target.length, 0);
assert.ok(untranslatedSentences.source.every((sentence) => sentence.untranslated === true));
assert.equal(built.alignment.totals.untranslatedBlocks >= 1, true);

// A block flagged by the translation-integrity audit keeps its pairs but its
// counterpart sentences are explicitly marked untranslated.
const auditedPairs = built.pairByBlock.get('b0003');
assert.ok(auditedPairs.length > 0);
const auditedTargets = built.sentenceByBlock.get('b0003').target;
assert.ok(auditedTargets.every((sentence) => sentence.untranslated === true));

// No pair may have an empty target side (the old empty-pair "yellow block").
assert.ok(!alignment.pairs.some((pair) => pair.source.length > 0 && pair.target.length === 0));
assert.ok(alignment.pairs.every((pair) => pair.source.length > 0 || pair.target.length > 0));

const summary = summarizeAlignmentV2(alignment);
assert.equal(summary.version, 2);
assert.equal(summary.pairs, alignment.totals.pairs);

/* -------------------------------------------------- model rows (v3 freeze) */

const model = buildCompareModel({ extraction, translations, manifest, jobId: 'paper-test', docId: 'doc-test', alignment });
assert.equal(model.version, 3);
assert.equal(model.rowLevel, 'sentence');
assert.equal(model.jobId, 'paper-test');
assert.equal(model.docId, 'doc-test');
assert.ok(model.rows.length > 0);
assert.deepEqual(model.langs, { source: 'en', target: 'zh-CN' });

const rowsFor = (blockId) => model.rows.filter((row) => row.blockId === blockId);

// A row is either one alignment pair or one shared non-text block: no "split".
assert.ok(model.rows.every((row) => row.layout === 'pair' || row.layout === 'shared'));
assert.ok(!model.rows.some((row) => row.layout === 'split'), 'v3 must not emit block-level split rows');
assert.ok(model.rows.every((row) => row.id && row.blockId && typeof row.kind === 'string'));

// Row ids are continuous, document-ordered r0001…
model.rows.forEach((row, index) => assert.equal(row.id, `r${String(index + 1).padStart(4, '0')}`));

// Every alignment sentence appears exactly once across the pair rows: no lost
// sentences, no duplicated ones (the UI derives one visual line per pair row).
const modelSentenceIds = [];
for (const row of model.rows) {
  if (row.layout !== 'pair') continue;
  for (const sentence of row.left.sentences) modelSentenceIds.push(sentence.id);
  for (const sentence of row.right.sentences) modelSentenceIds.push(sentence.id);
}
assert.equal(modelSentenceIds.length, alignment.sentences.length, 'pair rows must cover every alignment sentence once');
assert.equal(new Set(modelSentenceIds).size, modelSentenceIds.length, 'sentence ids must not repeat in the model');
assert.deepEqual([...modelSentenceIds].sort(), alignment.sentences.map((sentence) => sentence.id).sort());

// Frozen pair-row shape (CONTRACT.md §3.1).
const pairRows = model.rows.filter((row) => row.layout === 'pair');
assert.ok(pairRows.length > 0);
for (const row of pairRows) {
  assert.ok(['1:1', '1:N', 'N:M', 'unpaired'].includes(row.pairKind), `bad pairKind ${row.pairKind}`);
  assert.equal(typeof row.approximate, 'boolean');
  assert.equal(typeof row.untranslated, 'boolean');
  assert.ok(row.block && typeof row.block.first === 'boolean' && typeof row.block.last === 'boolean');
  assert.ok('level' in row.block && 'number' in row.block);
  assert.ok(row.left && Array.isArray(row.left.sentences));
  assert.ok(row.right && Array.isArray(row.right.sentences));
  assert.ok(row.left.sentences.length + row.right.sentences.length >= 1);
  for (const sentence of [...row.left.sentences, ...row.right.sentences]) {
    assert.ok(sentence.id && typeof sentence.text === 'string' && sentence.text.length > 0);
    assert.equal(typeof sentence.untranslated, 'boolean');
  }
  if (row.pairKind === 'unpaired') {
    assert.equal(row.pairId, null, 'unpaired rows carry no pairId');
    assert.equal(row.approximate, false);
  } else {
    assert.match(row.pairId, /^p\d{6}$/);
    assert.equal(row.approximate, row.pairKind !== '1:1', 'only 1:1 pairs are exact');
    for (const sentence of [...row.left.sentences, ...row.right.sentences]) {
      assert.equal(sentence.pairId, row.pairId, 'sentence.pairId must match its row pairId');
    }
  }
}

// Title/abstract rows come first, in document order, before any block row.
assert.deepEqual(model.rows.slice(0, 3).map((row) => [row.blockId, row.kind]), [
  ['front:title', 'title'],
  ['front:abstract', 'abstract'],
  ['front:abstract', 'abstract'],
]);
const titleRows = rowsFor('front:title');
assert.equal(titleRows.length, 1);
assert.equal(titleRows[0].pairKind, '1:1');
assert.ok(titleRows[0].left.sentences[0].text.includes('A Study of Things'));
assert.equal(titleRows[0].right.sentences[0].text, '事物研究');
assert.equal(titleRows[0].block.first, true);
assert.equal(titleRows[0].block.last, true);
const abstractRows = rowsFor('front:abstract');
assert.equal(abstractRows.length, 2);
assert.deepEqual(abstractRows.map((row) => row.block.first), [true, false]);
assert.deepEqual(abstractRows.map((row) => row.block.last), [false, true]);

// Document-level title/abstract blocks are already represented by the front
// rows and must not be duplicated.
assert.ok(!model.rows.some((row) => row.blockId === 'b0000' || row.blockId === 'b0013'));

// Aligned block b0002 (3:3): three 1:1 pair rows, one sentence per side.
const b0002Rows = rowsFor('b0002');
assert.equal(b0002Rows.length, 3);
assert.ok(b0002Rows.every((row) => row.pairKind === '1:1' && row.approximate === false && row.untranslated === false));
assert.ok(b0002Rows.every((row) => row.left.sentences.length === 1 && row.right.sentences.length === 1));
assert.deepEqual(b0002Rows.map((row) => row.left.sentences[0].text), [
  'First sentence here.', 'Second sentence follows.', 'Third sentence ends.',
]);
assert.deepEqual(b0002Rows.map((row) => row.right.sentences[0].text), [
  '这里是第一句。', '第二句紧随其后。', '第三句结束。',
]);
assert.deepEqual(b0002Rows.map((row) => row.block.first), [true, false, false]);
assert.deepEqual(b0002Rows.map((row) => row.block.last), [false, false, true]);
// Same-block rows stay contiguous.
const b0002Indexes = b0002Rows.map((row) => model.rows.indexOf(row));
assert.deepEqual(b0002Indexes, [b0002Indexes[0], b0002Indexes[0] + 1, b0002Indexes[0] + 2]);

// Flow block b0003 (2:3, audit-flagged): proportional groups cover all
// sentences, at least one approximate row has ≥2 sentences on one side.
const b0003Rows = rowsFor('b0003');
assert.ok(b0003Rows.length >= 2);
const b0003AlignmentIds = alignment.sentences
  .filter((sentence) => sentence.blockId === 'b0003')
  .map((sentence) => sentence.id)
  .sort();
const b0003ModelIds = b0003Rows
  .flatMap((row) => [...row.left.sentences, ...row.right.sentences].map((sentence) => sentence.id))
  .sort();
assert.deepEqual(b0003ModelIds, b0003AlignmentIds);
assert.ok(b0003Rows.some((row) => row.approximate === true), 'flow block rows must be flagged approximate');
assert.ok(b0003Rows.some((row) => row.approximate === true
  && (row.left.sentences.length >= 2 || row.right.sentences.length >= 2)));
assert.ok(b0003Rows.every((row) => row.left.sentences.length >= 1 && row.right.sentences.length >= 1));
assert.ok(b0003Rows.every((row) => row.untranslated === true), 'audit-flagged translations mark their rows untranslated');
assert.ok(b0003Rows.every((row) => row.right.sentences.every((sentence) => sentence.untranslated === true)));
assert.equal(built.alignment.totals.untranslatedBlocks >= 1, true);

// Untranslated block b0004: one row per source sentence, empty right, flagged.
const b0004Rows = rowsFor('b0004');
assert.equal(b0004Rows.length, 1);
const b0004Row = b0004Rows[0];
assert.equal(b0004Row.layout, 'pair');
assert.equal(b0004Row.pairKind, 'unpaired');
assert.equal(b0004Row.pairId, null);
assert.equal(b0004Row.untranslated, true);
assert.equal(b0004Row.right.sentences.length, 0, 'untranslated rows must not carry a phantom translation');
assert.equal(b0004Row.left.sentences.length, 1);
assert.equal(b0004Row.left.sentences[0].untranslated, true);

// Target-only block b0017: one row per translation sentence, empty left cell,
// pairKind "unpaired" and no pairId — never a phantom source sentence.
const targetOnlyPair = built.pairByBlock.get('b0017');
assert.equal(targetOnlyPair.length, 1);
assert.equal(targetOnlyPair[0].kind, 'unpaired');
const b0017Rows = rowsFor('b0017');
assert.equal(b0017Rows.length, 1);
assert.equal(b0017Rows[0].layout, 'pair');
assert.equal(b0017Rows[0].pairKind, 'unpaired');
assert.equal(b0017Rows[0].pairId, null);
assert.equal(b0017Rows[0].untranslated, false);
assert.equal(b0017Rows[0].left.sentences.length, 0);
assert.deepEqual(b0017Rows[0].right.sentences.map((sentence) => sentence.text), ['仅有译文。']);
assert.equal(b0017Rows[0].block.first, true);
assert.equal(b0017Rows[0].block.last, true);

// Referenced captions: the figure/table shared row keeps only asset + number,
// and the caption's pair rows follow it immediately (no separate shared row).
const figureIndex = model.rows.findIndex((row) => row.blockId === 'b0005');
assert.ok(figureIndex >= 0, 'missing figure row');
const figureRow = model.rows[figureIndex];
assert.equal(figureRow.layout, 'shared');
assert.equal(figureRow.kind, 'figure');
assert.ok(figureRow.shared.asset.url.includes('/paper-translator/api/file?'));
assert.equal(figureRow.shared.asset.width, 100);
assert.equal(figureRow.shared.asset.index, 1);
assert.equal(figureRow.shared.number, '1');
// PT-05 §3.1: shared container rows keep only asset + number; the caption text
// lives in the following caption pair rows, so no duplicated caption block.
assert.deepEqual(Object.keys(figureRow.shared).sort(), ['asset', 'number']);
const captionRows = rowsFor('b0006');
assert.equal(captionRows.length, 3);
assert.ok(captionRows.every((row) => row.layout === 'pair' && row.kind === 'caption'));
assert.ok(captionRows.every((row) => row.captionOf === 'b0005'));
assert.ok(captionRows.every((row) => row.pairKind === '1:1' && row.untranslated === false));
assert.deepEqual(captionRows.map((row) => row.left.sentences[0].text), [
  'Figure 1.', 'A nice figure.', 'It shows things.',
]);
assert.deepEqual(captionRows.map((row) => row.right.sentences[0].text), [
  '图 1。', '一张好图。', '它展示了事物。',
]);
assert.deepEqual(captionRows.map((row) => model.rows.indexOf(row)), [figureIndex + 1, figureIndex + 2, figureIndex + 3]);
assert.ok(!model.rows.some((row) => row.blockId === 'b0006' && row.layout === 'shared'));

const tableIndex = model.rows.findIndex((row) => row.blockId === 'b0011');
assert.ok(tableIndex >= 0, 'missing table row');
assert.equal(model.rows[tableIndex].layout, 'shared');
assert.equal(model.rows[tableIndex].kind, 'table');
assert.ok(model.rows[tableIndex].shared.asset.url.includes('/paper-translator/api/file?'));
assert.equal(model.rows[tableIndex].shared.number, '1');
const tableCaptionRows = rowsFor('b0012');
assert.equal(tableCaptionRows.length, 2, '"Table 1. Results." splits into two sentence pairs');
assert.ok(tableCaptionRows.every((row) => row.kind === 'caption' && row.captionOf === 'b0011'));
assert.deepEqual(tableCaptionRows.map((row) => model.rows.indexOf(row)), [tableIndex + 1, tableIndex + 2]);

// Non-text shared blocks keep their existing payload semantics.
const headingRow = rowsFor('b0001')[0];
assert.equal(headingRow.layout, 'pair');
assert.equal(headingRow.kind, 'heading');
assert.equal(headingRow.block.level, 1);
assert.equal(headingRow.block.number, '1.1');
assert.equal(headingRow.pairKind, '1:1');

const equationRow = rowsFor('b0007')[0];
assert.equal(equationRow.layout, 'shared');
assert.equal(equationRow.kind, 'equation');
assert.equal(equationRow.shared.latex, 'E=mc^2');
assert.equal(equationRow.shared.eqNumber, '1');

const codeRow = rowsFor('b0008')[0];
assert.equal(codeRow.layout, 'shared');
assert.equal(codeRow.kind, 'code');
assert.equal(codeRow.shared.lang, 'python');
assert.ok(codeRow.shared.text.includes('print'));

const footnoteRow = rowsFor('b0009')[0];
assert.equal(footnoteRow.layout, 'shared');
assert.equal(footnoteRow.kind, 'footnote');
assert.equal(footnoteRow.shared.marker, '1');
assert.ok(footnoteRow.shared.text.length > 0);

const referenceRow = rowsFor('b0010')[0];
assert.equal(referenceRow.layout, 'shared');
assert.equal(referenceRow.kind, 'reference');
assert.ok(referenceRow.shared.text.length > 0);

for (const blockId of ['b0014', 'b0015', 'b0016']) {
  const row = rowsFor(blockId)[0];
  assert.ok(row, `missing row for ${blockId}`);
  assert.equal(row.layout, 'shared');
  assert.equal(row.kind, blockId === 'b0014' ? 'authors' : (blockId === 'b0015' ? 'reference_heading' : 'front_matter'));
  assert.ok(String(row.shared.text ?? '').length > 0);
}

// totals are self-consistent with the row content.
const totals = model.totals;
assert.equal(totals.rows, model.rows.length);
assert.equal(totals.pairRows, pairRows.length);
assert.equal(totals.sharedRows, model.rows.length - pairRows.length);
assert.equal(totals.rows, totals.pairRows + totals.sharedRows);
assert.equal(totals.pairRows, totals.pairs + totals.unpaired);
assert.equal(totals.untranslatedPairs, pairRows.filter((row) => row.untranslated === true).length);
assert.equal(totals.pairsApproximate, pairRows.filter((row) => row.approximate === true).length);
assert.equal(totals.sourceSentences, pairRows.reduce((sum, row) => sum + row.left.sentences.length, 0));
assert.equal(totals.targetSentences, pairRows.reduce((sum, row) => sum + row.right.sentences.length, 0));
assert.equal(totals.sourceSentences, alignment.sentences.filter((sentence) => sentence.side === 'source').length);
assert.equal(totals.targetSentences, alignment.sentences.filter((sentence) => sentence.side === 'target').length);
// Exact fixture numbers: 25 rows = 16 pair rows (14 pairs + 2 unpaired) + 9 shared rows.
assert.deepEqual(totals, {
  rows: 25,
  pairRows: 16,
  sharedRows: 9,
  untranslatedPairs: 3,
  sourceSentences: 15,
  targetSentences: 16,
  pairs: 14,
  pairsApproximate: 1,
  unpaired: 2,
});

// Same input -> same model apart from the timestamp.
const modelAgain = buildCompareModel({ extraction, translations, manifest, jobId: 'paper-test', docId: 'doc-test', alignment });
assert.deepEqual(strip(model), strip(modelAgain));
// Old-job path: a direct caller without alignment-v2 gets the same rows because
// the model rebuilds the deterministic alignment itself.
const modelWithoutAlignment = buildCompareModel({ extraction, translations, manifest, jobId: 'paper-test', docId: 'doc-test' });
assert.deepEqual(strip(modelWithoutAlignment), strip(model));

// Plain text only: the model must not carry pre-rendered HTML from the host.
const json = JSON.stringify(model);
assert.ok(!json.includes('<script'));
assert.ok(!json.includes('javascript:'));

console.log(`test_compare: PASS (${alignment.sentences.length} sentences, ${alignment.pairs.length} pairs, ${model.rows.length} rows: ${totals.pairRows} pair + ${totals.sharedRows} shared)`);
process.exit(0);
