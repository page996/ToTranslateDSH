/**
 * PT-15 §4.4 — note-graph console (toolbar + create-node/create-edge dialogs).
 *
 * Shared by the workbench notes pane (compact side panel) and the standalone
 * graph window (full mode). It owns its data: it reads the document graph from
 * the Host and posts GraphPatches / note creations itself, so the host page only
 * has to mount it and react to callbacks. The graph canvas itself is the
 * existing PTGraphView (pt-gv__*); everything this file adds is prefixed pt-gc__
 * and styled in graph-view.css.
 *
 *   var console = window.PTGraphConsole.mount(containerEl, {
 *     docId: 'doc-...',
 *     lang: 'zh-CN' | 'en',
 *     mode: 'compact' | 'full',
 *     storageKey: 'pt.notesGraphView',     // PTGraphView fit/zoom preference
 *     onSelectNote: function (noteId) {},
 *     onRunPrompt: function ({noteId, prompt, seed, parentId}) {},
 *     onExpand: function () {},            // return false to fall back to expand()
 *     onPopOut: function () {},            // return false to fall back to window.open
 *     onChanged: function ({reason}) {},
 *     captureSelection: function () {},    // -> Promise<pt-compare-selection detail|null>
 *     apiBase: '/paper-translator/api/library/documents/<docId>/graph',
 *     notesBase: '.../notes',              // optional; derived from apiBase
 *     windowUrl: '/paper-translator/assets/graph-window.html',  // optional
 *     showPopOut: true                     // hide the 拉出 button (graph window)
 *   });
 *   console.refresh(); console.destroy(); console.selectNode(id);
 *   console.setLiveStatus(status|null); console.openCreateNode();
 *   console.openCreateEdge(); console.getGraph(); console.expand(); console.popOut();
 *
 * Data contract:
 *   GET  <apiBase>                    -> {ok, graph:{nodes,edges,counts,...}}
 *   POST <notesBase>                  -> {ok, note:{id,...}}  (Node creation)
 *        body {title?, seed, parentId?, rootId?, edge:{type,payload,label?}}
 *   POST <apiBase>/patches            -> {ok, results:[{op,edgeId}], affected}
 *        ops: addEdge {from,to,type,label?,transition?} / updateEdge {edgeId,label}
 *   POST <apiBase>/auto-label         -> {ok, label?} (Host fills an empty edge label)
 *
 * Change notification: onChanged({reason}) + window CustomEvent
 * 'pt-graph-changed' {docId, reason} + BroadcastChannel 'pt-paper-graph'
 * {type:'changed', docId, reason} so the popup and the main window stay in sync.
 *
 * Security: every dynamic string is written with textContent / setAttribute;
 * this file contains no innerHTML.
 */
