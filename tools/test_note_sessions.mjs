/**
 * PT-13 §1 mocked tests for the note session bridge (`lib/note-sessions.js`).
 *
 * Uses a fake Host only: a `sessionController` with the current production
 * surface (`state`/`events`/`create`/`resolveAgent`/`prompt`/`cancel`) and a
 * live `session/event` bus. No real DSH session is created or touched.
 *
 * Covered:
 *  ① turn attribution: a previous turn's `turn/end` (stale seq or no fresh
 *    `turn/start`) never settles the request; the fresh turn-start/end does.
 *  ② no-`seq` (legacy) Host events are still attributed by turn/start only.
 *  ③ timeout: error frame first, then `cancel({sessionId})`, reason `timeout`;
 *    a failing cancel only logs; the session is usable afterwards.
 *  ④ caller abort still cancels the Host turn; no frames after settlement.
 *  ⑤ transcript context-prefix strip: skill/graph/edge/evidence in every
 *    subset/order, while real user text (edge-context literal, no marker) is
 *    left untouched.
 *  ⑥ a Host whose cursor and live seq are not comparable (mock/legacy seq
 *    restart) degrades to the turn/start gate instead of hanging (the shape
 *    the existing `test_notes.mjs` fake uses).
 *
 *   node tools/test_note_sessions.mjs
 */
import assert from 'node:assert/strict';
import { createNoteSessions } from '../lib/note-sessions.js';

const SESSION_ID = 'note-pt13-main';
const NOTE = { sessionId: SESSION_ID, cwd: 'C:/pt13/note' };

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

function makeAgent(sessionId) {
  return {
    id: sessionId,
    ctx: {
      tools: { register() { return () => {}; } },
      on() { return () => {}; },
    },
  };
}

/**
 * Build a fake Host around the public sessionController API.
 *
 * @param {object} [options]
 * @param {number} [options.cursor] initial `state().cursor`
 * @param {boolean} [options.cursorApi] expose `state()` (off: no readable cursor)
 * @param {boolean} [options.historyApi] expose `events()` and record history
 * @param {number} [options.promptTimeoutMs] injected turn timeout (test seam)
 * @param {Function|null} [options.prompt] override `prompt()`
 * @param {Function|null} [options.cancel] override `cancel()`
 */
function makeHost({
  sessionId = SESSION_ID,
  cursor = -1,
  cursorApi = true,
  historyApi = true,
  promptTimeoutMs,
  prompt = null,
  cancel = null,
} = {}) {
  const host = {
    sessionId,
    cursor,
    durable: [],
    listeners: [],
    prompts: [],    cancels: [],
    creates: [],
    logs: [],
    trace: [],
    frames: [],
    modelSelections: [],
    promptImpl: prompt,
    cancelImpl: cancel,
    selectModelImpl: null,
  };

  host.publish = (type, data, seq) => {
    const event = { type, data };
    if (seq !== null && seq !== undefined) event.seq = seq;
    event.time = Date.now();
    if (historyApi) host.durable.push({ type: 'event', event });
    if (Number.isSafeInteger(event.seq)) host.cursor = Math.max(host.cursor, event.seq);
    for (const listener of [...host.listeners]) listener({ id: sessionId }, event);
    return event;
  };

  const controller = {
    async create(request) {
      host.creates.push(request);
      return { sessionId: request.sessionId, agentPreset: request.agentPreset };
    },
    async resolveAgent(id) {
      return { agent: makeAgent(String(id)) };
    },
    async prompt(request) {
      host.prompts.push(request);
      if (host.promptImpl) return host.promptImpl(host, request);
      return { accepted: true };
    },
    async cancel(request) {
      host.cancels.push(request);
      host.trace.push({ kind: 'cancel', request });
      if (host.cancelImpl) return host.cancelImpl(host, request);
      return { accepted: true };
    },
    // PT-16: note-assistant model selection seam (documented Host method).
    async selectModel(request) {
      host.modelSelections.push(request);
      if (host.selectModelImpl) return host.selectModelImpl(host, request);
      return { selected: { provider: request.provider, model: request.model, ...(request.reasoningEffort ? { reasoningEffort: request.reasoningEffort } : {}) } };
    },
  };
  if (cursorApi) {
    controller.state = async () => ({
      cursor: host.cursor,
      active: false,
      running: false,
      queue: null,
      pendingInput: [],
    });
  }
  if (historyApi) {
    controller.events = async (request) => {
      const maxMessages = Number.isSafeInteger(request?.maxMessages) && request.maxMessages > 0 ? request.maxMessages : 50;
      const end = Number.isSafeInteger(request?.beforeSeq) ? Math.min(request.beforeSeq, host.durable.length) : host.durable.length;
      return {
        cursor: host.durable.length ? host.durable[host.durable.length - 1].event.seq ?? host.cursor : host.cursor,
        records: host.durable.slice(Math.max(0, end - maxMessages), end),
        hasMore: false,
      };
    };
  }

  host.controller = controller;
  host.ctx = {
    get(name) {
      if (name === 'sessionController') return controller;
      if (name === 'approval') return { setPolicy() {} };
      return undefined;
    },
    on(name, fn) {
      if (name !== 'session/event') return () => {};
      host.listeners.push(fn);
      return () => {
        const index = host.listeners.indexOf(fn);
        if (index >= 0) host.listeners.splice(index, 1);
      };
    },
  };
  host.sessions = createNoteSessions({
    ctx: host.ctx,
    log: (line) => host.logs.push(line),
    ...(promptTimeoutMs === undefined ? {} : { promptTimeoutMs }),
  });
  host.onEvent = (event) => {
    host.trace.push({ kind: 'frame', type: event.type });
    host.frames.push(event);
  };
  return host;
}

