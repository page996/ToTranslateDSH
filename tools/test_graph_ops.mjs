/**
 * PT-15 §4.4 tests for assets/graph-console.js (toolbar, dialogs, host writes,
 * events, BroadcastChannel sync, auto-label degradation) and the standalone
 * graph-window wiring. The browser module is executed in a `vm` context with a
 * minimal DOM shim, so the real file is exercised (no reimplementation).
 *
 *   node tools/test_graph_ops.mjs
 */
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');
const consoleSource = await fsp.readFile(path.join(repoRoot, 'assets', 'graph-console.js'), 'utf8');
const windowSource = await fsp.readFile(path.join(repoRoot, 'assets', 'graph-window.js'), 'utf8');
const windowHtml = await fsp.readFile(path.join(repoRoot, 'assets', 'graph-window.html'), 'utf8');
const graphCss = await fsp.readFile(path.join(repoRoot, 'assets', 'graph-view.css'), 'utf8');

const DOC_ID = 'doc-pt15console01';
const API_BASE = `/paper-translator/api/library/documents/${DOC_ID}/graph`;
const NOTES_BASE = `/paper-translator/api/library/documents/${DOC_ID}/notes`;

/* --------------------------------------------------------------- DOM shim */

class FakeClassList {
  constructor() {
    this.values = new Set();
  }
  add(...names) {
    names.forEach((name) => this.values.add(String(name)));
  }
  remove(...names) {
    names.forEach((name) => this.values.delete(String(name)));
  }
  contains(name) {
    return this.values.has(String(name));
  }
  toggle(name, force) {
    const key = String(name);
    const desired = force === undefined ? !this.values.has(key) : Boolean(force);
    if (desired) this.values.add(key);
    else this.values.delete(key);
    return desired;
  }
  toClassName() {
    return [...this.values].join(' ');
  }
}

class FakeNode {
  constructor(tagName, ownerDocument) {
    this.ownerDocument = ownerDocument;
    this.nodeType = 1;
    this.tagName = String(tagName).toUpperCase();
    this.childNodes = [];
    this.parentNode = null;
    this.attributes = {};
    this.style = {};
    this.dataset = {};
    this.classList = new FakeClassList();
    this.listeners = Object.create(null);
    this.ownText = '';
    this.valueValue = '';
    this.selected = false;
    this.hidden = false;
    this.disabled = false;
    this.type = '';
    this.rows = 0;
    this.placeholder = '';
    this.title = '';
  }
  get firstChild() {
    return this.childNodes.length ? this.childNodes[0] : null;
  }
  get children() {
    return this.childNodes.filter((node) => node.nodeType === 1);
  }
  get className() {
    return this.classList.toClassName();
  }
  set className(value) {
    this.classList.values = new Set(String(value || '').split(/\s+/).filter(Boolean));
  }
  get id() {
    return this.attributes.id || '';
  }
  set id(value) {
    this.attributes.id = String(value);
  }
  get options() {
    return this.childNodes.filter((node) => node.nodeType === 1 && node.tagName === 'OPTION');
  }
  get value() {
    if (this.tagName === 'SELECT') {
      const selected = this.options.find((option) => option.selected);
      return selected ? String(selected.value) : '';
    }
    return this.valueValue;
  }
  set value(next) {
    this.valueValue = String(next == null ? '' : next);
    if (this.tagName === 'SELECT') {
      this.options.forEach((option) => {
        option.selected = String(option.value) === this.valueValue;
      });
    }
  }
  get textContent() {
    if (this.childNodes.length) return this.childNodes.map((child) => child.textContent).join('');
    return this.ownText;
  }
  set textContent(next) {
    this.childNodes.forEach((child) => {
      child.parentNode = null;
    });
    this.childNodes = [];
    this.ownText = String(next == null ? '' : next);
  }
  appendChild(child) {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    if (this.tagName === 'SELECT' && child.tagName === 'OPTION') {
      if (!this.options.some((option) => option.selected)) child.selected = true;
    }
    return child;
  }
  removeChild(child) {
    const index = this.childNodes.indexOf(child);
    if (index >= 0) this.childNodes.splice(index, 1);
    child.parentNode = null;
    return child;
  }
  remove() {
    if (this.parentNode) this.parentNode.removeChild(this);
  }
  setAttribute(name, value) {
    this.attributes[String(name)] = String(value);
  }
  getAttribute(name) {
    return Object.prototype.hasOwnProperty.call(this.attributes, String(name)) ? this.attributes[String(name)] : null;
  }
  removeAttribute(name) {
    delete this.attributes[String(name)];
  }
  hasAttribute(name) {
    return Object.prototype.hasOwnProperty.call(this.attributes, String(name));
  }
  addEventListener(type, handler) {
    const key = String(type);
    if (!this.listeners[key]) this.listeners[key] = [];
    this.listeners[key].push(handler);
  }
  removeEventListener(type, handler) {
    const key = String(type);
    const list = this.listeners[key];
    if (!list) return;
    this.listeners[key] = list.filter((entry) => entry !== handler);
  }
  dispatchEvent(event) {
    const key = String(event && event.type);
    if (!event.target) event.target = this;
    if (!Object.prototype.hasOwnProperty.call(event, 'preventDefault')) {
      event.preventDefault = function () {};
    }
    (this.listeners[key] || []).slice().forEach((handler) => handler(event));
    return true;
  }
  focus() {
    if (this.ownerDocument) this.ownerDocument.activeElement = this;
  }
  blur() {}
  click() {
    this.dispatchEvent({ type: 'click', target: this });
  }
}

