/**
 * PT-06 compatibility adapter for the standalone workbench window.
 *
 * PT-05 used to render the workbench comparison itself: one scroll container and
 * one grid row per alignment pair (.cmp-* DOM). PT-06 replaces that renderer with
 * the shared continuous structured reader (window.PTDocReader, assets/doc-reader.js)
 * so the workbench and reader.html show the same article layout: two independent
 * scrolling panes, original structure/style preserved, hover pairing across panes.
 *
 * This file keeps the historical `window.PTCompare` API that workbench.js was
 * built on, delegating the actual document rendering to PTDocReader:
 *
 *  - mount(root, model, options) forwards a ReaderModelV2 to PTDocReader.mount and
 *    passes lang/i18n/mode/zoom/split plus the historical split storage key
 *    `pt.compareSplit`, and the PT-17 §4 auto-align preference
 *    (`options.autoAlign`, else localStorage `pt.readerAutoAlign`).
 *  - setMode / setZoom / setSplit / getSplit / renderSegmentCount / scrollTop keep
 *    their old signatures. `scrollTop()` still returns a single number (the
 *    translation pane scrollTop, the closest equivalent of the old single
 *    scroller); the new `scrollTops()` returns `{ source, target }`.
 *  - PT-17 §4.1: setAutoAlign(enabled) / getAutoAlign() forward the renderer's
 *    hover auto-alignment switch (double-click alignment needs no switch).
 *  - The renderer dispatches `pt-reader-select|selection|contextmenu`; this
 *    adapter re-dispatches the historical `pt-compare-select|selection|contextmenu`
 *    CustomEvents with the detail fields workbench.js already consumes
 *    (pairId / sentenceId / blockId / page / text / sentenceIds / x / y and
 *    rowId|null). The notes-sidebar wiring in workbench.js is therefore untouched.
 *
 * Everything here is DOM-agnostic: only the `.dr-*` classes frozen by the shared
 * renderer contract are touched, and only for geometry fallbacks.
 */