(function (global) {
  'use strict';

  var doc = global && global.document;
  if (!doc) return;

  var API_PREFIX = '/paper-translator/api';
  var WINDOW_PATH = '/paper-translator/assets/graph-window.html';
  var CHANNEL_NAME = 'pt-paper-graph';
  var EDGE_TYPES = ['parent', 'branch', 'selection', 'quote', 'reply', 'reference', 'embed'];
  var MAX_SEED_TEXT = 12000;
  var TOAST_MS = 4200;

  var DICT = {
    'zh-CN': {
      createNode: '新建节点',
      createEdge: '连接节点',
      refresh: '刷新',
      expand: '展开',
      popOut: '拉出',
      loading: '正在加载图…',
      loadFailed: '图加载失败',
      loadFailedShort: '加载失败',
      retry: '重试',
      needDoc: '尚未选择文档',
      viewUnavailable: '图谱组件未加载（graph-view.js 缺失）。',
      counts: '{nodes} 节点 · {edges} 关系',
      liveStatus: '运行中 · {label}',
      nodeDialogTitle: '新建节点',
      edgeDialogTitle: '连接节点',
      fieldPrompt: '原提示词',
      promptPlaceholder: '描述要在这个节点里做什么（创建后自动发送）',
      fieldPromptHint: '必填。创建后立即把这句提示词发给新节点。',
      fieldCapture: '从原文框选',
      fieldCaptureHint: '可选：从论文原文选择一段作为本节点的来源片段。',
      captureEmpty: '尚未框选原文片段。',
      captureClear: '清除',
      captureMeta: '第 {page} 页 · {side}',
      fieldParent: '连接到已有节点',
      parentNone: '— 独立根节点（不连接）—',
      fieldRelation: '关系（自然语言，可空）',
      relationPlaceholder: '例如：讨论方法的局限',
      relationHint: '留空时会在任务完成后由助手自动补全关系标签。',
      fieldTitle: '节点标题（可选）',
      titlePlaceholder: '留空自动生成',
      fieldFrom: '起点（父节点）',
      fieldTo: '终点（子节点）',
      fieldType: '边的类型',
      fieldEdgeRelation: '关系标签（可空）',
      edgeRelationPlaceholder: '例如：引用其中一段证据',
      edgeRelationHint: '留空会尝试自动标注；标注不可用时保留空标签，不阻塞连接。',
      submit: '确定',
      cancel: '取消',
      close: '关闭',
      creating: '正在创建…',
      linking: '正在连接…',
      promptRequired: '请填写原提示词。',
      needNodes: '请先至少创建一个节点。',
      sameNode: '起点和终点不能相同。',
      fromToRequired: '请选择起点和终点。',
      createFailed: '创建节点失败',
      linkFailed: '连接失败',
      nodeCreatedNoRun: '节点已创建；请在对话中发送提示词。',
      autoLabelUnavailable: '自动关系标注暂不可用（Host 未启用），已保留空标签。',
      autoLabelEmpty: '未能自动生成关系标签，已保留空标签。',
      autoLabelBusy: '该边正在自动标注，请稍后刷新。',
      edgeType_parent: '父边',
      edgeType_branch: '分支',
      edgeType_selection: '选段',
      edgeType_quote: '引文',
      edgeType_reply: '回复',
      edgeType_reference: '引用',
      edgeType_embed: '嵌入',
    },
    en: {
      createNode: 'New node',
      createEdge: 'Connect nodes',
      refresh: 'Refresh',
      expand: 'Expand',
      popOut: 'Pop out',
      loading: 'Loading graph…',
      loadFailed: 'Graph failed to load',
      loadFailedShort: 'Load failed',
      retry: 'Retry',
      needDoc: 'No document selected',
      viewUnavailable: 'Graph component unavailable (graph-view.js missing).',
      counts: '{nodes} nodes · {edges} edges',
      liveStatus: 'Running · {label}',
      nodeDialogTitle: 'New node',
      edgeDialogTitle: 'Connect nodes',
      fieldPrompt: 'Prompt',
      promptPlaceholder: 'What should this node work on? (sent right after creation)',
      fieldPromptHint: 'Required. Sent to the new node immediately after creation.',
      fieldCapture: 'Capture from paper',
      fieldCaptureHint: 'Optional: use a selected passage from the paper as this node seed.',
      captureEmpty: 'No captured passage yet.',
      captureClear: 'Clear',
      captureMeta: 'page {page} · {side}',
      fieldParent: 'Connect to an existing node',
      parentNone: '— Independent root (no parent) —',
      fieldRelation: 'Relation (natural language, optional)',
      relationPlaceholder: 'e.g. limitations of the method',
      relationHint: 'When left empty the assistant fills the relation after the turn.',
      fieldTitle: 'Node title (optional)',
      titlePlaceholder: 'Generated automatically when empty',
      fieldFrom: 'From (parent)',
      fieldTo: 'To (child)',
      fieldType: 'Edge type',
      fieldEdgeRelation: 'Relation label (optional)',
      edgeRelationPlaceholder: 'e.g. cites one piece of evidence',
      edgeRelationHint: 'When empty the Host may auto-label the edge; failure keeps it empty.',
      submit: 'OK',
      cancel: 'Cancel',
      close: 'Close',
      creating: 'Creating…',
      linking: 'Connecting…',
      promptRequired: 'Please write the prompt.',
      needNodes: 'Create at least one node first.',
      sameNode: 'From and to must be different nodes.',
      fromToRequired: 'Pick both the from and to node.',
      createFailed: 'Node creation failed',
      linkFailed: 'Connecting failed',
      nodeCreatedNoRun: 'Node created; send the prompt from the chat.',
      autoLabelUnavailable: 'Auto relation label is unavailable (Host not enabled); the label stays empty.',
      autoLabelEmpty: 'The Host could not generate a relation label; the label stays empty.',
      autoLabelBusy: 'This edge is being auto-labelled; refresh in a moment.',
      edgeType_parent: 'parent',
      edgeType_branch: 'branch',
      edgeType_selection: 'selection',
      edgeType_quote: 'quote',
      edgeType_reply: 'reply',
      edgeType_reference: 'reference',
      edgeType_embed: 'embed',
    },
  };

  /* --------------------------------------------------------------- helpers */

  function normalizeLang(value) {
    return String(value == null ? '' : value).toLowerCase().indexOf('en') === 0 ? 'en' : 'zh-CN';
  }

  function str(value) {
    return value === null || value === undefined ? '' : String(value);
  }

  function el(tag, className, text) {
    var node = doc.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function appendAll(parent) {
    for (var index = 1; index < arguments.length; index += 1) {
      if (arguments[index]) parent.appendChild(arguments[index]);
    }
    return parent;
  }

  function clearNode(node) {
    while (node && node.firstChild) node.removeChild(node.firstChild);
  }

  function trimText(value, max) {
    var text = str(value).trim();
    return text.length > max ? text.slice(0, max) : text;
  }

  /* ----------------------------------------------------------------- mount */

  function mount(container, options) {
    if (!container || !container.nodeType) throw new Error('PTGraphConsole.mount: a container element is required');
    if (container.__ptGraphConsole && typeof container.__ptGraphConsole.destroy === 'function') {
      try { container.__ptGraphConsole.destroy(); } catch (error) { /* replaced below */ }
    }
    return createConsole(container, options && typeof options === 'object' ? options : {});
  }

  function createConsole(container, options) {
    var lang = normalizeLang(options.lang);
    var dict = DICT[lang] || DICT['zh-CN'];
    var docId = trimText(options.docId, 200);
    var mode = options.mode === 'full' ? 'full' : 'compact';
    var storageKey = typeof options.storageKey === 'string' ? trimText(options.storageKey, 120) : '';
    var docBase = API_PREFIX + '/library/documents/' + encodeURIComponent(docId);
    var rawApiBase = trimText(options.apiBase, 600);
    var apiBase = rawApiBase
      ? rawApiBase.replace(/\/+$/, '')
      : docBase + '/graph';
    var notesFromApi = apiBase.indexOf('/graph') === apiBase.length - '/graph'.length
      ? apiBase.slice(0, apiBase.length - '/graph'.length) + '/notes'
      : apiBase + '/notes';
    var notesBase = trimText(options.notesBase, 600) || notesFromApi;
    var windowUrl = trimText(options.windowUrl, 400) || WINDOW_PATH;
    var showPopOut = options.showPopOut !== false;
    var captureSelection = typeof options.captureSelection === 'function' ? options.captureSelection : null;
    var onSelectNote = typeof options.onSelectNote === 'function' ? options.onSelectNote : null;
    var onRunPrompt = typeof options.onRunPrompt === 'function' ? options.onRunPrompt : null;
    var onExpand = typeof options.onExpand === 'function' ? options.onExpand : null;
    var onPopOut = typeof options.onPopOut === 'function' ? options.onPopOut : null;
    var onChanged = typeof options.onChanged === 'function' ? options.onChanged : null;
    var instanceId = 'ptgc-' + Math.random().toString(36).slice(2, 10);

    var state = {
      graph: null,
      loading: false,
      error: null,
      seq: 0,
      liveStatus: null,
      dialog: null,
      autoLabelUnavailable: false,
      destroyed: false,
    };
    var view = null;
    var channel = null;
    var toastTimer = 0;
    var instance = null;
    var mountedAt = 0;

    /* --------------------------------------------------------------- i18n */

    function t(key, vars) {
      var template = dict[key];
      if (template === undefined) template = DICT['zh-CN'][key];
      if (template === undefined) template = key;
      return String(template).replace(/\{(\w+)\}/g, function (match, name) {
        return vars && Object.prototype.hasOwnProperty.call(vars, name) ? String(vars[name]) : match;
      });
    }

    function describeError(error) {
      if (!error) return t('loadFailed');
      var body = error.body;
      if (body && typeof body === 'object') {
        if (typeof body.error === 'string' && body.error) {
          return body.code ? body.error + ' (' + body.code + ')' : body.error;
        }
        if (typeof body.message === 'string' && body.message) return body.message;
      }
      return String(error.message || error);
    }

    /* --------------------------------------------------------------- DOM */

    var root = el('div', 'pt-gc');
    root.setAttribute('data-pt-graph-console', '1');
    root.setAttribute('data-lang', lang);
    root.setAttribute('data-mode', mode);

    var bar = el('div', 'pt-gc__bar');
    var statusEl = el('span', 'pt-gc__status');
    statusEl.setAttribute('role', 'status');

    function mkToolButton(action, icon, label) {
      var button = el('button', 'pt-gc__btn');
      button.type = 'button';
      button.setAttribute('data-pt-action', action);
      button.setAttribute('aria-label', label);
      button.title = label;
      button.appendChild(el('span', 'pt-gc__btn-icon', icon));
      button.appendChild(el('span', 'pt-gc__btn-label', label));
      return button;
    }

    var createNodeBtn = mkToolButton('create-node', '＋', t('createNode'));
    var createEdgeBtn = mkToolButton('create-edge', '⇄', t('createEdge'));
    var refreshBtn = mkToolButton('refresh', '⟳', t('refresh'));
    var expandBtn = mkToolButton('expand', '⤢', t('expand'));
    var popOutBtn = mkToolButton('pop-out', '⧉', t('popOut'));

    createNodeBtn.addEventListener('click', function () { openCreateNode(); });
    createEdgeBtn.addEventListener('click', function () { openCreateEdge(); });
    refreshBtn.addEventListener('click', function () { void refresh(); });
    expandBtn.addEventListener('click', function () { expand(); });
    popOutBtn.addEventListener('click', function () { popOut(); });

    appendAll(bar, createNodeBtn, createEdgeBtn, refreshBtn, expandBtn);
    if (showPopOut) bar.appendChild(popOutBtn);
    bar.appendChild(statusEl);

    var canvas = el('div', 'pt-gc__canvas');
    var viewHost = el('div', 'pt-gc__view');
    var stateLayer = el('div', 'pt-gc__state');
    stateLayer.hidden = true;
    appendAll(canvas, viewHost, stateLayer);

    var toastBox = el('div', 'pt-gc__toast');
    toastBox.setAttribute('role', 'status');
    toastBox.hidden = true;

    appendAll(root, bar, canvas, toastBox);
    container.appendChild(root);

    /* ------------------------------------------------------ host requests */

    function fetchJson(path, init) {
      var request = Object.assign({ credentials: 'same-origin', cache: 'no-store' }, init || {});
      var headers = Object.assign({}, request.headers || {});
      if (request.body !== undefined && request.body !== null && !headers['Content-Type']) {
        headers['Content-Type'] = 'application/json';
      }
      request.headers = headers;
      return global.fetch(path, request).then(function (response) {
        return response.json().catch(function () { return null; }).then(function (body) {
          if (!response.ok) {
            var error = new Error((body && body.error) || ('HTTP ' + response.status));
            error.status = response.status;
            error.body = body;
            throw error;
          }
          return body || {};
        });
      });
    }

    function normalizeGraph(payload) {
      var source = payload && typeof payload === 'object' ? payload : {};
      var graph = source.graph && typeof source.graph === 'object' ? source.graph : source;
      var nodes = Array.isArray(graph.nodes) ? graph.nodes : Object.keys(graph.nodes || {}).map(function (key) { return graph.nodes[key]; });
      var edges = Array.isArray(graph.edges) ? graph.edges : Object.keys(graph.edges || {}).map(function (key) { return graph.edges[key]; });
      var counts = (source.summary && source.summary.counts) || graph.counts || {};
      return {
        nodes: nodes.filter(function (node) { return node && typeof node === 'object' && node.id; }),
        edges: edges.filter(function (edge) { return edge && typeof edge === 'object' && edge.id; }),
        counts: counts,
      };
    }

    function visibleNodes() {
      var graph = state.graph;
      if (!graph) return [];
      return graph.nodes.filter(function (node) { return node.deleted !== true; }).slice().sort(function (a, b) {
        var left = str(a.title) || str(a.id);
        var right = str(b.title) || str(b.id);
        if (a.kind === 'root' && b.kind !== 'root') return -1;
        if (b.kind === 'root' && a.kind !== 'root') return 1;
        return left.localeCompare(right);
      });
    }

    function visibleEdges() {
      var graph = state.graph;
      if (!graph) return [];
      var byId = {};
      graph.nodes.forEach(function (node) { byId[node.id] = node; });
      return graph.edges.filter(function (edge) {
        if (!edge || edge.removed === true || edge.dangling === true) return false;
        var from = byId[edge.from];
        var to = byId[edge.to];
        return Boolean(from && to && from.deleted !== true && to.deleted !== true);
      });
    }

    function findNode(noteId) {
      if (!state.graph) return null;
      var id = str(noteId);
      for (var index = 0; index < state.graph.nodes.length; index += 1) {
        if (state.graph.nodes[index].id === id) return state.graph.nodes[index];
      }
      return null;
    }

    function rootIdOf(noteId) {
      var node = findNode(noteId);
      if (!node) return noteId;
      if (node.kind === 'root') return node.id;
      return str(node.rootId) || noteId;
    }

    /* -------------------------------------------------------- change events */

    function postBroadcast(message) {
      if (!channel) return;
      try { channel.postMessage(message); } catch (error) { /* channel closed */ }
    }

    /* Local change notification: onChanged(detail) + the page-level
     * 'pt-graph-changed' CustomEvent, then the BroadcastChannel fan-out.
     * PT-20 (S2): a refresh that followed a REMOTE write must notify the host
     * page/listeners (so note titles and metadata converge) without re-posting
     * to the channel: an echo would bounce between windows forever.
     * `detail.remote` marks such a refresh for consumers. */
    function notifyChanged(reason, options) {
      var opts = options || {};
      var detail = { docId: docId, reason: reason || 'changed' };
      if (opts.remote) detail.remote = true;
      if (onChanged) {
        try { onChanged(detail); } catch (error) { /* host callback errors are contained */ }
      }
      try {
        global.dispatchEvent(new global.CustomEvent('pt-graph-changed', { detail: detail }));
      } catch (error) { /* no CustomEvent in this environment */ }
      if (opts.broadcast === false) return;
      postBroadcast({ type: 'changed', docId: docId, reason: detail.reason, source: instanceId });
    }

    /* -------------------------------------------------------------- status */

    function statusText() {
      if (!docId) return t('needDoc');
      if (state.liveStatus && state.liveStatus.label) return t('liveStatus', { label: trimText(state.liveStatus.label, 40) });
      if (state.loading) return t('loading');
      if (state.error) return t('loadFailedShort');
      var counts = state.graph && state.graph.counts ? state.graph.counts : null;
      if (counts) return t('counts', { nodes: Number(counts.nodes) || 0, edges: Number(counts.edges) || 0 });
      return '';
    }

    function updateStatus() {
      if (!statusEl) return;
      statusEl.textContent = statusText();
      statusEl.classList.toggle('is-busy', Boolean(state.loading));
    }

    function toast(message, kind) {
      if (!toastBox || !message) return;
      toastBox.textContent = String(message);
      toastBox.hidden = false;
      toastBox.classList.toggle('is-warn', kind === 'warn');
      if (toastTimer) global.clearTimeout(toastTimer);
      toastTimer = global.setTimeout(function () {
        toastTimer = 0;
        if (toastBox) toastBox.hidden = true;
      }, TOAST_MS);
    }

    function showState(text, isError) {
      clearNode(stateLayer);
      stateLayer.appendChild(el('div', 'pt-gc__state-text', text));
      var retry = el('button', 'pt-gc__btn', t('retry'));
      retry.type = 'button';
      retry.addEventListener('click', function () { void refresh(); });
      stateLayer.appendChild(retry);
      stateLayer.hidden = false;
      stateLayer.classList.toggle('pt-gc__state--error', Boolean(isError));
      viewHost.hidden = true;
    }

    function hideState() {
      stateLayer.hidden = true;
      viewHost.hidden = false;
    }

    /* ------------------------------------------------------------- refresh */

    function ensureView() {
      if (view || !docId || state.destroyed) return view;
      var graphView = global.PTGraphView;
      if (!graphView || typeof graphView.mount !== 'function') {
        showState(t('viewUnavailable'), true);
        return null;
      }
      try {
        view = graphView.mount(viewHost, {
          docId: docId,
          lang: lang,
          mode: mode,
          storageKey: storageKey,
          live: true,
          fetchJson: fetchJson,
          onSelectNode: function (nodeId) { selectNode(nodeId); },
          onOpenNote: function (nodeId) { selectNode(nodeId); },
          onExpand: function () { expand(); },
          onMutate: function () { void refresh(); notifyChanged('mutate'); },
          onError: function (error) { toast(describeError(error), 'warn'); },
        });
        hideState();
      } catch (error) {
        view = null;
        showState(t('viewUnavailable'), true);
      }
      return view;
    }

    function refreshView() {
      if (!view || typeof view.refresh !== 'function') return;
      try {
        var result = view.refresh();
        if (result && typeof result.catch === 'function') result.catch(function () { /* the view renders its own error */ });
      } catch (error) { /* the view renders its own error */ }
    }

    function refresh() {
      if (state.destroyed) return Promise.resolve(null);
      if (!docId) {
        showState(t('needDoc'));
        updateStatus();
        return Promise.resolve(null);
      }
      var seq = ++state.seq;
      state.loading = true;
      updateStatus();
      return fetchJson(apiBase).then(function (payload) {
        if (state.destroyed || seq !== state.seq) return null;
        state.graph = normalizeGraph(payload);
        state.error = null;
        hideState();
        ensureView();
        refreshView();
        return state.graph;
      }).catch(function (error) {
        if (state.destroyed || seq !== state.seq) return null;
        state.error = describeError(error);
        if (!view) showState(t('loadFailed') + '：' + state.error, true);
        return null;
      }).then(function (result) {
        if (!state.destroyed && seq === state.seq) {
          state.loading = false;
          updateStatus();
        }
        return result;
      });
    }

    /* -------------------------------------------------------------- writes */

    function postPatch(ops, reason) {
      return fetchJson(apiBase + '/patches', {
        method: 'POST',
        body: JSON.stringify({ ops: ops, reason: reason || '' }),
      });
    }

    function extractEdgeId(result) {
      if (!result || typeof result !== 'object') return '';
      var results = Array.isArray(result.results) ? result.results : [];
      if (results[0] && results[0].edgeId) return str(results[0].edgeId);
      if (result.edgeId) return str(result.edgeId);
      var affected = result.affected && typeof result.affected === 'object' ? result.affected : {};
      if (Array.isArray(affected.edges) && affected.edges.length) return str(affected.edges[0]);
      return '';
    }

    function extractLabel(result) {
      if (!result || typeof result !== 'object') return '';
      if (typeof result.label === 'string') return result.label;
      if (result.edge && typeof result.edge === 'object' && typeof result.edge.label === 'string') return result.edge.label;
      if (result.result && typeof result.result === 'object' && typeof result.result.label === 'string') return result.result.label;
      return '';
    }

    function afterWrite(reason) {
      notifyChanged(reason);
      return refresh();
    }

    /** Ask the Host to fill an empty edge label; never blocks the graph write. */
    function autoLabel(edgeId) {
      if (!edgeId) return Promise.resolve(false);
      return fetchJson(apiBase + '/auto-label', {
        method: 'POST',
        body: JSON.stringify({ edgeId: edgeId }),
      }).then(function (result) {
        var label = extractLabel(result);
        if (!label) {
          // The Host ran but produced no label: keep the edge usable, just say so.
          toast(t('autoLabelEmpty'), 'warn');
          return false;
        }
        notifyChanged('auto-label');
        return refresh().then(function () { return true; });
      }).catch(function (error) {
        if (error && error.status === 404) {
          // Host route not enabled yet (or plugin build without it): degrade
          // gracefully, keep the empty label and tell the user once.
          if (!state.autoLabelUnavailable) {
            state.autoLabelUnavailable = true;
            toast(t('autoLabelUnavailable'), 'warn');
          }
        } else if (error && error.status === 409) {
          toast(t('autoLabelBusy'), 'warn');
        }
        // Any other failure keeps the empty label: creating the edge succeeded.
        return false;
      });
    }

    /** After creating a child node, persist the user-typed relation on its edge. */
    function applyRelationLabel(noteId, relation) {
      var label = trimText(relation, 200);
      if (!noteId || !label) return Promise.resolve(false);
      return refresh().then(function () {
        var edge = visibleEdges().filter(function (item) { return item.to === noteId; })[0] || null;
        if (!edge) return false;
        // The Host may already have persisted the relation from edge.label when
        // the note was created; only fill an empty label (no duplicate audit).
        if (String(edge.label || '').trim()) return true;
        return postPatch([{ op: 'updateEdge', edgeId: edge.id, label: label, reason: 'manual-relation' }], 'manual-relation')
          .then(function () { notifyChanged('edge-label'); return refresh(); })
          .then(function () { return true; });
      }).catch(function () {
        // Old Host without updateEdge, or a race: the relation still lives on the
        // child edge payload, so this is best-effort only.
        return false;
      });
    }

    /* ------------------------------------------------------------- dialogs */

    function closeDialog() {
      var entry = state.dialog;
      if (!entry) return;
      state.dialog = null;
      if (entry.keyHandler) doc.removeEventListener('keydown', entry.keyHandler, true);
      if (entry.backdrop && entry.backdrop.parentNode) entry.backdrop.parentNode.removeChild(entry.backdrop);
      if (entry.restoreFocus && typeof entry.restoreFocus.focus === 'function') {
        try { entry.restoreFocus.focus(); } catch (error) { /* detached element */ }
      }
    }

    function buildDialog(titleText) {
      closeDialog();
      var restoreFocus = null;
      try { restoreFocus = doc.activeElement || null; } catch (error) { restoreFocus = null; }
      var backdrop = el('div', 'pt-gc__backdrop');
      backdrop.setAttribute('data-pt-dialog', '1');
      var dialog = el('div', 'pt-gc__dialog');
      dialog.setAttribute('role', 'dialog');
      dialog.setAttribute('aria-modal', 'true');
      dialog.setAttribute('aria-label', titleText);
      var head = el('div', 'pt-gc__dialog-head');
      head.appendChild(el('span', 'pt-gc__dialog-title', titleText));
      var closeBtn = el('button', 'pt-gc__icon-btn', '×');
      closeBtn.type = 'button';
      closeBtn.setAttribute('aria-label', t('close'));
      closeBtn.title = t('close');
      closeBtn.addEventListener('click', function () { closeDialog(); });
      head.appendChild(closeBtn);
      var body = el('div', 'pt-gc__dialog-body');
      var foot = el('div', 'pt-gc__dialog-foot');
      var footStatus = el('span', 'pt-gc__foot-status');
      var cancelBtn = el('button', 'pt-gc__btn', t('cancel'));
      cancelBtn.type = 'button';
      cancelBtn.setAttribute('data-pt-action', 'cancel');
      cancelBtn.addEventListener('click', function () { closeDialog(); });
      var submitBtn = el('button', 'pt-gc__btn pt-gc__btn--primary', t('submit'));
      submitBtn.type = 'button';
      submitBtn.setAttribute('data-pt-action', 'submit');
      appendAll(foot, footStatus, cancelBtn, submitBtn);
      appendAll(dialog, head, body, foot);
      backdrop.appendChild(dialog);
      backdrop.addEventListener('click', function (event) {
        if (event && event.target === backdrop) closeDialog();
      });
      doc.body.appendChild(backdrop);
      var keyHandler = function (event) {
        if (event && event.key === 'Escape') {
          if (event.preventDefault) event.preventDefault();
          closeDialog();
        }
      };
      doc.addEventListener('keydown', keyHandler, true);
      state.dialog = { backdrop: backdrop, keyHandler: keyHandler, restoreFocus: restoreFocus };
      return { backdrop: backdrop, dialog: dialog, body: body, footStatus: footStatus, submit: submitBtn };
    }
    function formField(labelText, inputNode, hintText) {
      var wrapper = el('div', 'pt-gc__field');
      var label = el('span', 'pt-gc__label', labelText);
      wrapper.appendChild(label);
      if (inputNode) wrapper.appendChild(inputNode);
      if (hintText) wrapper.appendChild(el('div', 'pt-gc__hint', hintText));
      return wrapper;
    }

    function textInput(fieldName, placeholder, multiline) {
      var input = doc.createElement(multiline ? 'textarea' : 'input');
      input.className = 'pt-gc__input';
      input.setAttribute('data-pt-field', fieldName);
      input.placeholder = placeholder || '';
      if (multiline) input.rows = 3;
      else input.type = 'text';
      return input;
    }

    function selectInput(fieldName) {
      var select = doc.createElement('select');
      select.className = 'pt-gc__input';
      select.setAttribute('data-pt-field', fieldName);
      return select;
    }

    function fillNodeOptions(select, includeNone) {
      var previous = select.value;
      clearNode(select);
      if (includeNone) {
        var none = doc.createElement('option');
        none.value = '';
        none.textContent = t('parentNone');
        select.appendChild(none);
      }
      visibleNodes().forEach(function (node) {
        var option = doc.createElement('option');
        option.value = node.id;
        var title = str(node.title) || str(node.id);
        option.textContent = node.kind === 'root' ? '· ' + title : title;
        select.appendChild(option);
      });
      var hasPrevious = false;
      for (var index = 0; index < select.options.length; index += 1) {
        if (select.options[index].value === previous) hasPrevious = true;
      }
      select.value = hasPrevious ? previous : '';
    }

    function formError(node) {
      var error = el('div', 'pt-gc__error');
      error.hidden = true;
      node.appendChild(error);
      return error;
    }

    function showFormError(errorNode, message) {
      if (!errorNode) return;
      errorNode.textContent = String(message);
      errorNode.hidden = false;
    }

    function clearFormError(errorNode) {
      if (!errorNode) return;
      errorNode.textContent = '';
      errorNode.hidden = true;
    }

    /* ---------------------------------------------------- create-node flow */

    function openCreateNode() {
      if (!docId) { toast(t('needDoc'), 'warn'); return null; }
      ensureView();
      var shell = buildDialog(t('nodeDialogTitle'));
      var body = shell.body;

      var promptInput = textInput('prompt', t('promptPlaceholder'), true);
      body.appendChild(formField(t('fieldPrompt'), promptInput, t('fieldPromptHint')));

      // Captured selection (only when the host page can capture the paper).
      var captureDetail = null;
      var captureText = null;
      var captureMeta = null;
      var captureHint = null;
      if (captureSelection) {
        var captureWrapper = el('div', 'pt-gc__field');
        captureWrapper.appendChild(el('span', 'pt-gc__label', t('fieldCapture')));
        var captureHead = el('div', 'pt-gc__field-row');
        var captureBtn = el('button', 'pt-gc__btn', t('fieldCapture'));
        captureBtn.type = 'button';
        captureBtn.setAttribute('data-pt-action', 'capture-selection');
        captureBtn.setAttribute('data-pt-field', 'capture');
        captureHead.appendChild(captureBtn);
        captureHead.appendChild(el('span', 'pt-gc__hint', t('fieldCaptureHint')));
        var captureBox = el('div', 'pt-gc__capture');
        captureBox.hidden = true;
        captureText = el('div', 'pt-gc__capture-text');
        var captureSide = el('div', 'pt-gc__capture-side');
        captureMeta = el('div', 'pt-gc__capture-meta');
        var captureClearBtn = el('button', 'pt-gc__icon-btn', '×');
        captureClearBtn.type = 'button';
        captureClearBtn.setAttribute('data-pt-action', 'clear-capture');
        captureClearBtn.setAttribute('aria-label', t('captureClear'));
        captureClearBtn.title = t('captureClear');
        appendAll(captureBox, captureText, captureSide);
        captureSide.appendChild(captureMeta);
        captureSide.appendChild(captureClearBtn);
        captureHint = el('div', 'pt-gc__hint', t('captureEmpty'));
        appendAll(captureWrapper, captureHead, captureBox, captureHint);
        body.appendChild(captureWrapper);

        var renderCapture = function () {
          var hasDetail = Boolean(captureDetail);
          captureBox.hidden = !hasDetail;
          if (captureHint) captureHint.hidden = hasDetail;
          if (!hasDetail) {
            captureText.textContent = '';
            captureMeta.textContent = '';
            return;
          }
          captureText.textContent = trimText(captureDetail.text, 400) || t('captureEmpty');
          var bits = [];
          if (captureDetail.page !== null && captureDetail.page !== undefined && captureDetail.page !== '') bits.push(t('captureMeta', { page: captureDetail.page, side: captureDetail.side || '-' }));
          if (captureDetail.pairId) bits.push('# ' + captureDetail.pairId);
          captureMeta.textContent = bits.join(' · ');
        };
        captureBtn.addEventListener('click', function () {
          captureBtn.disabled = true;
          Promise.resolve().then(function () {
            return captureSelection();
          }).then(function (detail) {
            captureBtn.disabled = false;
            if (!detail || typeof detail !== 'object') return;
            var text = trimText(detail.text, MAX_SEED_TEXT);
            if (!text) return;
            captureDetail = {
              text: text,
              quote: text,
              pairId: detail.pairId === undefined ? null : detail.pairId,
              sentenceId: detail.sentenceId === undefined ? null : detail.sentenceId,
              sentenceIds: Array.isArray(detail.sentenceIds) ? detail.sentenceIds.slice(0, 40) : [],
              page: detail.page === undefined ? null : detail.page,
              side: str(detail.side) || '',
            };
            renderCapture();
          }).catch(function (error) {
            captureBtn.disabled = false;
            showFormError(errorNode, describeError(error));
          });
        });
        captureClearBtn.addEventListener('click', function () {
          captureDetail = null;
          renderCapture();
        });
      }

      var parentSelect = selectInput('parent');
      fillNodeOptions(parentSelect, true);
      body.appendChild(formField(t('fieldParent'), parentSelect));

      var relationInput = textInput('relation', t('relationPlaceholder'), false);
      body.appendChild(formField(t('fieldRelation'), relationInput, t('relationHint')));

      var titleInput = textInput('title', t('titlePlaceholder'), false);
      body.appendChild(formField(t('fieldTitle'), titleInput, ''));

      var errorNode = formError(body);
      body.appendChild(errorNode);

      shell.submit.addEventListener('click', function () {
        var prompt = trimText(promptInput.value, MAX_SEED_TEXT);
        if (!prompt) {
          showFormError(errorNode, t('promptRequired'));
          promptInput.focus();
          return;
        }
        clearFormError(errorNode);
        var parentId = trimText(parentSelect.value, 120);
        var relation = trimText(relationInput.value, 200);
        var title = trimText(titleInput.value, 200);
        var seed = captureDetail ? buildSeed(captureDetail) : null;
        var payload = { seed: seed };
        if (title) payload.title = title;
        if (parentId) {
          payload.parentId = parentId;
          payload.rootId = rootIdOf(parentId);
          var edgePayload = { relation: relation || null };
          if (seed) {
            edgePayload.quote = seed.quote || null;
            if (seed.pairId) edgePayload.pairId = seed.pairId;
            if (seed.page !== undefined) edgePayload.page = seed.page;
            if (seed.sentenceIds && seed.sentenceIds.length) edgePayload.sentenceIds = seed.sentenceIds;
          }
          payload.edge = { type: 'selection', payload: edgePayload, label: relation || '' };
        }
        shell.submit.disabled = true;
        shell.footStatus.textContent = t('creating');
        fetchJson(notesBase, {
          method: 'POST',
          body: JSON.stringify(payload),
        }).then(function (created) {
          var noteId = created && created.note && created.note.id ? str(created.note.id) : '';
          if (!noteId) throw new Error(t('createFailed'));
          closeDialog();
          afterWrite('create-node');
          if (parentId && relation) void applyRelationLabel(noteId, relation);
          if (onRunPrompt) {
            try {
              var pending = onRunPrompt({ noteId: noteId, prompt: prompt, seed: seed, parentId: parentId || null });
              if (pending && typeof pending.catch === 'function') {
                // The host callback is async: a rejection must never disappear
                // (the dialog is already closed, so the toast is the only signal).
                pending.catch(function (error) { toast(describeError(error), 'warn'); });
              }
            } catch (error) {
              toast(describeError(error), 'warn');
            }
          } else {
            toast(t('nodeCreatedNoRun'));
          }
          return noteId;
        }).catch(function (error) {
          shell.submit.disabled = false;
          shell.footStatus.textContent = '';
          showFormError(errorNode, describeError(error));
        });
      });

      if (!visibleNodes().length) {
        void refresh().then(function () {
          if (state.dialog && state.dialog.backdrop === shell.backdrop) fillNodeOptions(parentSelect, true);
        });
      }
      try { promptInput.focus(); } catch (error) { /* focus is best-effort */ }
      return shell;
    }

    function buildSeed(detail) {
      if (!detail) return null;
      var seed = {};
      var text = trimText(detail.text, MAX_SEED_TEXT);
      if (text) {
        seed.text = text;
        seed.quote = text;
      }
      if (detail.sentenceId) seed.sentenceId = str(detail.sentenceId);
      if (detail.pairId) seed.pairId = str(detail.pairId);
      if (detail.page !== null && detail.page !== undefined && detail.page !== '' && Number.isFinite(Number(detail.page))) {
        seed.page = Number(detail.page);
      }
      if (Array.isArray(detail.sentenceIds) && detail.sentenceIds.length) {
        seed.sentenceIds = detail.sentenceIds.slice(0, 40).map(str);
      }
      return Object.keys(seed).length ? seed : null;
    }

    /* ---------------------------------------------------- create-edge flow */

    function openCreateEdge() {
      if (!docId) { toast(t('needDoc'), 'warn'); return null; }
      ensureView();
      var nodes = visibleNodes();
      if (!nodes.length) {
        toast(t('needNodes'), 'warn');
        return null;
      }
      var shell = buildDialog(t('edgeDialogTitle'));
      var body = shell.body;

      var fromSelect = selectInput('from');
      var toSelect = selectInput('to');
      fillNodeOptions(fromSelect, false);
      fillNodeOptions(toSelect, false);
      if (fromSelect.options.length > 1) toSelect.value = fromSelect.options[1].value;
      var pairRow = el('div', 'pt-gc__field-row');
      pairRow.appendChild(formField(t('fieldFrom'), fromSelect));
      pairRow.appendChild(formField(t('fieldTo'), toSelect));
      body.appendChild(pairRow);

      var typeSelect = selectInput('type');
      EDGE_TYPES.forEach(function (type) {
        var option = doc.createElement('option');
        option.value = type;
        option.textContent = t('edgeType_' + type);
        typeSelect.appendChild(option);
      });
      typeSelect.value = 'parent';
      body.appendChild(formField(t('fieldType'), typeSelect));

      var relationInput = textInput('relation', t('edgeRelationPlaceholder'), false);
      body.appendChild(formField(t('fieldEdgeRelation'), relationInput, t('edgeRelationHint')));

      var errorNode = formError(body);
      body.appendChild(errorNode);

      shell.submit.addEventListener('click', function () {
        var from = trimText(fromSelect.value, 120);
        var to = trimText(toSelect.value, 120);
        if (!from || !to) {
          showFormError(errorNode, t('fromToRequired'));
          return;
        }
        if (from === to) {
          showFormError(errorNode, t('sameNode'));
          return;
        }
        clearFormError(errorNode);
        var relation = trimText(relationInput.value, 200);
        var type = trimText(typeSelect.value, 40) || 'parent';
        var op = { op: 'addEdge', from: from, to: to, type: type };
        if (relation) {
          op.label = relation;
          op.transition = { kind: 'manual-link', summary: relation };
        }
        shell.submit.disabled = true;
        shell.footStatus.textContent = t('linking');
        postPatch([op], 'create-edge').then(function (result) {
          var edgeId = extractEdgeId(result);
          closeDialog();
          afterWrite('create-edge');
          if (!relation && edgeId) void autoLabel(edgeId);
          return result;
        }).catch(function (error) {
          shell.submit.disabled = false;
          shell.footStatus.textContent = '';
          showFormError(errorNode, describeError(error));
        });
      });

      return shell;
    }

    /* ------------------------------------------------------------- toolbar */

    function expand() {
      if (onExpand) {
        var handled = false;
        try { handled = onExpand(); } catch (error) { handled = false; }
        if (handled !== false) return Boolean(handled);
      }
      if (view && typeof view.expand === 'function') {
        try { view.expand(); } catch (error) { /* view is gone */ }
        return true;
      }
      return false;
    }

    function popOut() {
      var url = windowUrl + '?doc=' + encodeURIComponent(docId) + '&lang=' + encodeURIComponent(lang);
      if (onPopOut) {
        var handled = false;
        try { handled = onPopOut({ docId: docId, lang: lang, url: url }); } catch (error) { handled = false; }
        if (handled) return true;
      }
      try {
        var opened = global.open(url, 'pt-graph-' + docId, 'popup=yes,width=1120,height=820,resizable=yes,scrollbars=yes');
        return Boolean(opened);
      } catch (error) {
        toast(describeError(error), 'warn');
        return false;
      }
    }

    /* ------------------------------------------------------------ instance */

    function selectNode(noteId, extra) {
      var id = trimText(noteId, 160);
      if (!id) return;
      if (view && typeof view.setCurrent === 'function') {
        try { view.setCurrent(id); } catch (error) { /* detached view */ }
      }
      if (extra && extra.focus && view && typeof view.focusNode === 'function') {
        try { view.focusNode(id); } catch (error) { /* detached view */ }
      }
      if (onSelectNote) {
        try { onSelectNote(id); } catch (error) { /* host callback errors are contained */ }
      }
    }

    function setLiveStatus(status) {
      var next = status && typeof status === 'object' ? status : null;
      state.liveStatus = next;
      if (view && typeof view.setLiveStatus === 'function') {
        try { view.setLiveStatus(next); } catch (error) { /* detached view */ }
      }
      updateStatus();
    }

    function getGraph() {
      if (!state.graph) return null;
      return { nodes: state.graph.nodes.slice(), edges: state.graph.edges.slice(), counts: state.graph.counts };
    }

    function destroy() {
      if (state.destroyed) return;
      state.destroyed = true;
      state.seq += 1;
      closeDialog();
      if (channel) {
        try { channel.close(); } catch (error) { /* already closed */ }
        channel = null;
      }
      if (view && typeof view.destroy === 'function') {
        try { view.destroy(); } catch (error) { /* module already disposed */ }
      }
      view = null;
      if (toastTimer) {
        global.clearTimeout(toastTimer);
        toastTimer = 0;
      }
      try { doc.removeEventListener('keydown', onDocumentKeydown, true); } catch (error) { /* no-op */ }
      if (root && root.parentNode) root.parentNode.removeChild(root);
      if (container.__ptGraphConsole === instance) container.__ptGraphConsole = null;
    }

    function onDocumentKeydown() { /* reserved: dialogs own their Esc handlers */ }

    /* -------------------------------------------------------------- boot */

    if (typeof global.BroadcastChannel === 'function') {
      try {
        channel = new global.BroadcastChannel(CHANNEL_NAME);
        channel.onmessage = function (event) {
          if (state.destroyed) return;
          var data = event && event.data ? event.data : null;
          if (!data || data.type !== 'changed') return;
          if (data.source === instanceId) return;
          if (data.docId && docId && str(data.docId) !== docId) return;
          // PT-20 (S2): after re-reading a remote change, notify the page/host
          // listeners (note metadata/title convergence) but never re-broadcast.
          void refresh().then(function () {
            if (state.destroyed) return;
            notifyChanged('remote-sync', { remote: true, broadcast: false });
          });
        };
      } catch (error) {
        channel = null;
      }
    }

    mountedAt = Date.now();
    instance = {
      refresh: refresh,
      destroy: destroy,
      selectNode: selectNode,
      setLiveStatus: setLiveStatus,
      openCreateNode: openCreateNode,
      openCreateEdge: openCreateEdge,
      getGraph: getGraph,
      expand: expand,
      popOut: popOut,
      // Additive introspection for the host page (not part of the §4.4 contract).
      element: root,
      mode: mode,
      getView: function () { return view; },
      getDialog: function () { return state.dialog ? state.dialog.backdrop : null; },
      getMountedAt: function () { return mountedAt; },
    };
    container.__ptGraphConsole = instance;
    updateStatus();
    ensureView();
    if (docId) {
      global.setTimeout(function () {
        if (!state.destroyed) void refresh();
      }, 0);
    } else {
      showState(t('needDoc'));
    }
    return instance;
  }

  global.PTGraphConsole = { mount: mount };
})(typeof window !== 'undefined' ? window : globalThis);