function createDocument() {
  const document = {
    nodeType: 9,
    body: null,
    documentElement: null,
    activeElement: null,
    listeners: Object.create(null),
    createdCount: 0,
    createElement(tag) {
      document.createdCount += 1;
      return new FakeNode(tag, document);
    },
    createElementNS(_namespace, tag) {
      document.createdCount += 1;
      return new FakeNode(tag, document);
    },
    createTextNode(text) {
      const node = new FakeNode('#text', document);
      node.nodeType = 3;
      node.ownText = String(text);
      return node;
    },
    addEventListener(type, handler) {
      const key = String(type);
      if (!document.listeners[key]) document.listeners[key] = [];
      document.listeners[key].push(handler);
    },
    removeEventListener(type, handler) {
      const key = String(type);
      const list = document.listeners[key];
      if (!list) return;
      document.listeners[key] = list.filter((entry) => entry !== handler);
    },
    dispatchEvent(event) {
      const key = String(event && event.type);
      if (!event.target) event.target = document;
      if (!Object.prototype.hasOwnProperty.call(event, 'preventDefault')) {
        event.preventDefault = function () {};
      }
      (document.listeners[key] || []).slice().forEach((handler) => handler(event));
      return true;
    },
    getElementById(id) {
      const wanted = String(id);
      let found = null;
      const walk = (node) => {
        if (found || !node) return;
        if (node.nodeType === 1 && node.id === wanted) {
          found = node;
          return;
        }
        node.childNodes.forEach(walk);
      };
      walk(document.body);
      return found;
    },
  };
  document.body = new FakeNode('body', document);
  document.documentElement = new FakeNode('html', document);
  return document;
}

class FakeBroadcastChannel {
  static registry = [];
  constructor(name) {
    this.name = String(name);
    this.onmessage = null;
    this.closed = false;
    FakeBroadcastChannel.registry.push(this);
  }
  postMessage(data) {
    const payload = JSON.parse(JSON.stringify(data));
    FakeBroadcastChannel.registry.forEach((other) => {
      if (other === this || other.closed || other.name !== this.name) return;
      setTimeout(() => {
        if (other.closed || typeof other.onmessage !== 'function') return;
        other.onmessage({ data: payload });
      }, 0);
    });
  }
  addEventListener(type, handler) {
    if (String(type) === 'message') this.onmessage = handler;
  }
  close() {
    this.closed = true;
    FakeBroadcastChannel.registry = FakeBroadcastChannel.registry.filter((entry) => entry !== this);
  }
}

/* ------------------------------------------------------------ fetch shim */

function createFetch(handlers) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const request = init || {};
    const method = String(request.method || 'GET').toUpperCase();
    const body = request.body === undefined || request.body === null ? null : JSON.parse(String(request.body));
    calls.push({ url: String(url), method, body });
    for (const handler of handlers) {
      const result = await handler({ url: String(url), method, body, calls });
      if (result !== undefined) {
        const status = result.status || 200;
        return {
          ok: status >= 200 && status < 300,
          status,
          json: async () => result.body,
          text: async () => JSON.stringify(result.body),
        };
      }
    }
    return {
      ok: false,
      status: 404,
      json: async () => ({ ok: false, error: 'not found' }),
      text: async () => 'not found',
    };
  };
  fetchImpl.calls = calls;
  return fetchImpl;
}

const GRAPH_PAYLOAD = {
  ok: true,
  graph: {
    nodes: [
      { id: 'root-aaaaaaaaaaaa', kind: 'root', rootId: 'root-aaaaaaaaaaaa', title: '根随笔' },
      { id: 'note-bbbbbbbbbbbb', kind: 'note', rootId: 'root-aaaaaaaaaaaa', title: '子节点' },
    ],
    edges: [
      { id: 'edge-note-bbbbbbbbbbbb', from: 'root-aaaaaaaaaaaa', to: 'note-bbbbbbbbbbbb', type: 'selection', label: '已有关系' },
    ],
    counts: { nodes: 2, edges: 1 },
  },
};

/* --------------------------------------------------------------- helpers */

const tick = (milliseconds = 5) => new Promise((resolve) => setTimeout(resolve, milliseconds));
const flush = async () => {
  for (let index = 0; index < 8; index += 1) await tick(1);
};

function findAll(root, predicate, out = []) {
  if (!root) return out;
  if (root.nodeType === 1 && predicate(root)) out.push(root);
  (root.childNodes || []).forEach((child) => findAll(child, predicate, out));
  return out;
}

function findOne(root, predicate) {
  return findAll(root, predicate)[0] || null;
}

function byAttr(name, value) {
  return (node) => node.getAttribute(name) === value;
}

function field(scope, name) {
  return findOne(scope, byAttr('data-pt-field', name));
}

function action(scope, name) {
  return findOne(scope, byAttr('data-pt-action', name));
}

function hasClass(node, name) {
  return Boolean(node && node.classList.contains(name));
}

