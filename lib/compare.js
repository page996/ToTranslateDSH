/**
 * Bilingual comparison model v3 (PT-05 sentence-level rows).
 *
 * The host owns sentence splitting and pairing; every reading surface only
 * renders the compact model. This keeps all surfaces on one deterministic
 * interpretation of "which sentence is the counterpart".
 *
 * Two artefacts are produced per job:
 *   1. alignment-v2.json — global sentence ids + pair groups (debug/API);
 *      generator `compare-v2.4` and its payload stay unchanged.
 *   2. compare-model v3 (built on demand) — one row per alignment pair
 *      (`layout:"pair"`) or per shared non-text block (`layout:"shared"`), so
 *      the English sentence and its Chinese counterpart sit on one visual line.
 *
 * No model calls and no DOM/HTML generation here: rows carry plain sentence
 * text, assets and LaTeX; the client escapes text before rendering.
 */
import { splitSentences } from './alignment.js';

const TEXT_KINDS = new Set(['heading', 'paragraph', 'caption', 'other', 'abstract', 'title', 'toc_entry']);
const SHARED_KINDS = new Set([
  'figure', 'table', 'equation', 'code', 'footnote', 'reference',
  'authors', 'reference_heading', 'front_matter',
]);
const MAX_SENTENCES_PER_SIDE = 4000;
const MAX_TEXT = 20000;
/** Bump when pairing/rows change so stale alignment-v2 files rebuild lazily. */
export const ALIGNMENT_V2_GENERATOR = 'compare-v2.4';

function clip(value, max) {
  const text = String(value ?? '');
  return text.length > max ? text.slice(0, max) : text;
}

function blockText(block) {
  return clip(block && block.text ? block.text : '', MAX_TEXT);
}

/** Deterministic proportional pairing for a block whose sentence counts differ. */
function proportionalPairs(sourceIds, targetIds) {
  const n = sourceIds.length;
  const m = targetIds.length;
  if (!n || !m) return [];
  // Map each source sentence midpoint to a target index, then merge consecutive
  // sources that land on the same target. This is stable arithmetic only.
  const groups = [];
  for (let i = 0; i < n; i += 1) {
    const t = Math.min(m - 1, Math.floor(((i + 0.5) / n) * m));
    const last = groups[groups.length - 1];
    if (last && t <= last.targetIndex) last.sourceIds.push(sourceIds[i]);
    else groups.push({ sourceIds: [sourceIds[i]], targetIndex: t });
  }
  // Distribute every target sentence across the groups: at least one per group,
  // remaining targets proportionally to the group's source count.
  const groupCount = groups.length;
  const counts = new Array(groupCount).fill(1);
  let remaining = m - groupCount;
  if (remaining > 0) {
    const weights = groups.map((group) => group.sourceIds.length);
    const totalWeight = weights.reduce((sum, weight) => sum + weight, 0);
    for (let k = 0; k < remaining; k += 1) {
      const position = ((k + 0.5) / remaining) * totalWeight;
      let cursor = 0;
      let chosen = groupCount - 1;
      for (let g = 0; g < groupCount; g += 1) {
        cursor += weights[g];
        if (position <= cursor) { chosen = g; break; }
      }
      counts[chosen] += 1;
    }
  }
  let targetCursor = 0;
  const pairs = [];
  for (let g = 0; g < groupCount; g += 1) {
    const targetSlice = targetIds.slice(targetCursor, targetCursor + counts[g]);
    targetCursor += counts[g];
    const sourceCount = groups[g].sourceIds.length;
    const targetCount = targetSlice.length;
    const exact = sourceCount === 1 && targetCount === 1;
    pairs.push({
      source: groups[g].sourceIds,
      target: targetSlice,
      kind: exact ? '1:1' : (sourceCount === 1 ? '1:N' : 'N:M'),
      confidence: exact ? 'high' : 'low',
      // Lead decision (PT-04): sentence-level pairs only.  Unequal sentence
      // counts are paired proportionally and flagged as approximate so the UI
      // can present them honestly instead of pretending a block is one pair.
      approximate: !exact,
    });
  }
  return pairs;
}

