/**
 * PT-17 §4.1/§4.2 regression test: shared reader auto-alignment + line-local
 * highlight band.
 *
 *   node tools/test_reader_align.mjs
 *
 * Two layers, both dependency-free (pure Node, no browser, no Host):
 *
 *  1. Static contract assertions over the shipped assets:
 *     - assets/doc-reader.js exposes `autoAlign`, the view/module
 *       setAutoAlign()/getAutoAlign() API, a root `dblclick` listener,
 *       alignPair() using `getClientRects()[0].top`, and lazy segment rendering
 *       (getBlockElement) instead of ensureAllRendered();
 *     - assets/doc-reader.css and reader.html render the PT-17 "highlight band"
 *       (0.95em, centred, no vertical padding / box-shadow, clone) and leave the
 *       block line-height untouched;
 *     - reader.html / workbench.html|.js / compare.js wire the toolbar toggles,
 *       `pt.readerAutoAlign`, aria-pressed and the renderer API.
 *  2. A minimal DOM shim executed through `node:vm`: doc-reader.js is mounted on
 *     a synthetic ReaderModelV2 and real interaction events are dispatched to
 *     prove dblclick aligns once, hover aligns only when autoAlign is enabled,
 *     lazy opposite segments render on demand, and click/contextmenu/highlight
 *     semantics are unchanged.
 */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const repoRoot = new URL('../', import.meta.url);
// Normalise CRLF so every static assertion behaves identically on Windows and
// on a LF checkout.
const read = (relative) => readFile(new URL(relative, repoRoot), 'utf8').then((text) => text.replace(/\r\n/g, '\n'));

const docReaderJs = await read('assets/doc-reader.js');
const docReaderCss = await read('assets/doc-reader.css');
const readerHtml = await read('assets/reader.html');
const compareJs = await read('assets/compare.js');
const workbenchHtml = await read('assets/workbench.html');
const workbenchJs = await read('assets/workbench.js');
const workbenchCss = await read('assets/workbench.css');

/* ------------------------------------------------------------ CSS helpers */