function createSandbox({ handlers = [], withGraphView = true } = {}) {
  const document = createDocument();
  const fetchImpl = createFetch(handlers);
  const windowListeners = Object.create(null);
  const viewCalls = {
    mount: 0,
    refresh: 0,
    destroy: 0,
    setCurrent: [],
    focusNode: [],
    live: [],
    expand: 0,
    lastOptions: null,
  };
  const fakeView = {
    refresh() {
      viewCalls.refresh += 1;
      return Promise.resolve(true);
    },
    destroy() {
      viewCalls.destroy += 1;
    },
    setCurrent(nodeId) {
      viewCalls.setCurrent.push(nodeId);
    },
    focusNode(nodeId) {
      viewCalls.focusNode.push(nodeId);
    },
    setLiveStatus(status) {
      viewCalls.live.push(status);
    },
    expand() {
      viewCalls.expand += 1;
    },
  };
  const sandbox = {
    console,
    document,
    window: null,
    globalThis: null,
    fetch: fetchImpl,
    location: { search: '', origin: 'http://127.0.0.1:64719' },
    open: (url) => ({ closed: false, url }),
    openedUrls: [],
    localStorage: {
      getItem() { return null; },
      setItem() {},
      removeItem() {},
    },
    setTimeout,
    clearTimeout,
    CustomEvent: class CustomEvent {
      constructor(type, init) {
        this.type = String(type);
        this.detail = init && init.detail !== undefined ? init.detail : null;
      }
    },
    BroadcastChannel: FakeBroadcastChannel,
    addEventListener(type, handler) {
      const key = String(type);
      if (!windowListeners[key]) windowListeners[key] = [];
      windowListeners[key].push(handler);
    },
    removeEventListener(type, handler) {
      const key = String(type);
      const list = windowListeners[key];
      if (!list) return;
      windowListeners[key] = list.filter((entry) => entry !== handler);
    },
    dispatchEvent(event) {
      const key = String(event && event.type);
      (windowListeners[key] || []).slice().forEach((handler) => handler(event));
      return true;
    },
  };
  sandbox.open = (url) => {
    sandbox.openedUrls.push(String(url));
    return { closed: false };
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  if (withGraphView) {
    sandbox.PTGraphView = {
      mount(container, options) {
        viewCalls.mount += 1;
        viewCalls.lastOptions = options;
        container.appendChild(document.createElement('div'));
        return fakeView;
      },
    };
  }
  vm.createContext(sandbox);
  new vm.Script(consoleSource, { filename: 'graph-console.js' }).runInContext(sandbox, { timeout: 5000 });
  return { sandbox, document, fetchImpl, viewCalls, windowListeners };
}

function mountConsole(env, options = {}) {
  const container = env.document.createElement('div');
  env.document.body.appendChild(container);
  const events = [];
  env.sandbox.addEventListener('pt-graph-changed', (event) => events.push(event.detail));
  const instance = env.sandbox.PTGraphConsole.mount(container, Object.assign({
    docId: DOC_ID,
    lang: 'zh-CN',
    mode: 'compact',
    apiBase: API_BASE,
  }, options));
  return { container, instance, events };
}

/* ------------------------------------------------------- module presence */

assert.equal(typeof vm, 'object');
assert.ok(consoleSource.includes('global.PTGraphConsole = { mount: mount }'), 'graph-console.js exposes PTGraphConsole.mount');
assert.ok(consoleSource.includes('pt-graph-changed'), 'graph-console.js dispatches pt-graph-changed');
assert.ok(!/\.innerHTML\s*=/.test(consoleSource), 'graph-console.js never writes innerHTML');
assert.ok(graphCss.includes('.pt-gc__'), 'console styles live in graph-view.css');
assert.ok(graphCss.includes('.pt-gv__edge-label'), 'edge-label styles live in graph-view.css');
const graphViewSource = await fsp.readFile(path.join(repoRoot, 'assets', 'graph-view.js'), 'utf8');
assert.ok(graphViewSource.includes('label: str(merged.label)'), 'graph-view.js normalizes the additive edge label');
assert.ok(graphViewSource.includes('renderEdgeLabels'), 'graph-view.js renders SVG edge labels');
assert.ok(graphViewSource.includes('pt-gv__edge-label'), 'graph-view.js emits the edge-label class');
assert.ok(windowHtml.includes('./graph-console.js?v=20261201-pt21'), 'graph-window.html loads the console with the PT-15 asset version');
assert.ok(windowHtml.includes('./graph-window.js?v=20261201-pt21'), 'graph-window.html loads its own script with the PT-15 asset version');
assert.ok(windowSource.includes('/messages'), 'graph-window.js posts the prompt to the note messages endpoint');
assert.ok(windowSource.includes('pt-paper-graph'), 'graph-window.js joins the shared graph BroadcastChannel');

// PT-20: permanent tombstone removal + the process-local "don't ask again"
// delete preference. The graph UI is asserted statically here (the DOM-level
// graph-view renderer is not vm-mounted in this suite); the graph-window
// broadcast fallback is exercised at runtime in section (8) below.
assert.ok(graphViewSource.includes("op: 'purgeNode'"), 'graph-view.js submits the purgeNode GraphPatch');
assert.ok(graphViewSource.includes('purgeNode: purgeNode'), 'graph-view.js exports purgeNode to the host');
assert.ok(graphViewSource.includes('menuPurge'), 'the tombstone context menu offers the purge action');
assert.ok(graphViewSource.includes('purgeTitle') && graphViewSource.includes('purgeConfirm'), 'the purge confirmation dialog is wired');
assert.equal((graphViewSource.match(/purgeTitle:/g) || []).length, 2, 'the purge dialog title is localized (zh + en)');
assert.equal((graphViewSource.match(/deleteSkipConfirm:/g) || []).length, 2, 'the "don\'t ask again" label is localized (zh + en)');
assert.ok(graphViewSource.includes("API_PREFIX + '/graph-ui-prefs'"), 'graph-view.js reads/writes the host graph-ui-prefs route');
assert.ok(graphViewSource.includes('loadDeletePrefs') && graphViewSource.includes('saveDeletePrefs'), 'graph-view.js loads and stores the delete preference');
assert.ok(graphViewSource.includes("state.deletePrefs.skipConfirm === true"), 'a leaf delete skips the dialog only when the host preference is on');
assert.ok(!/\.innerHTML\s*=/.test(graphViewSource), 'graph-view.js never writes innerHTML');
// index.js composes the route + hook. This suite does not boot the plugin host
// (index.js needs the full DSH ctx), so the route contract is asserted as source
// wiring only: the GET/PUT behavior itself is an uncovered boundary, while the
// preference semantics are covered through lib/notes-store + graph-view wiring.
const indexSource = await fsp.readFile(path.join(repoRoot, 'index.js'), 'utf8');
assert.ok(indexSource.includes("'/paper-translator/api/graph-ui-prefs'"), 'index.js exposes the graph-ui-prefs route');
assert.ok(indexSource.includes('skipDeleteConfirm must be a boolean'), 'the graph-ui-prefs PUT rejects non-boolean values');
assert.ok(indexSource.includes('const graphUiPrefs = { skipDeleteConfirm: false }'), 'the delete preference lives in host process memory');
assert.ok(indexSource.includes('notePurge: async'), 'index.js injects the notePurge hook');
assert.ok(indexSource.includes('markPurged'), 'the notePurge hook calls noteStore.markPurged');

// PT-20.1: deleting the selected node must not crash the refresh. The refresh
// (applyModel) has to close a stale selection BEFORE renderInspector(), and
// renderInspector() must re-check the selection after renderNodeInspector()
// (which closes it for a node that left the visible set) before reading .id.
function functionBody(source, name) {
  const start = source.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `${name} exists in graph-view.js`);
  const end = source.indexOf('\n      function ', start + 1);
  return end > start ? source.slice(start, end) : source.slice(start);
}
const applyModelBody = functionBody(graphViewSource, 'applyModel');
const staleNodeGuardAt = applyModelBody.indexOf('!state.byId[state.selection.id]');
const renderInspectorAt = applyModelBody.indexOf('renderInspector();');
assert.ok(staleNodeGuardAt >= 0, 'applyModel validates the selected node against the visible set');
assert.ok(renderInspectorAt >= 0, 'applyModel renders the inspector');
assert.ok(
  staleNodeGuardAt < renderInspectorAt,
  'the stale-selection guard runs BEFORE renderInspector() (PT-20.1: deleting the selected node threw "Cannot read properties of null (reading \'id\')")',
);
const renderInspectorBody = functionBody(graphViewSource, 'renderInspector');
assert.ok(
  !renderInspectorBody.includes('ensureNodeDetail(state.selection.id)'),
  'renderInspector never dereferences state.selection after renderNodeInspector()',
);
assert.ok(
  renderInspectorBody.indexOf('renderNodeInspector(selectedNodeId)') >= 0
    && renderInspectorBody.indexOf('state.selection.id === selectedNodeId') >
      renderInspectorBody.indexOf('renderNodeInspector(selectedNodeId)')
    && renderInspectorBody.indexOf('ensureNodeDetail(selectedNodeId)') >
      renderInspectorBody.indexOf('state.selection.id === selectedNodeId'),
  'renderInspector re-checks the still-active selection before ensureNodeDetail()',
);