function pairBlockSentences(sourceSentences, targetSentences) {
  const sourceIds = sourceSentences.map((sentence) => sentence.id);
  const targetIds = targetSentences.map((sentence) => sentence.id);
  if (!sourceIds.length && !targetIds.length) return [];
  if (!targetIds.length) {
    // Contract §2/E: a block with an empty target side has NOT been translated;
    // it must not produce an empty "yellow" pair.  Its source sentences stay
    // unpaired and are flagged `untranslated` for the reader/compare model.
    return [];
  }
  if (!sourceIds.length) {
    return [{ source: [], target: targetIds, kind: 'unpaired', confidence: 'none' }];
  }
  if (sourceIds.length === targetIds.length) {
    return sourceIds.map((id, index) => ({
      source: [id],
      target: [targetIds[index]],
      kind: '1:1',
      confidence: 'high',
    }));
  }
  const groups = proportionalPairs(sourceIds, targetIds);
  const coveredTargets = new Set(groups.flatMap((group) => group.target));
  const missingTargets = targetIds.filter((id) => !coveredTargets.has(id));
  if (missingTargets.length) {
    if (groups.length) {
      const last = groups[groups.length - 1];
      last.target.push(...missingTargets);
      last.approximate = true;
    } else {
      groups.push({ source: [], target: missingTargets, kind: 'unpaired', confidence: 'none', approximate: true });
    }
  }
  return groups;
}

/**
 * Build alignment v2 from extraction + translation blocks.
 *
 * @returns {{alignment: object, sentenceByBlock: Map<string,{source: object[], target: object[]}>, pairByBlock: Map<string, object[]>}}
 */
