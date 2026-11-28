/**
 * KaTeX-backed validation for reconstructed maths (display equations + inline
 * fragments).
 *
 * The model is the reconstruction agent; this module is the deterministic
 * referee.  It loads the plugin's own KaTeX bundle (assets/katex/katex.min.js)
 * through a CommonJS shim so the browser UMD build can call `renderToString`
 * from Node without touching the filesystem at job time.  On top of a real
 * parse it reports the failure classes the user actually sees in the output:
 *
 *  - prose that leaked into a formula (bare words, sentence-like annotations);
 *  - garbled Unicode glyphs where an ASCII command belongs;
 *  - unbalanced braces / `\left`…`\right` / environments;
 *  - equation numbers that must live in `math.number`, never in the LaTeX;
 *  - symbol-coverage loss against the extracted source text (the model invented
 *    or dropped symbols), which is what the retry loop feeds back.
 *
 * The module is pure read-only: no network, no OCR, no writes.
 */
import fs from 'node:fs';
import vm from 'node:vm';

const DEFAULT_KATEX_URL = new URL('../assets/katex/katex.min.js', import.meta.url);

let cachedKatex;
let cachedKatexSource;

/**
 * Load the browser UMD KaTeX bundle inside Node.
 *
 * assets/katex/katex.min.js is a browser UMD bundle and the plugin package is
 * `"type": "module"`, so `require()` would treat it as ESM.  Compiling the UMD
 * wrapper with node:vm and handing it a CommonJS `module` object is equivalent
 * to requiring a `.cjs` copy, without writing any temporary file.
 */
export function loadKatex(assetUrl = DEFAULT_KATEX_URL) {
  if (cachedKatex) return cachedKatex;
  const source = fs.readFileSync(assetUrl, 'utf8');
  cachedKatexSource = source;
  const moduleShim = { exports: {} };
  const wrapper = vm.runInThisContext(
    `(function (module, exports, require, __filename, __dirname) {\n${source}\n})`,
    { filename: 'assets/katex/katex.min.js' },
  );
  const requireShim = (specifier) => {
    throw new Error(`KaTeX bundle unexpectedly required "${specifier}"`);
  };
  wrapper(moduleShim, moduleShim.exports, requireShim, 'katex.min.js', 'assets/katex');
  const katex = moduleShim.exports?.default ?? moduleShim.exports;
  if (!katex || typeof katex.renderToString !== 'function') {
    throw new Error('assets/katex/katex.min.js did not expose renderToString');
  }
  cachedKatex = katex;
  return katex;
}

/** Test hook: forget the parsed bundle (keeps the source bytes cached). */
export function resetKatexLoader() {
  cachedKatex = undefined;
}

export function katexVersion() {
  try {
    return loadKatex().version ?? '';
  } catch {
    return '';
  }
}

/**
 * Parse one LaTeX string with KaTeX. Returns `{ok, error}` instead of throwing.
 * `displayMode` matches how the renderer will consume the string.
 */
export function katexParse(latex, { displayMode = true } = {}) {
  const source = String(latex ?? '');
  if (!source.trim()) return { ok: false, error: 'empty LaTeX' };
  try {
    loadKatex().renderToString(source, {
      displayMode,
      throwOnError: true,
      strict: false,
      output: 'html',
      trust: false,
    });
    return { ok: true, error: '' };
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error).slice(0, 320) };
  }
}

/* --------------------------------------------------------------- vocabularies */

// Commands whose `{...}` argument is natural language: it may contain non-ASCII
// characters and must not be reported as a formula word.
const TEXT_COMMANDS = new Set([
  'text', 'textrm', 'textnormal', 'textbf', 'textit', 'textsf', 'texttt', 'textup', 'mbox', 'hbox',
]);
// Commands whose `{...}` argument is a label/font name.  ASCII only; sentence-
// like content inside them is prose that leaked into the formula.
const MATH_FONT_COMMANDS = new Set([
  'mathrm', 'mathsf', 'mathtt', 'mathbf', 'mathit', 'mathcal', 'mathbb', 'mathfrak',
  'boldsymbol', 'bm', 'operatorname', 'mathop',
]);
const MATH_FONT_WORD_ALLOWLIST = new Set([
  'ref', 'DPO', 'PPO', 'SFT', 'KL', 'LR', 'RLHF', 'LLM', 'GPT', 'BERT', 'CNN', 'RNN',
  'exp', 'log', 'ln', 'max', 'min', 'arg', 'sup', 'inf', 'lim', 'det', 'dim', 'exp',
  'sin', 'cos', 'tan', 'tanh', 'sinh', 'cosh', 'sigmoid', 'softmax', 'norm', 'argmax',
  'argmin', 'const', 'tgt', 'src', 'mask', 'diag', 'trace', 'rank', 'top', 'Tr', 'Pr',
  'DPO', 'PPO', 'SFT', 'KL', 'LR', 'Id', 'ReLU', 'GELU', 'Adam', 'SGD', 'MLE', 'ELBO',
  'true', 'false', 'if', 'else', 'for', 'all', 'otherwise', 'where', 'when', 'and', 'or',
]);
// English function words that signal a prose sentence inside a formula.
const PROSE_WORDS = new Set([
  'the', 'and', 'or', 'of', 'for', 'with', 'from', 'into', 'using', 'where', 'when',
  'which', 'that', 'this', 'these', 'those', 'such', 'than', 'then', 'is', 'are', 'was',
  'were', 'be', 'been', 'being', 'to', 'by', 'as', 'at', 'on', 'in', 'each', 'all',
  'any', 'some', 'not', 'no', 'if', 'else', 'we', 'our', 'it', 'its', 'can', 'may',
  'see', 'runs', 'run', 'model', 'models', 'over', 'under', 'between', 'per', 'via',
  'while', 'also', 'both', 'which', 'their', 'they', 'has', 'have', 'had', 'will',
  'would', 'should', 'could', 'about', 'above', 'after', 'before', 'more', 'most',
  'less', 'least', 'same', 'other', 'only', 'just', 'like', 'unlike', 'given', 'desired',
]);

const GREEK = {
  alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', epsilon: 'ε', varepsilon: 'ε',
  zeta: 'ζ', eta: 'η', theta: 'θ', vartheta: 'ϑ', iota: 'ι', kappa: 'κ', lambda: 'λ',
  mu: 'μ', nu: 'ν', xi: 'ξ', omicron: 'ο', pi: 'π', varpi: 'ϖ', rho: 'ρ', varrho: 'ϱ',
  sigma: 'σ', varsigma: 'ς', tau: 'τ', upsilon: 'υ', phi: 'φ', varphi: 'φ', chi: 'χ',
  psi: 'ψ', omega: 'ω', Gamma: 'Γ', Delta: 'Δ', Theta: 'Θ', Lambda: 'Λ', Xi: 'Ξ',
  Pi: 'Π', Sigma: 'Σ', Upsilon: 'Υ', Phi: 'Φ', Psi: 'Ψ', Omega: 'Ω',
};

