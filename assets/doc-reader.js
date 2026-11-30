/**
 * PT-06 shared continuous structural reader (`window.PTDocReader`).
 *
 * Renders a ReaderModelV2 as TWO continuous paper-style columns:
 *   source language left, target language right, each column an independent
 *   `overflow:auto` scroll container. There is deliberately NO continuous scroll
 *   syncing and no automatic spatial alignment: hovering a sentence span only
 *   adds a highlight to the counterpart span (possibly off-screen), exactly as
 *   the frozen contract §6 requires.
 *   PT-17 §4.1 adds on-demand alignment only: double-clicking a sentence scrolls
 *   the opposite column so the same pair's first line lands at the same viewport
 *   Y; with `autoAlign` enabled the same one-shot alignment follows hover pair
 *   changes. Neither path installs a scroll handler, so no feedback loop exists.
 *
 * Design notes
 *  - Blocks are rendered in document order following `block.style` (size,
 *    weight, italic, align, firstIndent, leftIndent, lineHeight, spaceBefore,
 *    spaceAfter, listKind/listMarker), so headings / paragraphs / lists keep the
 *    visual hierarchy of the original paper instead of becoming cards.
 *  - Text is always escaped before insertion. Only KaTeX output, asset URLs and
 *    our own markup are ever passed through innerHTML.
 *  - Lazy rendering: blocks are grouped into 24-block segments per column. The
 *    first 3 segments render eagerly; the rest reserve an estimated height and
 *    render via an IntersectionObserver rooted at that column's scroller.
 *  - Inline/display math is emitted as an accessible placeholder carrying the
 *    raw TeX in a data attribute and hydrated to KaTeX only near the viewport.
 *    Failed or prose-wrapped math becomes a `[公式]` badge (raw TeX only in the
 *    title); a backslash TeX instruction is never visible text.
 *  - Print: the page (and `beforeprint`) calls ensureAllRendered()+hydrateAllMath;
 *    comparing mode prints the two columns side by side.
 *
 * Public API (contract §6.1): window.PTDocReader
 *   mount(root, model, options) -> view ; get() ; destroy()
 *   setMode(mode) ; setZoom(src,target) ; setSplit(ratio) ; getSplit() ;
 *   setLang(lang) ; scrollTops() ; renderSegmentCount() ; ensureAllRendered() ;
 *   hydrateAllMath() ; getBlockElement(blockId, side) ; setActivePair(pairId) ;
 *   highlightQuote(text) ; clearQuoteHighlight() ;
 *   focusBlock(blockId) ; clearBlockFocus()   // PT-15 §4.6 note reference jump
 *   setAutoAlign(enabled) ; getAutoAlign() ; alignPair(span)  // PT-17 §4.1
 * Events (dispatched on window): pt-reader-select, pt-reader-selection,
 *   pt-reader-contextmenu (details as in contract §6.4),
 *   pt-reader-autoalign ({enabled}, PT-17 §4.1).
 * Interaction (PT-17 §4.1): left click selects a pair (unchanged), right click
 *   opens the host context menu (unchanged), double-click always aligns the
 *   opposite pane once, hover aligns only when autoAlign is enabled.
 */