const stripComments = (css) => css.replace(/\/\*[\s\S]*?\*\//g, '');

/**
 * Flatten top-level CSS rules into { selector, body }. At-rule wrappers
 * (@media/@supports/…) are captured as a single rule whose body is not parsed;
 * the highlight rules under test are all top-level (their print overrides are
 * deliberately excluded from these assertions).
 */
function flatRules(css) {
  const rules = [];
  let header = '';
  let index = 0;
  while (index < css.length) {
    const char = css[index];
    if (char === '{') {
      const bodyStart = index + 1;
      let depth = 1;
      let cursor = bodyStart;
      for (; cursor < css.length && depth > 0; cursor += 1) {
        if (css[cursor] === '{') depth += 1;
        else if (css[cursor] === '}') depth -= 1;
      }
      rules.push({ selector: header.trim(), body: css.slice(bodyStart, Math.max(bodyStart, cursor - 1)) });
      header = '';
      index = cursor;
      continue;
    }
    if (char === '}') {
      header = '';
      index += 1;
      continue;
    }
    header += char;
    index += 1;
  }
  return rules;
}

/** Declarations of every rule whose selector list contains `selector` exactly. */
function declarationsOf(rules, selector) {
  return rules
    .filter((rule) => rule.selector.split(',').some((part) => part.trim() === selector))
    .map((rule) => rule.body)
    .join('\n');
}

function assertHighlightBand(body, label) {
  assert.ok(body, `${label}: rule must exist`);
  assert.doesNotMatch(body, /box-shadow/i, `${label}: the old 1px inset ring grew the painted box vertically`);
  // No padding at all in the sentence highlight; quote marks may reset it to 0.
  for (const match of body.matchAll(/(?:^|[\s;])padding(?:-[a-z]+)?\s*:\s*([^;]+);/gi)) {
    assert.match(match[1].trim(), /^0(?:px|em|rem)?$/, `${label}: vertical padding expanded the painted box (${match[1].trim()})`);
  }
  assert.match(body, /background-size:\s*100%\s+0\.95em/i, `${label}: the band must be <= 0.95em tall`);
  assert.match(body, /background-repeat:\s*no-repeat/i, `${label}: the band must not repeat`);
  assert.match(body, /background-position:\s*0\s+50%/i, `${label}: the band must be vertically centred`);
  assert.match(body, /(?:^|[\s;])box-decoration-break:\s*clone/i, `${label}: wrapped lines need their own band`);
  assert.match(body, /-webkit-box-decoration-break:\s*clone/i, `${label}: wrapped lines need their own band (webkit)`);
  assert.doesNotMatch(body, /(?:^|[\s;])background\s*:/i, `${label}: a background shorthand would repaint the full inline box`);
  assert.match(body, /background-color:\s*transparent|background-image:/i, `${label}: must not leave the UA mark colour visible`);
}

/* ------------------------------------------------ static: doc-reader.js API */

assert.match(docReaderJs, /var AUTO_ALIGN_DEFAULT = false;/, 'autoAlign must default to false');
assert.match(
  docReaderJs,
  /this\.autoAlign = booleanOption\(this\.options\.autoAlign, AUTO_ALIGN_DEFAULT\)/,
  'mount options.autoAlign must seed the view state',
);
assert.match(docReaderJs, /DocReaderView\.prototype\.setAutoAlign = function \(enabled\)/, 'view.setAutoAlign is required');
assert.match(docReaderJs, /DocReaderView\.prototype\.getAutoAlign = function \(\)/, 'view.getAutoAlign is required');
assert.match(docReaderJs, /DocReaderView\.prototype\.onDoubleClick = function \(event\)/, 'dblclick handler is required');
assert.match(docReaderJs, /addListener\(this\.root, 'dblclick'/, 'double-click must be wired on the reader root');
assert.match(docReaderJs, /DocReaderView\.prototype\.alignPair = function \(span\)/, 'alignPair helper is required');
assert.match(docReaderJs, /getClientRects\(\)/, 'alignment must use first-line client rects');
assert.match(docReaderJs, /scroll\.scrollTop = next < 0 \? 0 : next;/, 'alignment must move the opposite scroller');
assert.match(docReaderJs, /pt-reader-autoalign/, 'setAutoAlign should notify embedders');
assert.match(docReaderJs, /setAutoAlign: function \(enabled\)/, 'module-level setAutoAlign is required');
assert.match(docReaderJs, /getAutoAlign: function \(\)/, 'module-level getAutoAlign is required');

// Lazy handling: alignPair -> findPairSpan -> getBlockElement, never
// ensureAllRendered().
const findPairSpanStart = docReaderJs.indexOf('DocReaderView.prototype.findPairSpan');
assert.ok(findPairSpanStart > 0, 'findPairSpan must exist');
const findPairSpanBody = docReaderJs.slice(findPairSpanStart, docReaderJs.indexOf('\n  };', findPairSpanStart));
assert.match(findPairSpanBody, /this\.getBlockElement\(blockId, side\)/, 'lazy target segments must be rendered through getBlockElement');
assert.doesNotMatch(findPairSpanBody, /ensureAllRendered/, 'alignPair must never force-render the whole document');

const alignPairStart = docReaderJs.indexOf('DocReaderView.prototype.alignPair');
const alignPairBody = docReaderJs.slice(alignPairStart, docReaderJs.indexOf('\n  };', alignPairStart));
assert.doesNotMatch(alignPairBody, /ensureAllRendered/, 'alignPair must never force-render the whole document');
assert.match(alignPairBody, /findPairSpan\(pairId, otherSide\)/, 'alignPair must resolve the opposite side span');

// Existing interaction semantics are untouched: left click still selects and
// dispatches pt-reader-select; hover still paints dr-hot on the counterpart.
const onClickStart = docReaderJs.indexOf('DocReaderView.prototype.onClick');
const onClickBody = docReaderJs.slice(onClickStart, docReaderJs.indexOf('\n  };', onClickStart));
assert.match(onClickBody, /this\.setActivePair\(pairId\)/, 'left click must keep selecting the pair');
assert.match(onClickBody, /dispatchCustom\('pt-reader-select'/, 'left click must keep dispatching pt-reader-select');

const onHoverStart = docReaderJs.indexOf('DocReaderView.prototype.onHover');
const onHoverBody = docReaderJs.slice(onHoverStart, docReaderJs.indexOf('\n  };', onHoverStart));
assert.match(onHoverBody, /classList\.add\('dr-hot'\)/, 'hover must keep highlighting the counterpart');
assert.match(onHoverBody, /if \(this\.autoAlign\) this\.alignPair\(span\);/, 'hover alignment must be gated by autoAlign');
assert.doesNotMatch(onHoverBody, /scrollTop/, 'hover itself must not scroll unless autoAlign triggers alignPair');

/* ------------------------------------------------ static: highlight CSS */

const docCss = stripComments(docReaderCss);
const docRules = flatRules(docCss);
assertHighlightBand(declarationsOf(docRules, '.dr-s.dr-hot'), 'doc-reader.css .dr-s.dr-hot');
assertHighlightBand(declarationsOf(docRules, '.dr-s.dr-active'), 'doc-reader.css .dr-s.dr-active');
const hotDeclarations = declarationsOf(docRules, '.dr-s.dr-hot');
const activeDeclarations = declarationsOf(docRules, '.dr-s.dr-active');
assert.match(hotDeclarations, /linear-gradient\(var\(--dr-hot\)/, 'hot band must use the hot colour token');
assert.match(activeDeclarations, /linear-gradient\(var\(--dr-active\)/, 'active band must use the active colour token');
const quoteDeclarations = declarationsOf(docRules, 'mark.dr-quote-hl');
assertHighlightBand(quoteDeclarations, 'doc-reader.css mark.dr-quote-hl');
assert.match(quoteDeclarations, /color:\s*inherit/, 'quote marks keep the surrounding text colour');
assert.match(quoteDeclarations, /padding:\s*0\s*;/, 'quote marks must not add horizontal padding either');

// Typography is untouched: the block line-height still comes from --dr-lh.
assert.match(
  declarationsOf(docRules, '.dr-block'),
  /line-height:\s*var\(--dr-lh,\s*1\.55\)/,
  'doc-reader.css must not change the body line-height',
);
assert.doesNotMatch(declarationsOf(docRules, '.dr-s'), /line-height|font-size/, 'the sentence span must not alter typography');

/* ------------------------------ static: reader.html toolbar / CSS / i18n */

const styleStart = readerHtml.indexOf('<style>');
const styleEnd = readerHtml.indexOf('</style>');
assert.ok(styleStart > 0 && styleEnd > styleStart, 'reader.html must have a <style> block');
const readerCss = stripComments(readerHtml.slice(styleStart + '<style>'.length, styleEnd));
assertHighlightBand(declarationsOf(flatRules(readerCss), 'mark.quote-hl'), 'reader.html mark.quote-hl');

assert.match(readerHtml, /id="auto-align-toggle"/, 'reader.html toolbar must have the auto-align toggle');
assert.match(readerHtml, /<button id="auto-align-toggle"[^>]*aria-pressed="false"/, 'toggle must start unpressed');
assert.match(readerHtml, /data-i18n="autoAlign"/, 'toggle label must be translated');
assert.match(readerHtml, /data-i18n-title="autoAlignHint"/, 'toggle title must be translated');
assert.ok(readerHtml.includes("autoAlign: '自动对齐'"), 'reader.html needs the zh auto-align label');
assert.ok(readerHtml.includes("autoAlign: 'Auto-align'"), 'reader.html needs the en auto-align label');
assert.match(readerHtml, /const AUTO_ALIGN_STORAGE_KEY = 'pt\.readerAutoAlign'/, 'reader.html must use the shared localStorage key');
assert.match(readerHtml, /function readSavedAutoAlign\(\)/, 'reader.html must restore the persisted preference');
assert.match(readerHtml, /localStorage\.getItem\(AUTO_ALIGN_STORAGE_KEY\)/, 'reader.html must read pt.readerAutoAlign');
assert.match(readerHtml, /localStorage\.setItem\(AUTO_ALIGN_STORAGE_KEY/, 'reader.html must persist pt.readerAutoAlign');
assert.match(readerHtml, /autoAlign: Boolean\(state\.autoAlign\)/, 'reader.html must pass the initial value to mount');
assert.match(readerHtml, /callDocApi\('setAutoAlign', \[state\.autoAlign\]\)/, 'reader.html must call the renderer API');
assert.match(readerHtml, /state\.autoAlign = readSavedAutoAlign\(\)/, 'boot must restore the preference before mounting');
assert.match(readerHtml, /getElementById\('auto-align-toggle'\)|byId\('auto-align-toggle'\)/, 'the toggle must be grabbed with the other toolbar controls');

/* -------------------------- static: compare.js + workbench toggle wiring */

assert.match(compareJs, /AUTO_ALIGN_STORAGE_KEY = 'pt\.readerAutoAlign'/, 'compare.js shares the localStorage key');
assert.match(compareJs, /setAutoAlign: function \(enabled\)/, 'PTCompare.setAutoAlign is required');
assert.match(compareJs, /getAutoAlign: function \(\)/, 'PTCompare.getAutoAlign is required');
assert.match(compareJs, /readerCall\('setAutoAlign', \[lastAutoAlign\]\)/, 'PTCompare.setAutoAlign must forward to the renderer');
assert.match(compareJs, /autoAlign: lastAutoAlign,/, 'PTCompare.mount must pass the initial autoAlign option');

assert.match(workbenchHtml, /id="wb-auto-align"/, 'workbench toolbar must have the auto-align toggle');
assert.match(workbenchHtml, /<button id="wb-auto-align"[^>]*aria-pressed="false"/, 'workbench toggle must start unpressed');
assert.match(workbenchJs, /AUTO_ALIGN_STORAGE_KEY = 'pt\.readerAutoAlign'/, 'workbench.js shares the localStorage key');
assert.match(workbenchJs, /function readAutoAlign\(\)/, 'workbench.js must restore the persisted preference');
assert.match(workbenchJs, /autoAlign: readAutoAlign\(\)/, 'workbench state must seed from localStorage');
assert.match(workbenchJs, /localStorage\.setItem\(AUTO_ALIGN_STORAGE_KEY/, 'workbench.js must persist pt.readerAutoAlign');
assert.match(workbenchJs, /autoAlign: state\.autoAlign,/, 'workbench.js must pass the initial value to PTCompare.mount');
assert.match(workbenchJs, /PTCompare\.setAutoAlign\(state\.autoAlign\)/, 'workbench.js must forward clicks to PTCompare');
assert.match(workbenchJs, /getElementById\('wb-auto-align'\)/, 'the toggle must be grabbed with the other toolbar controls');
assert.ok(workbenchJs.includes("autoAlign: '自动对齐'"), 'workbench.js needs the zh auto-align label');
assert.ok(workbenchJs.includes("autoAlign: 'Auto-align'"), 'workbench.js needs the en auto-align label');
assert.match(workbenchCss, /#wb-auto-align/, 'workbench.css must carry the minimal toggle rule');

/* ------------------------------------------------------------ DOM shim */

class ClassList {
  constructor() { this.names = new Set(); }
  add(...names) { for (const name of names) if (name) this.names.add(String(name)); }
  remove(...names) { for (const name of names) this.names.delete(String(name)); }
  contains(name) { return this.names.has(String(name)); }
  toggle(name, force) {
    const key = String(name);
    if (force === undefined) {
      if (this.names.has(key)) this.names.delete(key);
      else this.names.add(key);
      return this.names.has(key);
    }
    if (force) this.names.add(key);
    else this.names.delete(key);
    return Boolean(force);
  }
  toString() { return [...this.names].join(' '); }
}

const makeStyle = () => ({
  setProperty(name, value) { this[name] = String(value); },
  removeProperty(name) { delete this[name]; },
});

let layoutTop = () => 0;

function parseCompound(selector) {
  const parts = [];
  const pattern = /(\[[^\]]+\]|\.[A-Za-z0-9_-]+|#[A-Za-z0-9_-]+|[A-Za-z][A-Za-z0-9-]*)/g;
  let match;
  while ((match = pattern.exec(selector)) !== null) parts.push(match[0]);
  return parts;
}

function attributesOf(element) { return element.attributes; }

function attributeMatches(element, token) {
  const match = token.match(/^\[([^\]=~^$*|\s]+)\s*(?:([~^$*|]?=)\s*(?:"([^"]*)"|'([^']*)'|([^\]\s]+)))?\]$/);
  if (!match) return false;
  const name = match[1];
  const attributes = attributesOf(element);
  if (!Object.prototype.hasOwnProperty.call(attributes, name)) return false;
  if (match[2] == null) return true;
  const expected = match[3] ?? match[4] ?? match[5];
  const actual = String(attributes[name]);
  switch (match[2]) {
    case '=': return actual === expected;
    case '~=': return actual.split(/\s+/).includes(expected);
    case '^=': return actual.startsWith(expected);
    case '$=': return actual.endsWith(expected);
    case '*=': return actual.includes(expected);
    default: return false;
  }
}

function matchesCompound(element, compound) {
  if (!element || element.nodeType !== 1) return false;
  const parts = parseCompound(compound);
  if (!parts.length) return false;
  for (const token of parts) {
    if (token.startsWith('[')) {
      if (!attributeMatches(element, token)) return false;
    } else if (token.startsWith('.')) {
      if (!element.classList.contains(token.slice(1))) return false;
    } else if (token.startsWith('#')) {
      if (element.attributes.id !== token.slice(1)) return false;
    } else if (element.tagName !== token.toUpperCase()) {
      return false;
    }
  }
  return true;
}

function matchesSelector(element, selector) {
  return String(selector).split(',').some((part) => matchesCompound(element, part.trim()));
}

function elementContains(ancestor, node) {
  let current = node;
  while (current) {
    if (current === ancestor) return true;
    current = current.parentNode;
  }
  return false;
}

class FakeElement {
  constructor(tagName) {
    this.nodeType = 1;
    this.tagName = String(tagName || 'div').toUpperCase();
    this.childNodes = [];
    this.parentNode = null;
    this.attributes = Object.create(null);
    this.classList = new ClassList();
    this.style = makeStyle();
    this.listeners = Object.create(null);
    this.scrollTop = 0;
    this.scrollLeft = 0;
    this.scrollHeight = 4000;
    this.clientWidth = 800;
    this.clientHeight = 600;
    this.hidden = false;
    this.disabled = false;
    this.title = '';
    this.value = '';
    this.tabIndex = 0;
    this.loading = '';
    this.decoding = '';
    this.src = '';
    this.alt = '';
    this.innerHTML = '';
    this.__text = '';
  }

  get children() { return this.childNodes.filter((node) => node.nodeType === 1); }
  get firstChild() { return this.childNodes[0] || null; }
  get className() { return this.classList.toString(); }
  set className(value) {
    this.classList = new ClassList();
    String(value == null ? '' : value).split(/\s+/).filter(Boolean).forEach((name) => this.classList.add(name));
  }

  set textContent(value) {
    this.childNodes = [];
    const text = String(value == null ? '' : value);
    this.__text = text;
    if (text) this.childNodes.push({ nodeType: 3, nodeValue: text, parentNode: this });
  }
  get textContent() {
    return this.childNodes
      .map((node) => (node.nodeType === 3 ? String(node.nodeValue) : node.textContent))
      .join('');
  }

  setAttribute(name, value) {
    this.attributes[name] = String(value);
    if (name === 'class') this.className = value;
  }
  getAttribute(name) {
    return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null;
  }
  hasAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attributes, name); }
  removeAttribute(name) { delete this.attributes[name]; }

  appendChild(node) {
    if (!node) return node;
    if (node.nodeType === 11) {
      const moving = node.childNodes.slice();
      node.childNodes = [];
      for (const child of moving) this.appendChild(child);
      return node;
    }
    if (node.parentNode && typeof node.parentNode.removeChild === 'function') node.parentNode.removeChild(node);
    node.parentNode = this;
    this.childNodes.push(node);
    return node;
  }

  insertBefore(node, reference) {
    if (!reference) return this.appendChild(node);
    if (node.parentNode) node.parentNode.removeChild(node);
    const index = this.childNodes.indexOf(reference);
    node.parentNode = this;
    this.childNodes.splice(index < 0 ? this.childNodes.length : index, 0, node);
    return node;
  }

  removeChild(node) {
    const index = this.childNodes.indexOf(node);
    if (index >= 0) this.childNodes.splice(index, 1);
    node.parentNode = null;
    return node;
  }

  contains(node) { return elementContains(this, node); }
  matches(selector) { return matchesSelector(this, selector); }
  closest(selector) {
    let node = this;
    while (node && node.nodeType === 1) {
      if (matchesSelector(node, selector)) return node;
      node = node.parentNode;
    }
    return null;
  }

  querySelectorAll(selector) {
    const found = [];
    const walk = (node) => {
      for (const child of node.childNodes) {
        if (child.nodeType !== 1) continue;
        if (matchesSelector(child, selector)) found.push(child);
        walk(child);
      }
    };
    walk(this);
    return found;
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }

  addEventListener(type, handler) {
    (this.listeners[type] = this.listeners[type] || []).push(handler);
  }
  removeEventListener(type, handler) {
    const list = this.listeners[type];
    if (!list) return;
    const index = list.indexOf(handler);
    if (index >= 0) list.splice(index, 1);
  }
  dispatchEvent(event) {
    const list = (event && this.listeners[event.type]) || [];
    for (const handler of [...list]) handler(event);
    return true;
  }

  getClientRects() {
    const top = Number(layoutTop(this)) || 0;
    return [{ top, bottom: top + 20, left: 0, right: 120, width: 120, height: 20 }];
  }
  getBoundingClientRect() { return this.getClientRects()[0]; }
  setPointerCapture() {}
  releasePointerCapture() {}
  focus() {}
  blur() {}
}

function makeDocumentShim() {
  return {
    createElement: (tagName) => new FakeElement(tagName),
    createTextNode: (text) => ({ nodeType: 3, nodeValue: String(text), parentNode: null }),
    createDocumentFragment: () => {
      const fragment = new FakeElement('#fragment');
      fragment.nodeType = 11;
      fragment.tagName = '#FRAGMENT';
      return fragment;
    },
    querySelector: () => null,
    querySelectorAll: () => [],
  };
}

function makeSandbox() {
  const windowListeners = Object.create(null);
  const storage = new Map();
  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    document: makeDocumentShim(),
  };
  sandbox.window = sandbox;
  sandbox.CustomEvent = class CustomEvent {
    constructor(type, init) {
      this.type = String(type);
      this.detail = init && init.detail;
    }
  };
  sandbox.localStorage = {
    getItem(key) { return storage.has(String(key)) ? storage.get(String(key)) : null; },
    setItem(key, value) { storage.set(String(key), String(value)); },
    removeItem(key) { storage.delete(String(key)); },
  };
  sandbox.addEventListener = (type, handler) => {
    (windowListeners[type] = windowListeners[type] || []).push(handler);
  };
  sandbox.removeEventListener = (type, handler) => {
    const list = windowListeners[type];
    if (!list) return;
    const index = list.indexOf(handler);
    if (index >= 0) list.splice(index, 1);
  };
  sandbox.dispatchEvent = (event) => {
    const list = (event && windowListeners[event.type]) || [];
    for (const handler of [...list]) handler(event);
    return true;
  };
  sandbox.getSelection = () => null;
  sandbox.collected = windowListeners;
  vm.createContext(sandbox);
  vm.runInContext(docReaderJs, sandbox, { filename: 'assets/doc-reader.js' });
  return sandbox;
}

function makeEvent(type, target, extra) {
  const event = {
    type,
    target,
    prevented: false,
    defaultPrevented: false,
    preventDefault() {
      this.prevented = true;
      this.defaultPrevented = true;
    },
    stopPropagation() {},
    ...(extra || {}),
  };
  return event;
}

/* --------------------------------------------------- synthetic reader model */

const makePair = (id, sourceId, targetId) => ({ id, kind: '1:1', source: [sourceId], target: [targetId] });

function paragraphBlock(id, options) {
  const source = options.source || [];
  const target = options.target || [];
  return {
    id,
    kind: 'paragraph',
    style: null,
    source: source.map((sentence) => sentence.text).join(' '),
    target: target.map((sentence) => sentence.text).join(' '),
    sentences: { source, target },
    pairs: options.pairs || [],
  };
}

function makeModel(blocks) {
  return {
    version: 2,
    jobId: 'pt17-reader-align-test',
    title: 'Reader align fixture',
    sourceTitle: 'Reader align fixture',
    sourceLang: 'en',
    targetLang: 'zh-CN',
    blocks,
  };
}

function mountView(model, options) {
  const sandbox = makeSandbox();
  const root = new FakeElement('div');
  const view = sandbox.window.PTDocReader.mount(root, model, {
    lang: 'en',
    autoAlign: false,
    ...(options || {}),
  });
  return { sandbox, root, view };
}

/* --------------------------------------------------- behaviour: alignment */

{
  const model = makeModel([
    paragraphBlock('b-align', {
      source: [
        { id: 's1', text: 'Alpha one.' },
        { id: 's2', text: 'Beta two.' },
        { id: 's3', text: 'Gamma free.' },
      ],
      target: [
        { id: 't1', text: '甲一。' },
        { id: 't2', text: '乙二。' },
        { id: 't3', text: '丙三。' },
      ],
      pairs: [makePair('p1', 's1', 't1'), makePair('p2', 's2', 't2')],
    }),
  ]);
  layoutTop = (element) => {
    if (element.nodeType !== 1 || !element.classList.contains('dr-s')) return 0;
    const pane = element.closest('.dr-pane');
    const side = pane ? pane.getAttribute('data-side') : '';
    const pairId = element.getAttribute('data-pair');
    const tops = { 'source:p1': 100, 'target:p1': 340, 'source:p2': 140, 'target:p2': 620 };
    return tops[side + ':' + pairId] || 900;
  };

  const { sandbox, root, view } = mountView(model);
  assert.equal(view.ready, true, 'the reader must mount');
  assert.equal(view.getAutoAlign(), false, 'autoAlign must default to false');
  assert.equal(sandbox.window.PTDocReader.getAutoAlign(), false, 'module-level getAutoAlign mirrors the view');

  const sourcePane = view.panes.source;
  const targetPane = view.panes.target;
  const sourceP1 = sourcePane.article.querySelectorAll('.dr-s[data-pair="p1"]')[0];
  const sourceP2 = sourcePane.article.querySelectorAll('.dr-s[data-pair="p2"]')[0];
  const targetP1 = targetPane.article.querySelectorAll('.dr-s[data-pair="p1"]')[0];
  const targetP2 = targetPane.article.querySelectorAll('.dr-s[data-pair="p2"]')[0];
  assert.ok(sourceP1 && sourceP2 && targetP1 && targetP2, 'paired sentences must render on both sides');

  // Double-click always aligns once, even with autoAlign off.
  const dblclick = makeEvent('dblclick', sourceP1);
  root.dispatchEvent(dblclick);
  assert.equal(dblclick.prevented, true, 'double-click on a sentence must prevent the default word selection');
  assert.equal(view.activePair, 'p1', 'double-click must set the active pair');
  assert.equal(targetPane.scroll.scrollTop, 340 - 100, 'the opposite pane must scroll by the first-line delta');
  assert.equal(sandbox.window.PTDocReader.get().activePair, 'p1');
  assert.equal(root.querySelectorAll('.dr-s.dr-active').length, 2, 'both sides of the pair must be active');

  // Hover with autoAlign off: highlight only, never scroll.
  const hoverScrollBefore = targetPane.scroll.scrollTop;
  root.dispatchEvent(makeEvent('mouseover', sourceP2));
  assert.equal(view.hoverPair, 'p2', 'hover must track the pair');
  assert.ok(targetP2.classList.contains('dr-hot'), 'hover must keep highlighting the counterpart');
  assert.equal(targetPane.scroll.scrollTop, hoverScrollBefore, 'hover must not scroll while autoAlign is off');

  // Turn autoAlign on: the next pair change aligns the opposite pane.
  const autoAlignEvents = [];
  sandbox.addEventListener('pt-reader-autoalign', (event) => autoAlignEvents.push(event.detail));
  assert.equal(sandbox.window.PTDocReader.setAutoAlign(true), true, 'module setAutoAlign returns the effective state');
  assert.equal(view.getAutoAlign(), true, 'module setAutoAlign must reach the mounted view');
  assert.equal(autoAlignEvents.length, 1, 'setAutoAlign must notify embedders');
  assert.equal(autoAlignEvents[0].enabled, true);

  root.dispatchEvent(makeEvent('mouseover', sourceP1));
  assert.equal(targetPane.scroll.scrollTop, 240 + 240, 'autoAlign hover must align the opposite pane on a pair change');

  const alignedScroll = targetPane.scroll.scrollTop;
  root.dispatchEvent(makeEvent('mouseover', sourceP1));
  assert.equal(targetPane.scroll.scrollTop, alignedScroll, 'hovering the same pair again must not scroll');

  // Turning autoAlign off stops hover scrolling but keeps the double-click path.
  view.setAutoAlign(false);
  assert.equal(view.getAutoAlign(), false);
  root.dispatchEvent(makeEvent('mouseover', sourceP2));
  assert.equal(targetPane.scroll.scrollTop, alignedScroll, 'hover must not scroll after autoAlign is disabled');
  root.dispatchEvent(makeEvent('dblclick', sourceP2));
  assert.equal(
    targetPane.scroll.scrollTop,
    alignedScroll + (620 - 140),
    'double-click alignment must work regardless of the autoAlign toggle',
  );

  // Existing left-click selection semantics.
  const selectEvents = [];
  sandbox.addEventListener('pt-reader-select', (event) => selectEvents.push(event.detail));
  const click = makeEvent('click', sourceP2);
  root.dispatchEvent(click);
  assert.equal(view.activePair, 'p2', 'left click must still select the pair');
  assert.equal(selectEvents.length, 1, 'left click must still dispatch pt-reader-select');
  assert.equal(selectEvents[0].pairId, 'p2');
  assert.equal(selectEvents[0].side, 'source');

  // Existing right-click (context menu) semantics.
  const contextEvents = [];
  sandbox.addEventListener('pt-reader-contextmenu', (event) => contextEvents.push(event.detail));
  const contextmenu = makeEvent('contextmenu', sourceP2, { clientX: 12, clientY: 34 });
  root.dispatchEvent(contextmenu);
  assert.equal(contextmenu.prevented, true, 'right click must still open the host context menu');
  assert.equal(contextEvents.length, 1);
  assert.equal(contextEvents[0].pairId, 'p2');
  assert.equal(contextEvents[0].x, 12);
  assert.equal(contextEvents[0].y, 34);

  // Unpaired sentences are a silent no-op (no throw, no scroll, no active pair).
  const unpaired = sourcePane.article.querySelectorAll('.dr-s.dr-unpaired')[0];
  assert.ok(unpaired, 'the fixture must keep an unpaired sentence');
  const scrollBeforeUnpaired = targetPane.scroll.scrollTop;
  const unpairedClick = makeEvent('dblclick', unpaired);
  root.dispatchEvent(unpairedClick);
  assert.equal(unpairedClick.prevented, true, 'double-click still suppresses selection on unpaired sentences');
  assert.equal(view.activePair, null, 'unpaired sentences clear the active pair');
  assert.equal(targetPane.scroll.scrollTop, scrollBeforeUnpaired, 'unpaired sentences must not scroll');
  assert.equal(view.alignPair(unpaired), false, 'alignPair reports a silent no-op');

  sandbox.window.PTDocReader.destroy();
}

/* ------------------------------------------- behaviour: lazy opposite pane */

{
  // 73 blocks => 4 lazy segments per side; only the first 3 render eagerly.
  const blocks = [];
  blocks.push(paragraphBlock('lazy-0', {
    source: [{ id: 'ls0', text: 'Lazy source.' }, { id: 'ls1', text: 'Local source.' }],
    target: [{ id: 'lt0', text: '惰性译文。' }, { id: 'lt0b', text: '本地译文。' }],
    pairs: [makePair('p99', 'ls0', 'lt72')],
  }));
  for (let index = 1; index < 72; index += 1) {
    blocks.push(paragraphBlock('lazy-' + index, {
      source: [{ id: 's' + index, text: 'Body line ' + index + '.' }],
      target: [{ id: 't' + index, text: '正文第 ' + index + ' 行。' }],
      pairs: [makePair('p' + index, 's' + index, 't' + index)],
    }));
  }
  blocks.push(paragraphBlock('lazy-72', {
    source: [{ id: 'ls72', text: 'Tail source.' }],
    target: [{ id: 'lt72', text: '尾部译文。' }],
    pairs: [makePair('p99', 'ls0', 'lt72')],
  }));

  layoutTop = (element) => {
    if (element.nodeType !== 1 || !element.classList.contains('dr-s')) return 0;
    const pane = element.closest('.dr-pane');
    const side = pane ? pane.getAttribute('data-side') : '';
    const pairId = element.getAttribute('data-pair');
    if (pairId === 'p99') return side === 'source' ? 80 : 500;
    return 1000;
  };

  const { sandbox, root, view } = mountView(makeModel(blocks));
  assert.equal(view.panes.source.segments.length, 4, 'the fixture must create four lazy segments per side');
  assert.equal(view.renderSegmentCount(), 6, 'only the eager segments must be rendered after mount');
  const sourceSpan = view.panes.source.article.querySelectorAll('.dr-s[data-pair="p99"]')[0];
  assert.ok(sourceSpan, 'the source sentence must be in an eager segment');
  assert.equal(view.panes.target.article.querySelectorAll('.dr-s[data-pair="p99"]').length, 0, 'the opposite segment is still lazy');
  const sourceSegments = view.panes.source.segments.filter((segment) => segment.rendered).length;
  const targetSegments = view.panes.target.segments.filter((segment) => segment.rendered).length;
  assert.equal(sourceSegments, 3);
  assert.equal(targetSegments, 3);

  root.dispatchEvent(makeEvent('dblclick', sourceSpan));
  assert.equal(targetSegments, 3, 'the source pane must not be re-rendered');
  assert.equal(
    view.panes.target.segments.filter((segment) => segment.rendered).length,
    4,
    'only the lazy segment owning the opposite pair may be rendered',
  );
  assert.equal(view.renderSegmentCount(), 7, 'alignment must render exactly one extra segment');
  assert.equal(
    view.panes.target.article.querySelectorAll('.dr-s[data-pair="p99"]').length,
    1,
    'the lazy opposite span must now exist',
  );
  assert.equal(view.panes.target.scroll.scrollTop, 500 - 80, 'the lazy opposite pane must still align by the first-line delta');

  sandbox.window.PTDocReader.destroy();
}

/* ------------------------- behaviour: PTCompare adapter forwards the switch */

{
  const model = makeModel([
    paragraphBlock('b-compare', {
      source: [{ id: 's1', text: 'Alpha one.' }],
      target: [{ id: 't1', text: '甲一。' }],
      pairs: [makePair('p1', 's1', 't1')],
    }),
  ]);
  const sandbox = makeSandbox();
  vm.runInContext(compareJs, sandbox, { filename: 'assets/compare.js' });
  const compare = sandbox.window.PTCompare;
  assert.ok(compare && compare.__pt06Adapter, 'compare.js must register the PTCompare adapter');

  // Mount without an explicit option: the adapter restores localStorage.
  sandbox.localStorage.setItem('pt.readerAutoAlign', '1');
  compare.mount(new FakeElement('div'), model, { lang: 'en' });
  assert.equal(sandbox.window.PTDocReader.getAutoAlign(), true, 'PTCompare.mount must pass the persisted autoAlign preference');
  assert.equal(compare.getAutoAlign(), true, 'PTCompare.getAutoAlign must forward to the renderer');

  // setAutoAlign forwards and mirrors the shared key.
  assert.equal(compare.setAutoAlign(false), false);
  assert.equal(sandbox.window.PTDocReader.getAutoAlign(), false, 'PTCompare.setAutoAlign must reach the renderer');
  assert.equal(sandbox.localStorage.getItem('pt.readerAutoAlign'), '0', 'PTCompare.setAutoAlign must persist the shared key');

  // The historical pt-compare-* bridge keeps working (workbench.js consumes it).
  const bridgeEvents = [];
  sandbox.addEventListener('pt-compare-select', (event) => bridgeEvents.push(event.detail));
  const view = sandbox.window.PTDocReader.get();
  const span = view.panes.source.article.querySelectorAll('.dr-s[data-pair="p1"]')[0];
  view.root.dispatchEvent(makeEvent('click', span));
  assert.equal(bridgeEvents.length, 1, 'compare.js must still re-dispatch pt-reader-select as pt-compare-select');
  assert.equal(bridgeEvents[0].pairId, 'p1');
  compare.destroy();

  // An explicit mount option wins over the persisted value.
  sandbox.localStorage.setItem('pt.readerAutoAlign', '0');
  compare.mount(new FakeElement('div'), model, { lang: 'en', autoAlign: true });
  assert.equal(sandbox.window.PTDocReader.getAutoAlign(), true, 'PTCompare.mount options.autoAlign must win over storage');
  compare.destroy();
}

console.log('test_reader_align: PASS (autoAlign API, dblclick/hover alignment, lazy opposite segment, highlight band, UI wiring, compare adapter)');
