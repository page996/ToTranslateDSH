/**
 * PT-15 §4.1: note-scoped access to the original article (source) and its
 * translation (target).
 *
 * Pure functions only: no IO, no DOM, no model calls. The reader model that
 * `lib/document.js` builds for one translated job is compiled into a lookup
 * index once, and every note node then gets three bounded operations over it:
 *
 *   buildArticleIndex(reader, meta)       ReaderModelV2 -> article index
 *   segmentForSeed(index, seed)           note creation seed -> its article slice
 *   articleRead(index, {blockId, page})   paginated block reads (next/limit)
 *   articleSearch(index, query)           case/whitespace-insensitive two-side search
 *   articleOutline(index)                 heading outline with block ids/pages
 *   buildArticleContext(index, segment)   bounded `[article-context]` prompt block
 *
 * Everything is defensive by contract: a missing reader, block, sentence, pair,
 * seed or query is a structured empty result, never a throw — a note turn must
 * keep working while the document has no completed translation yet.
 *
 * Wire format: the prompt block starts with ARTICLE_CONTEXT_HEADER and stays
 * within a UTF-8 byte budget (default 2200); overflow is clipped on code-point
 * boundaries and ends with `\n…[truncated]`, and `bytes` is always the exact
 * `Buffer.byteLength(text, 'utf8')` of the returned text.
 */

export const ARTICLE_CONTEXT_HEADER = '[article-context]\n';
export const ARTICLE_TOOL_NAMES = ['article_segment', 'article_read', 'article_search', 'article_outline'];
export const ARTICLE_CONTEXT_BUDGET = 2200;

/* Prompt-block wire constants (the marker is counted against the budget). */
const CONTEXT_TRUNCATED_MARKER = '\n…[truncated]';
const CONTEXT_MAX_BLOCK_IDS = 8;
const CONTEXT_MAX_PAGES = 8;
const CONTEXT_EXCERPT_LABEL_SOURCE = '原文: ';
const CONTEXT_EXCERPT_LABEL_TARGET = '译文: ';
/* Leave part of the excerpt budget to the translation when both sides exist. */
const CONTEXT_TARGET_RESERVE_BYTES = 480;

/* Segment caps: bounded tool payloads even for a full-page or dense selection. */
const SEGMENT_MAX_BLOCK_IDS = 32;
const SEGMENT_MAX_SENTENCE_IDS = 120;
const SEGMENT_MAX_PAIR_IDS = 60;
const QUOTE_MAX_SPAN_BLOCKS = 12;

/* Read batch caps. */
const READ_DEFAULT_LIMIT = 3;
const READ_MAX_LIMIT = 20;
const READ_MAX_BATCH_BYTES = 8000;

/* Search caps. */
const SEARCH_DEFAULT_LIMIT = 8;
const SEARCH_MAX_LIMIT = 40;
const SEARCH_SNIPPET_RADIUS = 120;
const SEARCH_MAX_SENTENCE_IDS = 8;

const OUTLINE_MAX_HEADING_CHARS = 160;

const WHITESPACE_CHAR_RE = /[\s\u00a0\u3000]/;
const WHITESPACE_RUN_RE = /[\s\u00a0\u3000]+/g;

/* ------------------------------------------------------------------ */
/* Small tolerant primitives                                           */
/* ------------------------------------------------------------------ */

function cleanString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function cleanText(value) {
  if (typeof value === 'string') return value;
  return value === undefined || value === null ? '' : String(value);
}

function byteLength(text) {
  return Buffer.byteLength(cleanText(text), 'utf8');
}

function clampInt(value, fallback, min, max) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.max(min, Math.min(Math.trunc(number), max));
}

function codePoints(text) {
  return Array.from(cleanText(text));
}

/** Clip to `max` code points; a clipped heading gets a trailing ellipsis. */
function clipCodePoints(text, max) {
  const chars = codePoints(text);
  if (chars.length <= max || max <= 0) return chars.length <= max ? cleanText(text) : '';
  if (max === 1) return '…';
  return `${chars.slice(0, max - 1).join('')}…`;
}

/** Clip to a UTF-8 byte budget without splitting a code point. */
function clipUtf8Bytes(text, maxBytes) {
  if (!(maxBytes > 0)) return '';
  let out = '';
  let bytes = 0;
  for (const character of cleanText(text)) {
    const size = Buffer.byteLength(character, 'utf8');
    if (bytes + size > maxBytes) break;
    out += character;
    bytes += size;
  }
  return out;
}

function finitePage(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return null;
  return Math.trunc(number);
}