const SYMBOL_COMMANDS = {
  sum: '∑', prod: '∏', coprod: '∐', int: '∫', iint: '∬', iiint: '∭', oint: '∮',
  infty: '∞', partial: '∂', nabla: '∇', times: '×', cdot: '·', pm: '±', mp: '∓',
  leq: '≤', le: '≤', geq: '≥', ge: '≥', neq: '≠', ne: '≠', approx: '≈', equiv: '≡',
  sim: '∼', simeq: '≃', propto: '∝', in: '∈', notin: '∉', subset: '⊂', subseteq: '⊆',
  supset: '⊃', supseteq: '⊇', cup: '∪', cap: '∩', forall: '∀', exists: '∃', to: '→',
  rightarrow: '→', leftarrow: '←', Rightarrow: '⇒', Leftarrow: '⇐', leftrightarrow: '↔',
  Leftrightarrow: '⇔', mid: '|', parallel: '∥', ast: '*', star: '⋆', circ: '∘',
  bullet: '•', oplus: '⊕', otimes: '⊗', ell: 'ℓ', hbar: 'ℏ', land: '∧', lor: '∨',
  neg: '¬', top: '⊤', bot: '⊥', perp: '⊥', angle: '∠', therefore: '∴', because: '∵',
  succ: '≻', prec: '≺', succeq: '⪰', preceq: '⪯', ldots: '…', cdots: '⋯', dots: '…',
  vdots: '⋮', ddots: '⋱', prime: "'", vert: '|', Vert: '∥', lvert: '|', rvert: '|',
  lVert: '∥', rVert: '∥', langle: '⟨', rangle: '⟩', lfloor: '⌊', rfloor: '⌋',
  lceil: '⌈', rceil: '⌉', setminus: '∖', emptyset: '∅', varnothing: '∅',
  sqrt: '√', checkmark: '✓', dagger: '†', ddagger: '‡', degree: '°', wp: '℘',
};
const NO_SYMBOL_COMMANDS = new Set([
  'frac', 'dfrac', 'tfrac', 'binom', 'sqrt', 'left', 'right', 'middle', 'big', 'Big',
  'bigg', 'Bigg', 'bigl', 'bigr', 'Bigl', 'Bigr', 'displaystyle', 'textstyle',
  'scriptstyle', 'limits', 'nolimits', 'underbrace', 'overbrace', 'underline',
  'overline', 'hat', 'widehat', 'tilde', 'widetilde', 'bar', 'vec', 'dot', 'ddot',
  'overline', 'begin', 'end', 'quad', 'qquad', 'space', 'hspace', 'vspace', 'phantom',
  'mathstrut', 'strut', 'label', 'tag', 'nonumber', 'notag', 'not', 'operatorname',
  'mathop', 'mathbin', 'mathrel', 'mathord', 'mathopen', 'mathclose', 'mathpunct',
  'color', 'textcolor', 'colorbox', 'fbox', 'boxed', 'displaystyle', 'llap', 'rlap',
  'allowbreak', 'relax', 'kern', 'mkern', 'hskip', 'mskip', 'rule', 'raisebox',
]);
const FUNCTION_COMMANDS = new Set([
  'exp', 'log', 'ln', 'lg', 'max', 'min', 'arg', 'sup', 'inf', 'lim', 'det', 'dim',
  'gcd', 'hom', 'ker', 'Pr', 'sin', 'cos', 'tan', 'cot', 'sec', 'csc', 'sinh', 'cosh',
  'tanh', 'coth', 'arcsin', 'arccos', 'arctan', 'argmax', 'argmin', 'tr', 'Tr',
]);
// Lowercase words that are function names in extracted source text (not prose).
const SOURCE_MATH_WORDS = new Set([
  ...FUNCTION_COMMANDS, 'softmax', 'sigmoid', 'relu', 'const', 'tgt', 'src', 'mask',
  'diag', 'trace', 'rank', 'norm', 'maximize', 'minimize', 'likelihood', 'epsilon',
]);

const CHAR_MAP = {
  '−': '-', '–': '-', '—': '-', '∗': '*', '⋆': '⋆', '∼': '∼', '˜': '∼',
  '≻': '≻', '≺': '≺', '⪰': '⪰', '⪯': '⪯', '≤': '≤', '≥': '≥', '≠': '≠',
  '≈': '≈', '≡': '≡', '∝': '∝', '∈': '∈', '∉': '∉', '⊂': '⊂', '⊆': '⊆',
  '⊃': '⊃', '⊇': '⊇', '∪': '∪', '∩': '∩', '∀': '∀', '∃': '∃', '→': '→',
  '←': '←', '⇒': '⇒', '⇐': '⇐', '↔': '↔', '⇔': '⇔', '∞': '∞', '∂': '∂',
  '∇': '∇', '∑': '∑', '∏': '∏', '∫': '∫', '∬': '∬', '∮': '∮', '×': '×',
  '·': '·', '±': '±', '∓': '∓', '⊕': '⊕', '⊗': '⊗', '√': '√', '∥': '∥',
  '∣': '|', '|': '|', 'ϕ': 'φ', 'ϵ': 'ε', 'ϑ': 'ϑ', 'ℓ': 'ℓ', 'ℏ': 'ℏ',
  '“': '', '”': '', '‘': '', '’': '', '′': "'", '″': '"', '。': '', '，': '',
  '；': '', '：': '', '％': '%', '＄': '$', '\u00a0': ' ', '\u2009': ' ', '\u200b': '',
};
const SUPERSCRIPT_DIGITS = { '⁰': '0', '¹': '1', '²': '2', '³': '3', '⁴': '4', '⁵': '5', '⁶': '6', '⁷': '7', '⁸': '8', '⁹': '9' };
const SUBSCRIPT_DIGITS = { '₀': '0', '₁': '1', '₂': '2', '₃': '3', '₄': '4', '₅': '5', '₆': '6', '₇': '7', '₈': '8', '₉': '9' };

const SIGNIFICANT_CHARS = new Set('+-*/=<>|()[]');
const IGNORED_ASCII = new Set([
  ' ', '\t', '\n', '\r', '.', ',', ';', ':', '!', '?', '"', "'", '`', '~', '&', '#', '@',
  '%', '\\', '{', '}', '_', '^', '$', '′', '″',
]);

/* ------------------------------------------------------------------- scanner */

/**
 * Read a balanced `{...}` group starting at `start`.  Returns the raw content
 * and the index just past the closing brace, or `undefined` when unbalanced.
 */
function readBraceGroup(source, start) {
  if (source[start] !== '{') return undefined;
  let depth = 0;
  for (let index = start; index < source.length; index += 1) {
    const char = source[index];
    if (char === '\\') {
      index += 1; // skip the escaped character (e.g. \{ or \} or a \\ line break)
      continue;
    }
    if (char === '{') depth += 1;
    else if (char === '}') {
      depth -= 1;
      if (depth === 0) {
        return { contentStart: start + 1, contentEnd: index, content: source.slice(start + 1, index), end: index + 1 };
      }
    }
  }
  return undefined;
}

function skipSpacesAndStars(source, index) {
  let cursor = index;
  while (cursor < source.length && (source[cursor] === ' ' || source[cursor] === '*' || source[cursor] === '\t')) cursor += 1;
  return cursor;
}

/**
 * One pass over the LaTeX that records structural issues and classifies
 * tokens for the ASCII / prose checks.  This is intentionally a tokenizer, not
 * a parser: KaTeX decides whether the string is valid LaTeX.
 */
