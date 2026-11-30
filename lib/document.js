/**
 * ReaderModelV2 builder (PT-06 contract §4).
 *
 * Pure function: `extraction.json` + `translations.json` + `assets/manifest.json`
 * (+ the deterministic alignment-v2 payload) -> the single reader model that
 * reader.html and the workbench render. No DOM, no HTML, no model calls, no
 * timestamps: the same inputs always produce a deep-equal model.
 *
 * The host owns sentence splitting/pairing through alignment-v2; this module
 * only *maps* those sentences/pairs onto the document blocks. It never splits
 * text itself (contract §4.3 rule 5). Missing per-block styles (older jobs) are
 * completed from `inferBlockStyle`; extraction styles are adopted field by
 * field with numeric clamping (contract §4.3 rules 1-3).
 */

export const READER_VERSION = 2;

/** Kinds that carry sentence-aligned text (mirrors alignment-v2 TEXT_KINDS). */
const SENTENCE_KINDS = new Set([
  'title', 'abstract', 'heading', 'paragraph', 'caption', 'reference', 'other',
  'toc_entry',
]);
/** Kinds rendered as plain source/target text (no kind-specific payload). */
const TEXT_KINDS = new Set([
  'title', 'authors', 'abstract', 'heading', 'paragraph', 'caption',
  'reference_heading', 'reference', 'other', 'toc_entry',
]);
/** Blocks that render their own `text` field instead of source/target. */
const VERBATIM_KINDS = new Set(['code', 'footnote']);
/** Non-text blocks: never sentence-split (contract §4.2). */
const NON_TEXT_KINDS = new Set(['figure', 'table', 'equation', 'code', 'footnote']);

const READER_KINDS = new Set([
  'title', 'authors', 'other', 'abstract', 'heading', 'paragraph', 'caption',
  'figure', 'table', 'equation', 'reference_heading', 'reference', 'code',
  'footnote', 'toc_entry',
]);
const KIND_ALIASES = new Map([['front_matter', 'other']]);
const ALIGNS = new Set(['left', 'justify', 'center', 'right']);
const LIST_KINDS = new Set(['none', 'bullet', 'ordered']);
const BULLET_MARKERS = '•▪◦‣∙·●○■□–—';
const BULLET_MARKER_RE = new RegExp(`^([${BULLET_MARKERS}])\\s+`);
const ORDERED_PAREN_RE = /^\((\d{1,3}|[A-Za-z])\)\s+/;
const ORDERED_MARKER_RE = /^(\d{1,3}[.)]|[a-z][.)])\s+/;
const MAX_BLOCK_TEXT = 12000;
const MAX_CODE_TEXT = 16000;
const MAX_CAPTION_TEXT = 6000;

const DEFAULT_LINE_HEIGHT = 1.55;

function clampNumber(value, low, high, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(high, Math.max(low, number));
}

function clipText(value, limit) {
  const text = String(value ?? '');
  return text.length > limit ? text.slice(0, limit) : text;
}

function cleanString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function styleBase() {
  return {
    size: 1.0,
    weight: 'normal',
    italic: false,
    align: 'left',
    firstIndent: 0,
    leftIndent: 0,
    lineHeight: DEFAULT_LINE_HEIGHT,
    spaceBefore: 0,
    spaceAfter: 0,
    listKind: 'none',
    listMarker: '',
  };
}

/**
 * Contract §4.3 rule 2: deterministic fallback style for a block kind/level.
 * Used when the extraction carries no style (older jobs) or a field is invalid.
 */