function send(host, text, options = {}) {
  return host.sessions.sendMessage(NOTE, text, { onEvent: host.onEvent, ...options });
}

/** Attach a settle flag without losing the result. */
function watch(promise) {
  const watched = { done: false, result: null };
  watched.promise = promise.then((result) => {
    watched.done = true;
    watched.result = result;
    return result;
  });
  return watched;
}

/* ① stale turn/end (seq <= startCursor, or no fresh turn/start) must not
 *    settle; the fresh turn-start/end must, keeping the existing frame shape. */
{
  const host = makeHost({ cursor: 10 });
  const watched = watch(send(host, 'first turn'));
  await tick(10);
  assert.equal(host.prompts.length, 1, 'the prompt must reach the fake Host');

  // A previous turn ends first (seq 9 <= startCursor 10) and its start arrives
  // too: both belong to the old turn and must be ignored without NDJSON noise.
  host.publish('turn/end', { reason: { kind: 'completed' } }, 9);
  host.publish('turn/start', { turn: 1 }, 8);
  await tick(10);
  assert.equal(watched.done, false, 'a stale turn/end must not settle the request');
  assert.equal(host.frames.some((frame) => frame.type === 'turn-end'), false, 'a stale turn/end must not emit turn-end');
  assert.equal(host.frames.some((frame) => frame.type === 'turn-start'), false, 'a stale turn/start must not arm/emit');

  // The fresh turn arrives: start arms, then live frames are forwarded as before.
  host.publish('turn/start', { turn: 2 }, 11);
  host.publish('tool/call', { callId: 'call-1', name: 'write_file', arguments: '{"path":"x"}' }, 12);
  host.publish('assistant/message', {
    message: { content: [{ type: 'text', text: 'Answer' }] },
    usage: { inputTokens: 7, outputTokens: 3 },
  }, 13);
  // Defensive stale seq: an old end at/below the cursor must stay ignored even
  // after the fresh start armed the request.
  host.publish('turn/end', { reason: { kind: 'completed' } }, 9);
  await tick(10);
  assert.equal(watched.done, false, 'a stale end after a fresh start must not settle');
  assert.equal(host.frames.some((frame) => frame.type === 'turn-end'), false);

  // Settle with the fresh end; a second event emitted after settlement is ignored.
  host.publish('turn/end', { reason: { kind: 'completed' } }, 14);
  host.publish('turn/end', { reason: { kind: 'failed' } }, 15);
  const result = await watched.promise;
  assert.equal(result.reason.kind, 'completed');
  assert.equal(result.toolCount, 1);
  assert.equal(result.usage.inputTokens, 7);
  // PT-16: `model` reports the optional note-assistant selection outcome
  // (null when no explicit model route is configured).
  assert.deepEqual(Object.keys(result).sort(), ['accepted', 'model', 'reason', 'toolCount', 'usage'], 'the public result shape must stay unchanged except the additive model outcome');
  assert.equal(result.model, null, 'no modelProvider configured -> model outcome is null');
  const turnEnds = host.frames.filter((frame) => frame.type === 'turn-end');
  assert.equal(turnEnds.length, 1, 'exactly one accepted turn-end frame');
  assert.equal(turnEnds[0].reason.kind, 'completed');
  assert.equal(turnEnds[0].toolCount, 1, 'turn-end keeps the live toolCount');
  assert.equal(turnEnds[0].usage.inputTokens, 7, 'turn-end keeps the live usage');
  const turnStarts = host.frames.filter((frame) => frame.type === 'turn-start');
  assert.equal(turnStarts.length, 1);
  assert.equal(turnStarts[0].turn, 2);
  const types = host.frames.map((frame) => frame.type);
  assert.ok(types.indexOf('turn-start') < types.indexOf('tool-call'));
  assert.ok(types.indexOf('tool-call') < types.indexOf('turn-end'));
  assert.ok(host.frames.some((frame) => frame.type === 'assistant-final' && frame.text === 'Answer'));
  // Ignore decisions are logged (not streamed).
  assert.ok(host.logs.some((line) => line.includes('ignoring stale turn/start')), host.logs.join('\n'));
  assert.ok(host.logs.some((line) => line.includes('ignoring stale turn/end')), host.logs.join('\n'));
  assert.ok(host.logs.some((line) => line.includes('ignoring turn/end after settle')), host.logs.join('\n'));
}