function uniqueStrings(values) {
  const out = [];
  const seen = new Set();
  for (const value of Array.isArray(values) ? values : []) {
    const id = cleanString(value);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Text normalisation (search + quote matching)                        */
/* ------------------------------------------------------------------ */

/** Collapse whitespace runs to one space, trim and lowercase. */
function normalizeForSearch(text) {
  return cleanText(text).replace(WHITESPACE_RUN_RE, ' ').trim().toLowerCase();
}

/**
 * Normalise while remembering which original code point produced each output
 * character, so a match found in normalised space maps back to a slice of the
 * original text (case folding may expand a code point, e.g. 'İ').
 *
 * @returns {{chars: string[], norm: string, owners: number[]}}
 */
function normalizeWithOwners(text) {
  const chars = codePoints(text);
  let norm = '';
  const owners = [];
  let pendingSpace = false;
  for (let index = 0; index < chars.length; index += 1) {
    const character = chars[index];
    if (WHITESPACE_CHAR_RE.test(character)) {
      if (norm.length > 0) pendingSpace = true;
      continue;
    }
    if (pendingSpace) {
      norm += ' ';
      owners.push(index);
      pendingSpace = false;
    }
    const lower = character.toLowerCase();
    for (const piece of lower) {
      norm += piece;
      owners.push(index);
    }
  }
  return { chars, norm, owners };
}

/**
 * Locate the first occurrence of a normalised needle in a text.
 *
 * @returns {{startCp: number, endCp: number}|null} code-point range in `text`.
 */
function findNormalizedRange(text, needle) {
  if (!needle) return null;
  const { norm, owners } = normalizeWithOwners(text);
  const at = norm.indexOf(needle);
  if (at < 0) return null;
  const startCp = owners[at];
  const endOwner = owners[at + needle.length - 1];
  if (!Number.isFinite(startCp) || !Number.isFinite(endOwner)) return null;
  return { startCp, endCp: endOwner + 1 };
}

/* ------------------------------------------------------------------ */
/* Block text extraction                                               */
/* ------------------------------------------------------------------ */

/**
 * The source (original) text of one reader block. Non-text kinds carry their
 * own payload fields; exposing them keeps code/footnote/caption/equation text
 * searchable instead of silently invisible.
 */
function blockSourceText(block) {
  const source = cleanText(block?.source);
  if (source) return source;
  const kind = cleanString(block?.kind);
  if (kind === 'code' || kind === 'footnote') return cleanText(block?.text);
  if (kind === 'figure' || kind === 'table') return cleanText(block?.captionSource);
  if (kind === 'equation') return cleanText(block?.latex);
  return '';
}

/** The translated text of one reader block (captions included). */
function blockTargetText(block) {
  const target = cleanText(block?.target);
  if (target) return target;
  const kind = cleanString(block?.kind);
  if (kind === 'figure' || kind === 'table') return cleanText(block?.captionTarget);
  return '';
}

function normalizeSentenceList(list) {
  const out = [];
  for (const entry of Array.isArray(list) ? list : []) {
    if (!entry || typeof entry !== 'object') continue;
    const id = cleanString(entry.id);
    if (!id) continue;
    out.push({ id, text: cleanText(entry.text) });
  }
  return out;
}

function normalizePairList(list) {
  const out = [];
  for (const entry of Array.isArray(list) ? list : []) {
    if (!entry || typeof entry !== 'object') continue;
    const id = cleanString(entry.id);
    if (!id) continue;
    out.push({
      id,
      source: uniqueStrings(entry.source),
      target: uniqueStrings(entry.target),
    });
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* 1. Index                                                            */
/* ------------------------------------------------------------------ */

/**
 * Compile a ReaderModelV2 (`buildReaderV2` output) into an article index.
 *
 * The public reader fields used here are `title`, `sourceTitle`, `sourceLang`,
 * `targetLang`, `counts.pages` and `blocks[]` (`{id, kind, page, level?,
 * source, target, sentences:{source[],target[]}, pairs[]}` plus the kind-specific
 * payload fields). Malformed blocks are skipped instead of throwing.
 *
 * @param {object|null} reader ReaderModelV2 payload (or any object with blocks).
 * @param {object} [meta] Optional {docId, jobId, title, sourceTitle, pages}.
 * @returns {object} article index (version 1); never throws.
 */
export function buildArticleIndex(reader, meta = {}) {
  const safeReader = reader && typeof reader === 'object' ? reader : {};
  const safeMeta = meta && typeof meta === 'object' ? meta : {};
  const rawBlocks = Array.isArray(safeReader.blocks) ? safeReader.blocks : [];

  const blocks = [];
  const byId = new Map();
  const sentences = new Map();
  const pairs = new Map();
  const pairsBySentence = new Map();
  const headings = [];
  let sentenceOrder = 0;

  for (const raw of rawBlocks) {
    if (!raw || typeof raw !== 'object') continue;
    const id = cleanString(raw.id);
    if (!id || byId.has(id)) continue; // duplicate ids: keep the first copy

    const kind = cleanString(raw.kind) || 'other';
    const page = finitePage(raw.page);
    const level = Number(raw.level);
    const blockSentences = {
      source: normalizeSentenceList(raw.sentences?.source),
      target: normalizeSentenceList(raw.sentences?.target),
    };
    const blockPairs = normalizePairList(raw.pairs);
    const source = blockSourceText(raw);
    const target = blockTargetText(raw);

    const block = {
      id,
      kind,
      page,
      level: Number.isFinite(level) && level > 0 ? Math.trunc(level) : null,
      source,
      target,
      sentences: blockSentences,
      pairs: blockPairs,
      sourceBytes: byteLength(source),
      targetBytes: byteLength(target),
    };
    blocks.push(block);
    byId.set(id, block);

    for (const side of ['source', 'target']) {
      for (const sentence of blockSentences[side]) {
        if (sentences.has(sentence.id)) continue;
        sentences.set(sentence.id, {
          id: sentence.id,
          blockId: id,
          side,
          text: sentence.text,
          order: sentenceOrder,
        });
        sentenceOrder += 1;
      }
    }
    for (const pair of blockPairs) {
      if (!pairs.has(pair.id)) {
        pairs.set(pair.id, { id: pair.id, blockId: id, source: pair.source, target: pair.target });
      }
      for (const sentenceId of [...pair.source, ...pair.target]) {
        const list = pairsBySentence.get(sentenceId) ?? [];
        if (!list.includes(pair.id)) list.push(pair.id);
        pairsBySentence.set(sentenceId, list);
      }
    }
    if (kind === 'heading' || kind === 'reference_heading') {
      headings.push({
        id,
        page,
        level: block.level && block.level > 0 ? block.level : 1,
        text: clipCodePoints(source || target, OUTLINE_MAX_HEADING_CHARS),
      });
    }
  }

  const blockCount = blocks.length;
  let declaredPages = finitePage(safeReader.counts?.pages ?? safeReader.pages ?? safeMeta.pages);
  if (!declaredPages) {
    let maxPage = 0;
    for (const block of blocks) {
      if (block.page && block.page > maxPage) maxPage = block.page;
    }
    declaredPages = maxPage;
  }

  return {
    version: 1,
    docId: cleanString(safeMeta.docId) || cleanString(safeReader.docId),
    jobId: cleanString(safeMeta.jobId) || cleanString(safeReader.jobId),
    title: cleanString(safeMeta.title) || cleanString(safeReader.title) || cleanString(safeReader.sourceTitle),
    sourceTitle: cleanString(safeMeta.sourceTitle) || cleanString(safeReader.sourceTitle),
    sourceLang: cleanString(safeReader.sourceLang) || 'en',
    targetLang: cleanString(safeReader.targetLang) || 'zh-CN',
    pages: declaredPages,
    blockCount,
    blocks,
    order: blocks.map((block) => block.id),
    byId,
    sentences,
    pairs,
    pairsBySentence,
    headings,
  };
}

/* ------------------------------------------------------------------ */
/* 2. Segment selection from a note seed                               */
/* ------------------------------------------------------------------ */

function emptySegment() {
  return {
    blockIds: [],
    pages: [],
    sentenceIds: [],
    pairIds: [],
    sourceText: '',
    targetText: '',
    matchedBy: 'none',
    bytes: 0,
  };
}

/**
 * Finish a segment: dedupe/normalise every id list, derive the page list from
 * the document order, and report the exact byte size of the excerpt.
 */
function finishSegment(index, data) {
  const wanted = new Set(uniqueStrings(data.blockIds));
  const blockIds = [];
  for (const block of index.blocks) {
    if (wanted.has(block.id)) blockIds.push(block.id);
    if (blockIds.length >= SEGMENT_MAX_BLOCK_IDS) break;
  }
  const pages = [];
  for (const blockId of blockIds) {
    const page = index.byId.get(blockId)?.page;
    if (page && !pages.includes(page)) pages.push(page);
  }
  const sourceText = cleanText(data.sourceText).trim();
  const targetText = cleanText(data.targetText).trim();
  return {
    blockIds,
    pages,
    sentenceIds: uniqueStrings(data.sentenceIds).slice(0, SEGMENT_MAX_SENTENCE_IDS),
    pairIds: uniqueStrings(data.pairIds).slice(0, SEGMENT_MAX_PAIR_IDS),
    sourceText,
    targetText,
    matchedBy: cleanString(data.matchedBy) || 'none',
    bytes: byteLength(targetText ? `${sourceText}\n${targetText}` : sourceText),
  };
}

/**
 * Build a segment around the given sentence ids, enriched with the paired
 * counterpart sentences so a match on one side still carries both sides.
 */
function segmentFromSentenceIds(index, sentenceIds, matchedBy) {
  const wanted = [];
  const seen = new Set();
  const blockIdSet = new Set();
  const pairIdSet = new Set();
  const sourceIds = new Set();
  const targetIds = new Set();

  const addSentence = (rawId) => {
    const id = cleanString(rawId);
    if (!id || seen.has(id)) return;
    const sentence = index.sentences.get(id);
    if (!sentence) return;
    seen.add(id);
    wanted.push(id);
    blockIdSet.add(sentence.blockId);
    if (sentence.side === 'target') targetIds.add(id);
    else sourceIds.add(id);
    for (const pairId of index.pairsBySentence.get(id) ?? []) pairIdSet.add(pairId);
  };

  for (const id of sentenceIds) addSentence(id);
  if (!wanted.length) return null;
  // Counterpart sentences: the pair a selected sentence belongs to is the
  // document-grounded link between the original and the translation.
  for (const pairId of [...pairIdSet]) {
    const pair = index.pairs.get(pairId);
    if (!pair) continue;
    for (const id of [...pair.source, ...pair.target]) addSentence(id);
  }

  const sortByOrder = (ids) => ids
    .filter((id) => index.sentences.has(id))
    .sort((left, right) => index.sentences.get(left).order - index.sentences.get(right).order);
  const sentenceIdsOut = sortByOrder([...new Set([...wanted, ...sourceIds, ...targetIds])]);
  const sourceText = sortByOrder([...sourceIds])
    .map((id) => index.sentences.get(id).text)
    .filter(Boolean)
    .join('\n');
  const targetText = sortByOrder([...targetIds])
    .map((id) => index.sentences.get(id).text)
    .filter(Boolean)
    .join('\n');

  return finishSegment(index, {
    blockIds: [...blockIdSet],
    sentenceIds: sentenceIdsOut,
    pairIds: [...pairIdSet],
    sourceText,
    targetText,
    matchedBy,
  });
}

/** Build a segment for one or more pairs (pairId seed match). */
function segmentFromPairIds(index, pairIds, matchedBy) {
  const found = [];
  const wantedSentenceIds = [];
  for (const rawId of pairIds) {
    const pair = index.pairs.get(cleanString(rawId));
    if (!pair) continue;
    found.push(pair);
    wantedSentenceIds.push(...pair.source, ...pair.target);
  }
  if (!found.length) return null;

  const blockIds = found.map((pair) => pair.blockId);
  const sentenceSegment = wantedSentenceIds.length
    ? segmentFromSentenceIds(index, wantedSentenceIds, matchedBy)
    : null;
  if (sentenceSegment) {
    return {
      ...sentenceSegment,
      blockIds: sentenceSegment.blockIds.length ? sentenceSegment.blockIds : blockIds,
      pairIds: [...new Set([...found.map((pair) => pair.id), ...sentenceSegment.pairIds])],
      matchedBy,
    };
  }
  // Pair exists but its sentences are absent from the alignment: fall back to
  // the owning block text instead of inventing a sentence.
  return segmentFromBlockIds(index, blockIds, matchedBy);
}

/** Build a segment from whole blocks (blockId / page / quote paths). */
function segmentFromBlockIds(index, blockIds, matchedBy) {
  const wanted = new Set(uniqueStrings(blockIds));
  const picked = [];
  for (const block of index.blocks) {
    if (!wanted.has(block.id)) continue;
    picked.push(block);
    if (picked.length >= SEGMENT_MAX_BLOCK_IDS) break;
  }
  if (!picked.length) return null;
  const sourceParts = [];
  const targetParts = [];
  const sentenceIds = [];
  const pairIds = [];
  for (const block of picked) {
    if (block.source) sourceParts.push(block.source);
    if (block.target) targetParts.push(block.target);
    for (const side of ['source', 'target']) {
      for (const sentence of block.sentences[side]) sentenceIds.push(sentence.id);
    }
    for (const pair of block.pairs) pairIds.push(pair.id);
  }
  return finishSegment(index, {
    blockIds: picked.map((block) => block.id),
    sentenceIds,
    pairIds,
    sourceText: sourceParts.join('\n'),
    targetText: targetParts.join('\n'),
    matchedBy,
  });
}

/**
 * Quote matching: first inside one block (source, then target), then across
 * the document by concatenating the ordered block texts. The returned segment
 * is the containing block(s) so the model gets local context, not just the
 * quote it already has in `[edge-context]`.
 */
function segmentFromQuote(index, rawQuote) {
  const quote = cleanString(rawQuote) || cleanText(rawQuote);
  const needle = normalizeForSearch(quote);
  if (!needle) return null;
  for (const side of ['source', 'target']) {
    for (const block of index.blocks) {
      const text = side === 'source' ? block.source : block.target;
      if (!text) continue;
      if (normalizeForSearch(text).includes(needle)) {
        return segmentFromBlockIds(index, [block.id], 'quote');
      }
    }
  }
  const span = findSpanningBlockIds(index, 'source', needle) ?? findSpanningBlockIds(index, 'target', needle);
  if (span && span.length) return segmentFromBlockIds(index, span, 'quote');
  return null;
}

/**
 * Locate a normalised needle across the ordered block texts of one side.
 * Whitespace (including the synthetic separator) is collapsed by the same
 * normaliser, so a selection that spans two blocks still matches.
 */
function findSpanningBlockIds(index, side, needle) {
  const parts = [];
  const owners = []; // joined code point -> index into index.blocks
  let joined = '';
  for (let blockIndex = 0; blockIndex < index.blocks.length; blockIndex += 1) {
    const block = index.blocks[blockIndex];
    const text = side === 'source' ? block.source : block.target;
    if (!text) continue;
    if (joined) {
      joined += '\n';
      owners.push(-1);
    }
    joined += text;
    for (let offset = 0; offset < codePoints(text).length; offset += 1) owners.push(blockIndex);
  }
  if (!joined) return null;
  const { norm, owners: normOwners } = normalizeWithOwners(joined);
  const at = norm.indexOf(needle);
  if (at < 0) return null;
  const firstJoinedCp = normOwners[at];
  const lastJoinedCp = normOwners[at + needle.length - 1];
  if (!Number.isFinite(firstJoinedCp) || !Number.isFinite(lastJoinedCp)) return null;
  let firstBlock = -1;
  let lastBlock = -1;
  for (let cp = firstJoinedCp; cp <= lastJoinedCp; cp += 1) {
    const blockIndex = owners[cp];
    if (blockIndex === undefined || blockIndex < 0) continue;
    if (firstBlock < 0) firstBlock = blockIndex;
    lastBlock = blockIndex;
  }
  if (firstBlock < 0 || lastBlock < firstBlock) return null;
  const ids = [];
  for (let blockIndex = firstBlock; blockIndex <= lastBlock; blockIndex += 1) {
    ids.push(index.blocks[blockIndex].id);
    if (ids.length >= QUOTE_MAX_SPAN_BLOCKS) break;
  }
  return ids;
}

/**
 * The article slice a note node was created from.
 *
 * Match priority (contract §4.1): sentenceIds -> pairId -> sentenceId ->
 * blockId(s) -> page -> quote/text -> none. A higher-priority field whose ids
 * are absent from this reader (for example a note created before the article
 * was translated) falls through to the next one instead of failing the lookup.
 *
 * `seed` is `note.seed` or `note.edge.payload`; both the reader selection shape
 * (`{text, sentenceIds, sentenceId, pairId, page, blockId?}`) and the older
 * `{quote, ...}` shape are accepted. A bare string seed is treated as a quote.
 *
 * @param {object|null} index article index from buildArticleIndex.
 * @param {object|string|null} seed note creation seed / edge payload.
 * @returns {object} segment (matchedBy `'none'` with empty fields when nothing
 *   matched); never throws.
 */
export function segmentForSeed(index, seed) {
  if (!index || typeof index !== 'object' || !(index.byId instanceof Map)) return emptySegment();
  const safeSeed = seed && typeof seed === 'object' ? seed : (typeof seed === 'string' ? { quote: seed } : null);
  if (!safeSeed) return emptySegment();

  // 1. sentenceIds (the reader selection detail carries a short id list).
  const sentenceIds = uniqueStrings(safeSeed.sentenceIds);
  if (sentenceIds.length) {
    const segment = segmentFromSentenceIds(index, sentenceIds, 'sentenceIds');
    if (segment) return segment;
  }

  // 2. pairId (one aligned source/target sentence pair).
  const pairId = cleanString(safeSeed.pairId);
  if (pairId) {
    const segment = segmentFromPairIds(index, [pairId], 'pairId');
    if (segment) return segment;
  }

  // 3. sentenceId (single sentence; selection details also carry this).
  const sentenceId = cleanString(safeSeed.sentenceId);
  if (sentenceId) {
    const segment = segmentFromSentenceIds(index, [sentenceId], 'sentenceId');
    if (segment) return segment;
  }

  // 4. blockId / blockIds (explicit block reference, e.g. `[[block:b0007]]`).
  const blockSeedIds = uniqueStrings([...(Array.isArray(safeSeed.blockIds) ? safeSeed.blockIds : []), safeSeed.blockId]);
  if (blockSeedIds.length) {
    const segment = segmentFromBlockIds(index, blockSeedIds, 'blockId');
    if (segment) return segment;
  }

  // 5. page (whole page of the printed document).
  const page = finitePage(safeSeed.page);
  if (page) {
    const pageBlockIds = index.blocks.filter((block) => block.page === page).map((block) => block.id);
    if (pageBlockIds.length) return segmentFromBlockIds(index, pageBlockIds, 'page');
  }

  // 6. quote / text (the raw selected text, matched case/whitespace-insensitively).
  const quote = cleanString(safeSeed.quote) || cleanText(safeSeed.text);
  if (quote.trim()) {
    const segment = segmentFromQuote(index, quote);
    if (segment) return segment;
  }

  return emptySegment();
}

/* ------------------------------------------------------------------ */
/* 3. Bounded reads                                                    */
/* ------------------------------------------------------------------ */

function publicBlock(block) {
  const out = {
    id: block.id,
    kind: block.kind,
    page: block.page,
    source: block.source,
    target: block.target,
  };
  if (block.level) out.level = block.level;
  const sentences = {
    source: block.sentences.source.map((sentence) => ({ id: sentence.id, text: sentence.text })),
    target: block.sentences.target.map((sentence) => ({ id: sentence.id, text: sentence.text })),
  };
  if (sentences.source.length || sentences.target.length) out.sentences = sentences;
  return out;
}

function emptyRead(total = 0) {
  return { blocks: [], next: null, total, bytes: 0, truncated: false };
}

/** Resolve the first block index for `{blockId, page, from}`; -1 = no match. */
function resolveReadStart(index, options) {
  const blockId = cleanString(options.blockId);
  if (blockId) {
    const block = index.byId.get(blockId);
    return block ? index.blocks.indexOf(block) : -1;
  }
  const page = finitePage(options.page);
  if (page) {
    const at = index.blocks.findIndex((block) => Number(block.page) === page);
    if (at >= 0) return at;
    // A page may carry no own block (page jump target): continue at the first
    // block printed after it instead of returning nothing.
    const after = index.blocks.findIndex((block) => Number(block.page) > page);
    return after >= 0 ? after : -1;
  }
  if (options.from !== undefined && options.from !== null && options.from !== '') {
    const from = options.from;
    if (Number.isFinite(Number(from))) {
      return clampInt(from, 0, 0, Math.max(0, index.blocks.length - 1));
    }
    const fromId = cleanString(from);
    const block = fromId ? index.byId.get(fromId) : null;
    if (block) return index.blocks.indexOf(block);
    return -1;
  }
  return 0;
}

/**
 * Read a contiguous batch of blocks.
 *
 * `blockId` starts at that block, `page` starts at the first block printed on
 * that page (or the first one after it), `from` is a 0-based block ordinal or a
 * block id. `limit` defaults to 3 (1..20); a batch also stops before it would
 * exceed READ_MAX_BATCH_BYTES, always returning at least one block. `next` names
 * the first block that did not fit (or is null at the end of the document) and
 * `truncated` mirrors whether more blocks remain. `total` is the block count of
 * the whole article, and `bytes` the UTF-8 size of the returned texts.
 *
 * @param {object|null} index article index.
 * @param {{blockId?:string, page?:number, from?:number|string, limit?:number}} [options]
 * @returns {{blocks:object[], next:{blockId:string}|null, total:number, bytes:number, truncated:boolean}}
 */
export function articleRead(index, options = {}) {
  if (!index || typeof index !== 'object' || !Array.isArray(index.blocks)) return emptyRead();
  const safeOptions = options && typeof options === 'object' ? options : {};
  const total = index.blocks.length;
  if (!total) return emptyRead(0);

  const start = resolveReadStart(index, safeOptions);
  if (start < 0 || start >= total) return emptyRead(total);

  const limit = clampInt(safeOptions.limit, READ_DEFAULT_LIMIT, 1, READ_MAX_LIMIT);
  const picked = [];
  let bytes = 0;
  let next = null;
  for (let cursor = start; cursor < total; cursor += 1) {
    const block = index.blocks[cursor];
    if (picked.length >= limit) {
      next = { blockId: block.id };
      break;
    }
    const blockBytes = block.sourceBytes + (block.target ? block.targetBytes + 1 : 0);
    if (picked.length > 0 && bytes + blockBytes > READ_MAX_BATCH_BYTES) {
      next = { blockId: block.id };
      break;
    }
    picked.push(publicBlock(block));
    bytes += blockBytes;
  }
  return { blocks: picked, next, total, bytes, truncated: next !== null };
}

/* ------------------------------------------------------------------ */
/* 4. Full-text search                                                 */
/* ------------------------------------------------------------------ */

function snippetAround(text, range) {
  const chars = codePoints(text);
  const start = Math.max(0, range.startCp - SEARCH_SNIPPET_RADIUS);
  const end = Math.min(chars.length, range.endCp + SEARCH_SNIPPET_RADIUS);
  let snippet = chars.slice(start, end).join('');
  if (start > 0) snippet = `…${snippet}`;
  if (end < chars.length) snippet = `${snippet}…`;
  return snippet;
}

/** Best-effort sentence ids overlapping a match range on one side. */
function sentenceIdsForRange(block, side, range) {
  const text = side === 'source' ? block.source : block.target;
  const list = side === 'source' ? block.sentences.source : block.sentences.target;
  if (!text || !list.length) return [];
  const { norm, owners } = normalizeWithOwners(text);
  const ids = [];
  let cursor = 0;
  for (const sentence of list) {
    const needle = normalizeForSearch(sentence.text);
    if (!needle) continue;
    let at = norm.indexOf(needle, cursor);
    if (at < 0) at = norm.indexOf(needle);
    if (at < 0) continue;
    const startCp = owners[at];
    const endCp = (owners[at + needle.length - 1] ?? startCp) + 1;
    if (Number.isFinite(startCp) && endCp > range.startCp && startCp < range.endCp) ids.push(sentence.id);
    cursor = at + needle.length;
    if (ids.length >= SEARCH_MAX_SENTENCE_IDS) break;
  }
  return ids;
}

/**
 * Search both the source and the target of every block. Matching is
 * case-insensitive and whitespace-normalised; the snippet shows ±120 code
 * points around the first match in each block/side pair and `sentenceIds`
 * locates it for the UI when the block carries alignment sentences.
 *
 * One hit is reported per (block, side); `total` counts all such hits before
 * `limit` is applied.
 *
 * @param {object|null} index article index.
 * @param {string} query search text.
 * @param {{limit?:number}} [options]
 * @returns {{query:string, total:number, hits:object[]}}
 */
export function articleSearch(index, query, options = {}) {
  const safeQuery = cleanText(query).trim();
  if (!index || typeof index !== 'object' || !Array.isArray(index.blocks)) {
    return { query: safeQuery, total: 0, hits: [] };
  }
  const needle = normalizeForSearch(safeQuery);
  if (!needle) return { query: safeQuery, total: 0, hits: [] };
  const safeOptions = options && typeof options === 'object' ? options : {};
  const limit = clampInt(safeOptions.limit, SEARCH_DEFAULT_LIMIT, 1, SEARCH_MAX_LIMIT);

  const hits = [];
  for (const block of index.blocks) {
    for (const side of ['source', 'target']) {
      const text = side === 'source' ? block.source : block.target;
      if (!text) continue;
      if (!normalizeForSearch(text).includes(needle)) continue;
      const range = findNormalizedRange(text, needle);
      if (!range) continue;
      hits.push({
        blockId: block.id,
        page: block.page,
        kind: block.kind,
        side,
        snippet: snippetAround(text, range),
        sentenceIds: sentenceIdsForRange(block, side, range),
      });
    }
  }
  return { query: safeQuery, total: hits.length, hits: hits.slice(0, limit) };
}

/* ------------------------------------------------------------------ */
/* 5. Outline                                                          */
/* ------------------------------------------------------------------ */

/**
 * Public article outline: document metadata plus every heading block (level,
 * page) in document order. Block bodies are deliberately excluded — callers
 * use articleRead/articleSearch for text.
 */
export function articleOutline(index) {
  const safeIndex = index && typeof index === 'object' ? index : {};
  const headings = Array.isArray(safeIndex.headings) ? safeIndex.headings : [];
  return {
    title: cleanString(safeIndex.title) || cleanString(safeIndex.sourceTitle),
    sourceTitle: cleanString(safeIndex.sourceTitle),
    pages: finitePage(safeIndex.pages) || 0,
    blockCount: Number.isFinite(Number(safeIndex.blockCount)) ? Math.max(0, Math.trunc(Number(safeIndex.blockCount))) : 0,
    headings: headings.map((heading) => ({
      id: cleanString(heading?.id),
      page: finitePage(heading?.page),
      level: Number.isFinite(Number(heading?.level)) && Number(heading.level) > 0 ? Math.trunc(Number(heading.level)) : 1,
      text: cleanText(heading?.text),
    })),
  };
}

/* ------------------------------------------------------------------ */
/* 6. Bounded prompt context                                           */
/* ------------------------------------------------------------------ */

function contextLine(value, max) {
  const list = Array.isArray(value) ? value : [];
  const ids = list
    .map((item) => (typeof item === 'number' ? String(item) : cleanString(item)))
    .filter(Boolean);
  if (!ids.length) return '无';
  return ids.slice(0, max).join(',');
}

function contextExcerptLines(sourceText, targetText, contentBudget) {
  if (contentBudget <= 0) {
    return { content: '', clipped: Boolean(sourceText || targetText) };
  }
  let content = '';
  let clipped = false;
  const hasSource = Boolean(sourceText);
  const hasTarget = Boolean(targetText);

  if (hasSource) {
    const labelBytes = byteLength(CONTEXT_EXCERPT_LABEL_SOURCE);
    const reserveTarget = hasTarget
      ? Math.min(CONTEXT_TARGET_RESERVE_BYTES, Math.floor(contentBudget * 0.4))
      : 0;
    const sourceCap = Math.max(0, contentBudget - reserveTarget);
    const kept = clipUtf8Bytes(sourceText, Math.max(0, sourceCap - labelBytes - 1));
    if (kept) content += `${CONTEXT_EXCERPT_LABEL_SOURCE}${kept}\n`;
    if (kept !== sourceText) clipped = true;
  }
  if (hasTarget) {
    const labelBytes = byteLength(CONTEXT_EXCERPT_LABEL_TARGET);
    const remaining = contentBudget - byteLength(content);
    const kept = clipUtf8Bytes(targetText, Math.max(0, remaining - labelBytes - 1));
    if (kept) content += `${CONTEXT_EXCERPT_LABEL_TARGET}${kept}\n`;
    if (kept !== targetText) clipped = true;
  }
  return { content, clipped };
}

/**
 * Build the bounded `[article-context]` prompt block for one note turn.
 *
 * Layout (facts are required, exact wording may drift by one separator):
 *
 *   [article-context]
 *   文档: <title>（<sourceLang> → <targetLang>，<pages> 页 / <blockCount> 块）
 *   本节点来源片段: block=<id[,id]> page=<n[,n]> matchedBy=<...>
 *   原文: <source excerpt, clipped>
 *   译文: <target excerpt, clipped>
 *   可用工具: article_segment（本节点片段，原文+译文）、article_read（按 block/page 读取）、article_search（全文检索并返回 blockId/页/句 id）、article_outline（目录）
 *   引用原文用 [[block:<blockId>]] 标记；引用证据用 [ev:<evidenceId>]；引用文件用 [[file:<相对路径>]]。
 *
 * The whole text (header, separators and marker included) stays within
 * `budget` UTF-8 bytes; when any excerpt is clipped the text ends with
 * `\n…[truncated]`. `bytes` is always `Buffer.byteLength(text, 'utf8')`.
 *
 * @param {object|null} index article index (tolerates null).
 * @param {object|null} segment articleRead-style segment (tolerates null).
 * @param {{budget?:number}} [options]
 * @returns {{text:string, bytes:number, truncated:boolean, blockIds:string[], pages:number[]}}
 */
export function buildArticleContext(index, segment, options = {}) {
  const safeIndex = index && typeof index === 'object' ? index : {};
  const safeSegment = segment && typeof segment === 'object' ? segment : null;
  const safeOptions = options && typeof options === 'object' ? options : {};
  const requestedBudget = Number(safeOptions.budget);
  const budget = Number.isFinite(requestedBudget) && requestedBudget > 0
    ? Math.trunc(requestedBudget)
    : ARTICLE_CONTEXT_BUDGET;

  const blockIds = Array.isArray(safeSegment?.blockIds) ? safeSegment.blockIds : [];
  const pages = Array.isArray(safeSegment?.pages) ? safeSegment.pages : [];
  const sourceText = cleanText(safeSegment?.sourceText).trim();
  const targetText = cleanText(safeSegment?.targetText).trim();
  const matchedBy = cleanString(safeSegment?.matchedBy) || 'none';

  const title = cleanString(safeIndex.title) || cleanString(safeIndex.sourceTitle) || '未命名文档';
  const sourceLang = cleanString(safeIndex.sourceLang) || '?';
  const targetLang = cleanString(safeIndex.targetLang) || '?';
  const pageCount = finitePage(safeIndex.pages) || 0;
  const blockCount = Number.isFinite(Number(safeIndex.blockCount))
    ? Math.max(0, Math.trunc(Number(safeIndex.blockCount)))
    : 0;

  const head = `${ARTICLE_CONTEXT_HEADER}`
    + `文档: ${title}（${sourceLang} → ${targetLang}，${pageCount} 页 / ${blockCount} 块）\n`
    + `本节点来源片段: block=${contextLine(blockIds, CONTEXT_MAX_BLOCK_IDS)} page=${contextLine(pages, CONTEXT_MAX_PAGES)} matchedBy=${matchedBy}\n`;
  const tail = '可用工具: article_segment（本节点片段，原文+译文）、article_read（按 block/page 读取）、article_search（全文检索并返回 blockId/页/句 id）、article_outline（目录）\n'
    + '引用原文用 [[block:<blockId>]] 标记；引用证据用 [ev:<evidenceId>]；引用文件用 [[file:<相对路径>]]。';

  const full = `${head}${sourceText ? `${CONTEXT_EXCERPT_LABEL_SOURCE}${sourceText}\n` : ''}`
    + `${targetText ? `${CONTEXT_EXCERPT_LABEL_TARGET}${targetText}\n` : ''}`
    + tail;
  const fullBytes = byteLength(full);
  if (fullBytes <= budget) {
    return { text: full, bytes: fullBytes, truncated: false, blockIds: [...blockIds], pages: [...pages] };
  }

  const marker = CONTEXT_TRUNCATED_MARKER;
  const markerBytes = byteLength(marker);
  const fixedBytes = byteLength(head) + byteLength(tail);
  let text;
  let truncated = true;

  if (fixedBytes + markerBytes <= budget) {
    const contentBudget = budget - fixedBytes - markerBytes;
    const { content, clipped } = contextExcerptLines(sourceText, targetText, contentBudget);
    if (clipped || content) {
      text = `${head}${content}${tail}${marker}`;
    } else {
      text = `${head}${tail}${marker}`;
    }
  } else {
    // The structural lines alone exceed the budget: keep as much of them as
    // fits (header first) and still end with the truncation marker.
    const kept = clipUtf8Bytes(`${head}${tail}`, budget - markerBytes);
    text = `${kept}${marker}`;
  }

  // Defensive final guard: the assembled text must never exceed the budget.
  if (byteLength(text) > budget) {
    if (budget > markerBytes) {
      text = `${clipUtf8Bytes(text, budget - markerBytes)}${marker}`;
    } else {
      text = clipUtf8Bytes(text, budget);
    }
  }
  return { text, bytes: byteLength(text), truncated, blockIds: [...blockIds], pages: [...pages] };
}