export function inferBlockStyle(kind, level) {
  const style = styleBase();
  switch (kind) {
    case 'title':
      style.size = 1.9;
      style.weight = 'bold';
      style.align = 'center';
      break;
    case 'authors':
      style.size = 1.0;
      style.align = 'center';
      break;
    case 'abstract':
      style.size = 0.95;
      style.align = 'left';
      style.lineHeight = 1.65;
      break;
    case 'heading': {
      const depth = clampNumber(level, 1, 4, 1);
      const index = Math.round(depth) - 1;
      style.size = [1.45, 1.2, 1.05, 1.0][index];
      style.weight = 'bold';
      style.spaceBefore = [1.6, 1.2, 0.9, 0.7][index];
      break;
    }
    case 'reference_heading':
      style.size = 1.45;
      style.weight = 'bold';
      style.spaceBefore = 1.6;
      break;
    case 'paragraph':
      style.align = 'justify';
      break;
    case 'toc_entry':
      style.size = 0.95;
      style.align = 'left';
      style.lineHeight = 1.35;
      break;
    case 'caption':
      style.size = 0.82;
      style.align = 'center';
      style.italic = true;
      break;
    case 'reference':
      style.size = 0.8;
      break;
    case 'footnote':
      style.size = 0.78;
      break;
    case 'equation':
      style.align = 'center';
      break;
    case 'figure':
    case 'table':
      style.align = 'center';
      break;
    case 'code':
      style.size = 0.82;
      style.lineHeight = 1.35;
      break;
    default:
      break;
  }
  return style;
}

/**
 * Contract §4.3 rule 3: deterministic list marker recognition from the text
 * prefix. Bullets: ``•▪◦‣∙·●○■□–—``; ordered: ``1.``/``1)``/``(1)``/``a.``/
 * ``(a)`` followed by whitespace. Lowercase letter tokens only, so a reference
 * entry such as "P. Sharma, ..." is not mistaken for an ordered list.
 */
export function detectListMarker(text) {
  const value = String(text ?? '').replace(/^\s+/, '');
  if (!value) return { listKind: 'none', listMarker: '' };
  const bullet = BULLET_MARKER_RE.exec(value);
  if (bullet) return { listKind: 'bullet', listMarker: bullet[1] };
  const orderedParen = ORDERED_PAREN_RE.exec(value);
  if (orderedParen) return { listKind: 'ordered', listMarker: `(${orderedParen[1]})` };
  const ordered = ORDERED_MARKER_RE.exec(value);
  if (ordered) return { listKind: 'ordered', listMarker: ordered[1] };
  return { listKind: 'none', listMarker: '' };
}

/**
 * Normalise one block style: adopt every valid extraction field, complete
 * missing/invalid fields from the kind fallback, clamp numbers to contract
 * ranges (contract §4.3 rule 1).
 *
 * List recognition is a hard whitelist (contract §4.3 rule 3): only paragraph
 * and other blocks may carry `listKind`/`listMarker`. A title/heading/caption/
 * abstract text that starts with "2." is a section/ordinal label, never a list
 * marker; extraction styles that claim otherwise are filtered out here too.
 */
export function normalizeBlockStyle(rawStyle, kind, level, text) {
  const fallback = inferBlockStyle(kind, level);
  const source = rawStyle && typeof rawStyle === 'object' ? rawStyle : {};
  const canList = kind === 'paragraph' || kind === 'other';
  const style = {
    size: clampNumber(source.size, 0.65, 2.6, fallback.size),
    weight: source.weight === 'bold' ? 'bold' : source.weight === 'normal' ? 'normal' : fallback.weight,
    italic: typeof source.italic === 'boolean' ? source.italic : fallback.italic,
    align: ALIGNS.has(source.align) ? source.align : fallback.align,
    firstIndent: clampNumber(source.firstIndent, 0, 6, fallback.firstIndent),
    leftIndent: clampNumber(source.leftIndent, 0, 8, fallback.leftIndent),
    lineHeight: clampNumber(source.lineHeight, 1.0, 2.4, fallback.lineHeight),
    spaceBefore: clampNumber(source.spaceBefore, 0, 4, fallback.spaceBefore),
    spaceAfter: clampNumber(source.spaceAfter, 0, 4, fallback.spaceAfter),
    listKind: 'none',
    listMarker: '',
  };
  if (canList) {
    let listKind = LIST_KINDS.has(source.listKind) ? source.listKind : '';
    let listMarker = typeof source.listMarker === 'string' ? clipText(source.listMarker, 16) : '';
    if (!listKind) {
      const detected = detectListMarker(text);
      listKind = detected.listKind;
      if (!listMarker) listMarker = detected.listMarker;
    }
    if (listKind !== 'none' && !listMarker) {
      const detected = detectListMarker(text);
      if (detected.listKind === listKind) listMarker = detected.listMarker;
      if (!listMarker) listKind = 'none';
    }
    if (listKind !== 'bullet' && listKind !== 'ordered') listKind = 'none';
    if (listKind === 'none') listMarker = '';
    style.listKind = listKind;
    style.listMarker = listMarker;
  } else {
    // Belt and braces: no extraction style may turn a title/heading/caption/
    // abstract/reference/figure/... into a list item.
    style.listKind = 'none';
    style.listMarker = '';
  }
  return style;
}