/* ===================================================================== */
/* (1) mount: toolbar, initial load, graph view mount                     */
/* ===================================================================== */
const env1 = createSandbox({
  handlers: [
    ({ url, method }) => (url === API_BASE && method === 'GET' ? { body: GRAPH_PAYLOAD } : undefined),
  ],
});
const { container, instance, events } = mountConsole(env1);
await flush();

assert.equal(env1.viewCalls.mount, 1, 'the graph view is mounted once');
assert.equal(env1.viewCalls.lastOptions.docId, DOC_ID);
assert.equal(env1.viewCalls.lastOptions.mode, 'compact');
assert.equal(typeof env1.viewCalls.lastOptions.fetchJson, 'function');
assert.ok(env1.viewCalls.refresh >= 1, 'the embedded graph view refreshes');
assert.ok(instance.getGraph() && instance.getGraph().nodes.length === 2, 'getGraph() returns the last export');
assert.equal(instance.getGraph().edges[0].label, '已有关系');

for (const actionName of ['create-node', 'create-edge', 'refresh', 'expand', 'pop-out']) {
  assert.equal(findAll(container, byAttr('data-pt-action', actionName)).length, 1, `toolbar has the ${actionName} button`);
}
assert.ok(findOne(container, (node) => hasClass(node, 'pt-gc__status')).textContent.includes('2 节点'), 'status shows the node/edge counts');