(function () {
  'use strict';

  var VERSION = '1.0.0';

  /* ------------------------------------------------------------------ tuning */
  var BASE_FONT = 15;               /* contract §6.6 --dr-base */
  var SEGMENT_BLOCKS = 24;          /* contract §6.5: blocks per lazy segment */
  var INITIAL_SEGMENTS = 3;         /* per column, eager segments */
  var SEGMENT_ROOT_MARGIN = '1600px 0px 1600px 0px';
  var MATH_ROOT_MARGIN = '900px 0px 900px 0px';
  var SPLIT_MIN = 0.2;
  var SPLIT_MAX = 0.8;
  var SPLIT_DEFAULT = 0.5;
  var ZOOM_MIN = 60;
  var ZOOM_MAX = 240;
  var ZOOM_DEFAULT = 100;
  var DEFAULT_STORAGE_KEY = 'pt.readerSplit';
  /* PT-17 §4.1: hover alignment is strictly opt-in; double-click always aligns. */
  var AUTO_ALIGN_DEFAULT = false;
  var SPACE = ' ';

  /* Math tokens: \(...\), \[...\], $$...$$, $...$ (same rules as the PT-05
   * renderer, kept so old jobs behave the same). */
  var MATH_RE = /\\\([\s\S]*?\\\)|\\\[[\s\S]*?\\\]|\$\$[\s\S]*?\$\$|\$[^$\n]+\$/g;
  var CITE_RE = /\[(\d{1,3}(?:\s*[-,，–—]\s*\d{1,3})*)\]/g;
  var LIST_BULLET_PREFIX = /^\s*(?:[•▪◦‣∙·●○■□–—])\s+/;
  var LIST_ORDERED_PREFIX = /^\s*(?:\(?\d{1,2}[.)]|\([a-zA-Z]\)|[a-zA-Z][.)])\s+/;
  var CJK_RE = /[\u2e80-\u9fff\uf900-\ufaff\uff00-\uffef]/;
  var CJK_END_RE = /[\u3000-\u9fff\uf900-\ufaff\uff00-\uffef]/;
  /* PT-07 contract A2-2: minimum line height (in em) for blocks that paint CJK
   * text. Host style line-heights come from the PDF (typically ~1.09), where the
   * ink boxes of adjacent CJK lines overlap by 3.6-4.6 px. Latin-only blocks keep
   * the document's own line height so the paper typography stays faithful. */
  var CJK_LINE_HEIGHT_MIN = 1.42;

  var BLOCK_KINDS = {
    title: 1, authors: 1, other: 1, abstract: 1, heading: 1, paragraph: 1,
    caption: 1, figure: 1, table: 1, equation: 1, reference_heading: 1,
    reference: 1, code: 1, footnote: 1, toc_entry: 1,
  };

  /* ------------------------------------------------------------------- i18n */
  var LANG = 'zh-CN';
  var STRINGS = {
    'zh-CN': {
      formula: '[公式]',
      formulaHint: '公式渲染失败，可查看标题中的原始 TeX',
      untranslated: '未翻译',
      untranslatedHint: '该块没有产出译文，仅有原文',
      sourceOnly: '仅原文',
      translationOnly: '仅译文',
      translationOnlyHint: '该块没有原文，仅显示译文',
      approximateNote: '1:N / N:M 近似对齐',
      splitterTitle: '拖动调整左右栏宽度（双击恢复 50/50）',
      splitterHint: '双击恢复 50/50',
      sourcePane: '原文栏',
      targetPane: '译文栏',
      figure: '图',
      table: '表',
      empty: '暂无可显示的内容',
      emptyHint: '这篇论文还没有可用于结构阅读的模型数据。',
    },
    en: {
      formula: '[formula]',
      formulaHint: 'Formula could not be rendered; the raw TeX is in the title',
      untranslated: 'Untranslated',
      untranslatedHint: 'No translation was produced for this block; source text only',
      sourceOnly: 'Source only',
      translationOnly: 'Translation only',
      translationOnlyHint: 'This block has no source text; translation only',
      approximateNote: '1:N / N:M approximate alignment',
      splitterTitle: 'Drag to resize the columns (double-click for 50/50)',
      splitterHint: 'Double-click to reset to 50/50',
      sourcePane: 'Source column',
      targetPane: 'Translation column',
      figure: 'Figure',
      table: 'Table',
      empty: 'Nothing to display yet',
      emptyHint: 'This paper has no model data for the structural reader.',
    },
  };

  function tr(key) {
    var table = STRINGS[LANG] || STRINGS['zh-CN'];
    return table[key] || STRINGS['zh-CN'][key] || key;
  }

  function setLanguage(lang) {
    LANG = String(lang || '').toLowerCase().indexOf('en') === 0 ? 'en' : 'zh-CN';
  }

  function applyI18n(i18n) {
    if (!i18n || typeof i18n !== 'object') return;
    var table = STRINGS[LANG] || STRINGS['zh-CN'];
    Object.keys(i18n).forEach(function (key) {
      if (i18n[key] == null) return;
      if (Object.prototype.hasOwnProperty.call(table, key)) table[key] = String(i18n[key]);
    });
  }

  /* ----------------------------------------------------------------- helpers */
  function escapeHtml(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (char) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char];
    });
  }

  function clamp(value, min, max) {
    var number = Number(value);
    if (!Number.isFinite(number)) return min;
    return Math.max(min, Math.min(max, number));
  }

  function numberOrNull(value) {
    if (value === null || value === undefined || value === '') return null;
    var number = Number(value);
    return Number.isFinite(number) ? number : null;
  }

  /** Strict-ish boolean option: accepts booleans and their 0/1 / "true"/"false"
   *  string forms (localStorage round-trips), anything else falls back. */
  function booleanOption(value, fallback) {
    if (value === true || value === 1 || value === '1' || value === 'true') return true;
    if (value === false || value === 0 || value === '0' || value === 'false') return false;
    return fallback;
  }

  function stringOr(value) {
    return value == null ? '' : String(value);
  }

  function collapseWhitespace(value) {
    return String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
  }

  function normalizeCode(value) {
    var text = String(value == null ? '' : value).trim();
    return text || 'en';
  }

  function isCjkLang(lang) {
    return /^(zh|ja|ko)/i.test(String(lang || ''));
  }

  function normalizeLang(lang) {
    return String(lang || '').toLowerCase().indexOf('en') === 0 ? 'en' : 'zh-CN';
  }

  function closestElement(node, selector) {
    var current = node;
    if (current && current.nodeType === 3) current = current.parentNode;
    while (current && current.nodeType === 1) {
      if (current.matches && current.matches(selector)) return current;
      current = current.parentNode;
    }
    return null;
  }

  function dispatchCustom(type, detail) {
    try {
      window.dispatchEvent(new CustomEvent(type, { detail: detail }));
    } catch (_) { /* CustomEvent unavailable: ignore */ }
  }

  function pairSelector(pairId) {
    return '.dr-s[data-pair="' + String(pairId == null ? '' : pairId).replace(/["\\]/g, '') + '"]';
  }

  function pageOfBlockElement(blockEl) {
    if (!blockEl || !blockEl.getAttribute) return null;
    var raw = blockEl.getAttribute('data-page');
    if (raw === null || raw === '') return null;
    var page = Number(raw);
    return Number.isFinite(page) ? page : null;
  }

  function sideOfElement(node) {
    var pane = closestElement(node, '.dr-pane');
    return pane ? pane.getAttribute('data-side') : null;
  }

  /* ------------------------------------------------------------------- math */
  function katexLib() {
    try {
      if (window.katex && typeof window.katex.renderToString === 'function') return window.katex;
    } catch (_) { /* ignore */ }
    return null;
  }

  function truncateTex(tex) {
    return String(tex == null ? '' : tex).replace(/\s+/g, ' ').trim().slice(0, 160);
  }

  /**
   * Commands that only occur in genuine mathematics. A token containing any of
   * them must be handed to KaTeX even when it also contains several
   * `\mathrm{...}` groups: the PT-03/04 prose-wrapper bug wrapped whole English
   * sentences with `\mathrm` and never emitted `\frac`/`\left`/`\mathcal`/
   * `\log`/... (acceptance regression: DPO eq 7
   * `\mathcal{L}_{\mathrm{DPO}}(\pi_\theta;\pi_{\mathrm{ref}})=...` was
   * misclassified as prose by the old ">=2 groups && >=8 letters" rule).
   */
  var STRONG_MATH_COMMANDS = (function () {
    var names = ('frac dfrac tfrac cfrac left right big bigl bigr Big Bigl Bigr ' +
      'mathbb mathcal mathscr mathfrak mathbf mathit mathsf mathtt ' +
      'log ln exp sum prod int oint sqrt partial nabla ' +
      'cdot cdots ldots dots times odot otimes oplus circ ' +
      'mid sim simeq approx equiv le leq ge geq ne neq in notin ni ' +
      'subset subseteq cup cap forall exists neg to rightarrow leftarrow ' +
      'Rightarrow Leftarrow mapsto vdash dashv models langle rangle ' +
      'lceil rceil lfloor rfloor binom overline underline hat widehat tilde widetilde ' +
      'underbrace overbrace begin end max min lim sup inf det dim ker arg sin cos tan ' +
      'alpha beta gamma delta epsilon varepsilon zeta eta theta vartheta iota kappa ' +
      'lambda mu nu xi omicron pi varpi rho varrho sigma varsigma tau upsilon ' +
      'phi varphi chi psi omega Gamma Delta Theta Lambda Xi Pi Sigma Upsilon Phi Psi Omega ' +
      'operatorname').split(/\s+/);
    var map = Object.create(null);
    for (var index = 0; index < names.length; index += 1) map[names[index]] = 1;
    return map;
  })();

  function hasStrongMathCommand(tex) {
    var source = String(tex == null ? '' : tex);
    var re = /\\([a-zA-Z]+)/g;
    var match;
    while ((match = re.exec(source))) {
      if (STRONG_MATH_COMMANDS[match[1]]) return true;
    }
    return false;
  }

  /**
   * The PT-03/PT-04 extraction bug wrapped whole English sentences into
   * `\( \mathrm{...} \)`. KaTeX can "render" that as garbage, and the contract
   * requires a `[公式]` badge whenever the token is visibly prose. A token is
   * prose ONLY when it contains no strong math command AND is dominated by
   * short \mathrm word groups with essentially no residual formula structure.
   */
  function looksLikeProseMath(tex) {
    var source = String(tex == null ? '' : tex);
    if (!source.trim()) return false;
    if (hasStrongMathCommand(source)) return false;
    var groups = source.match(/\\mathrm\s*\{[^{}]*\}/g) || [];
    if (!groups.length) return false;
    var totalLetters = 0;
    var spacedGroups = 0;
    for (var index = 0; index < groups.length; index += 1) {
      var inner = groups[index].replace(/^\\mathrm\s*\{/, '').replace(/\}$/, '');
      totalLetters += (inner.match(/[A-Za-z]/g) || []).length;
      if (/\s/.test(inner.trim())) spacedGroups += 1;
    }
    /* Residual formula structure outside the \mathrm groups / spacing commands. */
    var residue = source
      .replace(/\\mathrm\s*\{[^{}]*\}/g, '')
      .replace(/\\(?:quad|qquad|,|;|:|!| )/g, ' ')
      .replace(/\\[a-zA-Z]+\*?/g, '')
      .replace(/[{}()[\]$^_\\]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    var residueLetters = (residue.match(/[A-Za-z]/g) || []).length;
    /* 1) one \mathrm{...} with spaces + many letters: a wrapped sentence. */
    if (groups.length === 1 && totalLetters >= 12 && spacedGroups >= 1) return true;
    /* 2) many word groups and essentially no residual math structure. */
    if (groups.length >= 3 && totalLetters >= 12 && residueLetters <= 3) return true;
    /* 3) very long \mathrm text (e.g. several sentences folded into groups). */
    if (totalLetters >= 32) return true;
    return false;
  }

  /**
   * Small TeX -> Unicode map so un-hydrated placeholders read like the formula
   * instead of disappearing: `\Gamma \vdash t` becomes "Γ ⊢ t" before KaTeX
   * takes over. Numeric/decoded failures never surface as visible backslashes.
   */
  var TEX_UNICODE = {
    alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', epsilon: 'ε', varepsilon: 'ε',
    zeta: 'ζ', eta: 'η', theta: 'θ', vartheta: 'ϑ', iota: 'ι', kappa: 'κ',
    lambda: 'λ', mu: 'μ', nu: 'ν', xi: 'ξ', omicron: 'ο', pi: 'π', varpi: 'ϖ',
    rho: 'ρ', varrho: 'ϱ', sigma: 'σ', varsigma: 'ς', tau: 'τ', upsilon: 'υ',
    phi: 'φ', varphi: 'φ', chi: 'χ', psi: 'ψ', omega: 'ω',
    Gamma: 'Γ', Delta: 'Δ', Theta: 'Θ', Lambda: 'Λ', Xi: 'Ξ', Pi: 'Π',
    Sigma: 'Σ', Upsilon: 'Υ', Phi: 'Φ', Psi: 'Ψ', Omega: 'Ω',
    times: '×', cdot: '·', cdots: '⋯', ldots: '…', dots: '…', prime: '′',
    to: '→', rightarrow: '→', leftarrow: '←', Rightarrow: '⇒', Leftarrow: '⇐',
    leftrightarrow: '↔', mapsto: '↦', vdash: '⊢', dashv: '⊣', models: '⊨',
    leq: '≤', le: '≤', geq: '≥', ge: '≥', neq: '≠', ne: '≠', approx: '≈',
    equiv: '≡', sim: '∼', cong: '≅', propto: '∝', in: '∈', notin: '∉',
    subset: '⊂', subseteq: '⊆', supset: '⊃', supseteq: '⊇', cup: '∪', cap: '∩',
    setminus: '∖', emptyset: '∅', forall: '∀', exists: '∃', neg: '¬', lnot: '¬',
    wedge: '∧', land: '∧', vee: '∨', lor: '∨', oplus: '⊕', otimes: '⊗',
    circ: '∘', partial: '∂', nabla: '∇', sum: '∑', prod: '∏', int: '∫',
    oint: '∮', infinity: '∞', star: '⋆', ast: '∗', bullet: '•',
    langle: '⟨', rangle: '⟩', lbrace: '{', rbrace: '}', lceil: '⌈', rceil: '⌉',
    lfloor: '⌊', rfloor: '⌋', mid: '|', vert: '|', Vert: '‖', quad: ' ', qquad: ' ',
    mathrm: '', mathbf: '', mathit: '', mathsf: '', mathtt: '', mathcal: '',
    operatorname: '', text: '', textrm: '', textbf: '', textit: '', texttt: '',
    mathbb: '', mathfrak: '', left: '', right: '', big: '', Big: '', bigl: '',
    bigr: '', Bigl: '', Bigr: '', displaystyle: '', textstyle: '', limits: '',
    nolimits: '', notag: '', nonumber: '', label: '', tag: '',
  };

  function texFallbackText(tex) {
    var plain = String(tex == null ? '' : tex)
      .replace(/\\begin\{[^{}]*\}/g, ' ')
      .replace(/\\end\{[^{}]*\}/g, ' ')
      /* control symbols: \, \; \: \! \\ \{ \} \% \& \# \_ \$ */
      .replace(/\\[,;:!]/g, ' ')
      .replace(/\\\\/g, ' ')
      .replace(/\\([{}%&#_$])/g, '$1')
      .replace(/\\([()[\]])/g, '$1')
      .replace(/\\(?:[a-zA-Z]+)\*?/g, function (command) {
        var name = command.replace(/^\\/, '').replace(/\*$/, '');
        return Object.prototype.hasOwnProperty.call(TEX_UNICODE, name) ? TEX_UNICODE[name] : ' ';
      })
      .replace(/\\ /g, ' ')
      .replace(/[{}^_]/g, '')
      .replace(/[\\]/g, '')
      .replace(/'/g, '′')
      .replace(/[ \t\u00a0]+/g, ' ')
      .trim();
    if (!plain) return '…';
    return plain.slice(0, 120);
  }

  function mathFailureBadge(tex) {
    var label = tr('formula');
    var hint = tr('formulaHint');
    var title = hint + (tex ? ' — ' + truncateTex(tex) : '');
    return '<span class="dr-formula-badge" role="img" aria-label="' + escapeHtml(label) +
      '" title="' + escapeHtml(title) + '" data-dr-tex="' + escapeHtml(truncateTex(tex)) + '">' +
      escapeHtml(label) + '</span>';
  }

  /** KaTeX output is HTML-only: no MathML <annotation> leaking the raw TeX. */
  function katexHtml(tex, displayMode) {
    var source = String(tex == null ? '' : tex);
    if (!source.trim()) return '';
    if (looksLikeProseMath(source)) return mathFailureBadge(source);
    var katex = katexLib();
    if (katex) {
      try {
        var html = katex.renderToString(source, {
          throwOnError: true,
          displayMode: Boolean(displayMode),
          strict: 'ignore',
          trust: false,
          output: 'html',
        });
        if (html && html.indexOf('katex-error') === -1) return html;
      } catch (_) { /* fall through to the badge */ }
    }
    return mathFailureBadge(source);
  }

  /**
   * Inline/display math placeholder, hydrated to KaTeX when it nears the view.
   * The placeholder text is a readable TeX->Unicode downgrade and never the
   * `[公式]` badge label: `[公式]` is reserved for genuine decode failures and
   * prose-wrapped math (contract §6.3). The raw TeX stays in the title only.
   */
  function mathPlaceholderHtml(tex, displayMode) {
    var source = String(tex == null ? '' : tex);
    if (!source.trim()) return '';
    if (looksLikeProseMath(source)) return mathFailureBadge(source);
    var className = displayMode ? 'dr-math-display' : 'dr-math-inline';
    var placeholderText = texFallbackText(source);
    var title = tr('formulaHint') + ' — ' + truncateTex(source);
    return '<span class="pt-math ' + className + '" data-tex="' + escapeHtml(source) +
      '" data-display="' + (displayMode ? '1' : '0') + '" title="' + escapeHtml(title) + '">' +
      escapeHtml(placeholderText) + '</span>';
  }

  function stripMathDelimiters(token) {
    var value = String(token == null ? '' : token).trim();
    if (value.length >= 4 && value.charAt(0) === '\\' && value.charAt(1) === '(' && value.slice(-2) === '\\)') {
      return { tex: value.slice(2, -2), display: false };
    }
    if (value.length >= 4 && value.charAt(0) === '\\' && value.charAt(1) === '[' && value.slice(-2) === '\\]') {
      return { tex: value.slice(2, -2), display: true };
    }
    if (value.length >= 4 && value.slice(0, 2) === '$$' && value.slice(-2) === '$$') {
      return { tex: value.slice(2, -2), display: true };
    }
    if (value.length >= 2 && value.charAt(0) === '$' && value.charAt(value.length - 1) === '$') {
      return { tex: value.slice(1, -1), display: false };
    }
    return { tex: value, display: false };
  }

  /** Text outside math tokens may still carry leftover TeX from broken jobs. */
  function sanitizePlainText(escaped) {
    return String(escaped == null ? '' : escaped)
      .replace(/\\(?:mathrm|text|mathbf|mathit|mathsf|mathtt|operatorname|textrm|textbf|textit)\s*\{([^{}]*)\}/g, '$1')
      .replace(/\\[a-zA-Z]+\*?/g, '')
      .replace(/\\[()[\]{}]/g, '')
      .replace(/\\[,;: ]/g, ' ')
      .replace(/\\quad|\\qquad/g, ' ');
  }

  function renderPlain(text) {
    var escaped = sanitizePlainText(escapeHtml(text));
    return escaped.replace(CITE_RE, '<sup class="dr-cite">[$1]</sup>');
  }

  /**
   * Escape model text then upgrade inline math to lazy KaTeX placeholders and
   * `[12]`-style citations to `<sup class="dr-cite">`. This is the ONLY path
   * model text takes into the DOM; model strings are never inserted raw.
   */
  function renderRich(text) {
    var source = String(text == null ? '' : text);
    if (!source) return '';
    var out = '';
    var cursor = 0;
    MATH_RE.lastIndex = 0;
    var match;
    while ((match = MATH_RE.exec(source))) {
      out += renderPlain(source.slice(cursor, match.index));
      var math = stripMathDelimiters(match[0]);
      out += mathPlaceholderHtml(math.tex, math.display);
      cursor = match.index + match[0].length;
    }
    out += renderPlain(source.slice(cursor));
    return out.replace(/\n+/g, ' ');
  }

  function looksLikeEnglishProse(text) {
    var stripped = String(text == null ? '' : text)
      .replace(/\\[a-zA-Z]+\s*/g, ' ')
      .replace(/[{}^_$]/g, ' ');
    var words = stripped.match(/[A-Za-z]{2,}/g) || [];
    if (words.length < 3) return false;
    return stripped.replace(/[^A-Za-z]/g, '').length >= 20;
  }

  /* --------------------------------------------------------------- style/font */
  var STYLE_DEFAULTS = {
    size: 1,
    weight: 'normal',
    italic: false,
    align: 'left',
    firstIndent: 0,
    leftIndent: 0,
    lineHeight: 1.55,
    spaceBefore: 0.6,
    spaceAfter: 0.4,
    listKind: 'none',
    listMarker: '',
  };

  function headingDefaultSize(level) {
    if (level <= 1) return 1.45;
    if (level === 2) return 1.2;
    if (level === 3) return 1.05;
    return 1.0;
  }

  function headingDefaultSpaceBefore(level) {
    var table = { 1: 1.6, 2: 1.2, 3: 0.9, 4: 0.7 };
    return table[Math.max(1, Math.min(4, level || 1))];
  }

  function defaultStyleFor(kind, level) {
    switch (kind) {
      case 'title':
        return { size: 1.9, weight: 'bold', align: 'center', lineHeight: 1.22, spaceBefore: 0, spaceAfter: 1.0 };
      case 'authors':
        return { size: 1.0, align: 'center', lineHeight: 1.5, spaceBefore: 0.2, spaceAfter: 1.2 };
      case 'abstract':
        return { size: 0.95, align: 'left', lineHeight: 1.65, spaceBefore: 0.4, spaceAfter: 1.0 };
      case 'heading': {
        var headingLevel = Math.max(1, Math.min(4, Number(level) || 1));
        return {
          size: headingDefaultSize(headingLevel), weight: 'bold', align: 'left',
          lineHeight: 1.3, spaceBefore: headingDefaultSpaceBefore(headingLevel), spaceAfter: 0.5,
        };
      }
      case 'caption':
        return { size: 0.82, align: 'center', italic: true, lineHeight: 1.4, spaceBefore: 0.3, spaceAfter: 1.0 };
      case 'figure':
      case 'table':
        return { size: 0.9, align: 'center', lineHeight: 1.4, spaceBefore: 1.0, spaceAfter: 0.9 };
      case 'equation':
        return { size: 1.0, align: 'center', lineHeight: 1.5, spaceBefore: 0.8, spaceAfter: 0.8 };
      case 'reference_heading':
        return { size: 1.2, weight: 'bold', align: 'left', lineHeight: 1.35, spaceBefore: 1.6, spaceAfter: 0.6 };
      case 'reference':
        return { size: 0.8, align: 'left', lineHeight: 1.45, spaceBefore: 0, spaceAfter: 0.15 };
      case 'footnote':
        return { size: 0.78, align: 'left', lineHeight: 1.4, spaceBefore: 0.2, spaceAfter: 0.8 };
      case 'code':
        return { size: 0.82, align: 'left', lineHeight: 1.5, spaceBefore: 0.6, spaceAfter: 0.6 };
      case 'paragraph':
        return { size: 1.0, align: 'justify', lineHeight: 1.55, spaceBefore: 0, spaceAfter: 0.6 };
      case 'toc_entry':
        return { size: 0.95, align: 'left', lineHeight: 1.35, spaceBefore: 0.1, spaceAfter: 0.15 };
      default:
        return { size: 0.95, align: 'left', lineHeight: 1.55, spaceBefore: 0.2, spaceAfter: 0.5 };
    }
  }

  function normalizeStyle(raw, kind, level, hasStyle) {
    var fallback = defaultStyleFor(kind, level);
    var output = {
      size: fallback.size,
      weight: fallback.weight || 'normal',
      italic: Boolean(fallback.italic),
      align: fallback.align || 'left',
      firstIndent: fallback.firstIndent || 0,
      leftIndent: fallback.leftIndent || 0,
      lineHeight: fallback.lineHeight || 1.55,
      spaceBefore: fallback.spaceBefore == null ? 0.6 : fallback.spaceBefore,
      spaceAfter: fallback.spaceAfter == null ? 0.4 : fallback.spaceAfter,
      listKind: 'none',
      listMarker: '',
    };
    if (!hasStyle) return output;
    var style = raw || {};
    if (Number.isFinite(Number(style.size))) output.size = clamp(style.size, 0.65, 2.6);
    if (style.weight === 'bold' || style.weight === 'normal') output.weight = style.weight;
    if (style.italic === true) output.italic = true;
    if (['left', 'justify', 'center', 'right'].indexOf(style.align) !== -1) output.align = style.align;
    if (Number.isFinite(Number(style.firstIndent))) output.firstIndent = clamp(style.firstIndent, 0, 6);
    if (Number.isFinite(Number(style.leftIndent))) output.leftIndent = clamp(style.leftIndent, 0, 8);
    if (Number.isFinite(Number(style.lineHeight))) output.lineHeight = clamp(style.lineHeight, 1.0, 2.4);
    if (Number.isFinite(Number(style.spaceBefore))) output.spaceBefore = clamp(style.spaceBefore, 0, 4);
    if (Number.isFinite(Number(style.spaceAfter))) output.spaceAfter = clamp(style.spaceAfter, 0, 4);
    if (style.listKind === 'bullet' || style.listKind === 'ordered') {
      output.listKind = style.listKind;
      if (style.listMarker != null) output.listMarker = String(style.listMarker).slice(0, 12);
    }
    return output;
  }

  /** Contract §4.3 rule 3 -- deterministic prefix detection, renderer fallback only. */
  function detectListFromText(text) {
    var value = String(text == null ? '' : text);
    var bullet = value.match(LIST_BULLET_PREFIX);
    if (bullet) return { listKind: 'bullet', listMarker: bullet[0].replace(/\s+/g, '').slice(0, 2) };
    var ordered = value.match(LIST_ORDERED_PREFIX);
    if (ordered) return { listKind: 'ordered', listMarker: ordered[0].trim().slice(0, 8) };
    return { listKind: 'none', listMarker: '' };
  }

  function stripListPrefix(text) {
    var value = String(text == null ? '' : text);
    if (LIST_BULLET_PREFIX.test(value)) {
      var bullet = value.match(LIST_BULLET_PREFIX);
      return value.slice(bullet[0].length);
    }
    if (LIST_ORDERED_PREFIX.test(value)) {
      var ordered = value.match(LIST_ORDERED_PREFIX);
      return value.slice(ordered[0].length);
    }
    return value;
  }

  function applyStyleVars(element, style) {
    element.style.setProperty('--dr-size', String(style.size));
    element.style.setProperty('--dr-weight', style.weight === 'bold' ? '700' : '400');
    element.style.setProperty('--dr-style', style.italic ? 'italic' : 'normal');
    element.style.setProperty('--dr-align', style.align);
    element.style.setProperty('--dr-first-indent', String(style.firstIndent));
    element.style.setProperty('--dr-left-indent', String(style.leftIndent));
    element.style.setProperty('--dr-lh', String(style.lineHeight));
    element.style.setProperty('--dr-sb', String(style.spaceBefore));
    element.style.setProperty('--dr-sa', String(style.spaceAfter));
  }

  /**
   * PT-07 contract A2-2 — CJK line-height floor.
   *
   * The text one block actually paints on one side: aligned sentence spans are
   * already joined into `buildSideInfo().text`, figures/tables use their per-side
   * caption, code and equations their own text. Used only for the floor decision;
   * the renderer keeps `block.style` untouched otherwise.
   */
  function blockRenderedText(block, side, model) {
    if (block.kind === 'figure' || block.kind === 'table') {
      var caption = side === 'source' ? block.captionSource : block.captionTarget;
      if (side === 'target' && !caption) caption = block.captionSource;
      return caption || '';
    }
    if (block.kind === 'code') return block.text || block.sourceText || '';
    if (block.kind === 'equation') return block.text || '';
    return buildSideInfo(block, side, model).text;
  }

  /** Effective line height (em): `max(style.lineHeight, 1.42)` when the block
   * paints CJK, exactly `style.lineHeight` otherwise (Latin fidelity). */
  function effectiveLineHeight(block, side, model) {
    var lineHeight = Number(block && block.style && block.style.lineHeight);
    if (!isFinite(lineHeight) || lineHeight <= 0) lineHeight = STYLE_DEFAULTS.lineHeight;
    if (!CJK_RE.test(String(blockRenderedText(block, side, model) || ''))) return lineHeight;
    return Math.max(lineHeight, CJK_LINE_HEIGHT_MIN);
  }

  /* ------------------------------------------------------------ model input */
  function normalizeSentences(list) {
    var output = [];
    if (!Array.isArray(list)) return output;
    for (var index = 0; index < list.length; index += 1) {
      var sentence = list[index];
      if (!sentence || typeof sentence !== 'object') continue;
      output.push({
        id: sentence.id != null ? String(sentence.id) : '',
        text: stringOr(sentence.text),
        untranslated: sentence.untranslated === true,
      });
    }
    return output;
  }

  function normalizePairs(list) {
    var output = [];
    if (!Array.isArray(list)) return output;
    for (var index = 0; index < list.length; index += 1) {
      var pair = list[index];
      if (!pair || typeof pair !== 'object' || pair.id == null) continue;
      var kind = stringOr(pair.kind) || '1:1';
      var approximate = pair.approximate === true || (kind !== '1:1' && kind !== 'unpaired');
      output.push({
        id: String(pair.id),
        kind: kind,
        approximate: approximate,
        untranslated: pair.untranslated === true,
        unpaired: kind === 'unpaired',
        source: Array.isArray(pair.source) ? pair.source.map(String) : [],
        target: Array.isArray(pair.target) ? pair.target.map(String) : [],
      });
    }
    return output;
  }

  function normalizeAsset(raw) {
    if (!raw || typeof raw !== 'object') return null;
    var asset = {
      index: numberOrNull(raw.index),
      id: stringOr(raw.id),
      kind: stringOr(raw.kind),
      url: stringOr(raw.url),
      width: numberOrNull(raw.width),
      height: numberOrNull(raw.height),
      orientation: stringOr(raw.orientation),
      rotation: numberOrNull(raw.rotation),
    };
    if (!asset.url && !asset.width) return null;
    return asset;
  }

  function normalizeBlock(raw, fallbackIndex) {
    if (!raw || typeof raw !== 'object') return null;
    var kind = String(raw.kind || 'other');
    if (!BLOCK_KINDS[kind]) kind = 'other';
    var level = numberOrNull(raw.level);
    var hasStyle = raw.style && typeof raw.style === 'object';
    var block = {
      id: raw.id != null && String(raw.id) ? String(raw.id) : 'b' + (fallbackIndex + 1),
      kind: kind,
      page: numberOrNull(raw.page),
      level: level,
      number: raw.number != null ? String(raw.number) : '',
      tocPage: raw.tocPage != null ? String(raw.tocPage) : '',
      style: normalizeStyle(raw.style, kind, level, hasStyle),
      sourceText: stringOr(raw.source),
      targetText: stringOr(raw.target),
      sentences: {
        source: normalizeSentences(raw.sentences && raw.sentences.source),
        target: normalizeSentences(raw.sentences && raw.sentences.target),
      },
      pairs: normalizePairs(raw.pairs),
      pairBySentence: Object.create(null),
      pairCount: 0,
      approximatePairCount: 0,
      untranslated: raw.untranslated === true,
      approx: raw.approx === true,
      asset: normalizeAsset(raw.asset),
      captionSource: stringOr(raw.captionSource),
      captionTarget: stringOr(raw.captionTarget),
      latex: stringOr(raw.latex),
      eqNumber: raw.eqNumber != null ? String(raw.eqNumber) : '',
      eqImage: stringOr(raw.eqImage),
      text: stringOr(raw.text),
      codeLang: stringOr(raw.codeLang),
      marker: stringOr(raw.marker),
    };
    /* Contract §4.2: `text` carries the source text for code/footnote blocks
     * (they have no aligned sentences). Feed it into the normal text pipeline
     * so footnotes are not rendered as empty shells. */
    if (!block.sourceText && block.text && (kind === 'footnote' || kind === 'reference' || kind === 'code')) {
      block.sourceText = block.text;
    }
    for (var pairIndex = 0; pairIndex < block.pairs.length; pairIndex += 1) {
      var pair = block.pairs[pairIndex];
      block.pairCount += 1;
      if (pair.approximate) block.approximatePairCount += 1;
      var ids = pair.source.concat(pair.target);
      for (var idIndex = 0; idIndex < ids.length; idIndex += 1) {
        if (!block.pairBySentence[ids[idIndex]]) block.pairBySentence[ids[idIndex]] = pair;
      }
    }
    if (block.approximatePairCount > 0) block.approx = true;
    if (block.style.listKind === 'none' && !hasStyle) {
      var detected = detectListFromText(block.sourceText || block.targetText || block.text);
      if (detected.listKind !== 'none') {
        block.style.listKind = detected.listKind;
        block.style.listMarker = detected.listMarker;
      }
    }
    if (block.style.listKind !== 'none' && !block.style.listMarker) {
      var marker = detectListFromText(block.sourceText || block.targetText || block.text);
      if (marker.listMarker) block.style.listMarker = marker.listMarker;
      else block.style.listMarker = block.style.listKind === 'bullet' ? '•' : '';
    }
    return block;
  }

  function synthesizeFrontBlocks(model, blocks) {
    var output = blocks.slice();
    var hasKind = function (kind) {
      for (var index = 0; index < output.length; index += 1) {
        if (output[index].kind === kind) return true;
      }
      return false;
    };
    var makeBlock = function (kind, source, target, level) {
      return normalizeBlock({
        id: 'front:' + kind,
        kind: kind,
        level: level || null,
        source: source || '',
        target: target || '',
        style: null,
      }, output.length);
    };
    if (!hasKind('title') && (model.title || model.sourceTitle)) {
      output.unshift(makeBlock('title', model.sourceTitle || model.title, model.title || model.sourceTitle));
    }
    if (!hasKind('authors') && (model.authors || model.authorsSource)) {
      var titleOffset = output.length && output[0].kind === 'title' ? 1 : 0;
      output.splice(titleOffset, 0, makeBlock('authors', model.authorsSource || model.authors, model.authors || model.authorsSource));
    }
    if (!hasKind('abstract') && (model.abstractSource || model.abstractTarget)) {
      var afterFront = 0;
      while (afterFront < output.length && (output[afterFront].kind === 'title' || output[afterFront].kind === 'authors')) {
        afterFront += 1;
      }
      output.splice(afterFront, 0, makeBlock('abstract', model.abstractSource, model.abstractTarget));
    }
    return output;
  }

  function normalizeModel(model) {
    var raw = model && typeof model === 'object' ? model : {};
    var rawBlocks = Array.isArray(raw.blocks) ? raw.blocks : [];
    var blocks = [];
    for (var index = 0; index < rawBlocks.length; index += 1) {
      var block = normalizeBlock(rawBlocks[index], index);
      if (block) blocks.push(block);
    }
    blocks = synthesizeFrontBlocks(raw, blocks);
    var figures = 0;
    var tables = 0;
    var equations = 0;
    for (var countIndex = 0; countIndex < blocks.length; countIndex += 1) {
      if (blocks[countIndex].kind === 'figure') figures += 1;
      else if (blocks[countIndex].kind === 'table') tables += 1;
      else if (blocks[countIndex].kind === 'equation') equations += 1;
    }
    var counts = raw.counts && typeof raw.counts === 'object' ? raw.counts : {};
    return {
      version: numberOrNull(raw.version),
      jobId: stringOr(raw.jobId),
      title: stringOr(raw.title),
      sourceTitle: stringOr(raw.sourceTitle),
      authors: stringOr(raw.authors),
      authorsSource: stringOr(raw.authorsSource),
      sourceLang: normalizeCode(raw.sourceLang),
      targetLang: normalizeCode(raw.targetLang),
      counts: {
        pages: numberOrNull(counts.pages) || 0,
        blocks: numberOrNull(counts.blocks) || blocks.length,
        figures: numberOrNull(counts.figures) || figures,
        tables: numberOrNull(counts.tables) || tables,
        equations: numberOrNull(counts.equations) || equations,
      },
      warnings: Array.isArray(raw.warnings) ? raw.warnings : [],
      blocks: blocks,
    };
  }

  /* --------------------------------------------------------------- side info */

  /**
   * Front-matter kinds whose target text is legitimately the same as the source
   * (author/affiliation names, institution lines, emails): the "target is still
   * English prose" heuristic must not paint a 未翻译 badge on them. Explicit
   * host markers (block.untranslated === true, missing target text) still fall
   * back with the badge — only the heuristic is exempted.
   */
  var UNTRANSLATED_HEURISTIC_EXEMPT_KINDS = { authors: 1, other: 1 };

  /** True when the "translation" is just the source English text (untranslated). */
  function isUntranslatedTarget(block, sourceText, targetText, targetLang) {
    if (block.untranslated === true) return true;
    if (!targetText) return Boolean(sourceText);
    if (UNTRANSLATED_HEURISTIC_EXEMPT_KINDS[block.kind]) return false;
    if (isCjkLang(targetLang) || !/^en/i.test(String(targetLang || 'en'))) {
      var left = collapseWhitespace(sourceText);
      var right = collapseWhitespace(targetText);
      if (!left || left !== right) return false;
      if (looksLikeEnglishProse(left)) return true;
      // Both sides are the same prose in the target language: still a broken
      // translation, but only flag it when the source is English prose.
      return false;
    }
    return false;
  }

  function joinSeparator(previous, next) {
    if (!previous || !next) return '';
    if (/\s$/.test(previous) || /^\s/.test(next)) return '';
    var last = previous.slice(-1);
    var first = next.charAt(0);
    if (CJK_END_RE.test(last) && CJK_END_RE.test(first)) return '';
    if (CJK_END_RE.test(last) && /[，。；：、！？）》」』】]/.test(last)) return '';
    return SPACE;
  }

  function joinSentenceTexts(sentences) {
    var output = '';
    var previous = '';
    for (var index = 0; index < (sentences || []).length; index += 1) {
      var text = sentences[index] && sentences[index].text ? sentences[index].text : '';
      if (!text) continue;
      output += previous ? joinSeparator(previous, text) + text : text;
      previous = text;
    }
    return output;
  }

  /** A sentence span that carries only the list marker ("1.", "•", "(a)"). */
  var MARKER_ONLY_RE = /^(?:[•▪◦‣∙·●○■□–—]|\(?\d{1,2}[.)]|\([a-zA-Z]\)|[a-zA-Z][.)])$/;

  function isMarkerOnlyText(text) {
    var value = String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
    return value === '' || MARKER_ONLY_RE.test(value);
  }

  /**
   * Everything a pane needs to render one block's text on one side:
   * reconstructed text, per-sentence spans (with pair/approximate/untranslated
   * flags) and the fallback decision used for the target column.
   */
  function buildSideInfo(block, side, model) {
    var isTarget = side === 'target';
    var rawText = isTarget ? block.targetText : block.sourceText;
    var fallback = false;
    if (isTarget) {
      if (!rawText && block.sourceText) {
        rawText = block.sourceText;
        fallback = true;
      } else if (rawText && block.sourceText && isUntranslatedTarget(block, block.sourceText, rawText, model.targetLang)) {
        rawText = block.sourceText;
        fallback = true;
      } else if (block.untranslated && block.sourceText) {
        rawText = block.sourceText;
        fallback = true;
      }
    }
    var sentenceSource = isTarget ? block.sentences.target : block.sentences.source;
    var sentences = [];
    var display = rawText;
    if (!fallback && sentenceSource.length) {
      var previous = '';
      var parts = [];
      for (var index = 0; index < sentenceSource.length; index += 1) {
        var sentence = sentenceSource[index];
        var text = sentence.text;
        if (!text) continue;
        var separator = index === 0 ? '' : joinSeparator(previous, text);
        parts.push(separator + text);
        previous = text;
        var pair = block.pairBySentence[sentence.id] || null;
        var pairId = pair && !pair.unpaired && !pair.untranslated && !sentence.untranslated ? pair.id : null;
        sentences.push({
          id: sentence.id,
          text: text,
          pairId: pairId,
          pair: pair,
          approximate: Boolean(pair && pair.approximate),
          untranslated: sentence.untranslated || Boolean(pair && pair.untranslated),
        });
      }
      if (sentences.length) display = parts.join('');
      else sentences = [];
    }
    if (block.style.listKind && block.style.listKind !== 'none') {
      /* Alignment sometimes emits the list marker as its own sentence ("1.",
       * "•") and sometimes keeps it attached to the first sentence. Drop the
       * marker-only sentence, then strip any remaining inline marker prefix, so
       * the `.dr-li-mark` we render is never duplicated ("1. 1. …"). Both the
       * source and the translated side go through the same path; a translation
       * that dropped the marker simply keeps our marker. */
      var dropped = false;
      while (sentences.length && isMarkerOnlyText(sentences[0].text)) {
        sentences.shift();
        dropped = true;
      }
      if (sentences.length) {
        var firstStripped = stripListPrefix(sentences[0].text);
        if (firstStripped !== sentences[0].text) {
          sentences[0].text = firstStripped;
          dropped = true;
        }
      }
      if (sentences.length) display = joinSentenceTexts(sentences);
      else if (dropped) display = '';
      else display = stripListPrefix(display);
    } else if (sentences.length) {
      display = joinSentenceTexts(sentences);
    }
    return {
      text: display,
      rawText: rawText,
      sentences: sentences,
      isFallback: fallback,
      hasText: Boolean(display),
    };
  }

  /* ------------------------------------------------------------------ render */

  function makeBadge(className, labelKey, hintKey) {
    var badge = document.createElement('span');
    badge.className = 'dr-badge ' + className;
    badge.textContent = tr(labelKey);
    badge.title = tr(hintKey);
    badge.setAttribute('data-dr-i18n', labelKey);
    badge.setAttribute('data-dr-i18n-title', hintKey);
    return badge;
  }

  function untranslatedBadge() {
    return makeBadge('dr-badge-untranslated', 'untranslated', 'untranslatedHint');
  }

  function translationOnlyBadge() {
    return makeBadge('dr-badge-translation-only', 'translationOnly', 'translationOnlyHint');
  }

  function badgeWrapper(badge) {
    var wrapper = document.createElement('span');
    wrapper.className = 'dr-badge-wrap';
    wrapper.appendChild(badge);
    return wrapper;
  }

  function textTagFor(block) {
    switch (block.kind) {
      case 'title':
        return 'h1';
      case 'heading':
        if (block.level >= 4) return 'h5';
        if (block.level === 3) return 'h4';
        if (block.level === 2) return 'h3';
        return 'h2';
      case 'reference_heading':
        return 'h2';
      case 'footnote':
        return 'aside';
      case 'authors':
      case 'abstract':
      case 'caption':
      case 'reference':
      case 'paragraph':
      case 'other':
      default:
        return 'p';
    }
  }

  function textClassFor(block) {
    switch (block.kind) {
      case 'title':
        return 'dr-title';
      case 'authors':
        return 'dr-authors';
      case 'abstract':
        return 'dr-abstract';
      case 'heading':
        return 'dr-heading dr-heading-l' + Math.max(1, Math.min(4, block.level || 1));
      case 'caption':
        return 'dr-caption';
      case 'reference_heading':
        return 'dr-ref-heading';
      case 'reference':
        return 'dr-ref';
      case 'footnote':
        return 'dr-footnote';
      case 'other':
        return 'dr-para dr-other';
      case 'toc_entry':
        return 'dr-para dr-toc-entry';
      default:
        return 'dr-para';
    }
  }

  function formulaBadgeNode(tex) {
    var badge = document.createElement('span');
    badge.className = 'dr-formula-badge';
    badge.textContent = tr('formula');
    var title = tr('formulaHint');
    if (tex) title += ' — ' + truncateTex(tex);
    badge.title = title;
    badge.setAttribute('role', 'img');
    badge.setAttribute('aria-label', tr('formula'));
    badge.setAttribute('data-dr-i18n', 'formula');
    badge.setAttribute('data-dr-tex', truncateTex(tex));
    return badge;
  }

  /* --------------------------------------------------------------- view core */

  function DocReaderView(root, options) {
    this.root = root;
    this.options = options || {};
    this.model = null;
    this.blocks = [];
    this.blockIndexById = Object.create(null);
    this.panes = { source: null, target: null };
    this.body = null;
    this.splitter = null;
    this.mode = 'compare';
    this.lang = 'zh-CN';
    this.sourceLang = 'en';
    this.targetLang = 'zh-CN';
    this.zoomSource = ZOOM_DEFAULT;
    this.zoomTarget = ZOOM_DEFAULT;
    this.splitRatio = SPLIT_DEFAULT;
    this.storageKey = DEFAULT_STORAGE_KEY;
    this.activePair = null;
    this.hoverPair = null;
    this.lastHoverSpan = null;
    /* PT-17 §4.1: false = hover only highlights (double-click still aligns). */
    this.autoAlign = AUTO_ALIGN_DEFAULT;
    this.quoteText = null;
    this.quoteApplied = false;
    this.destroyed = true;
    this.ready = false;
    this.listeners = [];
    this.observers = [];
    this.resizeObserver = null;
    this.resizeHandler = null;
    this.rafId = 0;
    this.addedClassNames = [];
    this.segmentBlocks = SEGMENT_BLOCKS;
    this.initialSegments = INITIAL_SEGMENTS;
  }

  DocReaderView.prototype.mount = function (model) {
    this.teardown();
    this.destroyed = false;
    this.ready = false;
    this.model = normalizeModel(model);
    this.blocks = this.model.blocks;
    this.sourceLang = this.model.sourceLang;
    this.targetLang = this.model.targetLang;
    this.lang = normalizeLang(this.options.lang || this.model.targetLang);
    this.mode = this.options.mode === 'single' ? 'single' : 'compare';
    this.storageKey = String(this.options.storageKey || DEFAULT_STORAGE_KEY);
    this.zoomSource = clamp(numberOrNull(this.options.zoomSrc) == null ? ZOOM_DEFAULT : this.options.zoomSrc, ZOOM_MIN, ZOOM_MAX);
    this.zoomTarget = clamp(numberOrNull(this.options.zoomTarget) == null ? ZOOM_DEFAULT : this.options.zoomTarget, ZOOM_MIN, ZOOM_MAX);
    this.splitRatio = this.initialSplitRatio();
    this.autoAlign = booleanOption(this.options.autoAlign, AUTO_ALIGN_DEFAULT);
    this.activePair = null;
    this.hoverPair = null;
    this.lastHoverSpan = null;
    this.quoteText = null;
    this.quoteApplied = false;
    this.blockIndexById = Object.create(null);
    for (var index = 0; index < this.blocks.length; index += 1) {
      this.blockIndexById[this.blocks[index].id] = index;
    }
    this.buildShell();
    this.applyMode();
    this.applyZoom();
    this.applySplit();
    this.buildSegments(this.panes.source);
    this.buildSegments(this.panes.target);
    this.wireContentEvents();
    this.wireSplitter();
    this.wireLayoutObservers();
    this.renderInitialSegments();
    this.ready = true;
  };

  /* ------------------------------------------------------------------- shell */

  DocReaderView.prototype.buildShell = function () {
    var root = this.root;
    root.textContent = '';
    root.classList.add('dr-root');
    this.addedClassNames = ['dr-root'];
    var custom = stringOr(this.options.className).split(/\s+/).filter(Boolean);
    for (var customIndex = 0; customIndex < custom.length; customIndex += 1) {
      root.classList.add(custom[customIndex]);
      this.addedClassNames.push(custom[customIndex]);
    }
    root.setAttribute('lang', this.lang === 'en' ? 'en' : 'zh-CN');
    if (this.model.version != null) root.setAttribute('data-dr-version', String(this.model.version));
    if (this.model.jobId) root.setAttribute('data-dr-job', this.model.jobId);

    var body = document.createElement('div');
    body.className = 'dr-body';
    this.body = body;

    var sourcePane = this.createPane('source');
    var targetPane = this.createPane('target');
    this.panes.source = sourcePane;
    this.panes.target = targetPane;

    var splitter = document.createElement('div');
    splitter.className = 'dr-splitter';
    splitter.setAttribute('role', 'separator');
    splitter.setAttribute('aria-orientation', 'vertical');
    splitter.setAttribute('aria-valuemin', String(Math.round(SPLIT_MIN * 100)));
    splitter.setAttribute('aria-valuemax', String(Math.round(SPLIT_MAX * 100)));
    splitter.setAttribute('aria-label', tr('splitterTitle'));
    splitter.title = tr('splitterTitle') + ' · ' + tr('splitterHint');
    splitter.tabIndex = 0;
    this.splitter = splitter;

    body.appendChild(sourcePane.pane);
    body.appendChild(splitter);
    body.appendChild(targetPane.pane);
    root.appendChild(body);
  };

  DocReaderView.prototype.createPane = function (side) {
    var pane = document.createElement('div');
    pane.className = 'dr-pane dr-pane-' + side;
    pane.setAttribute('data-side', side);
    var scroll = document.createElement('div');
    scroll.className = 'dr-scroll';
    scroll.setAttribute('data-side', side);
    scroll.setAttribute('tabindex', '0');
    scroll.setAttribute('role', 'region');
    scroll.setAttribute('aria-label', side === 'source' ? tr('sourcePane') : tr('targetPane'));
    var article = document.createElement('div');
    article.className = 'dr-article';
    article.setAttribute('lang', side === 'source' ? this.sourceLang : this.targetLang);
    scroll.appendChild(article);
    pane.appendChild(scroll);
    return {
      side: side,
      pane: pane,
      scroll: scroll,
      article: article,
      segments: [],
      segmentObserver: null,
      mathObserver: null,
      lastWidth: 0,
    };
  };

  /* ---------------------------------------------------------------- segments */

  DocReaderView.prototype.measurePaneWidth = function (pane) {
    if (!pane || !pane.scroll) return 0;
    var width = pane.scroll.clientWidth;
    if (!width) width = pane.lastWidth;
    if (width) pane.lastWidth = width;
    return width || 0;
  };

  DocReaderView.prototype.estimateTextLength = function (block, side) {
    var text;
    if (block.kind === 'figure' || block.kind === 'table') {
      text = (side === 'source' ? block.captionSource : block.captionTarget) || block.sourceText || '';
    } else if (block.kind === 'equation') {
      text = block.latex || block.eqNumber || '';
    } else if (block.kind === 'code') {
      text = block.text || block.sourceText || '';
    } else if (side === 'source') {
      text = block.sourceText;
    } else {
      text = block.targetText || block.sourceText;
    }
    return String(text == null ? '' : text).length;
  };

  DocReaderView.prototype.estimateBlockHeight = function (block, side) {
    var pane = this.panes[side];
    var width = this.measurePaneWidth(pane);
    var contentWidth = Math.max(300, width - 60);
    var style = block.style || STYLE_DEFAULTS;
    var zoom = (side === 'source' ? this.zoomSource : this.zoomTarget) / 100;
    var fontPx = BASE_FONT * style.size * zoom;
    /* PT-07 A2-2: placeholder estimates must use the same CJK line-height floor
     * as the rendered block, or lazy segment heights under-estimate CJK rows. */
    var linePx = fontPx * effectiveLineHeight(block, side, this.model);
    var margins = (style.spaceBefore + style.spaceAfter) * 0.9 * fontPx;

    if (block.kind === 'figure' || block.kind === 'table') {
      var ratio = 0.66;
      if (block.asset && Number(block.asset.width) > 0 && Number(block.asset.height) > 0) {
        ratio = Number(block.asset.height) / Number(block.asset.width);
      }
      var imageHeight = Math.min(680, Math.round(contentWidth * ratio));
      var captionLength = this.estimateTextLength(block, side);
      var captionLines = captionLength ? Math.max(1, Math.ceil(captionLength / charsPerLine(contentWidth, this.sideLang(side)))) : 0;
      return Math.max(80, Math.round(imageHeight + captionLines * BASE_FONT * 0.86 * 1.4 + margins + 18));
    }
    if (block.kind === 'equation') {
      return Math.max(46, Math.round(fontPx * 2.1 + margins + 18));
    }
    if (block.kind === 'code') {
      var codeText = stringOr(block.text || block.sourceText);
      var codeLines = Math.max(1, codeText.split('\n').length);
      return Math.max(52, Math.round(codeLines * BASE_FONT * 0.86 * 1.52 + margins + 20));
    }
    var textLength = this.estimateTextLength(block, side);
    var cpl = charsPerLine(contentWidth, this.sideLang(side));
    var lines = Math.max(1, Math.ceil(textLength / cpl));
    if (block.kind === 'heading' || block.kind === 'title') lines = 1 + Math.floor((textLength - 1) / Math.max(8, cpl));
    var extra = block.style && block.style.listKind !== 'none' ? 2 : 0;
    return Math.max(20, Math.round(lines * linePx + margins + 4 + extra));
  };

  function charsPerLine(contentWidth, lang) {
    var base = isCjkLang(lang) ? 52 : 110;
    var scale = Math.max(0.45, Math.min(1.7, contentWidth / 760));
    return Math.max(14, Math.round(base * scale));
  }

  DocReaderView.prototype.sideLang = function (side) {
    return side === 'source' ? this.sourceLang : this.targetLang;
  };

  DocReaderView.prototype.buildSegments = function (pane) {
    if (!pane) return;
    pane.segments = [];
    var blockCount = this.blocks.length;
    if (!blockCount) {
      if (pane.side === 'target') {
        var empty = document.createElement('div');
        empty.className = 'dr-empty';
        empty.textContent = tr('empty') + ' ' + tr('emptyHint');
        pane.article.appendChild(empty);
      }
      return;
    }
    for (var start = 0; start < blockCount; start += SEGMENT_BLOCKS) {
      var end = Math.min(start + SEGMENT_BLOCKS, blockCount);
      var height = 0;
      for (var blockIndex = start; blockIndex < end; blockIndex += 1) {
        height += this.estimateBlockHeight(this.blocks[blockIndex], pane.side);
      }
      var segment = {
        index: pane.segments.length,
        start: start,
        end: end,
        height: Math.max(80, Math.round(height)),
        rendered: false,
        slot: null,
      };
      segment.slot = this.createSegmentSlot(segment);
      pane.article.appendChild(segment.slot);
      pane.segments.push(segment);
    }
    if (typeof IntersectionObserver === 'function') {
      var self = this;
      pane.segmentObserver = new IntersectionObserver(function (entries) {
        for (var entryIndex = 0; entryIndex < entries.length; entryIndex += 1) {
          var entry = entries[entryIndex];
          if (!entry || !entry.isIntersecting) continue;
          var segmentIndex = Number(entry.target.getAttribute('data-seg'));
          if (Number.isFinite(segmentIndex)) self.renderSegment(pane, segmentIndex);
        }
      }, { root: pane.scroll, rootMargin: SEGMENT_ROOT_MARGIN, threshold: 0 });
      this.observers.push(pane.segmentObserver);
      for (var observeIndex = INITIAL_SEGMENTS; observeIndex < pane.segments.length; observeIndex += 1) {
        try { pane.segmentObserver.observe(pane.segments[observeIndex].slot); } catch (_) { /* ignore */ }
      }
    }
    if (typeof IntersectionObserver === 'function') {
      var view = this;
      pane.mathObserver = new IntersectionObserver(function (entries) {
        for (var mathIndex = 0; mathIndex < entries.length; mathIndex += 1) {
          if (entries[mathIndex] && entries[mathIndex].isIntersecting) view.hydrateMath(entries[mathIndex].target);
        }
      }, { root: pane.scroll, rootMargin: MATH_ROOT_MARGIN, threshold: 0 });
      this.observers.push(pane.mathObserver);
    }
    /* Safety net on top of the IntersectionObserver: a private scroller may be
     * scrolled programmatically by the host, so hydrate whatever is near this
     * pane's viewport on the next frame (still lazy: ~240px margin only). This
     * keeps visible formulas hydrated well inside the <1s contract target. */
    var owner = this;
    this.addListener(pane.scroll, 'scroll', function () {
      if (!pane.hydrateScheduled) {
        pane.hydrateScheduled = true;
        var run = function () {
          pane.hydrateScheduled = false;
          owner.hydrateViewportMath(pane);
        };
        if (typeof requestAnimationFrame === 'function') requestAnimationFrame(run);
        else setTimeout(run, 16);
      }
    }, { passive: true });
  };

  DocReaderView.prototype.hydrateViewportMath = function (pane) {
    if (this.destroyed || !pane || !pane.article || !pane.scroll) return;
    var nodes = pane.article.querySelectorAll('.pt-math[data-tex]');
    if (!nodes.length) return;
    var bounds = pane.scroll.getBoundingClientRect();
    var margin = 240;
    for (var index = 0; index < nodes.length; index += 1) {
      var node = nodes[index];
      var rect = node.getBoundingClientRect();
      if (rect.bottom > bounds.top - margin && rect.top < bounds.bottom + margin) this.hydrateMath(node);
    }
  };

  DocReaderView.prototype.scheduleViewportHydration = function (pane) {
    if (!pane || pane.hydrateScheduled) return;
    pane.hydrateScheduled = true;
    var view = this;
    var run = function () {
      pane.hydrateScheduled = false;
      view.hydrateViewportMath(pane);
    };
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(run);
    else setTimeout(run, 16);
  };

  DocReaderView.prototype.createSegmentSlot = function (segment) {
    var slot = document.createElement('div');
    slot.className = 'dr-seg dr-seg-pending';
    slot.setAttribute('data-seg', String(segment.index));
    slot.setAttribute('aria-hidden', 'true');
    slot.style.height = segment.height + 'px';
    return slot;
  };

  DocReaderView.prototype.renderInitialSegments = function () {
    var sides = ['source', 'target'];
    for (var sideIndex = 0; sideIndex < sides.length; sideIndex += 1) {
      var pane = this.panes[sides[sideIndex]];
      if (!pane) continue;
      var limit = Math.min(INITIAL_SEGMENTS, pane.segments.length);
      for (var index = 0; index < limit; index += 1) this.renderSegment(pane, index);
    }
  };

  DocReaderView.prototype.renderSegment = function (pane, index) {
    if (this.destroyed) return;
    if (!pane || !pane.segments) return;
    var segment = pane.segments[index];
    if (!segment || segment.rendered) return;
    segment.rendered = true;
    var fragment = document.createDocumentFragment();
    for (var blockIndex = segment.start; blockIndex < segment.end; blockIndex += 1) {
      var block = this.blocks[blockIndex];
      var element = block ? this.renderBlock(block, pane.side) : null;
      if (element) fragment.appendChild(element);
    }
    segment.slot.textContent = '';
    segment.slot.appendChild(fragment);
    segment.slot.classList.remove('dr-seg-pending');
    segment.slot.removeAttribute('aria-hidden');
    segment.slot.style.height = '';
    this.observeMathIn(pane, segment.slot);
    this.reapplyActiveIn(segment.slot);
    this.reapplyHoverIn(segment.slot);
    this.reapplyQuoteIn(segment.slot);
    this.scheduleViewportHydration(pane);
    if (pane.segmentObserver) {
      try { pane.segmentObserver.unobserve(segment.slot); } catch (_) { /* ignore */ }
    }
  };

  DocReaderView.prototype.ensurePanesRendered = function (pane, untilIndex) {
    if (!pane) return;
    for (var index = 0; index < pane.segments.length && index <= untilIndex; index += 1) this.renderSegment(pane, index);
  };

  DocReaderView.prototype.renderBlock = function (block, side) {
    var element = document.createElement('div');
    element.className = 'dr-block dr-kind-' + block.kind + ' dr-side-' + side;
    element.setAttribute('data-block-id', block.id);
    element.setAttribute('data-side', side);
    element.setAttribute('data-kind', block.kind);
    if (block.page !== null) element.setAttribute('data-page', String(block.page));
    if (block.untranslated) element.classList.add('dr-untranslated');
    if (block.approx) element.classList.add('dr-approx-block');
    if (block.level != null && (block.kind === 'heading' || block.kind === 'toc_entry')) element.setAttribute('data-level', String(block.level));
    applyStyleVars(element, block.style);
    /* PT-07 A2-2: only CJK blocks get the line-height floor; Latin blocks keep
     * the exact host style line-height. */
    var lineHeight = effectiveLineHeight(block, side, this.model);
    if (lineHeight > block.style.lineHeight) element.style.setProperty('--dr-lh', String(lineHeight));
    var content = this.renderBlockContent(block, side);
    if (content) {
      element.appendChild(content);
      if (content.getAttribute && content.getAttribute('data-fallback') === '1') element.classList.add('dr-source-fallback');
    }
    return element;
  };

  DocReaderView.prototype.renderBlockContent = function (block, side) {
    switch (block.kind) {
      case 'figure':
        return this.renderAsset(block, side, 'figure');
      case 'table':
        return this.renderAsset(block, side, 'table');
      case 'equation':
        return this.renderEquation(block);
      case 'code':
        return this.renderCode(block);
      default:
        return this.renderTextBlock(block, side);
    }
  };

  DocReaderView.prototype.renderTextBlock = function (block, side) {
    var info = buildSideInfo(block, side, this.model);
    if (!info.hasText && block.style.listKind === 'none') {
      if (side === 'source') return badgeWrapper(translationOnlyBadge());
      return null;
    }
    var content;
    var target = null;
    if (block.style.listKind !== 'none') {
      content = document.createElement('div');
      content.className = 'dr-li dr-li-' + block.style.listKind;
      var marker = document.createElement('span');
      marker.className = 'dr-li-mark';
      marker.setAttribute('aria-hidden', 'true');
      marker.textContent = block.style.listMarker || (block.style.listKind === 'bullet' ? '•' : '');
      var textWrap = document.createElement('span');
      textWrap.className = 'dr-li-text';
      this.fillInline(textWrap, info, block);
      target = textWrap;
      content.appendChild(marker);
      content.appendChild(textWrap);
    } else {
      var tag = textTagFor(block);
      content = document.createElement(tag);
      var className = textClassFor(block);
      if (className) content.className = className;
      if (block.kind === 'footnote' && block.marker) {
        var footnoteMarker = document.createElement('sup');
        footnoteMarker.className = 'dr-fn-mark';
        footnoteMarker.textContent = block.marker;
        content.appendChild(footnoteMarker);
        content.appendChild(document.createTextNode(SPACE));
      }
      if ((block.kind === 'heading' || block.kind === 'reference_heading' || block.kind === 'toc_entry') && block.number && info.text.indexOf(block.number) !== 0) {
        content.appendChild(document.createTextNode(block.number + SPACE));
      }
      this.fillInline(content, info, block);
      if (block.kind === 'toc_entry' && block.tocPage) {
        var tocPageEl = document.createElement('span');
        tocPageEl.className = 'dr-toc-page';
        tocPageEl.textContent = block.tocPage;
        content.appendChild(document.createTextNode(SPACE));
        content.appendChild(tocPageEl);
      }
      target = content;
    }
    if (info.isFallback) {
      content.classList.add('dr-source-fallback');
      content.setAttribute('lang', this.sourceLang);
      content.setAttribute('data-fallback', '1');
      var badge = untranslatedBadge();
      if (target) {
        target.appendChild(document.createTextNode(SPACE));
        target.appendChild(badge);
      } else {
        content.appendChild(document.createTextNode(SPACE));
        content.appendChild(badge);
      }
    }
    return content;
  };

  DocReaderView.prototype.fillInline = function (element, info, block) {
    if (!element) return;
    if (info.sentences && info.sentences.length) {
      var previous = '';
      for (var index = 0; index < info.sentences.length; index += 1) {
        var sentence = info.sentences[index];
        if (index > 0) {
          var separator = joinSeparator(previous, sentence.text);
          if (separator) element.appendChild(document.createTextNode(separator));
        }
        var span = document.createElement('span');
        span.className = 'dr-s';
        if (sentence.id) span.setAttribute('data-sent', sentence.id);
        span.setAttribute('data-block', block.id);
        if (sentence.pairId) {
          span.setAttribute('data-pair', sentence.pairId);
          if (sentence.approximate) {
            span.classList.add('dr-approx');
            span.setAttribute('data-approx-kind', sentence.pair && sentence.pair.kind ? sentence.pair.kind : '');
            span.title = tr('approximateNote') + (sentence.pair && sentence.pair.kind ? ' · ' + sentence.pair.kind : '');
          }
        } else {
          span.classList.add('dr-unpaired');
        }
        span.innerHTML = renderRich(sentence.text);
        element.appendChild(span);
        previous = sentence.text;
      }
    } else {
      element.innerHTML = renderRich(info.text);
    }
  };

  DocReaderView.prototype.renderEquation = function (block) {
    var wrap = document.createElement('div');
    wrap.className = 'dr-equation';
    var body = document.createElement('div');
    body.className = 'dr-equation-body';
    if (block.latex) {
      body.innerHTML = mathPlaceholderHtml(block.latex, true);
    } else if (block.eqImage) {
      var image = document.createElement('img');
      image.className = 'dr-eq-img';
      image.src = block.eqImage;
      image.alt = block.eqNumber ? 'equation ' + block.eqNumber : 'equation';
      image.loading = 'lazy';
      body.appendChild(image);
      body.appendChild(formulaBadgeNode(''));
    } else if (block.text) {
      body.innerHTML = renderRich(block.text);
    }
    wrap.appendChild(body);
    if (block.eqNumber) {
      var number = document.createElement('span');
      number.className = 'dr-eq-number';
      number.textContent = '(' + String(block.eqNumber).replace(/^\(+/, '').replace(/\)+$/, '') + ')';
      wrap.appendChild(number);
    }
    return wrap;
  };

  DocReaderView.prototype.renderCode = function (block) {
    var pre = document.createElement('pre');
    pre.className = 'dr-code';
    var code = document.createElement('code');
    code.textContent = block.text || block.sourceText || '';
    if (block.codeLang) code.setAttribute('data-lang', block.codeLang);
    pre.appendChild(code);
    return pre;
  };

  DocReaderView.prototype.renderAsset = function (block, side, kind) {
    var figure = document.createElement('figure');
    figure.className = 'dr-figure dr-asset dr-asset-' + kind;
    if (block.asset && block.asset.url) {
      var image = document.createElement('img');
      image.className = 'dr-asset-img';
      image.src = block.asset.url;
      image.alt = block.asset.id || (kind === 'table' ? tr('table') : tr('figure'));
      image.loading = 'lazy';
      image.decoding = 'async';
      if (Number(block.asset.width) > 0) image.setAttribute('width', String(Math.round(block.asset.width)));
      if (Number(block.asset.height) > 0) image.setAttribute('height', String(Math.round(block.asset.height)));
      image.addEventListener('error', function () { image.classList.add('dr-asset-broken'); });
      figure.appendChild(image);
    } else {
      var missing = document.createElement('div');
      missing.className = 'dr-asset-missing';
      missing.textContent = kind === 'table' ? tr('table') : tr('figure');
      figure.appendChild(missing);
    }
    var caption = side === 'source' ? block.captionSource : block.captionTarget;
    var fallback = false;
    if (side === 'target' && !caption && block.captionSource) {
      caption = block.captionSource;
      fallback = true;
    }
    if (caption) {
      var captionElement = document.createElement('figcaption');
      captionElement.className = 'dr-figcaption';
      captionElement.innerHTML = renderRich(caption);
      if (fallback) {
        captionElement.classList.add('dr-source-fallback');
        captionElement.setAttribute('lang', this.sourceLang);
        captionElement.appendChild(document.createTextNode(SPACE));
        captionElement.appendChild(untranslatedBadge());
        figure.setAttribute('data-fallback', '1');
      }
      figure.appendChild(captionElement);
    }
    return figure;
  };

  /* -------------------------------------------------------------- lazy math */

  DocReaderView.prototype.observeMathIn = function (pane, scope) {
    if (!scope) return;
    var nodes = scope.querySelectorAll('.pt-math[data-tex]');
    if (!nodes.length) return;
    if (!pane || !pane.mathObserver) {
      for (var fallbackIndex = 0; fallbackIndex < nodes.length; fallbackIndex += 1) this.hydrateMath(nodes[fallbackIndex]);
      return;
    }
    for (var index = 0; index < nodes.length; index += 1) {
      try { pane.mathObserver.observe(nodes[index]); } catch (_) { /* ignore */ }
    }
  };

  DocReaderView.prototype.hydrateMath = function (element) {
    if (!element || typeof element.getAttribute !== 'function') return;
    var tex = element.getAttribute('data-tex');
    if (tex === null) return;
    var display = element.getAttribute('data-display') === '1';
    element.removeAttribute('data-tex');
    var html;
    try {
      html = katexHtml(tex, display);
    } catch (_) {
      html = mathFailureBadge(tex);
    }
    element.innerHTML = html;
    element.classList.add('pt-math-ready');
    this.observers.forEach(function (observer) {
      try { observer.unobserve(element); } catch (_) { /* ignore */ }
    });
  };

  DocReaderView.prototype.hydrateAllMath = function () {
    if (this.destroyed || !this.root) return;
    var nodes = this.root.querySelectorAll('.pt-math[data-tex]');
    for (var index = 0; index < nodes.length; index += 1) this.hydrateMath(nodes[index]);
  };

  /* ------------------------------------------------------------- interaction */

  DocReaderView.prototype.addListener = function (target, type, handler, options) {
    if (!target || typeof target.addEventListener !== 'function') return;
    target.addEventListener(type, handler, options);
    this.listeners.push({ target: target, type: type, handler: handler, options: options });
  };

  DocReaderView.prototype.wireContentEvents = function () {
    var self = this;
    this.addListener(this.root, 'mouseover', function (event) { self.onHover(event); });
    this.addListener(this.root, 'mouseout', function (event) { self.onHoverOut(event); });
    this.addListener(this.root, 'click', function (event) { self.onClick(event); });
    /* PT-17 §4.1: double-click always aligns the opposite pane once (whether or
     * not autoAlign is on). Left-click selection semantics stay untouched. */
    this.addListener(this.root, 'dblclick', function (event) { self.onDoubleClick(event); });
    this.addListener(this.root, 'mouseup', function () { self.publishSelection(); });
    this.addListener(this.root, 'keyup', function () { self.publishSelection(); });
    this.addListener(this.root, 'contextmenu', function (event) { self.onContextMenu(event); });
    this.addListener(window, 'beforeprint', function () {
      self.ensureAllRendered();
      self.hydrateAllMath();
    });
  };

  DocReaderView.prototype.onHover = function (event) {
    var span = closestElement(event.target, '.dr-s');
    if (span) this.lastHoverSpan = span;
    var pairId = span ? span.getAttribute('data-pair') : null;
    if (!pairId) {
      if (this.hoverPair) this.clearHover();
      return;
    }
    if (pairId === this.hoverPair) return;
    this.clearHover();
    this.hoverPair = pairId;
    var nodes = this.root.querySelectorAll(pairSelector(pairId));
    for (var index = 0; index < nodes.length; index += 1) nodes[index].classList.add('dr-hot');
    /* PT-17 §4.1: opt-in one-shot alignment on hover pair change. Off by default
     * so plain hover keeps the frozen "highlight only, never scroll" contract. */
    if (this.autoAlign) this.alignPair(span);
  };

  DocReaderView.prototype.onHoverOut = function (event) {
    var span = closestElement(event.target, '.dr-s');
    if (!span) return;
    var related = event.relatedTarget;
    var next = related && related.nodeType === 1 && related.closest ? related.closest('.dr-s') : null;
    if (next && next.getAttribute('data-pair') === span.getAttribute('data-pair')) return;
    if (this.hoverPair) this.clearHover();
  };

  DocReaderView.prototype.clearHover = function () {
    this.hoverPair = null;
    var nodes = this.root.querySelectorAll('.dr-s.dr-hot');
    for (var index = 0; index < nodes.length; index += 1) nodes[index].classList.remove('dr-hot');
  };

  DocReaderView.prototype.onClick = function (event) {
    if (event.target && event.target.closest && event.target.closest('.dr-splitter')) return;
    var span = closestElement(event.target, '.dr-s');
    if (!span) {
      this.setActivePair(null);
      return;
    }
    var pairId = span.getAttribute('data-pair');
    if (!pairId) {
      this.setActivePair(null);
      return;
    }
    this.setActivePair(pairId);
    var blockEl = closestElement(span, '.dr-block');
    dispatchCustom('pt-reader-select', {
      pairId: pairId,
      sentenceId: span.getAttribute('data-sent') || null,
      blockId: span.getAttribute('data-block') || (blockEl ? blockEl.getAttribute('data-block-id') : null),
      page: pageOfBlockElement(blockEl),
      side: sideOfElement(span),
    });
  };

  /**
   * PT-17 §4.1: double-click always aligns once, independently of autoAlign.
   * It reuses the click selection (a dblclick is preceded by two clicks, so
   * `pt-reader-select` already fired) and only prevents the browser's default
   * word-selection so the sentence stays readable while the panes move.
   */
  DocReaderView.prototype.onDoubleClick = function (event) {
    if (!event) return;
    if (event.target && event.target.closest && event.target.closest('.dr-splitter')) return;
    var span = closestElement(event.target, '.dr-s');
    if (!span) return;
    if (typeof event.preventDefault === 'function') event.preventDefault();
    var pairId = span.getAttribute('data-pair');
    if (!pairId) {
      this.setActivePair(null);
      return;
    }
    this.setActivePair(pairId);
    this.alignPair(span);
  };

  DocReaderView.prototype.setActivePair = function (pairId) {
    var next = pairId == null || pairId === '' ? null : String(pairId);
    this.activePair = next;
    if (!this.root) return;
    var active = this.root.querySelectorAll('.dr-s.dr-active');
    for (var index = 0; index < active.length; index += 1) active[index].classList.remove('dr-active');
    if (!next) return;
    var nodes = this.root.querySelectorAll(pairSelector(next));
    for (var nodeIndex = 0; nodeIndex < nodes.length; nodeIndex += 1) nodes[nodeIndex].classList.add('dr-active');
  };

  /* ------------------------------------------------ PT-17 §4.1 pair align */

  /** View-level toggle. Returns the effective state (callers may echo it). */
  DocReaderView.prototype.setAutoAlign = function (enabled) {
    var next = booleanOption(enabled, AUTO_ALIGN_DEFAULT);
    var changed = next !== this.autoAlign;
    this.autoAlign = next;
    if (changed) dispatchCustom('pt-reader-autoalign', { enabled: next });
    return next;
  };

  DocReaderView.prototype.getAutoAlign = function () {
    return this.autoAlign === true;
  };

  /** Block id owning `pairId` on one side; used only to find lazy segments. */
  DocReaderView.prototype.blockIdForPair = function (pairId, side) {
    if (!pairId) return null;
    var key = side === 'source' ? 'source' : 'target';
    for (var index = 0; index < this.blocks.length; index += 1) {
      var block = this.blocks[index];
      var sentences = block.sentences ? block.sentences[key] : null;
      if (!sentences || !sentences.length) continue;
      for (var sentenceIndex = 0; sentenceIndex < sentences.length; sentenceIndex += 1) {
        var pair = block.pairBySentence[sentences[sentenceIndex].id];
        if (pair && pair.id === pairId) return block.id;
      }
    }
    return null;
  };

  /**
   * First rendered span of `pairId` on `side`. When the owning segment is still
   * a lazy placeholder this renders ONLY that segment through getBlockElement()
   * — never ensureAllRendered(), so alignment keeps the lazy contract.
   */
  DocReaderView.prototype.findPairSpan = function (pairId, side) {
    var pane = this.panes[side];
    if (!pane || !pane.article) return null;
    var nodes = pane.article.querySelectorAll(pairSelector(pairId));
    if (nodes.length) return nodes[0];
    var blockId = this.blockIdForPair(pairId, side);
    if (!blockId) return null;
    var block = this.getBlockElement(blockId, side);
    if (!block) return null;
    nodes = block.querySelectorAll(pairSelector(pairId));
    return nodes.length ? nodes[0] : null;
  };

  /** First-line viewport top of an inline span; null when unlaid/display:none.
   *  A wrapped sentence yields several rects and the first one is line 1. */
  function firstRectTop(node) {
    if (!node) return null;
    try {
      var rects = node.getClientRects ? node.getClientRects() : null;
      if (rects && rects.length) {
        var top = Number(rects[0].top);
        if (Number.isFinite(top)) return top;
      }
      if (node.getBoundingClientRect) {
        var rect = node.getBoundingClientRect();
        var fallbackTop = rect ? Number(rect.top) : NaN;
        if (Number.isFinite(fallbackTop)) return fallbackTop;
      }
    } catch (_) { /* detached node: geometry is meaningless */ }
    return null;
  }

  /**
   * PT-17 §4.1: one-shot alignment. Scroll the OPPOSITE pane by the first-line
   * client-rect delta so both sides of the pair share one viewport Y. This is
   * idempotent and never installs a scroll listener (the renderer has none), so
   * it cannot recurse or fight the user; unmatched pairs are a silent no-op.
   * Returns true when the opposite scroller was actually moved.
   */
  DocReaderView.prototype.alignPair = function (span) {
    if (this.destroyed || !span || !this.ready) return false;
    var pairId = span.getAttribute ? span.getAttribute('data-pair') : null;
    if (!pairId) return false;
    var side = sideOfElement(span);
    if (side !== 'source' && side !== 'target') {
      if (this.panes.target && this.panes.target.pane
        && this.panes.target.pane.contains && this.panes.target.pane.contains(span)) side = 'target';
      else if (this.panes.source && this.panes.source.pane
        && this.panes.source.pane.contains && this.panes.source.pane.contains(span)) side = 'source';
      else return false;
    }
    var otherSide = side === 'source' ? 'target' : 'source';
    var otherPane = this.panes[otherSide];
    if (!otherPane || !otherPane.scroll) return false;
    var otherSpan = this.findPairSpan(pairId, otherSide);
    if (!otherSpan) return false;
    var anchorTop = firstRectTop(span);
    var otherTop = firstRectTop(otherSpan);
    if (anchorTop === null || otherTop === null) return false;
    var delta = otherTop - anchorTop;
    if (!Number.isFinite(delta) || delta === 0) return false;
    var scroll = otherPane.scroll;
    var next = (Number(scroll.scrollTop) || 0) + delta;
    scroll.scrollTop = next < 0 ? 0 : next;
    return true;
  };

  DocReaderView.prototype.reapplyActiveIn = function (scope) {
    if (!scope || !this.activePair) return;
    var nodes = scope.querySelectorAll(pairSelector(this.activePair));
    for (var index = 0; index < nodes.length; index += 1) nodes[index].classList.add('dr-active');
  };

  DocReaderView.prototype.reapplyHoverIn = function (scope) {
    if (!scope || !this.hoverPair) return;
    var nodes = scope.querySelectorAll(pairSelector(this.hoverPair));
    for (var index = 0; index < nodes.length; index += 1) nodes[index].classList.add('dr-hot');
  };

  DocReaderView.prototype.selectionInfo = function () {
    var selection = window.getSelection ? window.getSelection() : null;
    if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return null;
    var range;
    try { range = selection.getRangeAt(0); } catch (_) { return null; }
    if (!range || !this.root.contains(range.commonAncestorContainer)) return null;
    var text = collapseWhitespace(String(selection.toString() || '')).slice(0, 4000);
    if (!text) return null;
    var spans = this.root.querySelectorAll('.dr-s[data-sent]');
    var sentenceIds = [];
    var pairId = null;
    var anchorSpan = null;
    for (var index = 0; index < spans.length && sentenceIds.length < 40; index += 1) {
      var span = spans[index];
      var intersects = false;
      try { intersects = range.intersectsNode(span); } catch (_) { intersects = false; }
      if (!intersects) continue;
      var sentenceId = span.getAttribute('data-sent');
      if (sentenceId) sentenceIds.push(sentenceId);
      if (!pairId && span.getAttribute('data-pair')) pairId = span.getAttribute('data-pair');
      if (!anchorSpan) anchorSpan = span;
    }
    var blockEl = anchorSpan ? closestElement(anchorSpan, '.dr-block') : null;
    return {
      text: text,
      sentenceIds: sentenceIds,
      sentenceId: sentenceIds[0] || null,
      pairId: pairId,
      blockId: blockEl ? blockEl.getAttribute('data-block-id') : null,
      page: pageOfBlockElement(blockEl),
      side: anchorSpan ? sideOfElement(anchorSpan) : null,
    };
  };

  DocReaderView.prototype.hoveredInfo = function (event) {
    var span = closestElement(event.target, '.dr-s');
    if (span) this.lastHoverSpan = span;
    if (!span) span = this.lastHoverSpan && this.root.contains(this.lastHoverSpan) ? this.lastHoverSpan : null;
    var blockEl = span ? closestElement(span, '.dr-block') : closestElement(event.target, '.dr-block');
    if (!span && !blockEl) return null;
    var sentenceId = span ? span.getAttribute('data-sent') : null;
    return {
      text: span ? collapseWhitespace(span.textContent).slice(0, 2000) : collapseWhitespace(blockEl.textContent).slice(0, 2000),
      sentenceIds: sentenceId ? [sentenceId] : [],
      sentenceId: sentenceId,
      pairId: span ? span.getAttribute('data-pair') : null,
      blockId: span && span.getAttribute('data-block')
        ? span.getAttribute('data-block')
        : (blockEl ? blockEl.getAttribute('data-block-id') : null),
      page: pageOfBlockElement(blockEl),
      side: span ? sideOfElement(span) : (blockEl ? sideOfElement(blockEl) : null),
    };
  };

  DocReaderView.prototype.publishSelection = function () {
    if (this.destroyed) return;
    dispatchCustom('pt-reader-selection', this.selectionInfo());
  };

  DocReaderView.prototype.onContextMenu = function (event) {
    if (!event) return;
    if (event.defaultPrevented) return;
    if (event.target && event.target.closest && event.target.closest('.dr-splitter')) return;
    if (typeof event.preventDefault === 'function') event.preventDefault();
    if (typeof event.stopPropagation === 'function') event.stopPropagation();
    var detail = this.selectionInfo() || this.hoveredInfo(event) || {};
    detail.x = Math.round(Number(event.clientX) || 0);
    detail.y = Math.round(Number(event.clientY) || 0);
    dispatchCustom('pt-reader-contextmenu', detail);
  };

  /* ------------------------------------------------------------- quote marks */

  function quoteWalkNodes(container) {
    var walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT, {
      acceptNode: function (node) {
        var parent = node.parentNode;
        if (!parent) return NodeFilter.FILTER_REJECT;
        if (parent.closest && parent.closest('.katex, .dr-math-display, .dr-li-mark, .dr-eq-number, .dr-formula-badge, .dr-badge, .dr-fn-mark, .dr-cite')) {
          return NodeFilter.FILTER_REJECT;
        }
        if (!node.nodeValue || !node.nodeValue.trim()) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      },
    });
    var nodes = [];
    var full = '';
    var current = walker.nextNode();
    while (current) {
      nodes.push({ node: current, start: full.length });
      full += current.nodeValue;
      current = walker.nextNode();
    }
    return { nodes: nodes, full: full };
  }

  /**
   * Wrap the first occurrence of `needle` (whitespace-insensitive) inside
   * `container` with `<mark class="dr-quote-hl">`. Returns true when wrapped.
   */
  function wrapQuoteIn(container, needle) {
    if (!container || !needle) return false;
    var collected = quoteWalkNodes(container);
    if (!collected.full) return false;
    var mapping = [];
    var normalized = '';
    var raw = collected.full;
    for (var index = 0; index < raw.length; index += 1) {
      var char = raw.charAt(index);
      if (/\s/.test(char)) {
        if (normalized && normalized.charAt(normalized.length - 1) === ' ') {
          mapping.push(mapping[mapping.length - 1]);
          continue;
        }
        normalized += ' ';
        mapping.push(index);
      } else {
        normalized += char;
        mapping.push(index);
      }
    }
    var normalizedNeedle = collapseWhitespace(needle);
    if (!normalizedNeedle) return false;
    var start = normalized.indexOf(normalizedNeedle);
    if (start === -1) return false;
    var end = start + normalizedNeedle.length;
    var rawStart = mapping[start];
    var rawEnd = mapping[end - 1] + 1;
    var wrapped = 0;
    for (var nodeIndex = collected.nodes.length - 1; nodeIndex >= 0; nodeIndex -= 1) {
      var entry = collected.nodes[nodeIndex];
      var nodeText = entry.node.nodeValue;
      var nodeStart = entry.start;
      var nodeEnd = nodeStart + nodeText.length;
      if (nodeEnd <= rawStart || nodeStart >= rawEnd) continue;
      var from = Math.max(rawStart, nodeStart) - nodeStart;
      var to = Math.min(rawEnd, nodeEnd) - nodeStart;
      if (to <= from) continue;
      var fragment = document.createDocumentFragment();
      if (from > 0) fragment.appendChild(document.createTextNode(nodeText.slice(0, from)));
      var mark = document.createElement('mark');
      mark.className = 'dr-quote-hl';
      mark.textContent = nodeText.slice(from, to);
      fragment.appendChild(mark);
      if (to < nodeText.length) fragment.appendChild(document.createTextNode(nodeText.slice(to)));
      if (entry.node.parentNode) entry.node.parentNode.replaceChild(fragment, entry.node);
      wrapped += 1;
    }
    return wrapped > 0;
  }

  DocReaderView.prototype.clearQuoteHighlight = function () {
    this.quoteText = null;
    this.quoteApplied = false;
    if (!this.root) return;
    var marks = this.root.querySelectorAll('mark.dr-quote-hl');
    for (var index = 0; index < marks.length; index += 1) {
      var mark = marks[index];
      var parent = mark.parentNode;
      if (!parent) continue;
      while (mark.firstChild) parent.insertBefore(mark.firstChild, mark);
      parent.removeChild(mark);
      parent.normalize();
    }
  };

  DocReaderView.prototype.applyQuoteIn = function (scope) {
    if (!scope || !this.quoteText || this.quoteApplied) return false;
    var blocks = scope.querySelectorAll ? scope.querySelectorAll('.dr-block') : [];
    for (var index = 0; index < blocks.length; index += 1) {
      if (blocks[index].querySelector('mark.dr-quote-hl')) continue;
      if (wrapQuoteIn(blocks[index], this.quoteText)) {
        this.quoteApplied = true;
        return true;
      }
    }
    return false;
  };

  DocReaderView.prototype.reapplyQuoteIn = function (scope) {
    if (!this.quoteText || this.quoteApplied) return;
    this.applyQuoteIn(scope);
  };

  DocReaderView.prototype.highlightQuote = function (text) {
    this.clearQuoteHighlight();
    var value = collapseWhitespace(text == null ? '' : text);
    if (!value) return false;
    this.quoteText = value;
    var panes = ['source', 'target'];
    for (var sideIndex = 0; sideIndex < panes.length; sideIndex += 1) {
      var pane = this.panes[panes[sideIndex]];
      if (!pane) continue;
      for (var segmentIndex = 0; segmentIndex < pane.segments.length && !this.quoteApplied; segmentIndex += 1) {
        var segment = pane.segments[segmentIndex];
        if (!segment.rendered) continue;
        this.applyQuoteIn(segment.slot);
      }
      if (this.quoteApplied) break;
    }
    return this.quoteApplied;
  };

  /* ---------------------------------------------------------------- layout */

  DocReaderView.prototype.readStoredSplit = function () {
    try {
      var raw = window.localStorage.getItem(this.storageKey);
      var value = Number(raw);
      if (Number.isFinite(value) && value >= SPLIT_MIN && value <= SPLIT_MAX) return value;
    } catch (_) { /* localStorage unavailable */ }
    return null;
  };

  DocReaderView.prototype.persistSplit = function () {
    try {
      window.localStorage.setItem(this.storageKey, String(Math.round(this.splitRatio * 1000) / 1000));
    } catch (_) { /* ignore */ }
  };

  /** Explicit option wins; otherwise restore the splitter position from storage. */
  DocReaderView.prototype.initialSplitRatio = function () {
    var explicit = numberOrNull(this.options.split);
    if (explicit != null) return clamp(explicit, SPLIT_MIN, SPLIT_MAX);
    var stored = this.readStoredSplit();
    if (stored != null) return stored;
    return SPLIT_DEFAULT;
  };

  DocReaderView.prototype.setSplitRatio = function (ratio, persist) {
    var value = Number(ratio);
    if (!Number.isFinite(value)) return;
    this.splitRatio = clamp(value, SPLIT_MIN, SPLIT_MAX);
    this.applySplit();
    if (persist) this.persistSplit();
  };

  /* View-level names mirror the module API (frozen interface, Lead 2026-11-03). */
  DocReaderView.prototype.setSplit = function (ratio) {
    if (this.destroyed) return;
    this.setSplitRatio(ratio, true);
  };

  DocReaderView.prototype.getSplit = function () {
    return this.splitRatio;
  };

  DocReaderView.prototype.applySplit = function () {
    if (!this.root) return;
    var percent = Math.round(this.splitRatio * 100000) / 1000;
    this.root.style.setProperty('--dr-split', percent + '%');
    if (this.splitter) this.splitter.setAttribute('aria-valuenow', String(Math.round(this.splitRatio * 100)));
  };

  DocReaderView.prototype.applyMode = function () {
    if (!this.root) return;
    this.root.classList.toggle('dr-single', this.mode === 'single');
    if (this.panes.source) this.panes.source.pane.setAttribute('aria-hidden', this.mode === 'single' ? 'true' : 'false');
    if (this.splitter) this.splitter.setAttribute('aria-hidden', this.mode === 'single' ? 'true' : 'false');
  };

  DocReaderView.prototype.applyZoom = function () {
    if (this.panes.source) this.panes.source.pane.style.setProperty('--dr-zoom', String(this.zoomSource / 100));
    if (this.panes.target) this.panes.target.pane.style.setProperty('--dr-zoom', String(this.zoomTarget / 100));
  };

  DocReaderView.prototype.ratioFromClientX = function (clientX) {
    if (!this.body) return this.splitRatio;
    var rect = this.body.getBoundingClientRect();
    if (!rect || !rect.width) return this.splitRatio;
    return (Number(clientX) - rect.left) / rect.width;
  };

  DocReaderView.prototype.wireSplitter = function () {
    var self = this;
    var splitter = this.splitter;
    if (!splitter) return;
    var dragging = false;
    var stopDragging = function () {
      if (!dragging) return;
      dragging = false;
      splitter.classList.remove('dr-splitter-dragging');
      self.persistSplit();
    };
    this.addListener(splitter, 'pointerdown', function (event) {
      if (event.button !== undefined && event.button !== 0) return;
      dragging = true;
      splitter.classList.add('dr-splitter-dragging');
      try { splitter.setPointerCapture(event.pointerId); } catch (_) { /* ignore */ }
      event.preventDefault();
    });
    this.addListener(splitter, 'pointermove', function (event) {
      if (!dragging) return;
      self.setSplitRatio(self.ratioFromClientX(event.clientX), false);
    });
    this.addListener(splitter, 'pointerup', stopDragging);
    this.addListener(splitter, 'pointercancel', stopDragging);
    this.addListener(splitter, 'lostpointercapture', stopDragging);
    this.addListener(splitter, 'dblclick', function (event) {
      event.preventDefault();
      self.setSplitRatio(SPLIT_DEFAULT, true);
    });
    this.addListener(splitter, 'keydown', function (event) {
      var step = event.shiftKey ? 0.1 : 0.02;
      if (event.key === 'ArrowLeft') self.setSplitRatio(self.splitRatio - step, true);
      else if (event.key === 'ArrowRight') self.setSplitRatio(self.splitRatio + step, true);
      else if (event.key === 'Home' || event.key === 'Enter') self.setSplitRatio(SPLIT_DEFAULT, true);
      else if (event.key === 'End') self.setSplitRatio(SPLIT_MAX, true);
      else return;
      event.preventDefault();
    });
  };

  DocReaderView.prototype.wireLayoutObservers = function () {
    var self = this;
    if (typeof ResizeObserver === 'function' && this.body) {
      try {
        this.resizeObserver = new ResizeObserver(function () {
          self.scheduleLayoutRefresh();
        });
        this.resizeObserver.observe(this.body);
        return;
      } catch (_) { this.resizeObserver = null; }
    }
    this.resizeHandler = function () { self.scheduleLayoutRefresh(); };
    this.addListener(window, 'resize', this.resizeHandler);
  };

  DocReaderView.prototype.scheduleLayoutRefresh = function () {
    var self = this;
    if (this.rafId) return;
    var run = function () {
      self.rafId = 0;
      self.refreshPendingHeights();
    };
    if (typeof requestAnimationFrame === 'function') this.rafId = requestAnimationFrame(run);
    else this.rafId = setTimeout(run, 16);
  };

  DocReaderView.prototype.refreshPendingHeights = function () {
    if (this.destroyed) return;
    var sides = ['source', 'target'];
    for (var sideIndex = 0; sideIndex < sides.length; sideIndex += 1) {
      var pane = this.panes[sides[sideIndex]];
      if (!pane) continue;
      for (var index = 0; index < pane.segments.length; index += 1) {
        var segment = pane.segments[index];
        if (segment.rendered || !segment.slot) continue;
        var height = 0;
        for (var blockIndex = segment.start; blockIndex < segment.end; blockIndex += 1) {
          height += this.estimateBlockHeight(this.blocks[blockIndex], pane.side);
        }
        segment.height = Math.max(80, Math.round(height));
        segment.slot.style.height = segment.height + 'px';
      }
    }
  };

  /* ----------------------------------------------------------------- API ops */

  /** The mounted view returns itself, so callers may chain module-style or view-style. */
  DocReaderView.prototype.get = function () { return this; };

  DocReaderView.prototype.setMode = function (mode) {
    if (this.destroyed || !this.model) return;
    var next = mode === 'single' ? 'single' : 'compare';
    if (next === this.mode) return;
    this.mode = next;
    this.applyMode();
    var self = this;
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(function () {
        self.refreshPendingHeights();
        self.scheduleViewportHydration(self.panes.source);
        self.scheduleViewportHydration(self.panes.target);
      });
    }
  };

  DocReaderView.prototype.setZoom = function (sourceZoom, targetZoom) {
    if (this.destroyed) return;
    this.zoomSource = clamp(numberOrNull(sourceZoom) == null ? this.zoomSource : sourceZoom, ZOOM_MIN, ZOOM_MAX);
    this.zoomTarget = clamp(numberOrNull(targetZoom) == null ? this.zoomTarget : targetZoom, ZOOM_MIN, ZOOM_MAX);
    this.applyZoom();
    this.scheduleLayoutRefresh();
    this.scheduleViewportHydration(this.panes.source);
    this.scheduleViewportHydration(this.panes.target);
  };

  DocReaderView.prototype.setLang = function (lang) {
    if (!this.root) return;
    this.lang = normalizeLang(lang);
    setLanguage(this.lang);
    this.root.setAttribute('lang', this.lang === 'en' ? 'en' : 'zh-CN');
    var sourcePane = this.panes.source;
    var targetPane = this.panes.target;
    if (sourcePane) sourcePane.scroll.setAttribute('aria-label', tr('sourcePane'));
    if (targetPane) targetPane.scroll.setAttribute('aria-label', tr('targetPane'));
    if (this.splitter) {
      this.splitter.setAttribute('aria-label', tr('splitterTitle'));
      this.splitter.title = tr('splitterTitle') + ' · ' + tr('splitterHint');
    }
    var badges = this.root.querySelectorAll('.dr-badge[data-dr-i18n]');
    for (var index = 0; index < badges.length; index += 1) {
      var key = badges[index].getAttribute('data-dr-i18n');
      var titleKey = badges[index].getAttribute('data-dr-i18n-title');
      if (key) badges[index].textContent = tr(key);
      if (titleKey) badges[index].title = tr(titleKey);
    }
    var formulaBadges = this.root.querySelectorAll('.dr-formula-badge');
    for (var formulaIndex = 0; formulaIndex < formulaBadges.length; formulaIndex += 1) {
      formulaBadges[formulaIndex].textContent = tr('formula');
      var tex = formulaBadges[formulaIndex].getAttribute('data-dr-tex');
      formulaBadges[formulaIndex].title = tr('formulaHint') + (tex ? ' — ' + tex : '');
      formulaBadges[formulaIndex].setAttribute('aria-label', tr('formula'));
    }
    var placeholders = this.root.querySelectorAll('.pt-math[data-tex][title]');
    for (var placeholderIndex = 0; placeholderIndex < placeholders.length; placeholderIndex += 1) {
      var placeholderTex = placeholders[placeholderIndex].getAttribute('data-tex');
      placeholders[placeholderIndex].title = tr('formulaHint') + (placeholderTex ? ' — ' + truncateTex(placeholderTex) : '');
    }
    var approx = this.root.querySelectorAll('.dr-s.dr-approx');
    for (var approxIndex = 0; approxIndex < approx.length; approxIndex += 1) {
      var kind = approx[approxIndex].getAttribute('data-approx-kind');
      approx[approxIndex].title = tr('approximateNote') + (kind ? ' · ' + kind : '');
    }
  };

  DocReaderView.prototype.scrollTops = function () {
    return {
      source: this.panes.source && this.panes.source.scroll ? this.panes.source.scroll.scrollTop : 0,
      target: this.panes.target && this.panes.target.scroll ? this.panes.target.scroll.scrollTop : 0,
    };
  };

  DocReaderView.prototype.renderSegmentCount = function () {
    var total = 0;
    var sides = ['source', 'target'];
    for (var sideIndex = 0; sideIndex < sides.length; sideIndex += 1) {
      var pane = this.panes[sides[sideIndex]];
      if (!pane) continue;
      for (var index = 0; index < pane.segments.length; index += 1) {
        if (pane.segments[index].rendered) total += 1;
      }
    }
    return total;
  };

  DocReaderView.prototype.ensureAllRendered = function () {
    if (this.destroyed) return;
    var sides = ['source', 'target'];
    for (var sideIndex = 0; sideIndex < sides.length; sideIndex += 1) {
      var pane = this.panes[sides[sideIndex]];
      if (!pane) continue;
      for (var index = 0; index < pane.segments.length; index += 1) this.renderSegment(pane, index);
    }
  };

  DocReaderView.prototype.getBlockElement = function (blockId, side) {
    if (this.destroyed) return null;
    var pane = this.panes[side === 'source' ? 'source' : 'target'];
    if (!pane) return null;
    var id = String(blockId == null ? '' : blockId).replace(/["\\]/g, '');
    var element = pane.article.querySelector('.dr-block[data-block-id="' + id + '"]');
    if (element) return element;
    var index = this.blockIndexById[blockId];
    if (index == null) return null;
    var segmentIndex = Math.floor(index / SEGMENT_BLOCKS);
    this.renderSegment(pane, segmentIndex);
    return pane.article.querySelector('.dr-block[data-block-id="' + id + '"]');
  };

  /* ------------------------------------------- PT-15 §4.6: block focus jump */

  /**
   * Remove the transient highlight and restore any inline style it overrode.
   * Kept defensive: a highlight is decoration and must never throw.
   */
  DocReaderView.prototype.clearBlockFocus = function () {
    if (this.focusTimer) {
      clearTimeout(this.focusTimer);
      this.focusTimer = 0;
    }
    var marked = this.root && this.root.querySelectorAll
      ? this.root.querySelectorAll('.dr-block-focus')
      : [];
    for (var index = 0; index < marked.length; index += 1) {
      var element = marked[index];
      var backup = element.__ptFocusBackup || null;
      element.classList.remove('dr-block-focus');
      try {
        if (backup) {
          element.style.outline = backup.outline;
          element.style.outlineOffset = backup.outlineOffset;
          element.style.backgroundColor = backup.backgroundColor;
          element.style.transition = backup.transition;
        }
      } catch (_) { /* ignore */ }
      try { delete element.__ptFocusBackup; } catch (_) { element.__ptFocusBackup = null; }
    }
  };

  /**
   * PT-15 §4.6: scroll both columns to `blockId` (each pane to its own copy of
   * the block, so the pair stays visually aligned near the top of the column)
   * and flash a short highlight. The lazy segment containing the block is
   * rendered on demand through getBlockElement(). Returns true when the block
   * exists on at least one side; false means "unknown block id" and lets the
   * caller show a fallback.
   */
  DocReaderView.prototype.focusBlock = function (blockId) {
    if (this.destroyed || !this.ready) return false;
    var id = String(blockId == null ? '' : blockId).replace(/["\\]/g, '');
    if (!id) return false;
    this.clearBlockFocus();
    var sides = ['source', 'target'];
    var found = false;
    for (var sideIndex = 0; sideIndex < sides.length; sideIndex += 1) {
      var pane = this.panes[sides[sideIndex]];
      if (!pane) continue;
      var element = this.getBlockElement(id, sides[sideIndex]);
      if (!element || typeof element.getBoundingClientRect !== 'function') continue;
      found = true;
      var scroll = pane.scroll;
      if (scroll) {
        // Rect deltas are layout-agnostic: the article is centred and the lazy
        // segments keep a reserved height, so offsetTop alone is unreliable.
        var scrollRect = scroll.getBoundingClientRect();
        var blockRect = element.getBoundingClientRect();
        var delta = blockRect.top - scrollRect.top;
        var next = (Number(scroll.scrollTop) || 0) + delta - 24;
        scroll.scrollTop = Math.max(0, next);
      }
      try {
        element.__ptFocusBackup = {
          outline: element.style.outline,
          outlineOffset: element.style.outlineOffset,
          backgroundColor: element.style.backgroundColor,
          transition: element.style.transition,
        };
        element.classList.add('dr-block-focus');
        element.style.transition = 'background-color 180ms ease';
        element.style.outline = '2px solid #e0b93f';
        element.style.outlineOffset = '3px';
        element.style.backgroundColor = 'rgba(255, 244, 205, 0.85)';
      } catch (_) { /* decoration only */ }
    }
    if (!found) return false;
    var self = this;
    this.focusTimer = setTimeout(function () {
      self.focusTimer = 0;
      if (!self.destroyed) self.clearBlockFocus();
    }, 1200);
    return true;
  };

  /* --------------------------------------------------------------- teardown */

  DocReaderView.prototype.teardown = function () {
    if (this.focusTimer) { try { clearTimeout(this.focusTimer); } catch (_) { /* ignore */ } this.focusTimer = 0; }
    for (var listenerIndex = 0; listenerIndex < this.listeners.length; listenerIndex += 1) {
      var listener = this.listeners[listenerIndex];
      try { listener.target.removeEventListener(listener.type, listener.handler, listener.options); } catch (_) { /* ignore */ }
    }
    this.listeners = [];
    for (var observerIndex = 0; observerIndex < this.observers.length; observerIndex += 1) {
      try { this.observers[observerIndex].disconnect(); } catch (_) { /* ignore */ }
    }
    this.observers = [];
    if (this.resizeObserver) {
      try { this.resizeObserver.disconnect(); } catch (_) { /* ignore */ }
      this.resizeObserver = null;
    }
    if (this.rafId) {
      try {
        if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(this.rafId);
        else clearTimeout(this.rafId);
      } catch (_) { /* ignore */ }
      this.rafId = 0;
    }
    if (this.root) {
      for (var classIndex = 0; classIndex < this.addedClassNames.length; classIndex += 1) {
        this.root.classList.remove(this.addedClassNames[classIndex]);
      }
      this.root.textContent = '';
      this.root.removeAttribute('data-dr-version');
      this.root.removeAttribute('data-dr-job');
      try {
        this.root.style.removeProperty('--dr-split');
      } catch (_) { /* ignore */ }
    }
    this.addedClassNames = [];
    this.panes = { source: null, target: null };
    this.body = null;
    this.splitter = null;
    this.model = null;
    this.blocks = [];
    this.blockIndexById = Object.create(null);
    this.activePair = null;
    this.hoverPair = null;
    this.lastHoverSpan = null;
    this.autoAlign = AUTO_ALIGN_DEFAULT;
    this.quoteText = null;
    this.quoteApplied = false;
    this.ready = false;
  };

  DocReaderView.prototype.destroy = function () {
    this.destroyed = true;
    this.teardown();
  };

  /* ------------------------------------------------------------ module export */

  var activeView = null;

  function currentViewOrNull() {
    return activeView && activeView.ready ? activeView : null;
  }

  window.PTDocReader = {
    version: VERSION,
    mount: function (root, model, options) {
      if (!root || root.nodeType !== 1) {
        throw new TypeError('PTDocReader.mount(rootElement, model, options): root element required');
      }
      var opts = options || {};
      setLanguage(opts.lang || (model && model.targetLang) || 'zh-CN');
      applyI18n(opts.i18n);
      if (activeView) {
        try { activeView.destroy(); } catch (_) { /* ignore */ }
        activeView = null;
      }
      var view = new DocReaderView(root, opts);
      activeView = view;
      view.mount(model);
      return view;
    },
    get: function () { return currentViewOrNull(); },
    destroy: function () {
      if (activeView) {
        try { activeView.destroy(); } catch (_) { /* ignore */ }
        activeView = null;
      }
    },
    setMode: function (mode) { var view = currentViewOrNull(); if (view) view.setMode(mode); },
    setZoom: function (sourceZoom, targetZoom) { var view = currentViewOrNull(); if (view) view.setZoom(sourceZoom, targetZoom); },
    setSplit: function (ratio) { var view = currentViewOrNull(); if (view) view.setSplitRatio(ratio, true); },
    getSplit: function () { var view = currentViewOrNull(); return view ? view.splitRatio : SPLIT_DEFAULT; },
    setLang: function (lang) {
      setLanguage(lang);
      var view = currentViewOrNull();
      if (view) view.setLang(lang);
    },
    scrollTops: function () { var view = currentViewOrNull(); return view ? view.scrollTops() : { source: 0, target: 0 }; },
    renderSegmentCount: function () { var view = currentViewOrNull(); return view ? view.renderSegmentCount() : 0; },
    ensureAllRendered: function () { var view = currentViewOrNull(); if (view) view.ensureAllRendered(); },
    hydrateAllMath: function () { var view = currentViewOrNull(); if (view) view.hydrateAllMath(); },
    getBlockElement: function (blockId, side) { var view = currentViewOrNull(); return view ? view.getBlockElement(blockId, side) : null; },
    /* PT-15 §4.6: note `[[block:<id>]]` chips jump here. */
    focusBlock: function (blockId) { var view = currentViewOrNull(); return view ? view.focusBlock(blockId) : false; },
    clearBlockFocus: function () { var view = currentViewOrNull(); if (view) view.clearBlockFocus(); },
    setActivePair: function (pairId) { var view = currentViewOrNull(); if (view) view.setActivePair(pairId); },
    /* PT-17 §4.1: hover auto-alignment. Double-click alignment needs no toggle. */
    setAutoAlign: function (enabled) {
      var view = currentViewOrNull();
      if (view) return view.setAutoAlign(enabled);
      return booleanOption(enabled, AUTO_ALIGN_DEFAULT);
    },
    getAutoAlign: function () {
      var view = currentViewOrNull();
      return view ? view.getAutoAlign() : AUTO_ALIGN_DEFAULT;
    },
    /* Exposed for tests/embeds that only hold a span: scroll the opposite pane
     * so the same pair's first line matches this span's first line. */
    alignPair: function (span) {
      var view = currentViewOrNull();
      return view ? view.alignPair(span) : false;
    },
    highlightQuote: function (text) { var view = currentViewOrNull(); return view ? view.highlightQuote(text) : false; },
    clearQuoteHighlight: function () { var view = currentViewOrNull(); if (view) view.clearQuoteHighlight(); },

    /* Helpers exported for the workbench compatibility bridge (P4) and for
     * pages that need to render small pieces (e.g. note previews) consistently. */
    escapeHtml: escapeHtml,
    renderRich: renderRich,
    looksLikeProseMath: looksLikeProseMath,
    katexHtml: katexHtml,
    SEGMENT_BLOCKS: SEGMENT_BLOCKS,
    INITIAL_SEGMENTS: INITIAL_SEGMENTS,
  };
})();