function fileUrl(jobId, name) {
  if (!name) return '';
  const query = new URLSearchParams({ job: String(jobId ?? ''), name: String(name) });
  return `/paper-translator/api/file?${query.toString()}`;
}

function blockKind(block) {
  const kind = String(block?.kind ?? '');
  const mapped = KIND_ALIASES.get(kind) ?? kind;
  return READER_KINDS.has(mapped) ? mapped : 'other';
}

function pairUntranslated(pair, sentenceById) {
  if (pair?.untranslated === true) return true;
  const targets = Array.isArray(pair?.target) ? pair.target : [];
  const sources = Array.isArray(pair?.source) ? pair.source : [];
  if (!targets.length) return sources.length > 0;
  const targetFlagged = targets.every((id) => sentenceById.get(id)?.untranslated === true);
  if (targetFlagged) return true;
  return false;
}

/**
 * Build a ReaderModelV2 from job artefacts.
 *
 * @param {object} input
 * @param {object} input.extraction        extraction.json payload (schema v1)
 * @param {object} input.translations      translations.json payload
 * @param {object} [input.manifest]        assets/manifest.json payload
 * @param {string} [input.jobId]
 * @param {string|null} [input.docId]
 * @param {string} [input.sourceName]      job source filename (title fallback)
 * @param {object|null} [input.alignment]  alignment-v2 payload (sentence/pair source)
 * @param {object|null} [input.legacyAlignment] legacy alignment.json (old field)
 * @param {Array} [input.glossary]         glossary (translations.glossary or job.glossary)
 * @returns {object} ReaderModelV2 (JSON-serialisable, deterministic)
 */