// zh i18n labels are rendered as text.
assert.equal(action(container, 'create-node').textContent, '＋新建节点');

/* ===================================================================== */
/* (2) create-node dialog: prompt required, capture, parent, run prompt   */
/* ===================================================================== */
{
  instance.openCreateNode();
  await flush();
  const body = env1.document.body;
  const dialog = findOne(body, (node) => hasClass(node, 'pt-gc__dialog'));
  assert.ok(dialog, 'openCreateNode mounts a dialog');
  const promptInput = field(dialog, 'prompt');
  assert.ok(promptInput, 'the dialog has a prompt textarea');
  assert.equal(promptInput.tagName, 'TEXTAREA');
  assert.equal(action(dialog, 'capture-selection'), null, 'no capture button is rendered when the host provides no captureSelection');

  // Empty prompt must not create anything.
  const notesCallsBefore = env1.fetchImpl.calls.filter((call) => call.url === NOTES_BASE).length;
  action(dialog, 'submit').click();
  await flush();
  assert.equal(env1.fetchImpl.calls.filter((call) => call.url === NOTES_BASE).length, notesCallsBefore, 'an empty prompt does not POST a note');
  assert.ok(findOne(dialog, (node) => hasClass(node, 'pt-gc__error')).textContent.includes('提示词'), 'the prompt error is shown');

  // Escape closes the dialog.
  env1.document.dispatchEvent({ type: 'keydown', key: 'Escape' });
  await flush();
  assert.equal(instance.getDialog(), null, 'Escape closes the dialog');
}

// A second mount provides captureSelection + parent wiring.
const notesPosts = [];
const edgePatches = [];
const autoLabelCalls = [];
const env2 = createSandbox({
  handlers: [
    ({ url, method }) => {
      if (url !== API_BASE || method !== 'GET') return undefined;
      // Simulate the Host: a created note gets a graph node + parent edge, so the
      // console's post-create relation patch can find the edge.
      const payload = JSON.parse(JSON.stringify(GRAPH_PAYLOAD));
      if (notesPosts.length) {
        payload.graph.nodes.push({ id: 'note-created00001', kind: 'note', rootId: 'root-aaaaaaaaaaaa', title: '新节点' });
        payload.graph.edges.push({ id: 'edge-note-created00001', from: 'note-bbbbbbbbbbbb', to: 'note-created00001', type: 'selection', label: '' });
      }
      return { body: payload };
    },
    ({ url, method, body }) => {
      if (url === NOTES_BASE && method === 'POST') {
        notesPosts.push(body);
        return { body: { ok: true, note: { id: 'note-created00001' }, session: {} } };
      }
      return undefined;
    },
    ({ url, method, body }) => {
      if (url === API_BASE + '/patches' && method === 'POST') {
        edgePatches.push(body);
        return { body: { ok: true, results: [{ op: body.ops[0].op, edgeId: 'edge-note-bbbbbbbbbbbb' }], affected: { edges: ['edge-note-bbbbbbbbbbbb'] } } };
      }
      return undefined;
    },
    ({ url, method }) => {
      if (url === API_BASE + '/auto-label' && method === 'POST') {
        autoLabelCalls.push(url);
        return { status: 404, body: { ok: false, error: 'not implemented' } };
      }
      return undefined;
    },
  ],
});
const prompts = [];
const selectedNotes = [];
const changes = [];
const mount2 = mountConsole(env2, {
  captureSelection: async () => ({ text: '被选中的原文句子', page: 3, pairId: 'p0001', sentenceIds: ['s1'], side: 'source' }),
  onRunPrompt: (payload) => { prompts.push(payload); },
  onSelectNote: (nodeId) => { selectedNotes.push(nodeId); },
  onChanged: (detail) => { changes.push(detail); },
});
await flush();
const instance2 = mount2.instance;

// BroadcastChannel peer to observe the change broadcasts.
const peer = new env2.sandbox.BroadcastChannel('pt-paper-graph');
const peerMessages = [];
peer.onmessage = (event) => peerMessages.push(event.data);

instance2.openCreateNode();
await flush();
let body2 = env2.document.body;
let dialog2 = findOne(body2, (node) => hasClass(node, 'pt-gc__dialog'));
assert.ok(action(dialog2, 'capture-selection'), 'the dialog has a 从原文框选 button when captureSelection is provided');

// Capture the paper selection into the node seed.
action(dialog2, 'capture-selection').click();
await flush();
const captureBox = findOne(dialog2, (node) => hasClass(node, 'pt-gc__capture'));
assert.ok(captureBox && captureBox.hidden === false, 'the captured selection is shown in the dialog');
assert.ok(findOne(dialog2, (node) => hasClass(node, 'pt-gc__capture-text')).textContent.includes('被选中的原文句子'));

// Fill prompt + pick the existing child as parent.
field(dialog2, 'prompt').value = '分析这段方法的局限';
field(dialog2, 'relation').value = '讨论方法的局限';
const parentSelect = field(dialog2, 'parent');
parentSelect.value = 'note-bbbbbbbbbbbb';
assert.equal(parentSelect.value, 'note-bbbbbbbbbbbb', 'the parent select accepts an existing node');
action(dialog2, 'submit').click();
await flush();