export function buildAlignmentV2(extraction, translations, options = {}) {
  const targetLang = String(options.targetLang ?? translations?.target_lang ?? 'zh-CN');
  const sourceLang = String(options.sourceLang ?? translations?.source_lang ?? extraction?.source?.language ?? 'en');
  const translationBlocks = translations?.blocks && typeof translations.blocks === 'object'
    ? translations.blocks
    : {};
  const blocks = [];
  const sentences = [];
  const pairs = [];
  const sentenceByBlock = new Map();
  const pairByBlock = new Map();
  let sourceCounter = 0;
  let targetCounter = 0;
  let pairCounter = 0;
  // Contract §2: block ids that the translation-integrity audit could not
  // translate.  Their counterpart sentences are flagged instead of being
  // rendered as if translated; a block with no target text creates no pair.
  const untranslatedIds = new Set(
    (Array.isArray(translations?.meta?.untranslatedIds) ? translations.meta.untranslatedIds : []).map(String),
  );

  const addSentences = (blockId, side, texts, untranslated = false) => {
    const list = [];
    for (const text of texts.slice(0, MAX_SENTENCES_PER_SIDE)) {
      const id = side === 'source' ? `s${String(++sourceCounter).padStart(6, '0')}` : `t${String(++targetCounter).padStart(6, '0')}`;
      const sentence = { id, side, blockId, indexInBlock: list.length, text: clip(text, 4000) };
      if (untranslated) sentence.untranslated = true;
      list.push(sentence);
      sentences.push(sentence);
    }
    return list;
  };

  const handlePairBlock = (blockId, kind, sourceText, targetText, page) => {
    const hasSource = String(sourceText ?? '').trim().length > 0;
    const hasTarget = String(targetText ?? '').trim().length > 0;
    const flagged = untranslatedIds.has(String(blockId)) || (hasSource && !hasTarget);
    // The target side carries the "untranslated" marker; when there is no
    // target sentence at all the source side carries it instead.
    const source = addSentences(blockId, 'source', splitSentences(sourceText), flagged && !hasTarget);
    const target = addSentences(blockId, 'target', splitSentences(targetText), flagged);
    const blockPairs = pairBlockSentences(source, target);
    for (const pair of blockPairs) {
      pair.id = `p${String(++pairCounter).padStart(6, '0')}`;
      pairs.push(pair);
    }
    sentenceByBlock.set(blockId, { source, target, untranslated: flagged });
    pairByBlock.set(blockId, blockPairs);
    blocks.push({ id: blockId, kind, page: page ?? null, rowPolicy: 'split', untranslated: flagged });
  };

  const handleSharedBlock = (blockId, kind, page) => {
    sentenceByBlock.set(blockId, { source: [], target: [] });
    pairByBlock.set(blockId, []);
    blocks.push({ id: blockId, kind, page: page ?? null, rowPolicy: 'shared' });
  };

  // Source title / abstract live outside extraction.blocks; the host includes
  // their translations in translations.meta, so they become the first rows.
  const titleSource = extraction?.source?.title ?? '';
  const titleTarget = translations?.meta?.title ?? '';
  if (titleSource || titleTarget) handlePairBlock('front:title', 'title', titleSource, titleTarget, extraction?.source?.first_page ?? null);
  const abstractSource = extraction?.source?.abstract ?? '';
  const abstractTarget = translations?.meta?.abstract ?? '';
  if (abstractSource || abstractTarget) handlePairBlock('front:abstract', 'abstract', abstractSource, abstractTarget, null);

  const referencedCaptions = new Set();
  for (const block of extraction?.blocks ?? []) {
    const container = block?.kind === 'figure' ? block.figure : block?.kind === 'table' ? block.table : undefined;
    if (container?.caption_block_id) referencedCaptions.add(container.caption_block_id);
  }
  for (const block of extraction?.blocks ?? []) {
    const kind = String(block?.kind ?? '');
    if (!block?.id || !(TEXT_KINDS.has(kind) || SHARED_KINDS.has(kind))) continue;
    // Some extractors emit title/abstract both as document-level metadata and as
    // blocks. The front rows above are authoritative; skip the duplicates.
    if ((kind === 'title' && titleSource) || (kind === 'abstract' && abstractSource)) continue;
    if (TEXT_KINDS.has(kind)) {
      handlePairBlock(block.id, kind, blockText(block), translationBlocks[block.id] ?? '', block.page);
      // Referenced figure/table captions are rendered inside their shared row,
      // but their sentence pairs still drive hover/highlight.
      if (kind === 'caption' && referencedCaptions.has(block.id)) {
        const lastBlock = blocks[blocks.length - 1];
        if (lastBlock && lastBlock.id === block.id) lastBlock.rowPolicy = 'shared';
      }
    } else {
      handleSharedBlock(block.id, kind, block.page);
    }
  }
  const alignment = {
    version: 2,
    generator: ALIGNMENT_V2_GENERATOR,
    generatedAt: new Date().toISOString(),
    sourceLang,
    targetLang,
    sentences,
    pairs,
    blocks,
    totals: {
      blocks: blocks.length,
      sentences: sentences.length,
      pairs: pairs.length,
      pairs1to1: pairs.filter((pair) => pair.kind === '1:1').length,
      pairsFlow: pairs.filter((pair) => pair.kind === '1:N' || pair.kind === 'N:M').length,
      pairsApproximate: pairs.filter((pair) => pair.approximate === true).length,
      unpaired: pairs.filter((pair) => pair.kind === 'unpaired').length,
      // Contract §2: untranslated blocks are counted, never disguised as pairs.
      untranslatedBlocks: blocks.filter((block) => block.untranslated === true).length,
      untranslatedSentences: sentences.filter((sentence) => sentence.untranslated === true).length,
    },
  };
  return { alignment, sentenceByBlock, pairByBlock };
}

/** Compact summary for job payloads / health-like status. */
export function summarizeAlignmentV2(alignment) {
  const totals = alignment?.totals ?? {};
  return {
    version: 2,
    generatedAt: alignment?.generatedAt ?? '',
    blocks: Number(totals.blocks ?? 0),
    sentences: Number(totals.sentences ?? 0),
    pairs: Number(totals.pairs ?? 0),
    pairs1to1: Number(totals.pairs1to1 ?? 0),
    pairsFlow: Number(totals.pairsFlow ?? 0),
    pairsApproximate: Number(totals.pairsApproximate ?? 0),
    unpaired: Number(totals.unpaired ?? 0),
    untranslatedBlocks: Number(totals.untranslatedBlocks ?? 0),
    untranslatedSentences: Number(totals.untranslatedSentences ?? 0),
  };
}

function fileUrl(jobId, name) {
  if (!name) return '';
  const query = new URLSearchParams({ job: jobId, name });
  return `/paper-translator/api/file?${query.toString()}`;
}

/**
 * Plain sentence payload for one compare row.
 *
 * PT-05 freeze §3.1: rows carry plain text only (the client escapes it) plus
 * the explicit "not translated" marker so the row can render its badge without
 * re-deriving the state.
 */
