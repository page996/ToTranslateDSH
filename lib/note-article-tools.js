/**
 * PT-15 §4.1: scope-local agent tools for the current article.
 *
 * `articleToolDefinitions({ getArticle, noteId, seed })` returns the four
 * article tools a note's agent turn may call. `getArticle` is injected by the
 * Host (index.js) because this module is pure and performs no IO:
 *
 *   getArticle: async () => ({ index }) | null
 *
 * A null/absent article (the document has no completed translation yet, or the
 * resolver failed) is reported as `{ok:false, reason:'article-not-ready'}` —
 * never an exception, because throwing inside a tool call breaks the agent turn
 * for a reason the model can neither see nor fix.
 *
 * Tool definition shape mirrors the repository's existing agent tools
 * (`index.js` graphToolDefinitions/evidenceToolDefinitions):
 *   { name, description, parameters, output: { schema, render }, execute }
 */

import {
  articleOutline,
  articleRead,
  articleSearch,
  segmentForSeed,
} from './article.js';

/* JSON-render cap used by the existing tools in index.js. */
const TOOL_RENDER_LIMIT = 6000;

function renderJson(value) {
  return [{ type: 'text', text: JSON.stringify(value).slice(0, TOOL_RENDER_LIMIT) }];
}

const NOT_READY = Object.freeze({
  ok: false,
  reason: 'article-not-ready',
  message: '本文档原文尚未就绪，暂时读不到原文/译文（可能仍在翻译或缺少对齐）。'
    + ' The article text is not ready yet, so source/target text cannot be read right now.',
});

function missingQuery() {
  return {
    ok: false,
    reason: 'missing-query',
    message: 'article_search 需要非空的 query 参数。/ article_search requires a non-empty query string.',
  };
}

/** The article-only reminder every tool description carries (contract §4.1). */
const SCOPE_NOTE = '这是本文原文（source）与译文（target）访问入口；只有本文档，不要臆造内容。'
  + ' This is the ONLY article text available for the current document: quote only what these tools return, '
  + 'never invent sources, page numbers, block ids or translations.';

function toolDescription(extra) {
  return `${SCOPE_NOTE} ${extra}`;
}

/**
 * Await the injected resolver. The contract shape is `{ index } | null`, but a
 * raw index (an object with a blocks array) is accepted too, and a resolver
 * that throws degrades to "not ready" instead of propagating.
 */
async function resolveIndex(getArticle, context) {
  if (typeof getArticle !== 'function') return null;
  try {
    const result = await getArticle(context);
    if (result && typeof result === 'object') {
      if (result.index && typeof result.index === 'object') return result.index;
      if (Array.isArray(result.blocks)) return result; // tolerate a raw index
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Build the four article tool definitions for one note turn.
 *
 * @param {object} [options]
 * @param {Function|null} [options.getArticle] Host-injected async resolver
 *   returning `{ index } | null`.
 * @param {string|null} [options.noteId] Current note id (context pass-through).
 * @param {object|null} [options.seed] The note's creation seed / edge payload;
 *   `article_segment` reads this node's article slice.
 * @returns {object[]} four tool definitions (article_segment, article_read,
 *   article_search, article_outline); never throws.
 */
export function articleToolDefinitions({ getArticle = null, noteId = null, seed = null } = {}) {
  const context = { noteId, seed };

  return [
    {
      name: 'article_segment',
      description: toolDescription(
        'Return the article slice this note node was created from (its creation-time seed: sentence ids / pair id / block id / page / quoted text), '
        + 'with both the original source excerpt and the translated excerpt. Call it first to ground the node in the paper before answering.',
      ),
      parameters: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
      output: {
        schema: { type: 'object' },
        render: (_args, value) => renderJson(value),
      },
      execute: async () => {
        const index = await resolveIndex(getArticle, context);
        if (!index) return { ...NOT_READY };
        return { ok: true, segment: segmentForSeed(index, seed) };
      },
    },
    {
      name: 'article_read',
      description: toolDescription(
        'Read a contiguous batch of the paper by block: start at `blockId`, `page` or a 0-based `from` block ordinal, and read up to `limit` blocks '
        + '(default 3, max 20). Returns each block with source/target text plus sentence ids, and `next.blockId` to continue; `total` is the article block count.',
      ),
      parameters: {
        type: 'object',
        properties: {
          blockId: { type: 'string', description: 'Start block id, e.g. "b0007" (from article_search / [[block:...]]).' },
          page: { type: 'integer', description: 'Start at the first block printed on this 1-based page.' },
          from: { type: 'integer', description: '0-based block ordinal to start at (alternative to blockId/page).' },
          limit: { type: 'integer', description: 'Maximum blocks to return (default 3, max 20).' },
        },
        additionalProperties: false,
      },
      output: {
        schema: { type: 'object' },
        render: (_args, value) => renderJson(value),
      },
      execute: async (args) => {
        const index = await resolveIndex(getArticle, context);
        if (!index) return { ...NOT_READY };
        return { ok: true, ...articleRead(index, args && typeof args === 'object' ? args : {}) };
      },
    },
    {
      name: 'article_search',
      description: toolDescription(
        'Search the whole paper (case-insensitive, whitespace-normalised) in both the original source and the translation. '
        + 'Returns matching blocks with blockId/page/kind/side, a snippet ±120 characters and best-effort sentenceIds; use the ids to quote original text or to continue with article_read.',
      ),
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Text to find (English or Chinese; case/whitespace insensitive).' },
          limit: { type: 'integer', description: 'Maximum hits (default 8, max 40).' },
        },
        required: ['query'],
        additionalProperties: false,
      },
      output: {
        schema: { type: 'object' },
        render: (_args, value) => renderJson(value),
      },
      execute: async (args) => {
        const query = typeof args?.query === 'string' ? args.query : '';
        if (!query.trim()) return missingQuery();
        const index = await resolveIndex(getArticle, context);
        if (!index) return { ...NOT_READY };
        return { ok: true, ...articleSearch(index, query, { limit: args?.limit }) };
      },
    },
    {
      name: 'article_outline',
      description: toolDescription(
        'Return the paper outline: title, page/block counts and every heading (level, page, blockId) in document order. '
        + 'Use it to choose where to read next; it carries no block bodies.',
      ),
      parameters: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
      output: {
        schema: { type: 'object' },
        render: (_args, value) => renderJson(value),
      },
      execute: async () => {
        const index = await resolveIndex(getArticle, context);
        if (!index) return { ...NOT_READY };
        return { ok: true, ...articleOutline(index) };
      },
    },
  ];
}