assert.equal(notesPosts.length, 1, 'the node creation POSTed exactly once');
const created = notesPosts[0];
assert.equal(created.parentId, 'note-bbbbbbbbbbbb');
assert.equal(created.rootId, 'root-aaaaaaaaaaaa', 'the rootId is resolved from the selected child');
assert.equal(created.seed.quote, '被选中的原文句子');
assert.equal(created.seed.text, '被选中的原文句子');
assert.equal(created.seed.pairId, 'p0001');
assert.equal(created.seed.page, 3);
assert.deepEqual(Array.from(created.seed.sentenceIds), ['s1']);
assert.equal(created.edge.type, 'selection');
assert.equal(created.edge.payload.relation, '讨论方法的局限');
assert.equal(created.edge.label, '讨论方法的局限');
assert.equal(created.title, undefined, 'no title is sent when the field is empty');

assert.equal(prompts.length, 1, 'onRunPrompt is called after creation');
assert.deepEqual(prompts[0].noteId, 'note-created00001');
assert.deepEqual(prompts[0].prompt, '分析这段方法的局限');
assert.equal(prompts[0].parentId, 'note-bbbbbbbbbbbb');
assert.equal(prompts[0].seed.quote, '被选中的原文句子');
assert.equal(instance2.getDialog(), null, 'the dialog closes after a successful create');
assert.ok(changes.some((detail) => detail.reason === 'create-node'), 'onChanged fires for the node creation');
assert.ok(mount2.events.some((detail) => detail.docId === DOC_ID), 'the pt-graph-changed window event fires');
await flush();
assert.ok(peerMessages.some((message) => message && message.type === 'changed' && message.docId === DOC_ID), 'the change is broadcast to other windows');
assert.ok(edgePatches.some((patch) => patch.ops[0].op === 'updateEdge' && patch.ops[0].label === '讨论方法的局限'), 'the typed relation is persisted with updateEdge');

/* ===================================================================== */
/* (3) create-edge dialog: addEdge + auto-label 404 degradation          */
/* ===================================================================== */
{
  instance2.openCreateEdge();
  await flush();
  const dialog = findOne(env2.document.body, (node) => hasClass(node, 'pt-gc__dialog'));
  assert.ok(dialog, 'openCreateEdge mounts a dialog');
  assert.ok(field(dialog, 'from') && field(dialog, 'to') && field(dialog, 'type'), 'the edge dialog has from/to/type selects');
  assert.equal(field(dialog, 'type').options.length, 7, 'all seven edge types are offered');
  // Same node on both sides is rejected locally.
  field(dialog, 'from').value = 'root-aaaaaaaaaaaa';
  field(dialog, 'to').value = 'root-aaaaaaaaaaaa';
  action(dialog, 'submit').click();
  await flush();
  assert.ok(edgePatches.length === 1, 'an invalid self edge does not POST a patch');
  assert.ok(findOne(dialog, (node) => hasClass(node, 'pt-gc__error')).textContent.includes('相同'), 'the self-edge error is shown');

  // Valid edge with an empty relation: addEdge then auto-label (404 tolerated).
  field(dialog, 'to').value = 'note-bbbbbbbbbbbb';
  field(dialog, 'type').value = 'branch';
  action(dialog, 'submit').click();
  await flush();
  assert.equal(edgePatches.length, 2, 'the valid edge is POSTed');
  const edgeOp = edgePatches[1].ops[0];
  assert.equal(edgeOp.op, 'addEdge');
  assert.equal(edgeOp.from, 'root-aaaaaaaaaaaa');
  assert.equal(edgeOp.to, 'note-bbbbbbbbbbbb');
  assert.equal(edgeOp.type, 'branch');
  assert.equal(edgeOp.label, undefined, 'an empty relation sends no label');
  assert.equal(autoLabelCalls.length, 1, 'an empty label triggers the auto-label call');
  assert.equal(instance2.getDialog(), null, 'the edge dialog closes after a successful connect');
  assert.ok(changes.some((detail) => detail.reason === 'create-edge'), 'onChanged fires for the new edge');
  // A 404 auto-label is non-blocking: the toast explains it and the dialog is gone.
  const toast = findOne(instance2.element, (node) => hasClass(node, 'pt-gc__toast'));
  assert.ok(toast && toast.hidden === false, 'the auto-label degradation is surfaced without blocking');
}

// A typed relation goes into the addEdge label and skips auto-label.
{
  instance2.openCreateEdge();
  await flush();
  const dialog = findOne(env2.document.body, (node) => hasClass(node, 'pt-gc__dialog'));
  field(dialog, 'from').value = 'root-aaaaaaaaaaaa';
  field(dialog, 'to').value = 'note-bbbbbbbbbbbb';
  field(dialog, 'relation').value = '引用其中一段证据';
  action(dialog, 'submit').click();
  await flush();
  const lastOp = edgePatches[edgePatches.length - 1].ops[0];
  assert.equal(lastOp.label, '引用其中一段证据');
  assert.equal(lastOp.transition.summary, '引用其中一段证据');
  assert.equal(autoLabelCalls.length, 1, 'a typed relation does not call auto-label');
}