function rowSentences(sentences, pairId, forceUntranslated = false) {
  return sentences.map((sentence) => ({
    id: sentence.id,
    text: sentence.text,
    pairId: pairId ?? null,
    untranslated: forceUntranslated === true || sentence.untranslated === true,
  }));
}

/**
 * Build the sentence-level comparison model from job artefacts.
 *
 * PT-05 freeze (§3.1): one row = one alignment pair (`layout:"pair"`), or one
 * shared non-text block (`layout:"shared"`). Text blocks therefore never emit a
 * block-level "split" row any more: every aligned source/target sentence belongs
 * to exactly one row, so the reading surface can put the English sentence and
 * its Chinese counterpart on the same visual line.
 *
 * @param {object} input
 * @param {object} input.extraction
 * @param {object} input.translations
 * @param {object} input.manifest       assets/manifest.json payload
 * @param {string} input.jobId
 * @param {string} [input.docId]
 * @param {object} [input.alignment]    alignment v2 (already built). Direct
 *   callers may omit it; it is then rebuilt from extraction+translations.
 * @returns {object} compare model v3 (JSON-serialisable)
 */
export function buildCompareModel({ extraction, translations, manifest, jobId, docId, alignment } = {}) {
  const translationBlocks = translations?.blocks && typeof translations.blocks === 'object'
    ? translations.blocks
    : {};
  const assets = Array.isArray(manifest?.assets) ? manifest.assets : [];
  const manifestByBlock = new Map(assets.map((asset) => [asset.blockId, asset]));
  const blockById = new Map((extraction?.blocks ?? []).map((block) => [block.id, block]));

  // index.js normally builds/persists alignment-v2 before calling this; the
  // fallback keeps old jobs and direct callers on the same sentence-level rows.
  let resolvedAlignment = alignment;
  if (!resolvedAlignment || !Array.isArray(resolvedAlignment.sentences) || !Array.isArray(resolvedAlignment.pairs)) {
    resolvedAlignment = buildAlignmentV2(extraction, translations, {
      sourceLang: translations?.source_lang ?? extraction?.source?.language ?? 'en',
      targetLang: translations?.target_lang ?? 'zh-CN',
    }).alignment;
  }
  const sourceLang = resolvedAlignment?.sourceLang ?? translations?.source_lang ?? extraction?.source?.language ?? 'en';
  const targetLang = resolvedAlignment?.targetLang ?? translations?.target_lang ?? 'zh-CN';

  // Captions referenced by a figure/table are rendered as pair rows directly
  // after that container's shared row, never as a standalone shared block.
  const captionContainer = new Map();
  for (const block of extraction?.blocks ?? []) {
    const container = block?.kind === 'figure' ? block.figure : block?.kind === 'table' ? block.table : undefined;
    const captionId = container?.caption_block_id;
    if (captionId) captionContainer.set(String(captionId), block.id);
  }

  // Canonical sentence/pair indexes from alignment v2. Its ids are the only
  // sentence ids the client ever sees, so rows must be a partition of them.
  const sentenceById = new Map();
  const sentencesByBlock = new Map();
  for (const sentence of resolvedAlignment?.sentences ?? []) {
    if (!sentence?.id || !sentence?.blockId) continue;
    sentenceById.set(sentence.id, sentence);
    const entry = sentencesByBlock.get(sentence.blockId) ?? { source: [], target: [] };
    if (sentence.side === 'target') entry.target.push(sentence);
    else entry.source.push(sentence);
    sentencesByBlock.set(sentence.blockId, entry);
  }
  const pairsByBlock = new Map();
  for (const pair of resolvedAlignment?.pairs ?? []) {
    const firstId = (pair?.source ?? [])[0] ?? (pair?.target ?? [])[0];
    const blockId = firstId ? sentenceById.get(firstId)?.blockId : undefined;
    if (!blockId) continue;
    const list = pairsByBlock.get(blockId) ?? [];
    list.push(pair);
    pairsByBlock.set(blockId, list);
  }

  const rows = [];
  let rowCounter = 0;
  const nextRowId = () => `r${String(++rowCounter).padStart(4, '0')}`;

  /** One source sentence, no translation: an honest unpaired row, never yellow. */
  const unpairedSourceSpec = (sentence) => ({
    pairId: null,
    pairKind: 'unpaired',
    approximate: false,
    untranslated: true,
    left: { sentences: rowSentences([sentence], null, true) },
    right: { sentences: [] },
  });

  /** One target sentence without a source sentence (rare: source text missing). */
  const unpairedTargetSpec = (sentence) => {
    const right = rowSentences([sentence], null);
    return {
      pairId: null,
      pairKind: 'unpaired',
      approximate: false,
      untranslated: right.every((item) => item.untranslated === true),
      left: { sentences: [] },
      right: { sentences: right },
    };
  };

  /** Row specs for one text block: one per alignment pair, plus unpaired rows. */
  const pairRowSpecs = (blockId) => {
    const entry = sentencesByBlock.get(blockId) ?? { source: [], target: [] };
    const specs = [];
    const covered = new Set();
    for (const pair of pairsByBlock.get(blockId) ?? []) {
      const sourceSentences = (pair.source ?? []).map((id) => sentenceById.get(id)).filter(Boolean);
      const targetSentences = (pair.target ?? []).map((id) => sentenceById.get(id)).filter(Boolean);
      if (!sourceSentences.length && !targetSentences.length) continue;
      // `unpaired` alignment pairs only occur when a side has no text at all;
      // expand them sentence by sentence so every row is one sentence pair.
      if (pair.kind === 'unpaired' || !sourceSentences.length) {
        for (const sentence of targetSentences) {
          specs.push(unpairedTargetSpec(sentence));
          covered.add(sentence.id);
        }
        for (const sentence of sourceSentences) {
          specs.push(unpairedSourceSpec(sentence));
          covered.add(sentence.id);
        }
        continue;
      }
      const left = rowSentences(sourceSentences, pair.id);
      const right = rowSentences(targetSentences, pair.id);
      specs.push({
        pairId: pair.id,
        pairKind: pair.kind === '1:1' || pair.kind === '1:N' || pair.kind === 'N:M' ? pair.kind : 'N:M',
        approximate: pair.approximate === true,
        // Contract §3.1: "untranslated" means the row has no usable target.
        untranslated: right.length === 0 || right.every((item) => item.untranslated === true),
        left: { sentences: left },
        right: { sentences: right },
      });
      for (const sentence of sourceSentences) covered.add(sentence.id);
      for (const sentence of targetSentences) covered.add(sentence.id);
    }
    // Defensive: if alignment-v2 is missing a pair, keep the sentence visible as
    // an unpaired row instead of silently dropping text.
    for (const sentence of entry.source) if (!covered.has(sentence.id)) specs.push(unpairedSourceSpec(sentence));
    for (const sentence of entry.target) if (!covered.has(sentence.id)) specs.push(unpairedTargetSpec(sentence));
    return specs;
  };

  const addPairRows = (blockId, kind, page, blockMeta = null, rowExtra = null) => {
    const specs = pairRowSpecs(blockId);
    const total = specs.length;
    specs.forEach((spec, index) => {
      rows.push({
        id: nextRowId(),
        blockId,
        kind,
        page: page ?? null,
        layout: 'pair',
        pairId: spec.pairId,
        pairKind: spec.pairKind,
        approximate: spec.approximate,
        untranslated: spec.untranslated,
        block: {
          first: index === 0,
          last: index === total - 1,
          level: blockMeta?.level ?? null,
          number: blockMeta?.number ?? null,
        },
        left: spec.left,
        right: spec.right,
        ...(rowExtra ?? {}),
      });
    });
    return total;
  };

  const addSharedRow = (blockId, kind, page, shared) => {
    rows.push({
      id: nextRowId(),
      blockId,
      kind,
      page: page ?? null,
      layout: 'shared',
      shared,
    });
  };

  // Source title / abstract live outside extraction.blocks; the host includes
  // their translations in translations.meta, so they become the first rows.
  const titleSource = extraction?.source?.title ?? '';
  const titleTarget = translations?.meta?.title ?? '';
  if (titleSource || titleTarget) addPairRows('front:title', 'title', extraction?.source?.first_page ?? null);
  const abstractSource = extraction?.source?.abstract ?? '';
  const abstractTarget = translations?.meta?.abstract ?? '';
  if (abstractSource || abstractTarget) addPairRows('front:abstract', 'abstract', null);

  for (const block of extraction?.blocks ?? []) {
    const kind = String(block?.kind ?? '');
    if (!block?.id) continue;
    // Document-level title/abstract metadata is authoritative (front rows above).
    if (kind === 'title' || kind === 'abstract') continue;
    if (TEXT_KINDS.has(kind)) {
      // Referenced captions are emitted right after their figure/table row.
      if (kind === 'caption' && captionContainer.has(block.id)) continue;
      addPairRows(block.id, kind, block.page, kind === 'heading'
        ? { level: block.level ?? null, number: block.number ?? null }
        : null);
      continue;
    }
    if (kind === 'figure' || kind === 'table') {
      const container = (kind === 'figure' ? block.figure : block.table) ?? {};
      const asset = manifestByBlock.get(block.id) ?? null;
      const referencedCaptionId = container.caption_block_id ?? null;
      const referencedCaption = referencedCaptionId ? blockById.get(referencedCaptionId) : undefined;
      // PT-05 §3.1: the shared container row keeps ONLY the asset + number; the
      // caption text is carried by the `caption` pair rows that follow it, so
      // the client never renders a duplicate block of caption text.
      addSharedRow(block.id, kind, block.page, {
        asset: {
          url: fileUrl(jobId, asset?.lockedImage ?? container.image ?? ''),
          width: asset?.width ?? container.width ?? null,
          height: asset?.height ?? container.height ?? null,
          orientation: asset?.orientation ?? container.orientation ?? null,
          rotation: asset?.rotation ?? container.rotation ?? 0,
          index: asset?.index ?? container.asset_index ?? null,
        },
        number: block.number ?? container.number ?? null,
      });
      if (referencedCaptionId) {
        addPairRows(
          referencedCaptionId,
          'caption',
          referencedCaption?.page ?? block.page ?? null,
          null,
          { captionOf: block.id },
        );
      }
      continue;
    }
    if (kind === 'equation') {
      const math = block.math ?? {};
      addSharedRow(block.id, 'equation', block.page, {
        latex: String(math.latex ?? ''),
        eqNumber: /^\d{1,3}$/.test(String(math.number ?? block.number ?? '').trim())
          ? String(math.number ?? block.number).trim()
          : '',
      });
      continue;
    }
    if (kind === 'code') {
      addSharedRow(block.id, 'code', block.page, {
        text: clip(block.text, MAX_TEXT),
        lang: String(block.code_lang ?? block.codeLang ?? block.language ?? '').trim(),
      });
      continue;
    }
    if (kind === 'footnote') {
      addSharedRow(block.id, 'footnote', block.page, {
        text: clip(block.text, MAX_TEXT),
        target: clip(translationBlocks[block.id] ?? '', MAX_TEXT),
        marker: String(block.marker ?? block.footnote?.marker ?? block.number ?? '').trim(),
      });
      continue;
    }
    if (kind === 'reference') {
      addSharedRow(block.id, 'reference', block.page, {
        text: clip(block.text, MAX_TEXT),
        target: clip(translationBlocks[block.id] ?? '', MAX_TEXT),
      });
      continue;
    }
    if (SHARED_KINDS.has(kind)) {
      addSharedRow(block.id, kind, block.page, {
        text: clip(block.text, MAX_TEXT),
        target: clip(translationBlocks[block.id] ?? '', MAX_TEXT),
      });
    }
  }

  const pairRows = rows.filter((row) => row.layout === 'pair');
  const pairs = pairRows.filter((row) => row.pairKind !== 'unpaired').length;
  return {
    version: 3,
    rowLevel: 'sentence',
    generatedAt: new Date().toISOString(),
    jobId,
    docId: docId ?? null,
    title: titleTarget || titleSource || jobId,
    sourceTitle: titleSource,
    langs: { source: sourceLang, target: targetLang },
    rows,
    totals: {
      rows: rows.length,
      pairRows: pairRows.length,
      sharedRows: rows.length - pairRows.length,
      // Pair rows without a usable translation (source-only or audit-flagged).
      untranslatedPairs: pairRows.filter((row) => row.untranslated === true).length,
      sourceSentences: pairRows.reduce((sum, row) => sum + row.left.sentences.length, 0),
      targetSentences: pairRows.reduce((sum, row) => sum + row.right.sentences.length, 0),
      pairs,
      pairsApproximate: pairRows.filter((row) => row.approximate === true).length,
      unpaired: pairRows.length - pairs,
    },
  };
}