(function () {
  'use strict';

  // Avoid double-wiring if the adapter is evaluated twice.
  if (window.PTCompare && window.PTCompare.__pt06Adapter) return;

  var SPLIT_STORAGE_KEY = 'pt.compareSplit';
  /* PT-17 §4.2: shared with reader.html (`pt.readerAutoAlign`). */
  var AUTO_ALIGN_STORAGE_KEY = 'pt.readerAutoAlign';
  var SPLIT_DEFAULT = 0.5;
  var SPLIT_MIN = 0.2;
  var SPLIT_MAX = 0.8;
  var AUTO_ALIGN_DEFAULT = false;

  var LANG = 'zh-CN';
  var I18N = null;

  // { root, model, options, view, mode, zoomSrc, zoomTarget, split, autoAlign }
  var activeView = null;

  var lastMode = 'compare';
  var lastZoomSrc = 100;
  var lastZoomTarget = 100;
  var lastSplit = SPLIT_DEFAULT;
  var lastAutoAlign = AUTO_ALIGN_DEFAULT;

  /* -------------------------------------------------------------- helpers */

  function escapeHtml(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (char) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char];
    });
  }

  /**
   * Kept for API compatibility. The shared renderer owns math rendering now; this
   * helper is only a plain escaped-text + citation-superscript downgrade for any
   * legacy caller. It never produces raw TeX text.
   */
  function renderRich(text) {
    return escapeHtml(text).replace(/\[(\d{1,3}(?:\s*[-,]\s*\d{1,3})*)\]/g,
      '<sup class="pt-cite">[$1]</sup>');
  }

  /**
   * PT-05 heuristic, retained as an export: extraction used to wrap whole English
   * sentences into \( ... \mathrm{...} \); callers still use this to decide whether
   * a math token is really prose. The shared renderer has its own copy.
   */
  function looksLikeProseMath(tex) {
    var source = String(tex == null ? '' : tex);
    var groups = source.match(/\\mathrm\s*\{[^{}]*\}/g) || [];
    if (groups.length >= 3) return true;
    var totalLetters = 0;
    for (var index = 0; index < groups.length; index += 1) {
      var inner = groups[index].replace(/^\\mathrm\s*\{/, '').replace(/\}$/, '');
      totalLetters += (inner.match(/[A-Za-z]/g) || []).length;
    }
    if (groups.length >= 2 && totalLetters >= 8) return true;
    if (groups.length >= 1 && totalLetters >= 16) return true;
    return false;
  }

  function normalizeLang(lang) {
    return String(lang || '').toLowerCase().indexOf('en') === 0 ? 'en' : 'zh-CN';
  }

  function setLanguage(lang) {
    LANG = normalizeLang(lang);
    var api = readerApi();
    if (activeView && api && typeof api.setLang === 'function') {
      try { api.setLang(LANG); } catch (_) { /* embedding page continues with old labels */ }
    }
  }

  /** The embedding page may override individual labels from its own DICT. */
  function applyI18n(i18n) {
    if (!i18n || typeof i18n !== 'object') return;
    var merged = {};
    if (I18N) {
      Object.keys(I18N).forEach(function (key) { merged[key] = I18N[key]; });
    }
    Object.keys(i18n).forEach(function (key) {
      if (i18n[key] != null) merged[key] = String(i18n[key]);
    });
    I18N = merged;
  }

  function readerApi() {
    return window.PTDocReader || null;
  }

  /**
   * Call a PTDocReader method: prefer the documented module-level API, fall back
   * to the instance returned by mount (lighter renderer builds may only expose
   * instance methods). Missing methods are a compatibility no-op.
   */
  function readerCall(name, args) {
    var callArgs = args || [];
    var api = readerApi();
    if (api && typeof api[name] === 'function') {
      return api[name].apply(api, callArgs);
    }
    if (activeView && activeView.view && typeof activeView.view[name] === 'function') {
      return activeView.view[name].apply(activeView.view, callArgs);
    }
    return undefined;
  }

  function readSplitRatio() {
    try {
      var value = Number(window.localStorage.getItem(SPLIT_STORAGE_KEY));
      if (Number.isFinite(value) && value >= SPLIT_MIN && value <= SPLIT_MAX) return value;
    } catch (_) { /* localStorage unavailable (private mode / file://) */ }
    return SPLIT_DEFAULT;
  }

  function persistSplitRatio(value) {
    try {
      window.localStorage.setItem(SPLIT_STORAGE_KEY, String(Math.round(value * 1000) / 1000));
    } catch (_) { /* ignore */ }
  }

  function clampSplit(value) {
    return Math.max(SPLIT_MIN, Math.min(SPLIT_MAX, value));
  }

  /** PT-17 §4.2: persisted hover auto-alignment preference (default off). */
  function readAutoAlign() {
    try {
      var raw = window.localStorage.getItem(AUTO_ALIGN_STORAGE_KEY);
      return raw === '1' || raw === 'true';
    } catch (_) { return AUTO_ALIGN_DEFAULT; }
  }

  function persistAutoAlign(value) {
    try {
      window.localStorage.setItem(AUTO_ALIGN_STORAGE_KEY, value ? '1' : '0');
    } catch (_) { /* ignore */ }
  }

  function finiteOr(value, fallback) {
    var number = Number(value);
    return Number.isFinite(number) ? number : fallback;
  }

  /* --------------------------------------------------------- scroll access */

  /** DOM fallback: geometry from the frozen `.dr-*` contract structure. */
  function domScrollTops() {
    var root = activeView && activeView.root;
    if (!root || typeof root.querySelector !== 'function') return { source: 0, target: 0 };
    var result = { source: 0, target: 0 };
    ['source', 'target'].forEach(function (side) {
      var pane = root.querySelector('.dr-pane-' + side);
      if (!pane) return;
      var scroller = pane.querySelector('.dr-scroll') || pane;
      result[side] = Number(scroller.scrollTop) || 0;
    });
    return result;
  }

  function scrollTops() {
    var value = readerCall('scrollTops');
    if (value && typeof value === 'object') {
      return {
        source: finiteOr(value.source, 0),
        target: finiteOr(value.target, 0),
      };
    }
    return domScrollTops();
  }

  /* ----------------------------------------------------------- event bridge */

  function emit(name, detail) {
    try {
      window.dispatchEvent(new CustomEvent(name, { detail: detail }));
    } catch (_) { /* embedding page errors must never break the renderer */ }
  }

  function sentenceIdsOf(detail) {
    if (!detail || !Array.isArray(detail.sentenceIds)) return [];
    return detail.sentenceIds.filter(Boolean).slice(0, 40);
  }

  /**
   * Normalize a renderer detail to the historical PTCompare shape:
   * pairId/sentenceId/rowId/blockId/page/side (+ text/sentenceIds when relevant).
   * rowId is always null because ReaderModelV2 has blocks/pairs, not compare rows.
   */
  function normalizeDetail(detail, withText) {
    var source = detail || {};
    var out = {
      pairId: source.pairId === undefined ? null : source.pairId,
      sentenceId: source.sentenceId === undefined ? null : source.sentenceId,
      rowId: source.rowId === undefined ? null : source.rowId,
      blockId: source.blockId === undefined ? null : source.blockId,
      page: source.page === undefined ? null : source.page,
      side: source.side === undefined ? null : source.side,
    };
    if (withText) {
      var sentenceIds = sentenceIdsOf(source);
      out.text = source.text == null ? null : String(source.text);
      out.sentenceIds = sentenceIds;
      if (out.sentenceId == null && sentenceIds.length) out.sentenceId = sentenceIds[0];
    }
    return out;
  }

  window.addEventListener('pt-reader-select', function (event) {
    if (!activeView) return;
    var detail = normalizeDetail(event && event.detail, false);
    var options = activeView.options || {};
    if (typeof options.onSelect === 'function') {
      try { options.onSelect(detail); } catch (_) { /* ignore */ }
    }
    emit('pt-compare-select', detail);
  });

  window.addEventListener('pt-reader-selection', function (event) {
    if (!activeView) return;
    var raw = event ? event.detail : null;
    // Collapsed selection / no in-pane selection stays a null detail, exactly as
    // the PT-05 renderer dispatched it (workbench.js clears its selection state).
    emit('pt-compare-selection', raw && typeof raw === 'object' ? normalizeDetail(raw, true) : null);
  });

  window.addEventListener('pt-reader-contextmenu', function (event) {
    if (!activeView) return;
    var raw = (event && event.detail) || {};
    var detail = normalizeDetail(raw, true);
    detail.x = finiteOr(raw.x, 0);
    detail.y = finiteOr(raw.y, 0);
    emit('pt-compare-contextmenu', detail);
  });

  /* ------------------------------------------------------- mount / destroy */

  function clearRoot(root) {
    if (!root || typeof root.removeChild !== 'function') return;
    try {
      while (root.firstChild) root.removeChild(root.firstChild);
    } catch (_) { /* ignore */ }
  }

  function destroyActive() {
    var previousRoot = activeView && activeView.root;
    activeView = null;
    var api = readerApi();
    if (api && typeof api.destroy === 'function') {
      try { api.destroy(); } catch (_) { /* ignore */ }
    }
    clearRoot(previousRoot);
  }

  window.PTCompare = {
    __pt06Adapter: true,

    mount: function (root, model, options) {
      var opts = options || {};
      LANG = normalizeLang(opts.lang || window.__PT_COMPARE_LANG__ || LANG);
      applyI18n(opts.i18n);

      var api = readerApi();
      if (!api || typeof api.mount !== 'function') {
        // Throwing here is intentional: workbench.js catches mount failures and
        // falls back to the reader.html iframe instead of showing a blank pane.
        throw new Error('PTDocReader renderer is unavailable (assets/doc-reader.js failed to load)');
      }
      if (!root) throw new Error('PTCompare.mount requires a root element');

      if (activeView) destroyActive();

      if (opts.mode === 'single' || opts.mode === 'compare') lastMode = opts.mode;
      lastZoomSrc = finiteOr(opts.zoomSrc, lastZoomSrc);
      lastZoomTarget = finiteOr(opts.zoomTarget, lastZoomTarget);
      lastSplit = readSplitRatio();
      lastAutoAlign = opts.autoAlign === undefined || opts.autoAlign === null
        ? readAutoAlign()
        : Boolean(opts.autoAlign);

      var mountOptions = {
        lang: LANG,
        mode: lastMode,
        zoomSrc: lastZoomSrc,
        zoomTarget: lastZoomTarget,
        split: lastSplit,
        storageKey: SPLIT_STORAGE_KEY,
        i18n: I18N || opts.i18n || null,
        autoAlign: lastAutoAlign,
        className: opts.className || 'pt-compare-root',
      };

      var view = api.mount(root, model, mountOptions);

      activeView = {
        root: root,
        model: model,
        options: opts,
        view: view || null,
        mode: lastMode,
        zoomSrc: lastZoomSrc,
        zoomTarget: lastZoomTarget,
        split: lastSplit,
        autoAlign: lastAutoAlign,
      };
      return activeView;
    },

    get: function () { return activeView; },

    destroy: function () {
      destroyActive();
      lastMode = 'compare';
    },

    setMode: function (mode) {
      lastMode = mode === 'single' ? 'single' : 'compare';
      if (activeView) activeView.mode = lastMode;
      readerCall('setMode', [lastMode]);
    },

    setZoom: function (sourceZoom, targetZoom) {
      lastZoomSrc = finiteOr(sourceZoom, lastZoomSrc);
      lastZoomTarget = finiteOr(targetZoom, lastZoomTarget);
      if (activeView) {
        activeView.zoomSrc = lastZoomSrc;
        activeView.zoomTarget = lastZoomTarget;
      }
      readerCall('setZoom', [lastZoomSrc, lastZoomTarget]);
    },

    setLanguage: function (lang) { setLanguage(lang); },

    /**
     * PT-17 §4.1: hover auto-alignment toggle. Forwards to the shared renderer
     * (module API first, mounted-view method as the lighter-build fallback),
     * mirrors the preference in localStorage and returns the effective state.
     */
    setAutoAlign: function (enabled) {
      lastAutoAlign = Boolean(enabled);
      if (activeView) activeView.autoAlign = lastAutoAlign;
      persistAutoAlign(lastAutoAlign);
      readerCall('setAutoAlign', [lastAutoAlign]);
      return lastAutoAlign;
    },

    getAutoAlign: function () {
      var value = readerCall('getAutoAlign');
      if (value === true || value === false) return value;
      if (value !== undefined && value !== null) return Boolean(value);
      return lastAutoAlign;
    },

    setSplit: function (ratio) {
      var value = Number(ratio);
      if (!Number.isFinite(value)) return;
      lastSplit = clampSplit(value);
      if (activeView) activeView.split = lastSplit;
      readerCall('setSplit', [lastSplit]);
      // The renderer persists through `storageKey`; mirroring the legacy key here
      // keeps PTCompare.setSplit authoritative even if a build ignores the option.
      persistSplitRatio(lastSplit);
    },

    getSplit: function () {
      var value = readerCall('getSplit');
      if (value !== null && value !== undefined && Number.isFinite(Number(value))) {
        return Number(value);
      }
      return lastSplit;
    },

    renderSegmentCount: function () {
      var value = readerCall('renderSegmentCount');
      return Number.isFinite(Number(value)) ? Number(value) : 0;
    },

    /**
     * PT-15 §4.6: jump the shared reader to one article block (both columns
     * scroll to their copy, short highlight). Returns true when the block was
     * found, false when the id is unknown / no reader is mounted — the
     * workbench then offers the copy-path fallback.
     */
    focusBlock: function (blockId) {
      var id = String(blockId == null ? '' : blockId).trim();
      if (!id) return false;
      var value = readerCall('focusBlock', [id]);
      return value === true;
    },

    clearBlockFocus: function () { readerCall('clearBlockFocus'); },

    /** Historical single-scroller value: the translation pane scrollTop. */
    scrollTop: function () { return scrollTops().target; },

    /** PT-06 addition: both independent pane scrollTop values. */
    scrollTops: scrollTops,

    escapeHtml: escapeHtml,
    renderRich: renderRich,
    looksLikeProseMath: looksLikeProseMath,
  };
})();