/* ② Host events without `seq` (older generation): attribution falls back to
 *    "a fresh turn/start must be seen"; a non-integer seq degrades the same. */
{
  const host = makeHost({ cursor: 10 });
  const watched = watch(send(host, 'legacy no-seq turn'));
  await tick(10);
  host.publish('turn/end', { reason: { kind: 'completed' } }); // no start yet -> ignore
  await tick(10);
  assert.equal(watched.done, false, 'a turn/end without a fresh turn/start must be ignored');
  assert.equal(host.frames.some((frame) => frame.type === 'turn-end'), false);
  host.publish('turn/start', { turn: 1 }, '11'); // non-integer seq -> no comparison, still a fresh start
  host.publish('turn/end', { reason: { kind: 'failed' } });
  const result = await watched.promise;
  assert.equal(result.reason.kind, 'failed');
  assert.equal(host.frames.filter((frame) => frame.type === 'turn-end').length, 1);
  assert.ok(host.frames.some((frame) => frame.type === 'turn-start' && frame.turn === 1));
}

/* ③ timeout: error frame first, then cancel, reason timeout; a late stale
 *    turn/end during the cancel await must not stream; failing cancel only logs. */
{
  const host = makeHost({
    cursor: 20,
    promptTimeoutMs: 25,
    cancel: async (fake) => {
      // A late old turn ends while cancel is in flight: the request already
      // converged, so this must not emit a turn-end frame.
      setTimeout(() => fake.publish('turn/end', { reason: { kind: 'completed' } }, 30), 5);
      await tick(10);
      return { accepted: true };
    },
  });
  const result = await send(host, 'timeout turn');
  assert.equal(result.reason.kind, 'timeout');
  assert.equal(host.cancels.length, 1);
  assert.equal(host.cancels[0].sessionId, SESSION_ID);
  assert.equal(host.frames.filter((frame) => frame.type === 'error').length, 1);
  assert.equal(host.frames.find((frame) => frame.type === 'error').message, 'note turn timed out');
  assert.equal(host.frames.some((frame) => frame.type === 'turn-end'), false, 'a late stale turn/end after timeout must not stream');
  const errorIndex = host.trace.findIndex((entry) => entry.kind === 'frame' && entry.type === 'error');
  const cancelIndex = host.trace.findIndex((entry) => entry.kind === 'cancel');
  assert.ok(errorIndex >= 0, 'the timeout error frame must be emitted');
  assert.ok(cancelIndex > errorIndex, 'cancel must be awaited after the error frame');
  assert.equal(host.sessions.isBusy(SESSION_ID), false, 'the timeout must release the busy lock');
  // The note session stays usable: the next turn settles normally and does not cancel.
  const watched = watch(send(host, 'after timeout'));
  await tick(10);
  host.publish('turn/start', { turn: 2 }, 31);
  host.publish('turn/end', { reason: { kind: 'completed' } }, 32);
  const followUp = await watched.promise;
  assert.equal(followUp.reason.kind, 'completed');
  assert.equal(host.cancels.length, 1, 'a normally settled follow-up turn must not cancel');
}