export function buildReaderV2({
  extraction,
  translations,
  manifest,
  jobId = null,
  docId = null,
  sourceName = '',
  alignment = null,
  legacyAlignment = null,
  glossary = null,
} = {}) {
  const warnings = [];
  const extractionBlocks = Array.isArray(extraction?.blocks) ? extraction.blocks : [];
  const extractionSource = extraction?.source && typeof extraction.source === 'object' ? extraction.source : {};
  const translationBlocks = translations?.blocks && typeof translations.blocks === 'object' ? translations.blocks : {};
  const meta = translations?.meta && typeof translations.meta === 'object' ? translations.meta : {};
  const manifestByBlock = new Map(
    (Array.isArray(manifest?.assets) ? manifest.assets : [])
      .filter((asset) => asset && asset.blockId)
      .map((asset) => [String(asset.blockId), asset]),
  );
  const blockById = new Map(extractionBlocks.filter((block) => block && block.id).map((block) => [String(block.id), block]));

  const sourceTitle = cleanString(extractionSource.title)
    || cleanString(extractionBlocks.find((block) => block?.kind === 'title')?.text);
  const abstractBlock = extractionBlocks.find((block) => block?.kind === 'abstract');
  const authorsBlock = extractionBlocks.find((block) => block?.kind === 'authors');
  const sourceAbstract = cleanString(extractionSource.abstract) || cleanString(abstractBlock?.text);
  const authorsSource = cleanString(authorsBlock?.text)
    || (Array.isArray(extractionSource.authors) ? extractionSource.authors.map((name) => cleanString(name)).filter(Boolean).join(', ') : '');
  const metaTitle = cleanString(meta.title);
  const metaAbstract = cleanString(meta.abstract);
  const metaAuthors = cleanString(meta.authors);

  // ---- alignment-v2 sentence/pair indexes --------------------------------
  const hasAlignment = Boolean(
    alignment
    && Array.isArray(alignment.sentences)
    && Array.isArray(alignment.pairs)
    && Array.isArray(alignment.blocks),
  );
  if (!hasAlignment) {
    warnings.push('sentence alignment unavailable: sentences and pairs were not built');
  }
  const sentenceById = new Map();
  const sentencesByBlock = new Map();
  const pairsByBlock = new Map();
  const alignmentBlockById = new Map();
  if (hasAlignment) {
    for (const sentence of alignment.sentences) {
      if (!sentence || !sentence.id || !sentence.blockId) continue;
      sentenceById.set(String(sentence.id), sentence);
      const blockKey = String(sentence.blockId);
      const entry = sentencesByBlock.get(blockKey) ?? { source: [], target: [] };
      const bucket = sentence.side === 'target' ? entry.target : entry.source;
      bucket.push({ id: String(sentence.id), text: String(sentence.text ?? '') });
      sentencesByBlock.set(blockKey, entry);
    }
    for (const pair of alignment.pairs) {
      if (!pair || !pair.id) continue;
      const firstId = (Array.isArray(pair.source) && pair.source[0]) || (Array.isArray(pair.target) && pair.target[0]);
      const sentence = firstId ? sentenceById.get(String(firstId)) : undefined;
      if (!sentence?.blockId) continue;
      const blockKey = String(sentence.blockId);
      const list = pairsByBlock.get(blockKey) ?? [];
      list.push(pair);
      pairsByBlock.set(blockKey, list);
    }
    for (const block of alignment.blocks) {
      if (block?.id) alignmentBlockById.set(String(block.id), block);
    }
  }

  const referencedCaptions = new Set();
  for (const block of extractionBlocks) {
    const container = block?.kind === 'figure' ? block.figure : block?.kind === 'table' ? block.table : undefined;
    const captionId = container?.caption_block_id;
    if (captionId) referencedCaptions.add(String(captionId));
  }

  const translatedBlock = (blockId) => cleanString(translationBlocks[String(blockId)]);

  const alignmentKeyFor = (kind, blockId) => {
    if (kind === 'title' && sourceTitle) return 'front:title';
    if (kind === 'abstract' && sourceAbstract) return 'front:abstract';
    return String(blockId);
  };

  const sentencePayload = (alignmentKey) => {
    const entry = hasAlignment ? sentencesByBlock.get(alignmentKey) : undefined;
    return {
      source: entry ? entry.source.slice() : [],
      target: entry ? entry.target.slice() : [],
    };
  };

  const pairPayload = (alignmentKey) => {
    const rawPairs = hasAlignment ? pairsByBlock.get(alignmentKey) : undefined;
    if (!rawPairs?.length) return [];
    return rawPairs.map((pair) => ({
      id: String(pair.id),
      kind: ['1:1', '1:N', 'N:M', 'unpaired'].includes(pair.kind) ? pair.kind : 'unpaired',
      approximate: pair.approximate === true,
      source: (Array.isArray(pair.source) ? pair.source : []).map(String),
      target: (Array.isArray(pair.target) ? pair.target : []).map(String),
      untranslated: pairUntranslated(pair, sentenceById),
    }));
  };

  const textBlockSource = (block, kind) => {
    if (kind === 'title') return sourceTitle || cleanString(block.text);
    if (kind === 'abstract') return sourceAbstract || cleanString(block.text);
    if (kind === 'authors') return cleanString(block.text) || authorsSource;
    return cleanString(block.text);
  };

  const textBlockTarget = (block, kind) => {
    const blockId = String(block.id ?? '');
    const own = translatedBlock(blockId);
    if (own) return own;
    if (kind === 'title') return metaTitle || sourceTitle;
    if (kind === 'abstract') return metaAbstract || sourceAbstract;
    if (kind === 'authors') return metaAuthors || authorsSource;
    return '';
  };

  const buildEntry = (block, kind) => {
    const blockId = String(block.id);
    const alignmentKey = alignmentKeyFor(kind, blockId);
    const sentences = SENTENCE_KINDS.has(kind) ? sentencePayload(alignmentKey) : { source: [], target: [] };
    const pairs = SENTENCE_KINDS.has(kind) ? pairPayload(alignmentKey) : [];
    const alignmentBlock = alignmentBlockById.get(alignmentKey);
    const sourceText = clipText(textBlockSource(block, kind), MAX_BLOCK_TEXT);
    const targetText = clipText(textBlockTarget(block, kind), MAX_BLOCK_TEXT);
    const entry = {
      id: blockId,
      kind,
      page: Number.isFinite(Number(block.page)) ? Number(block.page) : null,
    };
    if (kind === 'heading' && Number.isFinite(Number(block.level)) && Number(block.level) > 0) {
      entry.level = Number(block.level);
    }
    if (block.number !== undefined && block.number !== null && String(block.number).trim() !== '') {
      entry.number = String(block.number).trim();
    }
    if (kind === 'toc_entry') {
      // Structural fields of a table-of-contents row: the heading level, the
      // printed section number and the printed page number.  They are never
      // translated, only carried to the reader.
      const tocLevel = Number(block.level);
      entry.level = Number.isFinite(tocLevel) && tocLevel > 0 ? Math.min(4, Math.max(1, tocLevel)) : 1;
      entry.tocPage = block.toc_page !== undefined && block.toc_page !== null
        ? String(block.toc_page).trim()
        : '';
    }
    entry.source = sourceText;
    entry.target = targetText;
    entry.style = normalizeBlockStyle(block.style, kind, block.level, sourceText);
    entry.sentences = sentences;
    entry.pairs = pairs;
    entry.approx = pairs.some((pair) => pair.approximate === true);
    entry.untranslated = alignmentBlock?.untranslated === true
      || (sourceText.length > 0 && targetText.length === 0 && SENTENCE_KINDS.has(kind));

    if (kind === 'figure' || kind === 'table') {
      const container = (kind === 'figure' ? block.figure : block.table) ?? {};
      const assetRecord = manifestByBlock.get(blockId);
      entry.asset = assetRecord ? {
        index: assetRecord.index,
        id: assetRecord.id,
        kind,
        url: fileUrl(jobId, assetRecord.lockedImage),
        width: assetRecord.width,
        height: assetRecord.height,
        orientation: assetRecord.orientation,
        rotation: assetRecord.rotation,
      } : (container.image ? {
        index: container.asset_index,
        id: container.asset_id,
        kind,
        url: fileUrl(jobId, container.image),
        width: container.width,
        height: container.height,
        orientation: container.orientation,
        rotation: container.rotation,
      } : null);
      const captionId = container.caption_block_id ? String(container.caption_block_id) : '';
      const captionBlock = captionId ? blockById.get(captionId) : undefined;
      entry.captionSource = clipText(captionBlock?.text || container.caption || '', MAX_CAPTION_TEXT);
      entry.captionTarget = clipText(captionId ? translatedBlock(captionId) : '', MAX_CAPTION_TEXT);
      entry.source = '';
      entry.target = '';
    } else if (kind === 'equation') {
      const math = block.math && typeof block.math === 'object' ? block.math : {};
      entry.latex = typeof math.latex === 'string' ? math.latex : '';
      const equationNumber = String(math.number ?? block.number ?? '').trim();
      entry.eqNumber = /^\d{1,3}$/.test(equationNumber) ? equationNumber : '';
      entry.eqImage = math.image ? fileUrl(jobId, math.image) : '';
      entry.source = '';
      entry.target = '';
    } else if (kind === 'code') {
      entry.text = clipText(block.text, MAX_CODE_TEXT);
      entry.codeLang = cleanString(block.code_lang ?? block.codeLang ?? block.language ?? '');
      entry.source = '';
      entry.target = '';
    } else if (kind === 'footnote') {
      entry.text = clipText(block.text, MAX_CAPTION_TEXT);
      const marker = block.marker ?? block.footnote?.marker ?? block.number ?? '';
      entry.marker = marker === undefined || marker === null ? '' : String(marker).trim();
      entry.source = '';
      entry.target = '';
    }
    return entry;
  };

  // ---- document order: extraction blocks + guaranteed front blocks -------
  const blocks = [];
  for (const block of extractionBlocks) {
    if (!block || !block.id) continue;
    const kind = blockKind(block);
    if (kind === 'caption' && referencedCaptions.has(String(block.id))) continue;
    blocks.push(buildEntry(block, kind));
  }

  const hasKind = (kind) => blocks.some((block) => block.kind === kind);
  const frontKinds = new Set(['title', 'authors']);
  // Contract §4.1: the reader model always carries the front matter blocks. New
  // extractions emit them; older/PDF-metadata-only ones get a synthetic entry so
  // the reader renders the document head instead of starting at the body.
  if (!hasKind('title') && (sourceTitle || metaTitle)) {
    blocks.unshift(buildEntry(
      { id: 'front:title', kind: 'title', page: 1, text: sourceTitle },
      'title',
    ));
  }
  if (!hasKind('authors') && authorsSource) {
    const titleIndex = blocks.findIndex((block) => block.kind === 'title');
    const entry = buildEntry(
      { id: 'front:authors', kind: 'authors', page: 1, text: authorsSource },
      'authors',
    );
    blocks.splice(titleIndex >= 0 ? titleIndex + 1 : 0, 0, entry);
  }
  if (!hasKind('abstract') && (sourceAbstract || metaAbstract)) {
    let insertAt = 0;
    for (let index = 0; index < blocks.length; index += 1) {
      const block = blocks[index];
      if (frontKinds.has(block.kind)) {
        insertAt = index + 1;
        continue;
      }
      if (block.page === 1 && block.kind === 'other') {
        insertAt = index + 1;
        continue;
      }
      break;
    }
    blocks.splice(insertAt, 0, buildEntry(
      { id: 'front:abstract', kind: 'abstract', page: 1, text: sourceAbstract },
      'abstract',
    ));
  }

  // One warning, not one per block: older extractions simply have no style.
  if (extractionBlocks.length > 0 && !extractionBlocks.some((block) => block?.style && typeof block.style === 'object')) {
    warnings.push('extraction carries no per-block style: reader styles were inferred');
  }

  const counts = {
    pages: Number(extractionSource.page_count) || 0,
    blocks: blocks.length,
    figures: blocks.filter((block) => block.kind === 'figure').length,
    tables: blocks.filter((block) => block.kind === 'table').length,
    equations: blocks.filter((block) => block.kind === 'equation').length,
  };

  const legacy = legacyAlignment && typeof legacyAlignment === 'object' && typeof legacyAlignment.blocks === 'object'
    ? legacyAlignment
    : null;
  const glossaryList = Array.isArray(glossary)
    ? glossary
    : (Array.isArray(translations?.glossary) ? translations.glossary : []);

  return {
    version: READER_VERSION,
    jobId: jobId === undefined || jobId === null ? null : String(jobId),
    docId: docId === undefined || docId === null ? null : String(docId),
    title: metaTitle || sourceTitle || cleanString(sourceName),
    sourceTitle,
    authors: metaAuthors || authorsSource,
    authorsSource,
    sourceLang: cleanString(translations?.source_lang) || 'en',
    targetLang: cleanString(translations?.target_lang) || 'en',
    abstractSource: sourceAbstract,
    abstractTarget: metaAbstract || translatedBlock(abstractBlock?.id) || '',
    counts,
    glossary: glossaryList,
    alignment: legacy,
    warnings,
    blocks,
  };
}
