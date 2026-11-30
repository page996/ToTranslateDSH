/**
 * PT-15 §4.4 — standalone note-graph window.
 *
 *   /paper-translator/assets/graph-window.html?doc=<docId>&lang=zh-CN|en
 *
 * Reuses window.PTGraphConsole (full mode): create node / connect nodes, auto
 * edge labels and the shared BroadcastChannel 'pt-paper-graph'. This page has no
 * chat pane, so a newly created node's prompt is sent directly through
 *   POST <api>/library/documents/<docId>/notes/<noteId>/messages
 * and its NDJSON stream is consumed to completion (nothing is rendered) before
 * the graph is refreshed. Host errors (409 busy, non-2xx) stay in the header
 * status line instead of throwing.
 */
(function (global) {
  'use strict';

  var doc = global && global.document;
  if (!doc) return;

  var API = '/paper-translator/api';
  var UI = {
    'zh-CN': {
      windowTitle: '随笔图谱',
      missingDoc: '缺少文档参数 doc，无法打开图谱窗口。',
      hint: '与主窗口实时同步 · 可拖拽缩放',
      updated: '已更新',
      running: '运行中…',
      done: '已完成',
      busy: '该节点正在运行，请稍后刷新。',
      failed: '运行失败：',
      httpFailed: '请求失败',
    },
    en: {
      windowTitle: 'Note graph',
      missingDoc: 'Missing the doc query parameter; the graph window cannot open.',
      hint: 'Live-synced with the main window · drag to pan, wheel to zoom',
      updated: 'Updated',
      running: 'Running…',
      done: 'Done',
      busy: 'This note is already running; refresh in a moment.',
      failed: 'Run failed: ',
      httpFailed: 'Request failed',
    },
  };

  var params = null;
  try {
    params = new global.URLSearchParams(global.location ? global.location.search : '');
  } catch (error) {
    params = null;
  }
  var query = params || { get: function () { return null; } };
  var docId = String(query.get('doc') || '').trim();
  var langParam = String(query.get('lang') || '').toLowerCase();
  var lang = langParam.indexOf('en') === 0 ? 'en' : 'zh-CN';
  var t = UI[lang] || UI['zh-CN'];

  var rootEl = doc.getElementById('gw-root');
  var titleEl = doc.getElementById('gw-title');
  var docEl = doc.getElementById('gw-doc');
  var hintEl = doc.getElementById('gw-hint');
  var statusEl = doc.getElementById('gw-status');

  function setStatus(text) {
    if (statusEl) statusEl.textContent = text ? String(text) : '';
  }

  function missing(message) {
    var box = doc.createElement('div');
    box.className = 'gw-missing';
    box.textContent = message;
    return box;
  }

  doc.documentElement.lang = lang;
  if (hintEl) hintEl.textContent = t.hint;

  if (!docId) {
    if (titleEl) titleEl.textContent = t.windowTitle;
    if (rootEl) rootEl.appendChild(missing(t.missingDoc));
    return;
  }

  if (titleEl) titleEl.textContent = t.windowTitle;
  if (docEl) docEl.textContent = docId;
  try { doc.title = t.windowTitle + ' · ' + docId; } catch (error) { /* title is cosmetic */ }

  /* ------------------------------------------------------ document title */

  function loadDocumentTitle() {
    return global.fetch(API + '/library/documents/' + encodeURIComponent(docId), {
      credentials: 'same-origin',
      cache: 'no-store',
    }).then(function (response) {
      if (!response.ok) return '';
      return response.json().then(function (body) {
        var record = body && body.document && typeof body.document === 'object' ? body.document : {};
        return String(record.name || record.title || record.fileName || '').trim();
      }).catch(function () { return ''; });
    }).catch(function () { return ''; });
  }

  loadDocumentTitle().then(function (title) {
    if (title && titleEl) {
      titleEl.textContent = t.windowTitle + ' · ' + title;
      try { doc.title = title + ' · ' + t.windowTitle; } catch (error) { /* cosmetic */ }
    }
  });

  /* ---------------------------------------------------- cross-window sync */

  // The mounted console instance (assigned below, once PTGraphConsole mounts).
  var consoleApi = null;
  var channel = null;
  if (typeof global.BroadcastChannel === 'function') {
    try {
      channel = new global.BroadcastChannel('pt-paper-graph');
      channel.onmessage = function (event) {
        var data = event && event.data ? event.data : null;
        if (!data || data.type !== 'changed') return;
        if (data.docId && String(data.docId) !== docId) return;
        if (data.source === 'pt-graph-window') return;
        setStatus(t.updated);
        // Fallback refresh: the console also listens to this channel itself
        // (graph-console.js), so this stays idempotent when that listener works
        // and keeps the popup live when only this window's handler fires.
        if (consoleApi && typeof consoleApi.refresh === 'function') {
          try { void consoleApi.refresh(); } catch (error) { /* keep the status line */ }
        }
      };
    } catch (error) {
      channel = null;
    }
  }

  function broadcastChanged(reason) {
    if (!channel) return;
    try {
      channel.postMessage({ type: 'changed', docId: docId, reason: reason || 'changed', source: 'pt-graph-window' });
    } catch (error) { /* channel closed */ }
  }

  /* ----------------------------------------------------------- chat turn */

  function messagesUrl(noteId) {
    return API + '/library/documents/' + encodeURIComponent(docId)
      + '/notes/' + encodeURIComponent(noteId) + '/messages';
  }

  function consumeNdjson(response) {
    if (!response.body || typeof response.body.getReader !== 'function') {
      return response.text().then(function () { return 0; });
    }
    var reader = response.body.getReader();
    var decoder = new TextDecoder();
    var buffer = '';
    var events = 0;
    function pump() {
      return reader.read().then(function (chunk) {
        if (chunk.done) {
          if (buffer.trim()) events += 1;
          return events;
        }
        buffer += decoder.decode(chunk.value, { stream: true });
        var newline = buffer.indexOf('\n');
        while (newline >= 0) {
          var line = buffer.slice(0, newline).trim();
          buffer = buffer.slice(newline + 1);
          if (line) events += 1;
          newline = buffer.indexOf('\n');
        }
        return pump();
      });
    }
    return pump();
  }

  /**
   * PT-15 §4.4: no chat callback exists in the popup, so the created node's
   * prompt is delivered with the same NDJSON endpoint the workbench uses. The
   * stream is consumed to completion without rendering any model output.
   */
  function runPrompt(payload) {
    var noteId = payload && payload.noteId ? String(payload.noteId) : '';
    var prompt = payload && payload.prompt ? String(payload.prompt) : '';
    if (!noteId || !prompt) return Promise.resolve(false);
    setStatus(t.running);
    return global.fetch(messagesUrl(noteId), {
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: prompt, mode: 'chat' }),
    }).then(function (response) {
      if (response.status === 409) {
        setStatus(t.busy);
        return false;
      }
      if (!response.ok) throw new Error(t.httpFailed + ' (HTTP ' + response.status + ')');
      return consumeNdjson(response).then(function () {
        setStatus(t.done);
        broadcastChanged('turn-done');
        if (consoleApi && typeof consoleApi.refresh === 'function') {
          return consoleApi.refresh().then(function () { return true; });
        }
        return true;
      });
    }).catch(function (error) {
      setStatus(t.failed + String((error && error.message) || error));
      return false;
    });
  }

  /* ---------------------------------------------------------------- mount */

  // `consoleApi` was declared with the cross-window handlers above.
  if (!global.PTGraphConsole || typeof global.PTGraphConsole.mount !== 'function') {
    if (rootEl) rootEl.appendChild(missing('graph-console.js 未加载 / graph-console.js is missing'));
    return;
  }
  if (!rootEl) return;
  try {
    consoleApi = global.PTGraphConsole.mount(rootEl, {
      docId: docId,
      lang: lang,
      mode: 'full',
      // The popup has no workbench sidebar/tab to switch to: let the graph view
      // run its own full-window overlay for 「展开」.
      onExpand: function () { return false; },
      showPopOut: false,
      onRunPrompt: runPrompt,
      onChanged: function () { setStatus(t.updated); },
    });
  } catch (error) {
    rootEl.appendChild(missing(String((error && error.message) || error)));
    return;
  }

  global.addEventListener('beforeunload', function () {
    if (channel) {
      try { channel.close(); } catch (error) { /* already closed */ }
      channel = null;
    }
    if (consoleApi && typeof consoleApi.destroy === 'function') {
      try { consoleApi.destroy(); } catch (error) { /* already destroyed */ }
    }
  });
})(typeof window !== 'undefined' ? window : globalThis);