function scanLatex(source) {
  const hard = [];
  const soft = [];
  const tokens = [];
  const textRanges = [];
  const mathFontWords = [];
  const braceStack = [];
  const leftStack = [];
  const envStack = [];
  let bareRun = '';
  let bareStart = 0;
  const flushBare = () => {
    if (!bareRun) return;
    tokens.push({ type: 'letters', value: bareRun, index: bareStart });
    bareRun = '';
  };
  const nonAsciiRanges = [];

  let index = 0;
  while (index < source.length) {
    const char = source[index];
    if (char === '\\') {
      flushBare();
      let cursor = index + 1;
      if (cursor < source.length && /[A-Za-z]/.test(source[cursor])) {
        while (cursor < source.length && /[A-Za-z]/.test(source[cursor])) cursor += 1;
        const name = source.slice(index + 1, cursor);
        tokens.push({ type: 'command', value: name, index });
        if (TEXT_COMMANDS.has(name) || MATH_FONT_COMMANDS.has(name)) {
          const argStart = skipSpacesAndStars(source, cursor);
          const group = readBraceGroup(source, argStart);
          if (group) {
            if (TEXT_COMMANDS.has(name)) {
              textRanges.push([group.contentStart, group.contentEnd]);
              soft.push(...proseIssuesInText(name, group.content));
            } else {
              mathFontWords.push(...(group.content.match(/[A-Za-z]{2,}/g) ?? []));
              soft.push(...proseIssuesInMathFont(name, group.content));
            }
            cursor = group.end;
          } else {
            const issue = { code: 'missing_text_argument', severity: 'hard', message: `\\${name} has no {...} argument` };
            hard.push(issue);
          }
        } else if (name === 'begin' || name === 'end') {
          const argStart = skipSpacesAndStars(source, cursor);
          const group = readBraceGroup(source, argStart);
          if (!group) {
            hard.push({ code: 'unbalanced_environment', severity: 'hard', message: `\\${name} has no environment name` });
          } else {
            const env = group.content.trim();
            if (name === 'begin') envStack.push(env);
            else {
              const open = envStack.pop();
              if (open !== env) {
                hard.push({
                  code: 'environment_mismatch',
                  severity: 'hard',
                  message: `\\end{${env}} does not match ${open ? `\\begin{${open}}` : 'any open environment'}`,
                });
              }
            }
            cursor = group.end;
          }
        } else if (name === 'left') {
          leftStack.push(index);
        } else if (name === 'right') {
          if (leftStack.length === 0) {
            hard.push({ code: 'unbalanced_left_right', severity: 'hard', message: '\\right without a matching \\left' });
          } else {
            leftStack.pop();
          }
        } else if (name === 'tag' || name === 'label') {
          hard.push({ code: 'forbidden_tag', severity: 'hard', message: `\\${name} is not allowed inside equation LaTeX (numbers live in math.number)` });
          const argStart = skipSpacesAndStars(source, cursor);
          const group = readBraceGroup(source, argStart);
          if (group) cursor = group.end;
        }
        index = cursor;
        continue;
      }
      // Escaped character such as \{ \} \% \| \\.
      const escaped = source[cursor];
      if (escaped === '{' || escaped === '}') {
        tokens.push({ type: 'char', value: escaped, index });
      } else if (escaped && !IGNORED_ASCII.has(escaped)) {
        tokens.push({ type: 'char', value: CHAR_MAP[escaped] ?? escaped, index });
      }
      index = cursor + 1;
      continue;
    }
    if (char === '{') {
      flushBare();
      braceStack.push(index);
      index += 1;
      continue;
    }
    if (char === '}') {
      flushBare();
      if (braceStack.length === 0) {
        hard.push({ code: 'unbalanced_braces', severity: 'hard', message: `unmatched "}" at position ${index}` });
      } else {
        braceStack.pop();
      }
      index += 1;
      continue;
    }
    if (/[A-Za-z]/.test(char)) {
      if (!bareRun) bareStart = index;
      bareRun += char;
      index += 1;
      continue;
    }
    flushBare();
    if (/\s/.test(char)) {
      index += 1;
      continue;
    }
    tokens.push({ type: 'char', value: CHAR_MAP[char] ?? char, index });
    index += 1;
  }
  flushBare();

  if (braceStack.length > 0) {
    hard.push({ code: 'unbalanced_braces', severity: 'hard', message: `unclosed "{" at position ${braceStack[braceStack.length - 1]}` });
  }
  if (leftStack.length > 0) {
    hard.push({ code: 'unbalanced_left_right', severity: 'hard', message: `\\left at position ${leftStack[leftStack.length - 1]} has no matching \\right` });
  }
  if (envStack.length > 0) {
    hard.push({ code: 'unbalanced_environment', severity: 'hard', message: `\\begin{${envStack[envStack.length - 1]}} is never closed` });
  }
  // A sentence spelled with separate \mathrm{...} commands
  // ("\mathrm{and} \mathrm{maximize} \mathrm{using}") is prose leakage: each
  // single argument looks innocent, so the stopword count is aggregated here.
  const mathFontStopwords = new Set(
    mathFontWords.filter((word) => PROSE_WORDS.has(word.toLowerCase())).map((word) => word.toLowerCase()),
  );
  if (mathFontStopwords.size >= 2) {
    hard.push({
      code: 'prose_sentence',
      severity: 'hard',
      message: `prose sentence encoded in \\mathrm{...} commands ("${[...mathFontStopwords].slice(0, 4).join(', ')}"); remove the prose and keep only the equation`,
    });
  }
  // Bare Latin words longer than 2 characters are prose or a missing backslash.
  for (const token of tokens) {
    if (token.type === 'letters' && token.value.length > 2) {
      hard.push({
        code: 'bare_prose_word',
        severity: 'hard',
        message: `prose word "${token.value}" leaked into the formula (multi-letter words must be commands or \\text{...})`,
      });
    }
  }
  // Non-ASCII is allowed only inside \text{...} arguments.
  for (let position = 0; position < source.length; position += 1) {
    const code = source.charCodeAt(position);
    if (code < 127) continue;
    const inText = textRanges.some(([start, end]) => position >= start && position < end);
    if (!inText) {
      const snippet = source.slice(position, position + 6);
      nonAsciiRanges.push(snippet);
      if (nonAsciiRanges.length <= 4) {
        hard.push({
          code: 'non_ascii',
          severity: 'hard',
          message: `non-ASCII character "${snippet.replace(/[\u0000-\u001f]/g, ' ')}" outside \\text{...}; use ASCII KaTeX commands`,
        });
      }
    }
  }
  return { tokens, hard, soft, textRanges };
}

function proseIssuesInText(command, content) {
  const words = String(content).toLowerCase().match(/[a-z]{2,}/g) ?? [];
  const stopwords = new Set(words.filter((word) => PROSE_WORDS.has(word)));
  const issues = [];
  if (stopwords.size >= 2) {
    // Annotations under \underbrace legitimately use short English phrases
    // ("for some model", "higher weight when ..."), so this is reported and
    // retried but never blocks an otherwise valid equation.
    issues.push({
      code: 'prose_sentence',
      severity: 'soft',
      informational: true,
      message: `\\${command}{...} contains a prose sentence ("${[...stopwords].slice(0, 4).join(', ')}"); only keep short labels from the source equation`,
    });
  }
  if (content.length > 90) {
    issues.push({ code: 'long_text_annotation', severity: 'soft', informational: true, message: `\\${command}{...} annotation is ${content.length} chars long; keep source annotations short` });
  }
  return issues;
}

function proseIssuesInMathFont(command, content) {
  const issues = [];
  for (const word of String(content).match(/[A-Za-z]{3,}/g) ?? []) {
    if (MATH_FONT_WORD_ALLOWLIST.has(word)) continue;
    if (PROSE_WORDS.has(word.toLowerCase())) {
      issues.push({
        code: 'prose_word',
        severity: 'soft',
        message: `prose word "${word}" inside \\${command}{...}; rewrite it as math or \\text{...}`,
      });
      continue;
    }
    if (word.length > 6) {
      issues.push({ code: 'word_in_math_font', severity: 'soft', message: `multi-letter word "${word}" inside \\${command}{...}` });
    }
  }
  return issues;
}

/* ------------------------------------------------------------------ sanitize */

/**
 * Normalise a model/PDF LaTeX candidate into equation-body form:
 * strip $/\[\] wrappers and equation environments, remove \tag/\label and an
 * equation number, keep \begin{aligned} bodies intact.
 * Returns `{latex, number}` where number is the detached equation number ("" if none).
 */
export function sanitizeLatex(raw) {
  let latex = String(raw ?? '').trim();
  if (!latex) return { latex: '', number: '' };
  latex = latex.replace(/^```(?:latex|tex|math)?\s*/i, '').replace(/```$/i, '').trim();
  let tagNumber = '';
  for (let round = 0; round < 3; round += 1) {
    const trimmed = latex.trim();
    if (/^\$\$[\s\S]*\$\$$/.test(trimmed)) latex = trimmed.slice(2, -2);
    else if (/^\$[\s\S]*\$$/.test(trimmed)) latex = trimmed.slice(1, -1);
    else if (/^\\\[[\s\S]*\\\]$/.test(trimmed)) latex = trimmed.slice(2, -2);
    else if (/^\\\([\s\S]*\\\)$/.test(trimmed)) latex = trimmed.slice(2, -2);
    else break;
  }
  const tagMatch = latex.match(/\\tag\*?\s*\{([^{}]*)\}/);
  if (tagMatch) tagNumber = tagMatch[1].trim().replace(/^[()]|[()]$/g, '').trim();
  // `align`/`gather` are display environments: their body is only valid inside
  // math when re-wrapped as `aligned`.  `equation`/`displaymath` wrappers are
  // dropped entirely (their body is already a math expression).
  latex = latex
    .replace(/\\begin\{(align|gather|eqnarray|split)\*?\}/g, '\\begin{aligned}')
    .replace(/\\end\{(align|gather|eqnarray|split)\*?\}/g, '\\end{aligned}');
  const wrapper = latex.trim().match(/^\\begin\{(equation\*?|displaymath)\}([\s\S]*)\\end\{\1\}$/);
  if (wrapper) latex = wrapper[2];
  latex = latex
    .replace(/\\tag\*?\s*\{[^{}]*\}/g, ' ')
    .replace(/\\label\s*\{[^{}]*\}/g, ' ')
    .replace(/\\(?:nonumber|notag)\b/g, ' ')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/ ?\n ?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return { latex, number: tagNumber };
}