{
  const host = makeHost({
    cursor: 5,
    promptTimeoutMs: 15,
    cancel: async () => { throw new Error('mock cancel failure'); },
  });
  const result = await send(host, 'timeout with failing cancel');
  assert.equal(result.reason.kind, 'timeout', 'a cancel failure must not change the timeout reason');
  assert.equal(host.cancels.length, 1, 'the timeout still attempted the cancel');
  assert.ok(host.frames.some((frame) => frame.type === 'error' && frame.message === 'note turn timed out'));
  assert.ok(host.logs.some((line) => line.includes('cancel after timeout failed')), host.logs.join('\n'));
}

/* ④ caller abort still cancels the Host turn; the request settles as aborted. */
{
  const host = makeHost({ cursor: 5 });
  const abort = new AbortController();
  const turn = send(host, 'abort turn', { signal: abort.signal });
  await tick(10);
  assert.equal(host.prompts.length, 1);
  abort.abort();
  const result = await turn;
  assert.equal(result.reason.kind, 'aborted');
  assert.equal(result.reason.cancel, 'caller');
  assert.equal(host.cancels.length, 1, 'abort must cancel the Host turn');
  assert.equal(host.cancels[0].sessionId, SESSION_ID);
  assert.equal(host.sessions.isBusy(SESSION_ID), false);
  const frameCount = host.frames.length;
  host.publish('turn/end', { reason: { kind: 'completed' } }, 6);
  assert.equal(host.frames.length, frameCount, 'nothing may stream after the request settled');
  assert.equal(host.frames.some((frame) => frame.type === 'turn-end'), false);
}