/* ===================================================================== */
/* (4) selectNode / setLiveStatus / refresh / expand / popOut / sync     */
/* ===================================================================== */
{
  instance2.selectNode('note-bbbbbbbbbbbb');
  assert.deepEqual(env2.viewCalls.setCurrent, ['note-bbbbbbbbbbbb']);
  assert.deepEqual(selectedNotes, ['note-bbbbbbbbbbbb']);

  instance2.setLiveStatus({ nodeId: 'note-bbbbbbbbbbbb', label: '分析中' });
  assert.equal(env2.viewCalls.live.length, 1, 'setLiveStatus forwards to the graph view');
  const status = findOne(instance2.element, (node) => hasClass(node, 'pt-gc__status'));
  assert.ok(status.textContent.includes('分析中'), 'the status line shows the live label');
  instance2.setLiveStatus(null);
  assert.equal(env2.viewCalls.live.length, 2);

  const getsBefore = env2.fetchImpl.calls.filter((call) => call.url === API_BASE && call.method === 'GET').length;
  action(instance2.element, 'refresh').click();
  await flush();
  const getsAfter = env2.fetchImpl.calls.filter((call) => call.url === API_BASE && call.method === 'GET').length;
  assert.ok(getsAfter > getsBefore, 'the refresh button reloads the graph');

  action(instance2.element, 'expand').click();
  assert.equal(env2.viewCalls.expand, 1, 'expand falls back to PTGraphView.expand when no host callback exists');

  action(instance2.element, 'pop-out').click();
  assert.ok(env2.sandbox.openedUrls.length === 1, 'pop-out opens the standalone graph window');
  assert.ok(env2.sandbox.openedUrls[0].includes('/paper-translator/assets/graph-window.html?doc=' + DOC_ID), 'the pop-out URL carries the doc id');
  assert.ok(env2.sandbox.openedUrls[0].includes('lang=zh-CN'), 'the pop-out URL carries the language');

  // Incoming BroadcastChannel change from another window refreshes the console.
  const getsBeforeSync = env2.fetchImpl.calls.filter((call) => call.url === API_BASE && call.method === 'GET').length;
  const other = new env2.sandbox.BroadcastChannel('pt-paper-graph');
  other.postMessage({ type: 'changed', docId: DOC_ID, source: 'someone-else' });
  await flush();
  const getsAfterSync = env2.fetchImpl.calls.filter((call) => call.url === API_BASE && call.method === 'GET').length;
  assert.ok(getsAfterSync > getsBeforeSync, 'a broadcast from another window triggers a refresh');
  other.close();
}

/* ===================================================================== */
/* (5) host callbacks: onExpand/onPopOut returning false falls back      */
/* ===================================================================== */
const env3 = createSandbox({
  handlers: [({ url, method }) => (url === API_BASE && method === 'GET' ? { body: GRAPH_PAYLOAD } : undefined)],
});
const mount3 = mountConsole(env3, {
  onExpand: () => false,
  onPopOut: () => false,
  onError: () => {},
});
await flush();
action(mount3.instance.element, 'expand').click();
assert.equal(env3.viewCalls.expand, 1, 'onExpand returning false falls back to the view');
action(mount3.instance.element, 'pop-out').click();
assert.equal(env3.sandbox.openedUrls.length, 1, 'onPopOut returning false falls back to window.open');
mount3.instance.destroy();
assert.equal(env3.viewCalls.destroy, 1, 'destroy tears the graph view down');
assert.equal(mount3.container.childNodes.length, 0, 'destroy removes the console root');
assert.equal(mount3.container.__ptGraphConsole, null, 'destroy releases the container handle');

/* ===================================================================== */
/* (6) failure + missing-view degradation                                */
/* ===================================================================== */
const failingEnv = createSandbox({
  handlers: [({ url, method }) => (url === API_BASE && method === 'GET' ? { status: 500, body: { ok: false, error: 'boom' } } : undefined)],
});
const failingMount = mountConsole(failingEnv);
await flush();
const failStatus = findOne(failingMount.instance.element, (node) => hasClass(node, 'pt-gc__status'));
assert.ok(failStatus.textContent.includes('失败'), 'a failed graph load is reported in the status line');
// The embedded view is still usable for creation (the Host POST does not depend on GET).
assert.equal(findAll(failingMount.container, byAttr('data-pt-action', 'create-node')).length, 1);
failingMount.instance.destroy();

// Without PTGraphView the console still mounts a usable toolbar + state.
const noViewEnv = createSandbox({
  withGraphView: false,
  handlers: [({ url, method }) => (url === API_BASE && method === 'GET' ? { body: GRAPH_PAYLOAD } : undefined)],
});
const noViewMount = mountConsole(noViewEnv);
await flush();
const stateText = findOne(noViewMount.instance.element, (node) => hasClass(node, 'pt-gc__state-text'));
assert.ok(stateText && stateText.textContent.includes('graph-view.js'), 'a missing graph-view.js degrades to an explanatory state');
noViewMount.instance.openCreateNode();
await flush();
assert.ok(findOne(noViewEnv.document.body, (node) => hasClass(node, 'pt-gc__dialog')), 'node creation still works without the embedded view');
noViewMount.instance.destroy();