// Display-equation numbers are plain digits only: NEVER treat a formula
// parenthesis such as the "(x)" of "\log Z(x)" as an equation number.
const TRAILING_NUMBER = /\(\s*(\d{1,3})\s*\)\s*[.,]?\s*$/;
const VALID_NUMBER = /^\d{1,3}$/;

/**
 * Find the display-equation number from the new `math.number` field, a \tag in
 * the deterministic LaTeX, or a trailing "(N)" in the extracted source lines.
 * Anything that is not 1-3 digits is ignored (returns "") so a mis-parsed number
 * can never make the repair stage strip formula content.
 */
export function extractEquationNumber({ sourceText = '', sourceLines = [], latex = '', number = '' } = {}) {
  const clean = (value) => String(value ?? '').trim().replace(/^\(|\)$/g, '').replace(/\s+/g, '');
  const explicit = clean(number);
  if (VALID_NUMBER.test(explicit)) return explicit;
  const { number: tagNumber } = sanitizeLatex(latex);
  if (VALID_NUMBER.test(tagNumber)) return tagNumber;
  const trailing = String(latex ?? '').match(TRAILING_NUMBER);
  if (trailing) return trailing[1];
  const lines = [sourceText, ...(Array.isArray(sourceLines) ? sourceLines : [])].filter(Boolean);
  for (const line of lines) {
    const match = String(line).trim().match(TRAILING_NUMBER);
    if (match) return match[1];
  }
  return '';
}

/** Normalise a number field to "" unless it is 1-3 digits. */
export function sanitizeEquationNumber(number) {
  const value = String(number ?? '').trim().replace(/^\(|\)$/g, '').replace(/\s+/g, '');
  return VALID_NUMBER.test(value) ? value : '';
}

/**
 * Remove a detected equation number from the end of a LaTeX/source string.
 * Only a digit number can be stripped: a non-digit "number" must never delete
 * formula content such as "\log Z(x)".
 */
export function stripEquationNumber(latex, number) {
  const value = String(latex ?? '').trim();
  const identifier = sanitizeEquationNumber(number);
  if (!value || !identifier) return value;
  const pattern = new RegExp(`\\s*\\(\\s*${identifier}\\s*\\)\\s*[.,]?\\s*$`);
  return pattern.test(value) ? value.replace(pattern, '').trim() : value;
}

/* ---------------------------------------------------------------- validation */

const MULTILINE_STRUCTURE = /\\\\|\\begin\{(?:aligned|align|array|split|gather|cases|alignedat|gathered)\*?\}/;

/** True when the LaTeX uses explicit multi-line/array structure (F2). */
export function hasMultilineStructure(latex) {
  return MULTILINE_STRUCTURE.test(String(latex ?? ''));
}

function issueSummary(issues, limit = 6) {
  return issues.slice(0, limit).map((issue) => issue.message).join('; ');
}

/**
 * Count plain `(`/`)` delimiters.  Returned `imbalanced` is false for formulas
 * that use `\left.`/`\right.` (they legitimately drop one parenthesis side).
 */
export function parenthesisBalance(latex) {
  const source = String(latex ?? '');
  if (/\\left\s*\.|\\right\s*\./.test(source)) return { open: 0, close: 0, imbalanced: false };
  let open = 0;
  let close = 0;
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];
    if (char === '\\') {
      index += 1;
      continue;
    }
    if (char === '(') open += 1;
    else if (char === ')') close += 1;
  }
  return { open, close, imbalanced: open !== close };
}

function readGroupAt(source, start) {
  if (source[start] === '{') return readBraceGroup(source, start);
  if (source[start] === '(') {
    let depth = 0;
    for (let index = start; index < source.length; index += 1) {
      const char = source[index];
      if (char === '\\') {
        index += 1;
        continue;
      }
      if (char === '(') depth += 1;
      else if (char === ')') {
        depth -= 1;
        if (depth === 0) return { content: source.slice(start + 1, index), end: index + 1 };
      }
    }
    return undefined;
  }
  if (source[start] === '[') {
    const end = source.indexOf(']', start + 1);
    if (end > 0) return { content: source.slice(start + 1, end), end: end + 1 };
  }
  return undefined;
}

/** Extract the rendered argument text of every `\command` occurrence. */
export function commandArguments(latex, command) {
  const source = String(latex ?? '');
  const pattern = new RegExp(`\\\\${command}\\b`, 'g');
  const out = [];
  for (const match of source.matchAll(pattern)) {
    let cursor = match.index + match[0].length;
    while (cursor < source.length && /\s/.test(source[cursor])) cursor += 1;
    const sizing = /^\\(?:left|right|big|Big|bigg|Bigg|middle)\s*/.exec(source.slice(cursor));
    if (sizing) cursor += sizing[0].length;
    const group = readGroupAt(source, cursor);
    if (group) out.push(group.content);
    else out.push(source.slice(cursor, cursor + 40));
  }
  return out;
}

/**
 * True when `\command` is followed only by sub/superscript scripts with no
 * actual argument, e.g. a truncated `\log_{\pi_{\mathrm{ref}}(y|x)}` that lost
 * the fraction argument.  Brace-balanced scan (nested `\mathrm{ref}` included).
 */
export function commandMissingArgument(latex, command) {
  const source = String(latex ?? '');
  // NB: \b does not match between "g" and "_" (both word chars), so use an
  // explicit "not another letter" lookahead.
  const pattern = new RegExp(`\\\\${command}(?![A-Za-z])`, 'g');
  for (const match of source.matchAll(pattern)) {
    let cursor = match.index + match[0].length;
    while (cursor < source.length && /\s/.test(source[cursor])) cursor += 1;
    const sawScript = cursor < source.length && (source[cursor] === '_' || source[cursor] === '^');
    for (;;) {
      while (cursor < source.length && /\s/.test(source[cursor])) cursor += 1;
      if (cursor >= source.length || (source[cursor] !== '_' && source[cursor] !== '^')) break;
      cursor += 1;
      while (cursor < source.length && /\s/.test(source[cursor])) cursor += 1;
      if (source[cursor] === '{') {
        const group = readBraceGroup(source, cursor);
        cursor = group ? group.end : cursor + 1;
      } else {
        cursor += 1;
      }
    }
    if (cursor >= source.length) return { missing: true, sawScript };
    const next = source[cursor];
    if (next === '(' || next === '[' || next === '{') return { missing: false, sawScript };
    if (/\\/.test(next)) return { missing: false, sawScript };
    if (/\s/.test(next)) {
      const rest = source.slice(cursor).trimStart();
      if (rest === '' || /^[=,.;:!?)]/.test(rest)) return { missing: true, sawScript };
      return { missing: false, sawScript };
    }
    if (/[=,.;:!?)]/.test(next)) return { missing: true, sawScript };
    return { missing: false, sawScript };
  }
  return { missing: false, sawScript: false };
}