/* ⑤ transcript strip: every subset/order of the injected context blocks is
 *    cut at `\n[user-message]\n`; real user text is never mis-stripped. */
{
  const host = makeHost();
  const cases = [
    {
      name: 'skill+graph+article+edge+attachments+evidence in contract order',
      raw: '[skill-context]\nmode: code\n---\n[graph-context]\n父节点: root\n---\n[article-context]\n文档: paper\n---\n[edge-context]\n来源: edge.selection\n引用: hello\n---\n[attachments-context]\n- a.txt\n---\n[evidence-context]\n[ev:e1]\n[user-message]\nAll six contexts',
      expected: 'All six contexts',
    },
    { name: 'article only (PT-15)', raw: '[article-context]\n文档: paper\n[user-message]\nAfter article', expected: 'After article' },
    { name: 'attachments only (PT-15)', raw: '[attachments-context]\n- a.txt\n[user-message]\nAfter attachments', expected: 'After attachments' },
    { name: 'article+attachments (PT-15)', raw: '[article-context]\narticle\n---\n[attachments-context]\nattachments\n[user-message]\nAfter article attachments', expected: 'After article attachments' },
    { name: 'skill+graph (no edge/evidence)', raw: '[skill-context]\nskill\n---\n[graph-context]\ngraph\n[user-message]\nAfter skill graph', expected: 'After skill graph' },
    { name: 'graph+edge (no skill/evidence)', raw: '[graph-context]\ngraph\n---\n[edge-context]\nedge\n[user-message]\nAfter graph edge', expected: 'After graph edge' },
    { name: 'edge only', raw: '[edge-context]\n来源: seed\n引用: hello\n[user-message]\nAfter edge only', expected: 'After edge only' },
    { name: 'edge+evidence', raw: '[edge-context]\nedge\n---\n[evidence-context]\n[ev:e2]\n[user-message]\nAfter edge evidence', expected: 'After edge evidence' },
    { name: 'evidence only', raw: '[evidence-context]\n[ev:e1]\n[user-message]\nAfter evidence only', expected: 'After evidence only' },
    { name: 'reordered edge/skill/evidence', raw: '[edge-context]\nedge\n---\n[skill-context]\nskill\n---\n[evidence-context]\nev\n[user-message]\nReordered blocks', expected: 'Reordered blocks' },
    { name: 'multibyte context', raw: '[edge-context]\n引用: “中文”\n[user-message]\n中文提示', expected: '中文提示' },
    { name: 'prefix cut only, user text keeps literals', raw: '[skill-context]\nskill\n---\n[edge-context]\nedge\n[user-message]\nKeep [edge-context] literal inside the prompt', expected: 'Keep [edge-context] literal inside the prompt' },
    { name: 'real user text starting with [edge-context] but no marker', raw: '[edge-context] is a literal phrase I typed', expected: '[edge-context] is a literal phrase I typed' },
    { name: 'real user text starting with [graph-context] but no marker', raw: '[graph-context]\nno marker here', expected: '[graph-context]\nno marker here' },
    { name: 'marker without a known prefix', raw: 'Intro paragraph\n[user-message]\nbody', expected: 'Intro paragraph\n[user-message]\nbody' },
    { name: 'unknown prefix is not stripped', raw: '[runtime-context]\nrt\n[user-message]\nNot ours', expected: '[runtime-context]\nrt\n[user-message]\nNot ours' },
    { name: 'plain user prompt', raw: 'Just a question about [ev:e1]', expected: 'Just a question about [ev:e1]' },
  ];
  let seq = 0;
  for (const entry of cases) {
    host.durable.push({
      type: 'event',
      event: { type: 'user/message', data: { content: [{ type: 'text', text: entry.raw }], source: { kind: 'user' } }, seq: seq += 1, time: Date.now() },
    });
    host.durable.push({
      type: 'event',
      event: { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'ok' }] } }, seq: seq += 1, time: Date.now() },
    });
  }
  const transcript = await host.sessions.transcript({ sessionId: host.sessionId });
  assert.equal(transcript.exists, true);
  const userTexts = transcript.messages.filter((message) => message.role === 'user').map((message) => message.text);
  assert.deepEqual(userTexts, cases.map((entry) => entry.expected), 'transcript user bubbles must carry only the real prompt');
  for (const [index, entry] of cases.entries()) {
    if (entry.expected === entry.raw) continue; // real user text is intentionally untouched
    for (const name of ['skill-context', 'graph-context', 'article-context', 'edge-context', 'attachments-context', 'evidence-context']) {
      assert.equal(userTexts[index].startsWith(`[${name}]`), false, `no stripped bubble may keep [${name}]`);
    }
  }
}

/* ⑥ A Host whose state() cursor and live event seq are not comparable (a
 *    legacy/mocked transport that restarts seq numbering) degrades to the
 *    turn/start gate instead of mistaking every fresh turn for stale. */
{
  const host = makeHost({ cursor: 401 });
  const watched = watch(send(host, 'restarted seq space'));
  await tick(10);
  host.publish('request/header', { header: { tools: [] } }, 12);
  host.publish('turn/start', { turn: 1 }, 13);
  host.publish('turn/end', { reason: { kind: 'completed' } }, 18);
  const result = await watched.promise;
  assert.equal(result.reason.kind, 'completed', 'a non-comparable cursor must not make the fresh turn look stale');
  assert.equal(host.frames.filter((frame) => frame.type === 'turn-end').length, 1);
  assert.ok(host.logs.some((line) => line.includes('is not comparable with live seq')), host.logs.join('\n'));
}