/* ===================================================================== */
/* (7) English i18n                                                      */
/* ===================================================================== */
{
  const enEnv = createSandbox({
    handlers: [({ url, method }) => (url === API_BASE && method === 'GET' ? { body: GRAPH_PAYLOAD } : undefined)],
  });
  const enMount = mountConsole(enEnv, { lang: 'en' });
  await flush();
  assert.equal(action(enMount.container, 'create-node').textContent, '＋New node');
  enMount.instance.openCreateNode();
  await flush();
  const dialog = findOne(enEnv.document.body, (node) => hasClass(node, 'pt-gc__dialog'));
  assert.ok(dialog.getAttribute('aria-label').includes('New node'), 'the dialog title is localized');
  enMount.instance.destroy();
}

/* ===================================================================== */
/* (8) PT-20: graph-window broadcast -> console refresh fallback          */
/* ===================================================================== */
// graph-window.js is really executed here (vm + DOM shim): a 'changed'
// BroadcastChannel message must update the status line AND call the mounted
// console's refresh() as a fallback. Own/foreign-document messages stay inert
// and the missing-console degradation still renders its explanatory box.
{
  const gwEnv = createSandbox({
    handlers: [
      ({ url }) => (url === `/paper-translator/api/library/documents/${DOC_ID}`
        ? { body: { document: { name: '测试文档' } } }
        : undefined),
    ],
  });
  gwEnv.sandbox.URLSearchParams = URLSearchParams;
  const gwCalls = [];
  gwEnv.sandbox.PTGraphConsole = {
    mount(container, options) {
      gwCalls.push({ mounted: true, options });
      container.appendChild(gwEnv.document.createElement('div'));
      return {
        refresh() {
          gwCalls.push({ refresh: true });
          return Promise.resolve(true);
        },
        destroy() {
          gwCalls.push({ destroy: true });
        },
      };
    },
  };
  for (const id of ['gw-root', 'gw-title', 'gw-doc', 'gw-hint', 'gw-status']) {
    const element = gwEnv.document.createElement('div');
    element.id = id;
    gwEnv.document.body.appendChild(element);
  }
  gwEnv.sandbox.location.search = `?doc=${DOC_ID}&lang=zh-CN`;
  new vm.Script(windowSource, { filename: 'graph-window.js' }).runInContext(gwEnv.sandbox, { timeout: 5000 });
  await flush();
  assert.equal(gwCalls.filter((call) => call.mounted).length, 1, 'graph-window mounts the console once');
  const gwMounted = gwCalls.find((call) => call.mounted);
  assert.equal(gwMounted.options.docId, DOC_ID, 'the console is mounted for the window document');
  assert.equal(gwMounted.options.onChanged !== undefined, true, 'graph-window keeps its onChanged wiring');
  const gwStatus = gwEnv.document.getElementById('gw-status');
  const gwRefreshes = () => gwCalls.filter((call) => call.refresh).length;
  assert.equal(gwRefreshes(), 0, 'mounting does not trigger a fallback refresh');

  const gwPeer = new FakeBroadcastChannel('pt-paper-graph');
  gwPeer.postMessage({ type: 'changed', docId: DOC_ID, source: 'other-window' });
  await flush();
  assert.equal(gwStatus.textContent, '已更新', 'a changed broadcast updates the status line');
  assert.equal(gwRefreshes(), 1, 'a changed broadcast also calls console.refresh() as a fallback');
  // Own broadcast (this window posted it) and other documents stay inert.
  gwPeer.postMessage({ type: 'changed', docId: DOC_ID, source: 'pt-graph-window' });
  await flush();
  assert.equal(gwRefreshes(), 1, 'the window ignores its own broadcasts');
  gwPeer.postMessage({ type: 'changed', docId: 'doc-other-window', source: 'other-window' });
  await flush();
  assert.equal(gwRefreshes(), 1, 'broadcasts for another document are ignored');
  gwPeer.close();

  // Degradation: without PTGraphConsole the window explains the missing module
  // instead of throwing, and no channel message can crash it.
  const gwNoConsoleEnv = createSandbox({ handlers: [] });
  gwNoConsoleEnv.sandbox.URLSearchParams = URLSearchParams;
  // The sandbox already loaded graph-console.js; hide it to exercise the
  // degradation branch (`!global.PTGraphConsole`).
  gwNoConsoleEnv.sandbox.PTGraphConsole = undefined;
  const gwNoConsoleRoot = gwNoConsoleEnv.document.createElement('div');
  gwNoConsoleRoot.id = 'gw-root';
  gwNoConsoleEnv.document.body.appendChild(gwNoConsoleRoot);
  gwNoConsoleEnv.sandbox.location.search = `?doc=${DOC_ID}`;
  new vm.Script(windowSource, { filename: 'graph-window.js' }).runInContext(gwNoConsoleEnv.sandbox, { timeout: 5000 });
  await flush();
  assert.ok(findOne(gwNoConsoleRoot, (node) => hasClass(node, 'gw-missing')), 'a missing console degrades to the explanatory box');
}

console.log('test_graph_ops: PASS (mount/toolbar, create-node prompt+capture+parent+onRunPrompt, create-edge addEdge+auto-label 404 degradation, events/BroadcastChannel sync, select/live/refresh/expand/pop-out, destroy, failure+missing-view degradation, en i18n, file wiring, PT-20 purge/prefs wiring + graph-window broadcast refresh fallback)');