/**
 * Structural defect risks that symbol-coverage alone does not catch.
 * Used (a) as blocking soft issues for model attempts and (b) to mark a
 * deterministic fallback as unresolved instead of silently shipping it.
 *
 * Detects:
 *  - garbled \text{...} labels (`f (r,,) ref`);
 *  - a `(1/β)·β` coefficient cancellation (misplaced fraction, e.g. eq. 10);
 *  - \exp arguments that lost a 1/β fraction present in the extracted source.
 */
export function structuralRisks(latex, { sourceText = '', sourceLines = [] } = {}) {
  const source = String(latex ?? '');
  const risks = [];
  for (const match of source.matchAll(/\\(?:text|textrm|textnormal|textbf|textit|texttt|textsf)\s*\{([^{}]*)\}/g)) {
    const content = match[1];
    const garbled = /,\s*,/.test(content)
      || /[.;]\s*[.;]/.test(content)
      || /^[\s()\[\]{},;:.+\-=*/|]+$/.test(content)
      || /\b[a-z]\s+\([a-z,]*\)\s+[a-z]{1,3}\b/.test(content);
    if (garbled) {
      risks.push({ code: 'garbled_text_label', message: `\\text{...} label looks garbled: "${content.slice(0, 60)}"` });
    }
  }
  if (/\\frac\s*\{\s*1\s*\}\s*\{\s*\\beta\s*\}\s*(?:\\underbrace\s*\{\s*)?\\beta\b/.test(source)) {
    risks.push({
      code: 'coefficient_cancellation',
      message: '"(1/\\beta) * \\beta" pattern suggests a misplaced fraction/coefficient (check the source equation)',
    });
  }
  const evidence = [sourceText, ...(Array.isArray(sourceLines) ? sourceLines : [])].filter(Boolean).join('\n');
  if (evidence && /exp/.test(evidence) && /\\exp\b/.test(source)) {
    const evidenceHasFraction = /(?:\b1\b[\s\S]{0,14}(?:β|\\beta))|(?:(?:β|\\beta)[\s\S]{0,14}\b1\b)/.test(evidence);
    if (evidenceHasFraction) {
      const args = commandArguments(source, 'exp');
      const carriesFraction = args.some((argument) => /\\frac|\\dfrac|\\tfrac|\//.test(argument));
      if (!carriesFraction) {
        risks.push({
          code: 'exp_fraction_risk',
          message: '\\exp argument has no 1/\\beta fraction although the extracted source shows one; a coefficient may have been dropped',
        });
      }
    }
  }
  return risks;
}

/**
 * Validate one reconstructed display-equation LaTeX string.
 *
 * `acceptable` = no hard issue (safe to render with KaTeX);
 * `perfect`    = no hard and no soft issue (what the retry loop aims for).
 *
 * @param {string} rawLatex
 * @param {object} options {sourceText, sourceLines, number, minCoverage, displayMode}
 */
export function validateEquationLatex(rawLatex, options = {}) {
  const {
    sourceText = '',
    sourceLines = [],
    number = '',
    minCoverage = 0.6,
    displayMode = true,
    requireSingleRow = false,
  } = options;
  const sanitized = sanitizeLatex(rawLatex);
  // Only a 1-3 digit number may detach content from the formula; a mis-parsed
  // "number" like the "x" of "\log Z(x)" is ignored entirely (D2).
  const detectedNumber = sanitizeEquationNumber(sanitized.number || number);
  const latex = stripEquationNumber(sanitized.latex, detectedNumber);
  const hard = [];
  const soft = [];
  if (!latex) {
    hard.push({ code: 'empty_latex', severity: 'hard', message: 'the model returned an empty equation body' });
    return { ok: false, acceptable: false, perfect: false, latex: '', number: detectedNumber, hard, soft, issues: [...hard, ...soft], coverage: null };
  }
  if (latex.length > 6000) {
    hard.push({ code: 'latex_too_long', severity: 'hard', message: `reconstructed LaTeX is ${latex.length} chars; it looks like decoded page text, not one equation` });
  }
  if (latex.includes('$')) {
    hard.push({ code: 'dollar_delimiter', severity: 'hard', message: '$ delimiters are not allowed: return only the equation body' });
  }
  if (/\\\(|\\\)/.test(latex)) {
    hard.push({ code: 'inline_delimiter', severity: 'hard', message: '\\( \\) delimiters are not allowed inside display-equation LaTeX' });
  }
  const scan = scanLatex(latex);
  hard.push(...scan.hard);
  soft.push(...scan.soft);
  const parenthesis = parenthesisBalance(latex);
  if (parenthesis.imbalanced) {
    hard.push({
      code: 'unbalanced_parentheses',
      severity: 'hard',
      message: `unbalanced parentheses: ${parenthesis.open} "(" vs ${parenthesis.close} ")"`,
    });
  }
  for (const command of ['log', 'exp']) {
    if (commandMissingArgument(latex, command).missing) {
      hard.push({
        code: `${command}_missing_argument`,
        severity: 'hard',
        message: `\\${command} is followed only by a script and has no argument (e.g. the fraction was lost)`,
      });
    }
  }
  // F2: a single-visual-line source must stay a single-line equation; merged
  // continuation rows actually belong to the next numbered equation (b0211/14).
  if (requireSingleRow && hasMultilineStructure(latex)) {
    soft.push({
      code: 'unexpected_extra_row',
      severity: 'soft',
      message: 'the extracted source has only ONE visual line but this reconstruction added continuation rows (aligned/\\\\/array); keep it on one line and do not append the next numbered equation',
    });
  }
  // The scan already flags leftover \tag as hard; sanitize normally removes it,
  // but a malformed tag may survive as a bare command.
  const parse = katexParse(latex, { displayMode });
  if (!parse.ok) {
    hard.push({ code: 'katex_parse_error', severity: 'hard', message: `KaTeX cannot parse the reconstruction: ${parse.error}` });
  }
  let coverage = null;
  // source_text and source_lines describe the SAME extracted content; comparing
  // against both would double-count the source multiset.  Visual lines win when
  // the extractor provides them (cleaner than the legacy linearised text).
  const evidenceLines = (Array.isArray(sourceLines) ? sourceLines : []).map((line) => String(line ?? '')).filter(Boolean);
  const rawEvidence = evidenceLines.length ? evidenceLines.join('\n') : String(sourceText ?? '');
  const evidence = detectedNumber ? stripEquationNumber(rawEvidence, detectedNumber) : rawEvidence;
  if (evidence) {
    coverage = symbolCoverage(latex, evidence);
    if (coverage.coverage !== null && coverage.coverage < minCoverage) {
      soft.push({
        code: 'low_symbol_coverage',
        severity: 'soft',
        message: `symbol coverage ${(coverage.coverage * 100).toFixed(0)}% against the extracted source (missing e.g. ${coverage.missingSample.slice(0, 8).join(' ')}); re-check every symbol`,
      });
    }
  }
  // Structural defects that a symbol multiset cannot reveal (garbled labels,
  // misplaced 1/beta coefficients, lost exp arguments).  These block "done" and
  // are what marks a deterministic fallback as unresolved.
  for (const risk of structuralRisks(latex, { sourceText: rawEvidence, sourceLines: evidenceLines })) {
    soft.push({ code: risk.code, severity: 'soft', message: risk.message });
  }
  const issues = [...hard, ...soft];
  const blockingSoft = soft.filter((issue) => !issue.informational);
  return {
    ok: hard.length === 0,
    acceptable: hard.length === 0,
    perfect: hard.length === 0 && blockingSoft.length === 0,
    latex,
    number: detectedNumber,
    hard,
    soft,
    blockingSoft,
    issues,
    coverage: coverage?.coverage ?? null,
    summary: issueSummary(issues),
  };
}

/**
 * Validate a corrected inline-math fragment (the body between \( and \)).
 * Inline maths has no source text of its own, so the checks are structural.
 */
export function validateInlineLatex(rawLatex, options = {}) {
  const { displayMode = false, maxLength = 800 } = options;
  const sanitized = sanitizeLatex(rawLatex);
  let latex = sanitized.latex;
  const hard = [];
  const soft = [];
  if (!latex) {
    hard.push({ code: 'empty_latex', severity: 'hard', message: 'empty inline-math correction' });
    return { ok: false, acceptable: false, perfect: false, latex: '', hard, soft, issues: [...hard, ...soft] };
  }
  if (latex.length > maxLength) {
    hard.push({ code: 'latex_too_long', severity: 'hard', message: `inline correction is ${latex.length} chars (limit ${maxLength})` });
  }
  if (latex.includes('$')) hard.push({ code: 'dollar_delimiter', severity: 'hard', message: '$ is not allowed in inline maths' });
  if (/\\\(|\\\)/.test(latex)) hard.push({ code: 'inline_delimiter', severity: 'hard', message: 'do not repeat the \\( \\) delimiters' });
  if (/\\tag|\\label/.test(latex)) hard.push({ code: 'forbidden_tag', severity: 'hard', message: '\\tag/\\label are not allowed in inline maths' });
  const scan = scanLatex(latex);
  // Inline maths must stay maths: an annotation containing an English sentence
  // is prose that would be injected into the translated text, so promote the
  // prose warnings to hard failures for inline corrections.
  const proseCodes = new Set(['prose_sentence', 'prose_word', 'word_in_math_font', 'long_text_annotation']);
  for (const issue of scan.soft) {
    if (proseCodes.has(issue.code)) hard.push({ ...issue, severity: 'hard' });
    else soft.push(issue);
  }
  hard.push(...scan.hard);
  const parenthesis = parenthesisBalance(latex);
  if (parenthesis.imbalanced) {
    hard.push({
      code: 'unbalanced_parentheses',
      severity: 'hard',
      message: `unbalanced parentheses: ${parenthesis.open} "(" vs ${parenthesis.close} ")"`,
    });
  }
  for (const command of ['log', 'exp']) {
    if (commandMissingArgument(latex, command).missing) {
      hard.push({
        code: `${command}_missing_argument`,
        severity: 'hard',
        message: `\\${command} is followed only by a script and has no argument (e.g. the fraction was lost)`,
      });
    }
  }
  const parse = katexParse(latex, { displayMode });
  if (!parse.ok) hard.push({ code: 'katex_parse_error', severity: 'hard', message: `KaTeX cannot parse the correction: ${parse.error}` });
  const issues = [...hard, ...soft];
  return {
    ok: hard.length === 0,
    acceptable: hard.length === 0,
    perfect: hard.length === 0 && soft.length === 0,
    latex,
    hard,
    soft,
    blockingSoft: [],
    issues,
    summary: issueSummary(issues),
  };
}

/** Compact issue list for the retry prompt. */
export function formatIssues(issues, limit = 8) {
  if (!issues || issues.length === 0) return 'none';
  return issues.slice(0, limit).map((issue) => `- ${issue.message}`).join('\n');
}

/* ------------------------------------------------------------- symbol coverage */

/**
 * Linearise LaTeX into the multiset of mathematical symbols it renders.
 * Commands become the Unicode symbol they represent; function names become
 * `w:name` tokens; math-font args contribute their letters; annotations inside
 * \text{...} are prose and are skipped.
 */
export function latexSymbols(latex) {
  const tokens = [];
  const source = String(latex ?? '');
  let index = 0;
  while (index < source.length) {
    const char = source[index];
    if (char === '\\') {
      let cursor = index + 1;
      if (cursor < source.length && /[A-Za-z]/.test(source[cursor])) {
        while (cursor < source.length && /[A-Za-z]/.test(source[cursor])) cursor += 1;
        const name = source.slice(index + 1, cursor);
        if (FUNCTION_COMMANDS.has(name)) {
          tokens.push(`w:${name}`);
        } else if (GREEK[name]) {
          tokens.push(GREEK[name]);
        } else if (SYMBOL_COMMANDS[name]) {
          tokens.push(SYMBOL_COMMANDS[name]);
        } else if (TEXT_COMMANDS.has(name)) {
          const group = readBraceGroup(source, skipSpacesAndStars(source, cursor));
          if (group) cursor = group.end;
        } else if (MATH_FONT_COMMANDS.has(name)) {
          const group = readBraceGroup(source, skipSpacesAndStars(source, cursor));
          if (group) {
            for (const letter of group.content.replace(/[^A-Za-z0-9]/g, '')) tokens.push(letter);
            cursor = group.end;
          }
        } else if (name === 'begin' || name === 'end' || name === 'label' || name === 'tag') {
          const group = readBraceGroup(source, skipSpacesAndStars(source, cursor));
          if (group) cursor = group.end;
        } else if (!NO_SYMBOL_COMMANDS.has(name)) {
          const group = readBraceGroup(source, skipSpacesAndStars(source, cursor));
          if (group) cursor = group.end;
        }
        index = cursor;
        continue;
      }
      const escaped = source[cursor];
      if (escaped && !IGNORED_ASCII.has(escaped)) tokens.push(CHAR_MAP[escaped] ?? escaped);
      index = cursor + 1;
      continue;
    }
    if (/[A-Za-z]/.test(char)) {
      tokens.push(char);
      index += 1;
      continue;
    }
    if (/[0-9]/.test(char)) {
      tokens.push(char);
      index += 1;
      continue;
    }
    if (/\s/.test(char) || char === '{' || char === '}' || char === '_' || char === '^' || char === '&') {
      index += 1;
      continue;
    }
    if (IGNORED_ASCII.has(char)) {
      index += 1;
      continue;
    }
    tokens.push(CHAR_MAP[char] ?? char);
    index += 1;
  }
  return tokens;
}

/**
 * Linearise the extracted PDF source text into the same token space.
 * Plain prose is dropped (runs of >=3 lowercase letters that are not known
 * function names), because a polluted `source_text` must not punish a correct
 * reconstruction.
 */
export function sourceSymbols(sourceText) {
  const tokens = [];
  const source = String(sourceText ?? '');
  let run = '';
  const flush = () => {
    if (!run) return;
    if (run.length >= 3) {
      const lower = run.toLowerCase();
      if (SOURCE_MATH_WORDS.has(lower)) {
        tokens.push(`w:${lower === 'maximize' ? 'max' : lower === 'minimize' ? 'min' : lower}`);
      } else if (/^[A-Z][A-Z0-9]*$/.test(run)) {
        for (const letter of run) tokens.push(letter);
      }
      // otherwise: an English prose word -> ignored
    } else {
      for (const letter of run) tokens.push(letter);
    }
    run = '';
  };
  let index = 0;
  while (index < source.length) {
    const char = source[index];
    if (char === '\\') {
      flush();
      let cursor = index + 1;
      if (cursor < source.length && /[A-Za-z]/.test(source[cursor])) {
        while (cursor < source.length && /[A-Za-z]/.test(source[cursor])) cursor += 1;
        const name = source.slice(index + 1, cursor);
        if (FUNCTION_COMMANDS.has(name)) tokens.push(`w:${name}`);
        else if (GREEK[name]) tokens.push(GREEK[name]);
        else if (SYMBOL_COMMANDS[name]) tokens.push(SYMBOL_COMMANDS[name]);
        else if (TEXT_COMMANDS.has(name)) {
          const group = readBraceGroup(source, skipSpacesAndStars(source, cursor));
          if (group) cursor = group.end;
        } else if (MATH_FONT_COMMANDS.has(name)) {
          const group = readBraceGroup(source, skipSpacesAndStars(source, cursor));
          if (group) {
            for (const letter of group.content.replace(/[^A-Za-z0-9]/g, '')) tokens.push(letter);
            cursor = group.end;
          }
        }
        index = cursor;
        continue;
      }
      index = cursor + 1;
      continue;
    }
    if (/[A-Za-z]/.test(char)) {
      run += char;
      index += 1;
      continue;
    }
    flush();
    if (/[0-9]/.test(char)) {
      tokens.push(char);
      index += 1;
      continue;
    }
    if (/\s/.test(char) || char === '{' || char === '}' || char === '_' || char === '^' || char === '&') {
      index += 1;
      continue;
    }
    if (SUPERSCRIPT_DIGITS[char]) {
      tokens.push(SUPERSCRIPT_DIGITS[char]);
      index += 1;
      continue;
    }
    if (SUBSCRIPT_DIGITS[char]) {
      tokens.push(SUBSCRIPT_DIGITS[char]);
      index += 1;
      continue;
    }
    if (IGNORED_ASCII.has(char)) {
      index += 1;
      continue;
    }
    const mapped = CHAR_MAP[char];
    if (mapped !== undefined) {
      if (mapped) tokens.push(mapped);
    } else if (char.charCodeAt(0) < 127) {
      if (SIGNIFICANT_CHARS.has(char)) tokens.push(char);
    }
    index += 1;
  }
  flush();
  return tokens;
}

/**
 * Multiset coverage of the extracted source symbols by a candidate LaTeX.
 * Returns `{coverage, sourceCount, matched, missingSample}`; `coverage` is null
 * when the source has too few symbols for a meaningful comparison.
 */
export function symbolCoverage(latex, sourceText, { minSourceTokens = 6 } = {}) {
  const source = sourceSymbols(sourceText);
  if (source.length < minSourceTokens) {
    return { coverage: null, sourceCount: source.length, matched: 0, missingSample: [] };
  }
  const available = new Map();
  for (const token of latexSymbols(latex)) available.set(token, (available.get(token) ?? 0) + 1);
  let matched = 0;
  const missingSample = [];
  for (const token of source) {
    const count = available.get(token) ?? 0;
    if (count > 0) {
      matched += 1;
      available.set(token, count - 1);
    } else if (missingSample.length < 16) {
      missingSample.push(token);
    }
  }
  return { coverage: matched / source.length, sourceCount: source.length, matched, missingSample };
}

/* --------------------------------------------------------- inline heuristics */

// Structural errors that a model correction must actually remove.  These
// patterns produced the "garbled inline maths" the user rejected.  Heuristics
// that need token context (log/exp scripts, a P product operator, the orphan
// implicit-reward `_{\theta}r`) are implemented as functions further down: a
// bare regex cannot tell `\log_{10}` (a base) from `\log_{\pi(y|x)}` (a lost
// fraction), so it must not gate acceptance on its own.
//
// Deliberately NOT must-resolve any more (audit D18): `sub_equals`
// (`x_i=1` is a normal subscript + equals, not garble), `double_subscript`
// (the acceptance contract treats `x_{a}_{b}` as legitimate adjacent scripts;
// this KaTeX build actually rejects it, but it is still reported as a KaTeX
// parse error by `inlineSuspicion()` and counted in `inline_katex_failed`, so
// keeping it as a must-resolve would re-wall acceptance on a rendering quirk),
// `product_P` (`P_{y}`/`P_{drop}` are probabilities), `theta_r`
// (`\pi_{\theta} r` is a legitimate subscript).
const INLINE_MUST_RESOLVE = [
  // Only a π used as the *script argument of \log/\exp* is garbled; a policy
  // superscript such as Q^{\pi} / V^{\pi} is legitimate notation.
  { code: 'sup_pi', re: /(?:\\(?:log|exp))\s*\^\{\s*\\pi/, hint: '\\log/\\exp must not take policy π as a superscript argument' },
  { code: 'yw_yl_adjacent', re: /y_\{w\}\s*y_\{l\}/, hint: 'adjacent y_w y_l: a relation (\\succ or ",") between them is missing' },
  { code: 'y1y2_adjacent', re: /y_\{1\}\s*y_\{2\}/, hint: 'adjacent y_1 y_2: a relation (\\succ or ",") between them is missing' },
  { code: 'index_iN', re: /\^\{\s*\(i\)\s*N\s*\}/, hint: 'garbled dataset index ^{(i)N}: it is ^{N}_{i=1} or similar' },
  { code: 'ref_garbled', re: /\\mathrm\{ref\}\s*[A-Za-z]/, hint: 'garbled \\pi_{\\mathrm{ref}}: the reference policy symbol is broken' },
  { code: 'prose_li_equals', re: /(^|[^A-Za-z\\])li\s*=\s*1(?![0-9])/, hint: '"li=1" is prose that leaked into maths: rebuild the dataset notation or delete the fragment' },
  { code: 'garbled_reward_hat', re: /\^\{\s*r\s*\}\s*_\{\s*\\theta\s*\}/, hint: 'garbled \\hat{r}_{\\theta} (hat glyph encoded as a superscript r)' },
  { code: 'hat_noarg', re: /\\hat\s*(?:[_^]|\}|\)|$)/, hint: '\\hat is missing its argument' },
];
const INLINE_HINTS_TRIGGER_ONLY = [
  { code: 'double_bar', re: /\|\|/, hint: 'use \\| (or \\parallel) for the norm/KL bar, not ||' },
  { code: 'argmax', re: /\\arg\s*\\max/, hint: '\\arg\\max structure: confirm it is complete and balanced' },
  { code: 'empty_frac', re: /\\frac\s*\{\s*\}\s*\{/, hint: 'empty \\frac numerator' },
];

function inlinePatternHits(latex, patterns) {
  return patterns.filter((pattern) => pattern.re.test(latex)).map((pattern) => ({ code: pattern.code, hint: pattern.hint }));
}

/**
 * Read the `_`/`^` scripts that directly follow every occurrence of
 * `\command`.  Brace-balanced, so `_{\pi_{\mathrm{ref}}(y|x)}` is one script
 * with its nested groups intact.  Used to distinguish a legitimate base such as
 * `\log_{10}` from a lost-fraction argument such as `\log_{\pi(y|x)}`.
 */
function commandScriptGroups(latex, command) {
  const source = String(latex ?? '');
  const pattern = new RegExp(`\\\\${command}(?![A-Za-z])`, 'g');
  const groups = [];
  for (const match of source.matchAll(pattern)) {
    let cursor = match.index + match[0].length;
    const scripts = [];
    for (;;) {
      while (cursor < source.length && /\s/.test(source[cursor])) cursor += 1;
      if (cursor >= source.length || (source[cursor] !== '_' && source[cursor] !== '^')) break;
      const type = source[cursor];
      cursor += 1;
      while (cursor < source.length && /\s/.test(source[cursor])) cursor += 1;
      if (source[cursor] === '{') {
        const group = readBraceGroup(source, cursor);
        if (!group) {
          scripts.push({ type, content: null });
          cursor = source.length;
          break;
        }
        scripts.push({ type, content: group.content });
        cursor = group.end;
      } else {
        scripts.push({ type, content: source[cursor] ?? '' });
        cursor += 1;
      }
    }
    groups.push({ scripts, start: match.index, end: cursor });
  }
  return groups;
}

/** Numeric/single-letter/single-Greek/label bases are legitimate log bases. */
function isSimpleBaseScript(content) {
  const value = String(content ?? '').trim();
  if (!value) return false;
  if (/^[+-]?\d{1,4}(?:\.\d+)?$/.test(value)) return true;
  if (/^[A-Za-z]$/.test(value)) return true;
  const greek = value.match(/^\\([A-Za-z]+)$/);
  if (greek && GREEK[greek[1]]) return true;
  return /^\\(?:mathrm|text|operatorname)\{[A-Za-z0-9]{1,4}\}$/.test(value);
}

function isNumericScript(content) {
  return /^[+-]?\d{1,4}(?:\.\d+)?$/.test(String(content ?? '').trim());
}

/**
 * True when `\log`/`\exp` carries a script that cannot be a base: both a
 * subscript AND a superscript (a function has one argument, not two limits), a
 * multi-token/nested script (`\pi_{\mathrm{ref}}(y|x)`, `\beta1`), or a
 * non-numeric superscript.  A simple base (`\log_2`, `\log_{10}`,
 * `\exp_{\beta}` followed by its argument) is legitimate notation and is never
 * flagged.
 */
function functionScriptIssue(latex, command) {
  for (const group of commandScriptGroups(latex, command)) {
    const { scripts } = group;
    if (scripts.length === 0) continue;
    const hasSub = scripts.some((script) => script.type === '_');
    const hasSup = scripts.some((script) => script.type === '^');
    const complex = scripts.some((script) => !isSimpleBaseScript(script.content));
    const symbolicSup = scripts.some((script) => script.type === '^' && !isNumericScript(script.content));
    if ((hasSub && hasSup) || complex || symbolicSup) return true;
  }
  return false;
}

/** True when every script attached to `\command` is one simple base. */
function hasOnlySimpleBaseScripts(latex, command) {
  const groups = commandScriptGroups(latex, command);
  if (groups.length === 0) return false;
  return groups.every((group) => (
    group.scripts.length === 1 &&
    group.scripts[0].type === '_' &&
    isSimpleBaseScript(group.scripts[0].content)
  ));
}

/**
 * A product operator mis-encoded as `P` carries BOTH limits (`P_{i=1}^{n}`) or
 * an explicit limit expression in its subscript (`P_{i=1}`).  Probability
 * notation (`P_{y}`, `P_{r}`, `P_{\mathrm{drop}}`, `P_{y|x}`, `P(y)`, even
 * `P_{y} = 0.5`) never does, so it must not be flagged.
 */
function productOperatorIssue(latex) {
  const source = String(latex ?? '');
  const pattern = /(^|[^\\A-Za-z])P(?![A-Za-z])\s*(?:_\{([^{}]*)\}|_([A-Za-z0-9]))\s*(?:\^\{([^{}]*)\}|\^([A-Za-z0-9]))?/g;
  for (const match of source.matchAll(pattern)) {
    const hasSub = match[2] !== undefined || match[3] !== undefined;
    const hasSup = match[4] !== undefined || match[5] !== undefined;
    const sub = match[2] ?? match[3] ?? '';
    if ((hasSub && hasSup) || /[=<>]|\\sum|\\prod/.test(sub)) return true;
  }
  return false;
}

/**
 * The implicit-reward glyph can be encoded as an orphan `_{\theta}r` (no base
 * atom before the subscript, e.g. `(x,y)=_{\theta}r(x,y)`).  A subscript that
 * is attached to an atom (`\pi_{\theta} r`, `\hat r_{\theta}`, `{}_{\theta}`)
 * is legitimate notation and is never flagged.
 */
function thetaRewardIssue(latex) {
  const source = String(latex ?? '');
  for (const match of source.matchAll(/_\{\s*\\theta\s*\}\s*r/g)) {
    let cursor = match.index - 1;
    while (cursor >= 0 && /\s/.test(source[cursor])) cursor -= 1;
    if (cursor < 0) return true;
    // Letters/digits/closing delimiters are the atom the script belongs to.
    if (!/[A-Za-z0-9)\]}']/.test(source[cursor])) return true;
  }
  return false;
}

/**
 * Must-resolve structural hits for one inline fragment: the context-free
 * patterns above plus the token-aware checks.  Shared by `inlineSuspicion()`
 * (which also adds hints/parse errors) and `unresolvedInlineCodes()` (the
 * acceptance residue), so both always agree on what is "garbled".
 */
function inlineStructuralHits(latex) {
  const value = String(latex ?? '');
  const hits = inlinePatternHits(value, INLINE_MUST_RESOLVE);
  for (const command of ['log', 'exp']) {
    if (functionScriptIssue(value, command)) {
      hits.push({
        code: `${command}_subsup`,
        hint: `\\${command} takes its base as a simple subscript and its argument separately; a symbolic superscript/multi-token script means the fraction or argument was lost`,
      });
    }
    if (commandMissingArgument(value, command).missing && !hasOnlySimpleBaseScripts(value, command)) {
      hits.push({
        code: `${command}_noarg`,
        hint: `\\${command} is followed only by a script and lost its argument (e.g. the fraction); reconstruct the full expression`,
      });
    }
  }
  if (productOperatorIssue(value)) {
    hits.push({ code: 'product_P', hint: 'P with both limits / an explicit limit subscript is a mis-encoded product operator: use \\prod_{...}' });
  }
  if (thetaRewardIssue(value)) {
    hits.push({ code: 'theta_r', hint: 'garbled implicit reward "_{\\theta}r": use \\hat{r}_{\\theta}' });
  }
  if (garbledScriptEquals(value)) {
    hits.push({ code: 'subsup_equals', hint: 'garbled index inside a script (e.g. y_{li=1}); a legitimate limit looks like `_{i=1}`' });
  }
  return hits;
}

/**
 * `=` inside a `{...}` script is pathological only when the left-hand side is
 * not a single ASCII index letter:
 *   legitimate limits   : `_{i=1}`, `_{k=1}`, `_{j=k}`, `_{t=0}`
 *   garbled dataset ids : `y_{li=1}` (LHS "li"); `_{l=1}^{(i)N}` is left to
 *                         `index_iN`/`prose_li_equals` instead.
 * Returns true only for the garbled form, never for a legitimate limit.
 */
export function garbledScriptEquals(latex) {
  const value = String(latex ?? '');
  for (const match of value.matchAll(/[_^]\{([^{}]*)\}/g)) {
    const content = match[1];
    if (!content.includes('=')) continue;
    const left = content.split('=')[0].trim().replace(/^\\/, '');
    if (/^[A-Za-z]$/.test(left)) continue; // single index letter -> legitimate limit
    return true;
  }
  return false;
}

/**
 * Heuristic suspicion list for one inline-math fragment.  Either a structural
 * pattern fired or KaTeX rejects the fragment.  Returns [] for the many correct
 * fragments so the repair pass stays small.
 */
export function inlineSuspicion(latex) {
  const value = String(latex ?? '');
  if (!value.trim()) return [{ code: 'empty', hint: 'empty inline-math fragment' }];
  const hits = [
    ...inlineStructuralHits(value),
    ...inlinePatternHits(value, INLINE_HINTS_TRIGGER_ONLY),
  ];
  const parenthesis = parenthesisBalance(value);
  if (parenthesis.imbalanced) {
    hits.push({
      code: 'unbalanced_parens',
      hint: `unbalanced parentheses (${parenthesis.open} "(" vs ${parenthesis.close} ")"): the argument may be truncated`,
    });
  }
  const parse = katexParse(value, { displayMode: false });
  if (!parse.ok) hits.push({ code: 'katex_parse_error', hint: `KaTeX rejects this fragment: ${parse.error}` });
  return hits;
}

/**
 * True when unbalanced parentheses indicate a TRUNCATED math argument worth
 * blocking on (e.g. "\exp_{\beta}^{1}(r(x,y)").  Fragments that extraction split
 * around translated words (a bare "p(" followed later by "| x,y_w)") still render
 * readably, so they are only hinted at, not treated as must-resolve residue.
 */
function unbalancedIsMustResolve(latex) {
  const value = String(latex ?? '');
  if (!parenthesisBalance(value).imbalanced) return false;
  return /\\(?:exp|log|frac|dfrac|tfrac|sqrt|sum|prod|left|right)(?![A-Za-z])/.test(value);
}

/** Patterns the corrected fragment must no longer match. */
export function unresolvedInlineCodes(latex) {
  const value = String(latex ?? '');
  const codes = inlineStructuralHits(value).map((hit) => hit.code);
  if (unbalancedIsMustResolve(value)) codes.push('unbalanced_parens');
  return [...new Set(codes)];
}

/**
 * True when an inline fragment is prose that leaked between \( ... \)
 * delimiters (e.g. a standalone "li=1").  Only such fragments may be deleted
 * outright by the repair agent; a fragment carrying real maths (e.g.
 * "y_{li=1}") is never deletable.
 */
export function isProseInlineFragment(latex) {
  const value = String(latex ?? '').trim();
  if (!value) return true;
  return /^(?:li\s*=\s*1|=1|i\s*=\s*1|\d{1,3})$/i.test(value);
}

/** Code list for stats/debugging, e.g. ["log_subsup","index_iN"]. */
export function inlineSuspicionCodes(latex) {
  return inlineSuspicion(latex).map((hit) => hit.code);
}