/* A Host without a readable cursor (no state/inspect/events): startCursor is
 * null and only a fresh turn/start arms the request. */
{
  const host = makeHost({ cursorApi: false, historyApi: false });
  const watched = watch(send(host, 'no cursor host'));
  await tick(10);
  host.publish('turn/end', { reason: { kind: 'completed' } });
  await tick(5);
  assert.equal(watched.done, false, 'without a cursor the pre-start turn/end is still ignored');
  host.publish('turn/start', { turn: 1 });
  host.publish('turn/end', { reason: { kind: 'completed' } });
  const result = await watched.promise;
  assert.equal(result.reason.kind, 'completed');
  assert.equal(host.frames.filter((frame) => frame.type === 'turn-end').length, 1);
}

/* PT-16: the configured note-assistant model is applied through
 * `sessionController.selectModel` once per distinct selection; the same
 * selection is cached, a changed one is re-applied, and a rejection is reported
 * on the result without failing the turn. */
{
  const host = makeHost({ cursor: 10 });
  let seq = 11;
  host.promptImpl = async () => {
    const startSeq = seq++;
    const endSeq = seq++;
    setTimeout(() => {
      host.publish('turn/start', { turn: 1 }, startSeq);
      host.publish('turn/end', { reason: { kind: 'completed' } }, endSeq);
    }, 0);
    return { accepted: true };
  };
  let selection = { provider: 'mock-provider', model: 'mock-model', reasoningEffort: 'low' };
  const first = await send(host, 'turn with model', { modelProvider: async () => selection });
  assert.equal(first.reason.kind, 'completed');
  assert.equal(host.modelSelections.length, 1, 'the configured model must be selected once');
  assert.deepEqual(host.modelSelections[0], {
    sessionId: host.sessionId,
    provider: 'mock-provider',
    model: 'mock-model',
    reasoningEffort: 'low',
  });
  assert.equal(first.model.applied, true);
  assert.equal(first.model.selection.model, 'mock-model');

  // Same selection: cached, no second Host call.
  const second = await send(host, 'turn again', { modelProvider: async () => selection });
  assert.equal(host.modelSelections.length, 1, 'an unchanged selection must not be re-sent');
  assert.equal(second.model.cached, true);

  // Changed selection: applied again.
  selection = { provider: 'mock-provider', model: 'mock-model-2', reasoningEffort: '' };
  const third = await send(host, 'turn with another model', { modelProvider: async () => selection });
  assert.equal(host.modelSelections.length, 2);
  assert.equal(host.modelSelections[1].model, 'mock-model-2');
  assert.equal(host.modelSelections[1].reasoningEffort, undefined, 'an empty effort must be omitted');
  assert.equal(third.model.applied, true);

  // Rejection: the turn still completes and the outcome carries the error.
  host.selectModelImpl = async () => { throw new Error('session/model-unavailable: mock'); };
  selection = { provider: 'mock-provider', model: 'unavailable-model', reasoningEffort: '' };
  const fourth = await send(host, 'turn after a rejected model', { modelProvider: async () => selection });
  assert.equal(fourth.reason.kind, 'completed', 'a model-selection failure must not fail the turn');
  assert.equal(fourth.model.applied, false);
  assert.ok(String(fourth.model.error).includes('model-unavailable'), fourth.model.error);
  assert.ok(host.logs.some((line) => line.includes('model selection failed')));
}

/* PT-16: the turn timeout may be a getter so Model settings changes apply
 * without recreating the service; an expired getter still emits error+cancel. */
{
  const host = makeHost({ promptTimeoutMs: () => 25 });
  const watched = watch(send(host, 'slow turn'));
  await tick(120);
  const result = await watched.promise;
  assert.equal(result.reason.kind, 'timeout');
  assert.equal(host.frames.filter((frame) => frame.type === 'error').length, 1);
  assert.equal(host.cancels.length, 1, 'a timed-out turn is cancelled through the Host');
}

console.log('test_note_sessions: PASS (stale turn/end + stale turn/start attribution, fresh turn settles, no-seq legacy fallback, timeout error-then-cancel/late-event/failure-log, abort cancel, composed context-prefix strip (skill/graph/edge/evidence any subset/order + real-user-text boundaries), non-comparable cursor fallback, cursor-less fallback, PT-16 note model selection apply/cache/reapply/rejection + getter timeout)');
process.exit(0);
