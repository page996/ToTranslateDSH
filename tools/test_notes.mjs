/**
 * B4/B8 mocked tests for the note store + note session bridge.
 * Never touches real Host sessions; the fake ctx implements only the public
 * methods the modules use. B8 also covers skill-context injection events.
 *
 *   node tools/test_notes.mjs
 */
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createNoteStore, MAX_AUTO_TITLE_CHARS, singleLineTitle } from '../lib/notes-store.js';
import { createNoteSessions } from '../lib/note-sessions.js';
import { createSkillStore } from '../lib/skill-store.js';
import { buildSkillContext } from '../lib/skills.js';

const pluginDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'pt-notes-'));
const docDir = path.join(root, 'doc-0123456789ab');
await fsp.mkdir(docDir, { recursive: true });

const store = createNoteStore({ resolveDocDir: async () => docDir, log: () => {} });
const rootNote = await store.createRoot('doc-0123456789ab', { title: '第一篇随笔', seed: { quote: 'hello', page: 1 } });
assert.ok(rootNote.id.startsWith('root-'));
assert.ok(rootNote.sessionId.startsWith('note-'));
const rootFile = path.join(docDir, 'notes', rootNote.id, 'root.json');
const rootJson = JSON.parse(await fsp.readFile(rootFile, 'utf8'));
assert.equal(rootJson.id, rootNote.id);
assert.equal(rootJson.sessionId, rootNote.sessionId);
assert.ok(await fsp.stat(path.join(docDir, 'notes', rootNote.id, 'nodes')).then((stat) => stat.isDirectory()));

const childNote = await store.createNode('doc-0123456789ab', {
  rootId: rootNote.id,
  parentId: rootNote.id,
  title: '选中句',
  seed: { quote: 'a quoted sentence', sentenceIds: ['s0001'], pairId: 'p0001', blockId: 'b0017', blockIds: ['b0017', 'b0018'] },
  edge: { type: 'selection', payload: { quote: 'a quoted sentence', pairId: 'p0001' } },
});
assert.ok(childNote.id.startsWith('note-'));
const childFile = path.join(docDir, 'notes', rootNote.id, 'nodes', `${childNote.id}.json`);
const childJson = JSON.parse(await fsp.readFile(childFile, 'utf8'));
assert.equal(childJson.edge.type, 'selection');
assert.equal(childJson.edge.payload.pairId, 'p0001');
// PT-15: explicit block references survive seed sanitisation so the article
// tools can resolve the node's exact source slice.
assert.equal(childJson.seed.blockId, 'b0017');
assert.deepEqual(childJson.seed.blockIds, ['b0017', 'b0018']);
assert.notEqual(childJson.sessionId, rootJson.sessionId);

const listed = await store.list('doc-0123456789ab');
assert.equal(listed.roots.length, 1);
assert.equal(listed.roots[0].nodes.length, 1);
assert.equal(listed.roots[0].nodes[0].id, childNote.id);

const detail = await store.get('doc-0123456789ab', rootNote.id);
assert.equal(detail.kind, 'root');
assert.equal(detail.nodes.length, 1);
const located = await store.locate('doc-0123456789ab', childNote.id);
assert.equal(located.rootId, rootNote.id);
assert.equal(located.sessionId, childNote.sessionId);
assert.ok(located.rootDir.endsWith(rootNote.id));

await assert.rejects(() => store.get('doc-0123456789ab', '../escape'), /invalid note id/);
await assert.rejects(() => store.createNode('doc-0123456789ab', { rootId: 'root-missing' }), (error) => error.status === 404);

/* --------------------------------------------------- fake Host for sessions */

const events = [];
let sessionExists = false;
let createdSessions = [];
let policies = [];
let cancelled = [];
let promptCalls = [];
const hostListeners = [];
let streamListeners = [];

function fakeAgent(sessionId) {
  return {
    id: sessionId,
    ctx: {
      tools: {
        register(definition) {
          registeredTools.push(definition.name);
          return () => {};
        },
      },
      on(name, fn) {
        if (name === 'agent/assistant-stream') streamListeners.push(fn);
        return () => { streamListeners = streamListeners.filter((item) => item !== fn); };
      },
    },
  };
}

const registeredTools = [];

function fakeNotFound(sessionId) {
  const error = new Error(`session "${sessionId}" not found`);
  error.code = 'session/not-found';
  return error;
}

function sessionIdOf(request) {
  if (request?.address && typeof request.address === 'object' && request.address.sessionId) {
    return String(request.address.sessionId);
  }
  return String(request?.sessionId ?? '');
}

/**
 * PT-08 revise: mimic the current Host `events()` page: chronological records
 * `{type:'event', event}` for the newest `maxMessages` user/assistant messages,
 * cut at the oldest message of the page, plus `hasMore` for the older log.
 */
function fakeHistoryPage(request) {
  const maxMessages = Number.isSafeInteger(request?.maxMessages) && request.maxMessages > 0 ? request.maxMessages : 50;
  const end = Number.isSafeInteger(request?.beforeSeq) ? Math.min(request.beforeSeq, events.length) : events.length;
  let count = 0;
  let cut = 0;
  for (let index = end - 1; index >= 0; index -= 1) {
    const type = events[index].type;
    if (type !== 'user/message' && type !== 'assistant/message') continue;
    count += 1;
    if (count >= maxMessages) {
      cut = index;
      break;
    }
  }
  return {
    cursor: events.length ? events[events.length - 1].seq : -1,
    records: events.slice(cut, end).map((event) => ({ type: 'event', event })),
    hasMore: cut > 0,
  };
}

// Current Host surface: `state()` + `events()`, NO `inspect()`. This is the real
// @deepseek-ai/dsh-api-session-controller shape that broke the old inspect()
// read; the legacy inspect-only fallback is covered later by `legacySc`.
const fakeSc = {
  async state(request) {
    const sessionId = sessionIdOf(request);
    if (!sessionExists) throw fakeNotFound(sessionId);
    return {
      cursor: events.length ? events[events.length - 1].seq : -1,
      active: false,
      running: false,
      queue: null,
      pendingInput: [],
    };
  },
  async events(request) {
    const sessionId = sessionIdOf(request);
    if (!sessionExists) throw fakeNotFound(sessionId);
    return fakeHistoryPage(request);
  },
  async create(request) {
    createdSessions.push(request);
    sessionExists = true;
    return { sessionId: request.sessionId, agentPreset: request.agentPreset };
  },
  async resolveAgent(sessionId) {
    return { agent: fakeAgent(String(sessionId)) };
  },
  async prompt(request, signal) {
    promptCalls.push({ request, aborted: signal?.aborted });
    // Simulate the Host emitting events for this prompt after admission.
    setTimeout(() => {
      const session = { id: request.sessionId };
      const emit = (type, data) => {
        const event = { type, data, seq: events.length, time: Date.now() };
        events.push(event);
        for (const listener of hostListeners) listener(session, event);
      };
      streamListeners.forEach((fn) => fn({
        agent: { id: request.sessionId },
        frame: { type: 'chunk', chunk: { type: 'text-delta', text: 'Hel' } },
      }));
      streamListeners.forEach((fn) => fn({
        agent: { id: request.sessionId },
        frame: { type: 'chunk', chunk: { type: 'text-delta', text: 'lo' } },
      }));
      emit('request/header', {
        header: { tools: [{ name: 'web_search' }, { name: 'read_file' }, { name: 'write_file' }], config: { provider: 'fake', model: 'fake-1' } },
      });
      emit('turn/start', { turn: 1 });
      emit('user/message', { content: [{ type: 'text', text: request.content[0].text }] });
      // PT-08 §H3: the Host records todo_write as a durable `todo/write`
      // snapshot between turn start and the first tool call.
      emit('todo/write', {
        todos: [
          { content: 'write the mock test', status: 'in_progress' },
          { content: 'report the result', status: 'pending' },
        ],
      });
      emit('tool/call', { callId: 'call-1', name: 'write_file', arguments: '{"path":"x.txt"}' });
      emit('tool/result', { message: { toolCallId: 'call-1', content: [{ type: 'text', text: 'ok' }], isError: false } });
      emit('assistant/message', { message: { content: [{ type: 'text', text: 'Hello' }] }, usage: { inputTokens: 5, outputTokens: 2 } });
      emit('turn/end', { reason: { kind: 'completed' } });
    }, 5);
    return { accepted: true };
  },
  cancel(request) {
    cancelled.push(request);
    return { accepted: true };
  },
};

const fakeCtx = {
  get(name) {
    if (name === 'sessionController') return fakeSc;
    if (name === 'approval') {
      return { setPolicy(agent, policy) { policies.push({ sessionId: agent.id, policy }); } };
    }
    return undefined;
  },
  on(name, fn) {
    if (name === 'session/event') {
      hostListeners.push(fn);
      return () => { const index = hostListeners.indexOf(fn); if (index >= 0) hostListeners.splice(index, 1); };
    }
    return () => {};
  },
};

const sessions = createNoteSessions({ ctx: fakeCtx, log: () => {} });

const streamed = [];
const result = await sessions.sendMessage(
  { sessionId: rootNote.sessionId, cwd: path.join(docDir, 'notes', rootNote.id) },
  'Please write a file.',
  { onEvent: (event) => streamed.push(event) },
);
assert.equal(createdSessions.length, 1, 'new note must create exactly one session');
assert.equal(createdSessions[0].agentPreset, 'standard');
assert.equal(createdSessions[0].cwd, path.join(docDir, 'notes', rootNote.id));
assert.deepEqual(policies, [{ sessionId: rootNote.sessionId, policy: 'never' }]);
assert.equal(promptCalls.length, 1);
assert.equal(promptCalls[0].request.mode, 'queue');
assert.equal(promptCalls[0].request.content[0].type, 'text');
assert.equal(result.reason.kind, 'completed');
assert.equal(result.toolCount, 1);
assert.ok(result.usage.inputTokens === 5);
// PT-08 revise: existence now comes from the passive state() API (the real Host
// has no inspect()). The fake intentionally exposes no inspect(), so a non-null
// result proves the new state() path is the one in use.
const inspectedRoot = await sessions.inspect(rootNote.sessionId);
assert.ok(inspectedRoot, 'state() must report the live note session as existing');
assert.equal(typeof inspectedRoot.state, 'object');
assert.equal(inspectedRoot.state.active, false);
assert.equal(inspectedRoot.state.running, false);
assert.equal(inspectedRoot.cursor, events[events.length - 1].seq);

const types = streamed.map((event) => event.type);
assert.ok(types.includes('session'));
assert.ok(types.includes('accepted'));
assert.ok(types.includes('text-delta'));
assert.ok(types.includes('request-header'));
assert.ok(types.includes('tool-call'));
assert.ok(types.includes('tool-result'));
assert.ok(types.includes('assistant-final'));
assert.ok(types.includes('turn-end'));
assert.ok(types.includes('turn-start'), 'the live stream must forward turn-start');
assert.ok(types.includes('todo-write'), 'the live stream must forward Host todo/write snapshots');
const headerEvent = streamed.find((event) => event.type === 'request-header');
assert.equal(headerEvent.toolCount, 3);
assert.deepEqual(headerEvent.tools, ['web_search', 'read_file', 'write_file']);
const deltas = streamed.filter((event) => event.type === 'text-delta').map((event) => event.text).join('');
assert.equal(deltas, 'Hello');
// PT-08 §H3: the live todo-write event carries exactly the durable list and
// keeps the Host event order (turn-start -> todo-write -> tool-call).
const todoEvent = streamed.find((event) => event.type === 'todo-write');
assert.deepEqual(todoEvent.todos, [
  { content: 'write the mock test', status: 'in_progress' },
  { content: 'report the result', status: 'pending' },
]);
const liveTypes = streamed.map((event) => event.type);
assert.ok(liveTypes.indexOf('turn-start') < liveTypes.indexOf('todo-write'));
assert.ok(liveTypes.indexOf('todo-write') < liveTypes.indexOf('tool-call'));

// Second prompt reuses the live session (no second create) and starts a new turn.
events.length = 0;
sessionExists = true;
const result2 = await sessions.sendMessage(
  { sessionId: rootNote.sessionId, cwd: path.join(docDir, 'notes', rootNote.id) },
  'Again.',
  { onEvent: () => {} },
);
assert.equal(createdSessions.length, 1, 'session must be reused');
assert.equal(result2.reason.kind, 'completed');

// Busy lock: a concurrent prompt is rejected while the first is running.
let releasePrompt;
const originalPrompt = fakeSc.prompt;
fakeSc.prompt = (request, signal) => new Promise((resolve) => { releasePrompt = () => resolve(originalPrompt(request, signal)); });
const pending = sessions.sendMessage(
  { sessionId: rootNote.sessionId, cwd: path.join(docDir, 'notes', rootNote.id) },
  'First slow prompt.',
  { onEvent: () => {} },
);
await new Promise((resolve) => setTimeout(resolve, 20));
assert.equal(sessions.isBusy(rootNote.sessionId), true, 'busy lock must be visible while generating');
await assert.rejects(
  () => sessions.sendMessage(
    { sessionId: rootNote.sessionId, cwd: path.join(docDir, 'notes', rootNote.id) },
    'Second concurrent prompt.',
    { onEvent: () => {} },
  ),
  (error) => error.status === 409,
);
releasePrompt();
await pending;
fakeSc.prompt = originalPrompt;

// Delete the fake session so the stop path cancels an active turn.
const stopResult = await sessions.stop({ sessionId: rootNote.sessionId });
assert.equal(stopResult.stopped, true);
assert.ok(cancelled.some((request) => request.sessionId === rootNote.sessionId));

// Transcript derives messages from the authoritative session log. Host-injected
// context (runtime/skill/time) must not appear as user bubbles; only source.kind
// === 'user' messages are real prompts.
events.unshift(
  { type: 'user/message', data: { content: [{ type: 'text', text: '<runtime-context>ignore me</runtime-context>' }], source: { kind: 'system-prompt' } }, seq: 100, time: Date.now() },
  { type: 'user/message', data: { content: [{ type: 'text', text: '<time-context>09:00</time-context>' }], source: { kind: 'system-prompt' } }, seq: 101, time: Date.now() },
  { type: 'user/message', data: { content: [{ type: 'text', text: 'Again.' }], source: { kind: 'user' } }, seq: 102, time: Date.now() },
);
const transcript = await sessions.transcript({ sessionId: rootNote.sessionId });
assert.equal(transcript.exists, true);
const roles = transcript.messages.map((message) => message.role);
assert.ok(roles.includes('user'));
assert.ok(roles.includes('assistant'));
assert.ok(roles.includes('tool-call'));
assert.ok(roles.includes('tool'));
assert.ok(roles.includes('todo'), 'transcript must expose todo snapshots as role:"todo"');
// PT-08 §H3: the transcript keeps the todo snapshot payload/order/seq/time.
const todoIndex = transcript.messages.findIndex((message) => message.role === 'todo');
const toolCallIndex = transcript.messages.findIndex((message) => message.role === 'tool-call');
assert.ok(todoIndex >= 0 && todoIndex < toolCallIndex, 'the todo snapshot must stay before the tool call it plans');
const transcriptTodo = transcript.messages[todoIndex];
assert.deepEqual(transcriptTodo.todos, [
  { content: 'write the mock test', status: 'in_progress' },
  { content: 'report the result', status: 'pending' },
]);
assert.equal(Number.isInteger(transcriptTodo.seq), true);
assert.ok(transcriptTodo.time != null);
// The todo entry is its own role: it must not smuggle raw text into user bubbles.
assert.equal(Object.hasOwn(transcriptTodo, 'text'), false);
assert.ok(transcript.messages.some((message) => message.role === 'assistant' && message.text === 'Hello'));
const userTexts = transcript.messages.filter((message) => message.role === 'user').map((message) => message.text);
assert.ok(userTexts.includes('Again.'));
assert.ok(userTexts.includes('First slow prompt.'));
assert.ok(!userTexts.some((text) => text.includes('runtime-context') || text.includes('time-context')));
assert.equal(userTexts.length, 2);
// callId-independent data shape: tool/call and tool/result are normalized from
// their own fields and kept in event order, not paired by a matching callId
// (the UI pairs them by position).
events.push(
  { type: 'tool/call', data: { callId: 'call-gamma', name: 'read_file', arguments: '{"path":"a.md"}' }, seq: 400, time: Date.now() },
  { type: 'tool/result', data: { message: { toolCallId: 'call-unrelated', content: [{ type: 'text', text: 'FILE-BODY' }], isError: true } }, seq: 401, time: Date.now() },
);
const shapeTranscript = await sessions.transcript({ sessionId: rootNote.sessionId });
const shapeCall = shapeTranscript.messages.find((message) => message.role === 'tool-call' && message.name === 'read_file');
const shapeResult = shapeTranscript.messages.find((message) => message.role === 'tool' && message.text === 'FILE-BODY');
assert.ok(shapeCall, 'tool/call must be mapped without a matching callId');
assert.equal(shapeCall.arguments, '{"path":"a.md"}');
assert.ok(shapeResult, 'tool/result must be mapped without a matching callId');
assert.equal(shapeResult.isError, true);
assert.ok(shapeTranscript.messages.indexOf(shapeCall) < shapeTranscript.messages.indexOf(shapeResult));

// Validation: empty message and unknown note paths.
// B5 hooks: graph context is actually injected into the prompt and scope-local
// graph tools are registered on this agent only.
const contextEvents = [];
const childResult = await sessions.sendMessage(
  { sessionId: childNote.sessionId, cwd: path.join(docDir, 'notes', rootNote.id) },
  'Explain the parent context.',
  {
    onEvent: (event) => contextEvents.push(event),
    contextProvider: async () => ({ text: '[graph-context]\n父节点: 第一篇随笔\n引用: hello', bytes: 40 }),
    toolProvider: async () => [
      { name: 'graph_patch', description: 'patch', parameters: {}, output: { schema: {}, render: () => [] }, execute: async () => ({ ok: true }) },
      { name: 'graph_query', description: 'query', parameters: {}, output: { schema: {}, render: () => [] }, execute: async () => ({}) },
    ],
  },
);
assert.equal(childResult.reason.kind, 'completed');
assert.deepEqual(registeredTools.sort(), ['graph_patch', 'graph_query']);
assert.ok(contextEvents.some((event) => event.type === 'graph-context'));
const injectedCall = promptCalls[promptCalls.length - 1];
assert.ok(injectedCall.request.content[0].text.startsWith('[graph-context]'));
assert.ok(injectedCall.request.content[0].text.includes('父节点: 第一篇随笔'));
assert.ok(injectedCall.request.content[0].text.includes('[user-message]\nExplain the parent context.'));
// Graph context prefixes are stripped from the transcript bubble text.
events.push({
  type: 'user/message',
  data: { content: [{ type: 'text', text: '[graph-context]\n父节点: 第一篇随笔\n[user-message]\nReal prompt after context' }], source: { kind: 'user' } },
  seq: 200,
  time: Date.now(),
});
const injectedTranscript = await sessions.transcript({ sessionId: childNote.sessionId });
assert.ok(injectedTranscript.messages.some((message) => message.role === 'user' && message.text === 'Real prompt after context'));
assert.ok(!injectedTranscript.messages.some((message) => message.role === 'user' && message.text.includes('graph-context')));

// B8: a context provider may return `{text, bytes, events}`; the skill-context
// event must be emitted (before `session`) with the exact injected text/bytes,
// and base-vs-workflow selection must follow the note turn mode.
const skillsRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'pt-notes-skills-'));
const skillStore = createSkillStore({
  dir: path.join(skillsRoot, 'skills'),
  seedDir: path.join(pluginDir, 'skills'),
  log: () => {},
});
await skillStore.initialize();
const baseSkill = await skillStore.create({
  id: 'test-base',
  title: 'Test base',
  scope: 'base',
  order: 0,
  content: 'BASE-INJECTED-CONTENT',
});
const rootNoteArg = { sessionId: rootNote.sessionId, cwd: path.join(docDir, 'notes', rootNote.id) };
// The real host provider wraps the injected block in the NDJSON event shape.
const skillProvider = (context) => async () => ({
  text: context.text,
  bytes: context.bytes,
  events: [{
    type: 'skill-context',
    mode: context.mode,
    skills: context.skills,
    bytes: context.bytes,
    text: context.text,
    budget: context.budget,
  }],
});

// chat mode: only the base skill is injected, no graph-context fallback event.
const chatContext = await buildSkillContext(skillStore, { mode: 'chat' });
const chatEvents = [];
const chatTurn = await sessions.sendMessage(rootNoteArg, 'Chat turn with skills.', {
  onEvent: (event) => chatEvents.push(event),
  contextProvider: skillProvider(chatContext),
});
assert.equal(chatTurn.reason.kind, 'completed');
const chatTypes = chatEvents.map((event) => event.type);
const chatSkillEvent = chatEvents.find((event) => event.type === 'skill-context');
assert.ok(chatSkillEvent, 'chat mode must emit a skill-context event');
assert.ok(!chatTypes.includes('graph-context'), 'provided context events replace the graph-context fallback');
assert.ok(chatTypes.indexOf('skill-context') < chatTypes.indexOf('session'), 'skill-context must precede session');
assert.equal(chatSkillEvent.mode, 'chat');
assert.deepEqual(chatSkillEvent.skills.map((entry) => entry.id), ['test-base']);
assert.equal(chatSkillEvent.text, chatContext.text);
assert.equal(chatSkillEvent.text.startsWith('[skill-context]'), true);
assert.ok(chatSkillEvent.text.includes('BASE-INJECTED-CONTENT'));
assert.ok(!chatSkillEvent.text.includes('delivery-base'), 'workflow skills must not be injected in chat mode');
assert.equal(chatSkillEvent.bytes, Buffer.byteLength(chatContext.text, 'utf8'));
assert.equal(chatSkillEvent.bytes, chatContext.bytes);
// PT-07 §B1: injection has no character budget (maxChars 0 = unlimited).
assert.equal(chatSkillEvent.budget.maxChars, 0);
assert.equal(chatSkillEvent.budget.unlimited, true);
assert.equal(chatSkillEvent.budget.clipped, false);
assert.equal(chatSkillEvent.budget.usedChars, chatContext.text.length);
const chatPrompt = promptCalls[promptCalls.length - 1].request.content[0].text;
assert.ok(chatPrompt.startsWith('[skill-context]'));
assert.ok(chatPrompt.includes('[user-message]\nChat turn with skills.'));

// code mode: base + every enabled workflow seed, still reporting exact bytes.
const codeContext = await buildSkillContext(skillStore, { mode: 'code' });
assert.ok(codeContext.text.includes('delivery-base'));
assert.ok(codeContext.text.length > chatContext.text.length);
assert.equal(codeContext.budget.maxChars, 0);
assert.equal(codeContext.budget.unlimited, true);
assert.equal(codeContext.budget.clipped, false);
const codeEvents = [];
const codeTurn = await sessions.sendMessage(rootNoteArg, 'Code turn with skills.', {
  onEvent: (event) => codeEvents.push(event),
  contextProvider: skillProvider(codeContext),
});
assert.equal(codeTurn.reason.kind, 'completed');
const codeSkillEvent = codeEvents.find((event) => event.type === 'skill-context');
assert.ok(codeSkillEvent);
assert.equal(codeSkillEvent.mode, 'code');
assert.ok(codeSkillEvent.skills.some((entry) => entry.id === baseSkill.id && entry.scope === 'base'));
assert.ok(codeSkillEvent.skills.some((entry) => entry.id === 'delivery-base' && entry.scope === 'workflow'));
assert.equal(codeSkillEvent.bytes, Buffer.byteLength(codeContext.text, 'utf8'));
const codePrompt = promptCalls[promptCalls.length - 1].request.content[0].text;
assert.ok(codePrompt.startsWith('[skill-context]'));
assert.ok(codePrompt.includes('[user-message]\nCode turn with skills.'));

// explicit workflow skill: the workflow tier narrows to that one skill only.
const explicitContext = await buildSkillContext(skillStore, { mode: 'code', skill: 'docs-owner' });
assert.ok(explicitContext.text.includes('docs-owner'));
assert.ok(!explicitContext.text.includes('## Skill: delivery-build (workflow)'));
const explicitEvents = [];
await sessions.sendMessage(rootNoteArg, 'Explicit skill turn.', {
  onEvent: (event) => explicitEvents.push(event),
  contextProvider: skillProvider(explicitContext),
});
const explicitEvent = explicitEvents.find((event) => event.type === 'skill-context');
assert.deepEqual(explicitEvent.skills.map((entry) => entry.id), ['test-base', 'docs-owner']);

// PT-07 §B1: a skill larger than the old 24000-char content cap is created and
// injected in full; the reported bytes/budget stay honest and unlimited.
const largeTail = 'LARGE-BASE-TAIL';
const largeBase = await skillStore.create({
  id: 'test-large-base',
  title: 'Large base',
  scope: 'base',
  order: 9,
  content: `${'L'.repeat(30000)}${largeTail}`,
});
const largeContext = await buildSkillContext(skillStore, { mode: 'chat' });
assert.ok(largeContext.text.endsWith(largeTail), 'a >24000-char skill must be injected in full');
assert.ok(largeContext.text.length > 24000);
assert.equal(largeContext.budget.maxChars, 0);
assert.equal(largeContext.budget.clipped, false);
assert.equal(largeContext.budget.unlimited, true);
assert.equal(largeContext.bytes, Buffer.byteLength(largeContext.text, 'utf8'));
assert.ok(largeContext.skills.some((entry) => entry.id === largeBase.id && entry.chars > 30000));
const largeEvents = [];
await sessions.sendMessage(rootNoteArg, 'Large skill turn.', {
  onEvent: (event) => largeEvents.push(event),
  contextProvider: skillProvider(largeContext),
});
const largeEvent = largeEvents.find((event) => event.type === 'skill-context');
assert.ok(largeEvent, 'the large-skill turn must emit a skill-context event');
assert.equal(largeEvent.text, largeContext.text);
assert.equal(largeEvent.bytes, Buffer.byteLength(largeContext.text, 'utf8'));
assert.equal(largeEvent.budget.maxChars, 0);
assert.equal(largeEvent.budget.usedChars, largeContext.text.length);

// transcript strip: the injected skill block must not show as a user bubble.
events.push({
  type: 'user/message',
  data: {
    content: [{ type: 'text', text: '[skill-context]\nmode: code\nbase: test-base\n[user-message]\nReal prompt after skill context' }],
    source: { kind: 'user' },
  },
  seq: 300,
  time: Date.now(),
});
const skillTranscript = await sessions.transcript({ sessionId: rootNote.sessionId });
assert.ok(skillTranscript.messages.some((message) => message.role === 'user' && message.text === 'Real prompt after skill context'));
assert.ok(!skillTranscript.messages.some((message) => message.role === 'user' && message.text.includes('skill-context')));

// PT-13 §3: the combined skill -> graph -> edge -> evidence prefix (the order
// index.js joins the blocks in) must also be stripped completely, and a prompt
// that starts with the edge block alone must strip too (hasContextPrefix must
// include `[edge-context]`, task A).
events.push({
  type: 'user/message',
  data: {
    content: [{
      type: 'text',
      text: '[skill-context]\nmode: chat\n---\n[graph-context]\n父节点: 第一篇随笔\n---\n[edge-context]\n来源: seed\n引用: hello\n---\n[evidence-context]\n[ev:abc]\n[user-message]\nReal prompt after combined context',
    }],
    source: { kind: 'user' },
  },
  seq: 301,
  time: Date.now(),
});
const combinedTranscript = await sessions.transcript({ sessionId: rootNote.sessionId });
assert.ok(
  combinedTranscript.messages.some((message) => message.role === 'user' && message.text === 'Real prompt after combined context'),
  'the combined skill/graph/edge/evidence prefix must be stripped',
);
assert.ok(!combinedTranscript.messages.some((message) => message.role === 'user' && message.text.includes('edge-context')));
events.push({
  type: 'user/message',
  data: {
    content: [{ type: 'text', text: '[edge-context]\n来源: edge.selection\n引用: selected\n[user-message]\nReal prompt after edge context' }],
    source: { kind: 'user' },
  },
  seq: 302,
  time: Date.now(),
});
const edgeLedTranscript = await sessions.transcript({ sessionId: rootNote.sessionId });
assert.ok(
  edgeLedTranscript.messages.some((message) => message.role === 'user' && message.text === 'Real prompt after edge context'),
  'an edge-context-led prefix must be stripped',
);
assert.ok(!edgeLedTranscript.messages.some((message) => message.role === 'user' && message.text.includes('edge-context')));
// Real user text that merely mentions a context tag must never be cut.
events.push({
  type: 'user/message',
  data: { content: [{ type: 'text', text: 'Please quote [edge-context] in your reply' }], source: { kind: 'user' } },
  seq: 303,
  time: Date.now(),
});
const plainTagTranscript = await sessions.transcript({ sessionId: rootNote.sessionId });
assert.ok(
  plainTagTranscript.messages.some((message) => message.role === 'user' && message.text === 'Please quote [edge-context] in your reply'),
  'a real user text mentioning [edge-context] must be preserved',
);
await fsp.rm(skillsRoot, { recursive: true, force: true });

await assert.rejects(
  () => sessions.sendMessage({ sessionId: rootNote.sessionId, cwd: docDir }, '   ', { onEvent: () => {} }),
  (error) => error.status === 400,
);

/* ----------------------------------------- automatic node titles (PT-08 §H2) */
// Deterministic naming: never a wall-clock timestamp. Root titles derive from
// seed.text/seed.quote, child titles from edge.payload.quote/text; explicit
// titles are kept and marked manual; titleSource is additive (old note JSON
// without it must stay readable).
const titleDocDir = path.join(root, 'doc-titles');
await fsp.mkdir(titleDocDir, { recursive: true });
const titleDocId = 'doc-titles';
const titleStore = createNoteStore({ resolveDocDir: async () => titleDocDir, log: () => {} });

// Single-line helper: whitespace collapsed, first 40 chars, ellipsis when longer.
assert.equal(singleLineTitle('  hello   world\nsecond\tline  '), 'hello world second line');
assert.equal(singleLineTitle('x'.repeat(MAX_AUTO_TITLE_CHARS)), 'x'.repeat(MAX_AUTO_TITLE_CHARS));
assert.equal(singleLineTitle('x'.repeat(MAX_AUTO_TITLE_CHARS + 1)), `${'x'.repeat(MAX_AUTO_TITLE_CHARS)}…`);
assert.equal(singleLineTitle(' \n\t '), '');

// Explicit title => manual, trimmed and kept.
const explicitRoot = await titleStore.createRoot(titleDocId, { title: '  My explicit title  ' });
assert.equal(explicitRoot.title, 'My explicit title');
assert.equal(explicitRoot.titleSource, 'manual');
// Overlong explicit titles are clamped to MAX_TITLE (200) chars, ellipsis included.
const longExplicit = await titleStore.createRoot(titleDocId, { title: 'T'.repeat(260) });
assert.equal(longExplicit.title.length, 200);
assert.ok(longExplicit.title.endsWith('…'));
assert.equal(longExplicit.titleSource, 'manual');

// Seed-derived roots: seed.text wins over seed.quote, single-lined and bounded.
const seedTextRoot = await titleStore.createRoot(titleDocId, {
  seed: { text: '  First\nline    of the seed text  ', quote: 'ignored quote' },
});
assert.equal(seedTextRoot.title, 'First line of the seed text');
assert.equal(seedTextRoot.titleSource, 'seed');
const longSeedRoot = await titleStore.createRoot(titleDocId, { seed: { quote: 'Q'.repeat(100) } });
assert.equal(longSeedRoot.title, `${'Q'.repeat(MAX_AUTO_TITLE_CHARS)}…`);
assert.equal(longSeedRoot.titleSource, 'seed');
// A blank explicit title counts as omitted and falls back to the seed title.
const blankTitleRoot = await titleStore.createRoot(titleDocId, { title: '   ', seed: { quote: 'blank title seed' } });
assert.equal(blankTitleRoot.title, 'blank title seed');
assert.equal(blankTitleRoot.titleSource, 'seed');
// No title/seed => deterministic placeholder, never a timestamp.
const defaultRoot = await titleStore.createRoot(titleDocId, {});
assert.equal(defaultRoot.title, '新随笔');
assert.equal(defaultRoot.titleSource, 'default');

// Child titles derive from edge.payload.quote first, then edge.payload.text.
const childQuote = await titleStore.createNode(titleDocId, {
  rootId: defaultRoot.id,
  edge: { type: 'selection', payload: { quote: 'selected quote', text: 'ignored text' } },
});
assert.equal(childQuote.title, 'selected quote');
assert.equal(childQuote.titleSource, 'seed');
const childText = await titleStore.createNode(titleDocId, {
  rootId: defaultRoot.id,
  edge: { type: 'selection', payload: { text: 'payload text title' } },
});
assert.equal(childText.title, 'payload text title');
assert.equal(childText.titleSource, 'seed');
const childDefault = await titleStore.createNode(titleDocId, { rootId: defaultRoot.id });
assert.equal(childDefault.title, '随笔节点');
assert.equal(childDefault.titleSource, 'default');
const childExplicit = await titleStore.createNode(titleDocId, {
  rootId: defaultRoot.id,
  title: 'child manual',
  edge: { type: 'selection', payload: { quote: 'ignored for manual' } },
});
assert.equal(childExplicit.title, 'child manual');
assert.equal(childExplicit.titleSource, 'manual');

// GET/list expose the same latest title + the additive titleSource field.
const titleList = await titleStore.list(titleDocId);
assert.equal(titleList.roots.find((entry) => entry.id === seedTextRoot.id).title, 'First line of the seed text');
assert.equal(titleList.roots.find((entry) => entry.id === seedTextRoot.id).titleSource, 'seed');
assert.equal((await titleStore.get(titleDocId, childQuote.id)).titleSource, 'seed');

// updateTitle(source:'message') writes title/titleSource/autoTitleUpdatedAt to
// the note JSON (this is what the messages route uses for the first real turn;
// the route passes the already single-lined 40-char title).
const messageUpdated = await titleStore.updateTitle(titleDocId, seedTextRoot.id, '  first message   line  ', {
  source: 'message',
  autoTitleUpdatedAt: '2026-11-06T00:00:00.000Z',
});
assert.equal(messageUpdated.title, 'first message   line');
assert.equal(messageUpdated.titleSource, 'message');
const messageRootJson = JSON.parse(await fsp.readFile(path.join(titleDocDir, 'notes', seedTextRoot.id, 'root.json'), 'utf8'));
assert.equal(messageRootJson.schemaVersion, 2);
assert.equal(messageRootJson.title, 'first message   line');
assert.equal(messageRootJson.titleSource, 'message');
assert.equal(messageRootJson.autoTitleUpdatedAt, '2026-11-06T00:00:00.000Z');

// Manual updateTitle (GraphPatch G11 path) works for child nodes too.
const manualUpdated = await titleStore.updateTitle(titleDocId, childQuote.id, 'manually renamed', { source: 'manual' });
assert.equal(manualUpdated.title, 'manually renamed');
assert.equal(manualUpdated.titleSource, 'manual');
const childJsonAfter = JSON.parse(await fsp.readFile(path.join(titleDocDir, 'notes', defaultRoot.id, 'nodes', `${childQuote.id}.json`), 'utf8'));
assert.equal(childJsonAfter.title, 'manually renamed');
assert.equal(childJsonAfter.titleSource, 'manual');
// Overlong updates are clamped to 200 chars.
assert.equal((await titleStore.updateTitle(titleDocId, childQuote.id, 'C'.repeat(300), { source: 'manual' })).title.length, 200);
// Unknown note => null; unknown source is rejected.
assert.equal(await titleStore.updateTitle(titleDocId, 'note-does-not-exist', 'x'), null);
await assert.rejects(
  () => titleStore.updateTitle(titleDocId, childQuote.id, 'x', { source: 'bogus' }),
  (error) => error.status === 400,
);

// Historical note JSON without titleSource stays readable. Because its title is
// the canonical default placeholder, the first read lazily migrates it to
// titleSource:"default" (PT-08 R2) without renaming it.
const legacyRootFile = path.join(titleDocDir, 'notes', defaultRoot.id, 'root.json');
const legacyRootJson = JSON.parse(await fsp.readFile(legacyRootFile, 'utf8'));
delete legacyRootJson.titleSource;
await fsp.writeFile(legacyRootFile, `${JSON.stringify(legacyRootJson, null, 2)}\n`, 'utf8');
const legacyDetail = await titleStore.get(titleDocId, defaultRoot.id);
assert.equal(legacyDetail.title, '新随笔');
assert.equal(legacyDetail.titleSource, 'default');
const legacyRootJsonAfter = JSON.parse(await fsp.readFile(legacyRootFile, 'utf8'));
assert.equal(legacyRootJsonAfter.titleSource, 'default');
assert.equal((await titleStore.list(titleDocId)).roots.find((entry) => entry.id === defaultRoot.id).title, '新随笔');

/* ------------------- PT-08 R2: lazy legacy-title migration ------------------ */
// Old plugin versions wrote creation-time placeholders ("随笔 <locale date>",
// "新随笔", "随笔节点") and no titleSource. list()/get() lazily derive and persist
// the deterministic title (idempotent, write failures degrade to a normal read).
const legacyDocDir = path.join(root, 'doc-legacy-titles');
await fsp.mkdir(legacyDocDir, { recursive: true });
const legacyDocId = 'doc-legacy-titles';
const legacyLogs = [];
const legacyStore = createNoteStore({ resolveDocDir: async () => legacyDocDir, log: (line) => legacyLogs.push(line) });

async function asLegacyRoot(title, seed = null) {
  const created = await legacyStore.createRoot(legacyDocId, { title: 'legacy holder', seed });
  const file = path.join(legacyDocDir, 'notes', created.id, 'root.json');
  const json = JSON.parse(await fsp.readFile(file, 'utf8'));
  json.title = title;
  delete json.titleSource;
  delete json.autoTitleUpdatedAt;
  await fsp.writeFile(file, `${JSON.stringify(json, null, 2)}\n`, 'utf8');
  return { id: created.id, file, json };
}
async function asLegacyNode(rootId, title, edge) {
  const created = await legacyStore.createNode(legacyDocId, { rootId, parentId: rootId, title: 'legacy holder', edge });
  const file = path.join(legacyDocDir, 'notes', rootId, 'nodes', `${created.id}.json`);
  const json = JSON.parse(await fsp.readFile(file, 'utf8'));
  json.title = title;
  delete json.titleSource;
  delete json.autoTitleUpdatedAt;
  await fsp.writeFile(file, `${JSON.stringify(json, null, 2)}\n`, 'utf8');
  return { id: created.id, file, json };
}

const legacySeedText = `  旧引用第一行\n第二行 ${'Q'.repeat(60)}  `;
const legacySeedExpected = singleLineTitle(legacySeedText);
const seededLegacyRoot = await asLegacyRoot('随笔 2026/11/6 20:07:50', { quote: legacySeedText });
const defaultLegacyRoot = await asLegacyRoot('随笔 2026/11/6 20:09:18', null);
const seededLegacyChild = await asLegacyNode(seededLegacyRoot.id, '随笔节点', { type: 'selection', payload: { quote: 'legacy child quote', text: 'ignored child text' } });
const defaultLegacyChild = await asLegacyNode(defaultLegacyRoot.id, '随笔节点', null);
const customLegacyRoot = await asLegacyRoot('我的旧自定义标题', null);
const manualLegacyRoot = await legacyStore.createRoot(legacyDocId, { title: '随笔 2026/11/6 20:10:00', seed: { quote: 'ignored seed' } });
assert.equal(manualLegacyRoot.titleSource, 'manual');
const normalRoot = await legacyStore.createRoot(legacyDocId, { seed: { quote: 'normal derived title' } });
const customFileBefore = await fsp.readFile(customLegacyRoot.file, 'utf8');
const manualFile = path.join(legacyDocDir, 'notes', manualLegacyRoot.id, 'root.json');
const manualFileBefore = await fsp.readFile(manualFile, 'utf8');
const normalFile = path.join(legacyDocDir, 'notes', normalRoot.id, 'root.json');
const normalFileBefore = await fsp.readFile(normalFile, 'utf8');
// The child creations above bump the parent root's updatedAt; snapshot the
// exact pre-migration JSON to prove migration does not touch it.
const seededLegacyBefore = JSON.parse(await fsp.readFile(seededLegacyRoot.file, 'utf8'));

const migratedNotes = [];
const firstList = await legacyStore.list(legacyDocId, { onMigrated: (note) => migratedNotes.push(note) });
const listedById = new Map();
for (const rootEntry of firstList.roots) {
  listedById.set(rootEntry.id, rootEntry);
  for (const nodeEntry of rootEntry.nodes ?? []) listedById.set(nodeEntry.id, nodeEntry);
}
assert.equal(listedById.get(seededLegacyRoot.id).title, legacySeedExpected);
assert.equal(listedById.get(seededLegacyRoot.id).titleSource, 'seed');
assert.equal(listedById.get(defaultLegacyRoot.id).title, '新随笔');
assert.equal(listedById.get(defaultLegacyRoot.id).titleSource, 'default');
assert.equal(listedById.get(seededLegacyChild.id).title, 'legacy child quote');
assert.equal(listedById.get(seededLegacyChild.id).titleSource, 'seed');
assert.equal(listedById.get(defaultLegacyChild.id).title, '随笔节点');
assert.equal(listedById.get(defaultLegacyChild.id).titleSource, 'default');
assert.deepEqual(
  migratedNotes.map((note) => note.id).sort(),
  [seededLegacyRoot.id, defaultLegacyRoot.id, seededLegacyChild.id, defaultLegacyChild.id].sort(),
);
// Persisted atomically and without bumping updatedAt (list order is preserved).
const seededPersisted = JSON.parse(await fsp.readFile(seededLegacyRoot.file, 'utf8'));
assert.equal(seededPersisted.title, legacySeedExpected);
assert.equal(seededPersisted.titleSource, 'seed');
assert.equal(seededPersisted.updatedAt, seededLegacyBefore.updatedAt);
const defaultPersisted = JSON.parse(await fsp.readFile(defaultLegacyRoot.file, 'utf8'));
assert.equal(defaultPersisted.title, '新随笔');
assert.equal(defaultPersisted.titleSource, 'default');
const childPersisted = JSON.parse(await fsp.readFile(seededLegacyChild.file, 'utf8'));
assert.equal(childPersisted.title, 'legacy child quote');
assert.equal(childPersisted.titleSource, 'seed');
assert.ok(legacyLogs.some((line) => line.includes('migrated legacy title')), legacyLogs.join('\n'));
// Negatives: manual / existing titleSource / non-placeholder legacy titles are
// never rewritten.
assert.equal(listedById.get(customLegacyRoot.id).title, '我的旧自定义标题');
assert.equal(listedById.get(customLegacyRoot.id).titleSource, null);
assert.equal(listedById.get(manualLegacyRoot.id).titleSource, 'manual');
assert.equal(listedById.get(normalRoot.id).titleSource, 'seed');
assert.equal(await fsp.readFile(customLegacyRoot.file, 'utf8'), customFileBefore);
assert.equal(await fsp.readFile(manualFile, 'utf8'), manualFileBefore);
assert.equal(await fsp.readFile(normalFile, 'utf8'), normalFileBefore);

// Idempotent: a second read neither writes nor migrates nor logs again.
const seededFileAfter = await fsp.readFile(seededLegacyRoot.file, 'utf8');
const childFileAfter = await fsp.readFile(seededLegacyChild.file, 'utf8');
const migrationLogCount = legacyLogs.length;
const secondMigrated = [];
const secondList = await legacyStore.list(legacyDocId, { onMigrated: (note) => secondMigrated.push(note) });
assert.equal(secondMigrated.length, 0, 'a migrated note must not migrate twice');
assert.equal(await fsp.readFile(seededLegacyRoot.file, 'utf8'), seededFileAfter, 'second read must not rewrite root.json');
assert.equal(await fsp.readFile(seededLegacyChild.file, 'utf8'), childFileAfter, 'second read must not rewrite node.json');
assert.equal(legacyLogs.length, migrationLogCount, 'second read must not log another migration');
assert.equal(secondList.roots.find((rootEntry) => rootEntry.id === seededLegacyRoot.id).title, legacySeedExpected);

// get(child) migrates a single node (detail route for child notes).
const detailChild = await asLegacyNode(defaultLegacyRoot.id, '随笔 2026/11/6 20:11:11', { type: 'reply', payload: { text: 'detail child payload' } });
const getChildMigrated = [];
const detailChildNote = await legacyStore.get(legacyDocId, detailChild.id, { onMigrated: (note) => getChildMigrated.push(note) });
assert.equal(detailChildNote.title, 'detail child payload');
assert.equal(detailChildNote.titleSource, 'seed');
assert.deepEqual(getChildMigrated.map((note) => note.id), [detailChild.id]);
const secondGetMigrated = [];
await legacyStore.get(legacyDocId, detailChild.id, { onMigrated: (note) => secondGetMigrated.push(note) });
assert.equal(secondGetMigrated.length, 0);

// get(root) migrates the root and its children read by the detail response.
const detailRoot = await asLegacyRoot('随笔 2026/11/6 20:12:12', { text: 'root detail seed title' });
const detailRootChild = await asLegacyNode(detailRoot.id, '随笔节点', { type: 'selection', payload: { quote: 'detail root child quote' } });
const detailMigrated = [];
const detailRootNote = await legacyStore.get(legacyDocId, detailRoot.id, { onMigrated: (note) => detailMigrated.push(note) });
assert.equal(detailRootNote.title, 'root detail seed title');
assert.equal(detailRootNote.titleSource, 'seed');
assert.equal(detailRootNote.nodes.length, 1);
assert.equal(detailRootNote.nodes[0].title, 'detail root child quote');
assert.equal(detailRootNote.nodes[0].titleSource, 'seed');
assert.deepEqual(detailMigrated.map((note) => note.id).sort(), [detailRoot.id, detailRootChild.id].sort());

// Write failure: the read still succeeds with the stored legacy title, only a
// log is emitted, and the next successful read retries the migration.
const writeFailRoot = await asLegacyRoot('随笔 2026/11/6 20:13:13', { quote: 'write failure seed title' });
const writeFailTmp = `${writeFailRoot.file}.tmp`;
await fsp.mkdir(writeFailTmp, { recursive: true });
const failMigrated = [];
const failLogCount = legacyLogs.length;
const failList = await legacyStore.list(legacyDocId, { onMigrated: (note) => failMigrated.push(note) });
const failListed = failList.roots.find((rootEntry) => rootEntry.id === writeFailRoot.id);
assert.equal(failListed.title, '随笔 2026/11/6 20:13:13', 'a failed migration returns the stored legacy title');
assert.equal(failListed.titleSource, null);
assert.equal(failMigrated.some((note) => note.id === writeFailRoot.id), false, 'failed migrations are not reported as migrated');
const failStored = JSON.parse(await fsp.readFile(writeFailRoot.file, 'utf8'));
assert.equal(failStored.title, '随笔 2026/11/6 20:13:13');
assert.equal(Object.hasOwn(failStored, 'titleSource'), false);
assert.ok(
  legacyLogs.slice(failLogCount).some((line) => line.includes('could not migrate the legacy title')),
  legacyLogs.slice(failLogCount).join('\n'),
);
await fsp.rm(writeFailTmp, { recursive: true, force: true });
const retryMigrated = [];
const retryList = await legacyStore.list(legacyDocId, { onMigrated: (note) => retryMigrated.push(note) });
assert.equal(retryList.roots.find((rootEntry) => rootEntry.id === writeFailRoot.id).title, 'write failure seed title');
assert.equal(retryList.roots.find((rootEntry) => rootEntry.id === writeFailRoot.id).titleSource, 'seed');
assert.equal(retryMigrated.some((note) => note.id === writeFailRoot.id), true);

/* -------------- PT-08 revise: transcript read through state()/events() -------- */
// A missing Session must be reported as exists:false (the Host throws
// session/not-found from events()).
sessionExists = false;
assert.equal(await sessions.inspect(rootNote.sessionId), null, 'a missing session must not report existence');
const missingTranscript = await sessions.transcript({ sessionId: rootNote.sessionId });
assert.equal(missingTranscript.exists, false);
assert.deepEqual(missingTranscript.messages, []);
assert.deepEqual(missingTranscript.events, []);
sessionExists = true;

// Old Host compositions that only expose inspect() keep working.
const legacyEvents = [
  { type: 'user/message', data: { content: [{ type: 'text', text: 'old host prompt' }], source: { kind: 'user' } }, seq: 0, time: 1 },
  { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'old host reply' }] } }, seq: 1, time: 2 },
];
let legacyExists = true;
const legacySc = {
  async inspect(sessionId) {
    if (!legacyExists) throw new Error(`session "${sessionId}" not found`);
    return { meta: { id: sessionId, cwd: docDir }, events: legacyEvents };
  },
};
const legacySessions = createNoteSessions({
  ctx: { get: (name) => (name === 'sessionController' ? legacySc : undefined), on: () => () => {} },
  log: () => {},
});
const legacyTranscript = await legacySessions.transcript({ sessionId: 'note-legacy-session' });
assert.equal(legacyTranscript.exists, true);
assert.deepEqual(legacyTranscript.messages.map((message) => message.role), ['user', 'assistant']);
assert.equal(legacyTranscript.messages[0].text, 'old host prompt');
assert.equal(legacyTranscript.messages[1].text, 'old host reply');
const legacyInspection = await legacySessions.inspect('note-legacy-session');
assert.ok(legacyInspection, 'inspect() fallback must still report existence');
assert.equal(legacyInspection.meta.id, 'note-legacy-session');
legacyExists = false;
assert.equal(await legacySessions.inspect('note-legacy-session'), null);
assert.equal((await legacySessions.transcript({ sessionId: 'note-legacy-session' })).exists, false);

// A history-only Host composition (events() but no state()/inspect()) still
// reports existence from a successful page read.
const historyOnlySc = {
  async events(request) {
    const sessionId = sessionIdOf(request);
    if (!sessionExists) throw fakeNotFound(sessionId);
    return fakeHistoryPage(request);
  },
};
const eventsOnlySessions = createNoteSessions({
  ctx: { get: (name) => (name === 'sessionController' ? historyOnlySc : undefined), on: () => () => {} },
  log: () => {},
});
sessionExists = true;
const eventsOnlyInspection = await eventsOnlySessions.inspect(rootNote.sessionId);
assert.ok(eventsOnlyInspection, 'events() must establish existence when state() is absent');
assert.equal(eventsOnlyInspection.state, null);
assert.equal(typeof eventsOnlyInspection.cursor, 'number');
sessionExists = true;

// A Host page that carries fewer events than the requested budget is paginated
// backwards (bounded) until the whole transcript window is recovered.
const pagedEvents = Array.from({ length: 90 }, (_value, index) => (index % 2 === 0
  ? { type: 'user/message', data: { content: [{ type: 'text', text: `prompt-${index}` }], source: { kind: 'user' } }, seq: index, time: index }
  : { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: `reply-${index}` }] } }, seq: index, time: index }));
const pagedSc = {
  calls: 0,
  async state() {
    return { cursor: pagedEvents.length - 1, active: false, running: false, queue: null, pendingInput: [] };
  },
  async events(request) {
    pagedSc.calls += 1;
    const pageSize = 32; // deliberately smaller than the requested message budget
    const end = Number.isSafeInteger(request?.beforeSeq) ? Math.min(request.beforeSeq, pagedEvents.length) : pagedEvents.length;
    const cut = Math.max(0, end - pageSize);
    return {
      cursor: pagedEvents.length - 1,
      records: pagedEvents.slice(cut, end).map((event) => ({ type: 'event', event })),
      hasMore: cut > 0,
    };
  },
};
const pagedSessions = createNoteSessions({
  ctx: { get: (name) => (name === 'sessionController' ? pagedSc : undefined), on: () => () => {} },
  log: () => {},
});
const pagedTranscript = await pagedSessions.transcript({ sessionId: 'note-paged-session' });
assert.equal(pagedTranscript.exists, true);
assert.equal(pagedTranscript.messages.length, 90, 'bounded backwards pagination must recover the whole window');
assert.equal(pagedTranscript.messages[0].text, 'prompt-0');
assert.equal(pagedTranscript.messages[89].text, 'reply-89');
assert.equal(pagedSc.calls, 3, 'the fake page cap requires exactly three backwards pages');
const boundedPagedTranscript = await pagedSessions.transcript({ sessionId: 'note-paged-session' }, { limit: 25 });
assert.equal(boundedPagedTranscript.messages.length, 25, 'the public message bound must still apply');
assert.equal(boundedPagedTranscript.messages[24].text, 'reply-89');

/* --------------------- PT-11 §3: tombstones / reparent guards ------------- */
// A child under a second parent exercises updateParent + the deleted-parent guard.
const docNotesId = 'doc-0123456789ab';
const parentA = await store.createNode(docNotesId, { rootId: rootNote.id, parentId: rootNote.id, title: 'parent A' });
const parentB = await store.createNode(docNotesId, { rootId: rootNote.id, parentId: rootNote.id, title: 'parent B' });
assert.equal(await store.updateParent(docNotesId, childNote.id, parentA.id), true);
assert.equal((await store.get(docNotesId, childNote.id)).parentId, parentA.id);
assert.equal(JSON.parse(await fsp.readFile(childFile, 'utf8')).parentId, parentA.id, 'updateParent must rewrite the note JSON');
assert.equal(await store.updateParent(docNotesId, childNote.id, parentA.id), true, 'same-parent updateParent is a no-op success');
assert.equal(await store.updateParent(docNotesId, childNote.id, 'note-missing0001'), false);
assert.equal(await store.updateParent(docNotesId, 'note-missing0001', parentA.id), false);

// Tombstone one leaf: default reads hide it, includeDeleted keeps the marker.
assert.equal(await store.markDeleted(docNotesId, childNote.id, { at: '2026-03-01T00:00:00.000Z', by: 'tester', reason: 'PT-11 notes test' }), true);
assert.equal(await store.get(docNotesId, childNote.id), null, 'a tombstoned note is hidden by default');
const deletedChild = await store.get(docNotesId, childNote.id, { includeDeleted: true });
assert.ok(deletedChild, 'includeDeleted must return the tombstone');
assert.equal(deletedChild.deleted, true);
assert.equal(deletedChild.deletedAt, '2026-03-01T00:00:00.000Z');
assert.equal(JSON.parse(await fsp.readFile(childFile, 'utf8')).deletedReason, 'PT-11 notes test');
const filteredList = await store.list(docNotesId);
const filteredRoot = filteredList.roots.find((entry) => entry.id === rootNote.id);
assert.equal(filteredRoot.nodes.some((node) => node.id === childNote.id), false, 'the default list filters tombstones');
const unfilteredList = await store.list(docNotesId, { includeDeleted: true });
const unfilteredRoot = unfilteredList.roots.find((entry) => entry.id === rootNote.id);
const unfilteredChild = unfilteredRoot.nodes.find((node) => node.id === childNote.id);
assert.ok(unfilteredChild, 'includeDeleted must keep the tombstone in the list');
assert.equal(unfilteredChild.deleted, true);
assert.equal(await store.markDeleted(docNotesId, childNote.id), true, 'tombstoning is idempotent');
assert.equal(await store.markDeleted(docNotesId, 'root-missing0001'), false);
// A tombstoned parent refuses new children and further reparents.
await assert.rejects(
  () => store.createNode(docNotesId, { rootId: rootNote.id, parentId: childNote.id, title: 'not allowed' }),
  (error) => error.status === 409 && error.message === 'parent note is deleted',
);
assert.equal(await store.updateParent(docNotesId, parentB.id, childNote.id), false, 'a tombstoned parent cannot adopt a note');
// Restore clears every tombstone field.
assert.equal(await store.markRestored(docNotesId, childNote.id), true);
const restoredChild = await store.get(docNotesId, childNote.id);
assert.ok(restoredChild, 'a restored note is visible again');
assert.equal(restoredChild.deleted, false);
assert.equal(restoredChild.deletedAt, null);
assert.equal(JSON.parse(await fsp.readFile(childFile, 'utf8')).deleted, undefined);
assert.equal(await store.markRestored(docNotesId, 'note-missing0001'), false);
// Root tombstone: the whole root leaves the default list, includeDeleted keeps it.
assert.equal(await store.markDeleted(docNotesId, rootNote.id, { by: 'tester' }), true);
assert.equal(await store.get(docNotesId, rootNote.id), null);
const deletedRoot = await store.get(docNotesId, rootNote.id, { includeDeleted: true });
assert.equal(deletedRoot.deleted, true);
assert.equal(deletedRoot.nodes.length >= 2, true, 'a tombstoned root still reports its children for recovery');
assert.equal((await store.list(docNotesId)).roots.some((entry) => entry.id === rootNote.id), false);
assert.ok((await store.list(docNotesId, { includeDeleted: true })).roots.some((entry) => entry.id === rootNote.id));
assert.equal(await store.markRestored(docNotesId, rootNote.id), true);
assert.ok(await store.get(docNotesId, rootNote.id));
// Concurrent writes to the SAME note JSON stay serialized and valid.
const concurrentTitles = Array.from({ length: 12 }, (_value, index) => `concurrent-${index}`);
await Promise.all(concurrentTitles.map((title, index) => store.updateTitle(
  docNotesId,
  childNote.id,
  title,
  { source: index === 0 ? 'manual' : 'message' },
)));
const concurrentJson = JSON.parse(await fsp.readFile(childFile, 'utf8'));
assert.ok(concurrentTitles.includes(concurrentJson.title), `concurrent writes produced an unexpected title: ${concurrentJson.title}`);
assert.equal(concurrentJson.id, childNote.id);
// PT-11R §3: the whole read→modify→write transaction of one note is serialised,
// so 24 mixed concurrent writers on the SAME file never hit Windows EPERM/ENOENT,
// never lose each other's fields and never leave a .tmp staging file behind.
for (let round = 0; round < 3; round += 1) {
  const ops = Array.from({ length: 24 }, (_value, index) => {
    const kind = index % 4;
    if (kind === 0) return store.updateTitle(docNotesId, childNote.id, `pt11r-title-${round}-${index}`);
    if (kind === 1) return store.markDeleted(docNotesId, childNote.id, { by: 'pt11r', reason: `round-${round}` });
    if (kind === 2) return store.markRestored(docNotesId, childNote.id);
    return store.updateParent(docNotesId, childNote.id, index % 8 === 3 ? parentB.id : parentA.id);
  });
  const settled = await Promise.allSettled(ops);
  const rejected = settled.filter((item) => item.status === 'rejected');
  assert.equal(
    rejected.length,
    0,
    `round ${round}: mixed concurrent note transactions must not fail (${rejected.map((item) => item.reason?.code ?? item.reason?.message).join(', ')})`,
  );
  const mixedRaw = JSON.parse(await fsp.readFile(childFile, 'utf8'));
  assert.equal(mixedRaw.id, childNote.id);
  assert.ok(String(mixedRaw.title).startsWith('pt11r-title-'), `round ${round}: a concurrent title write must win the title (${mixedRaw.title})`);
  assert.equal(mixedRaw.titleSource, 'manual');
  assert.equal(typeof mixedRaw.updatedAt, 'string');
  assert.ok([parentA.id, parentB.id].includes(mixedRaw.parentId), `round ${round}: parentId must stay one of the two parents`);
  if (mixedRaw.deleted === true) {
    assert.equal(typeof mixedRaw.deletedAt, 'string', 'a tombstone keeps a coherent deletedAt');
    assert.equal(mixedRaw.deletedBy, 'pt11r');
  } else {
    assert.equal(mixedRaw.deleted, undefined);
    assert.equal(mixedRaw.deletedAt, undefined);
    assert.equal(mixedRaw.deletedBy, undefined);
    assert.equal(mixedRaw.deletedReason, undefined);
  }
  const staging = (await fsp.readdir(path.dirname(childFile))).filter((name) => name.endsWith('.json.tmp'));
  assert.deepEqual(staging, [], `round ${round}: atomic writes must not leave staging files`);
}
// Different notes still commit in parallel (the transaction lock is per note).
const parallelWrites = await Promise.all([
  store.updateTitle(docNotesId, rootNote.id, 'pt11r root title'),
  store.updateTitle(docNotesId, parentA.id, 'pt11r parent A title'),
  store.updateTitle(docNotesId, parentB.id, 'pt11r parent B title'),
  Promise.all([1, 2, 3].map((index) => store.updateTitle(docNotesId, childNote.id, `pt11r-last-title-${index}`))),
]);
assert.equal(parallelWrites[0].title, 'pt11r root title');
assert.equal(parallelWrites[1].title, 'pt11r parent A title');
assert.equal(parallelWrites[2].title, 'pt11r parent B title');
assert.equal((await store.get(docNotesId, rootNote.id)).title, 'pt11r root title');
const parallelChildRaw = JSON.parse(await fsp.readFile(childFile, 'utf8'));
assert.ok(String(parallelChildRaw.title).startsWith('pt11r-last-title-'), `cross-note parallel writes must stay correct (${parallelChildRaw.title})`);
console.log('PT-11 notes-store tombstones/reparent/deleted-parent guards/concurrent same-file writes ok');

/* -------- PT-13 §3: first edge-injection metadata (atomic/idempotent) ----- */
// `recordEdgeInjection` persists the metadata of the first real `[edge-context]`
// injection into the note JSON: atomic temp+rename, additive, idempotent, and
// never overwriting a value that already exists. publicRoot/publicNode expose it
// as `edgeInjection` (null for notes that never injected a block).
const injectDocId = 'doc-edge-inject';
const injectDocDir = path.join(root, injectDocId);
await fsp.mkdir(injectDocDir, { recursive: true });
const injectStore = createNoteStore({ resolveDocDir: async () => injectDocDir, log: () => {} });
const injectRoot = await injectStore.createRoot(injectDocId, { seed: { quote: 'injection root seed' } });
const injectChild = await injectStore.createNode(injectDocId, {
  rootId: injectRoot.id,
  parentId: injectRoot.id,
  edge: { type: 'selection', payload: { quote: 'injection child quote', pairId: 'p0001' } },
});
const injectChildFile = path.join(injectDocDir, 'notes', injectRoot.id, 'nodes', `${injectChild.id}.json`);
const injectChildBefore = JSON.parse(await fsp.readFile(injectChildFile, 'utf8'));
if (Object.hasOwn(injectChildBefore, 'edgeInjection')) {
  throw new Error('a fresh note must not carry edgeInjection');
}
const firstPayload = { at: '2026-03-02T00:00:00.000Z', bytes: 123, truncated: false, chars: 100, source: 'seed' };
assert.equal(await injectStore.recordEdgeInjection(injectDocId, injectChild.id, firstPayload), true);
const injectChildRaw = JSON.parse(await fsp.readFile(injectChildFile, 'utf8'));
assert.deepEqual(injectChildRaw.edgeInjection, firstPayload, 'the first injection metadata must be persisted verbatim');
assert.equal(injectChildRaw.updatedAt, injectChildBefore.updatedAt, 'recording the injection must not rewrite updatedAt');
assert.deepEqual((await injectStore.get(injectDocId, injectChild.id)).edgeInjection, firstPayload, 'publicNode must expose edgeInjection');
const injectList = await injectStore.list(injectDocId);
const injectListedChild = injectList.roots.find((entry) => entry.id === injectRoot.id).nodes.find((node) => node.id === injectChild.id);
assert.deepEqual(injectListedChild.edgeInjection, firstPayload, 'the notes list must expose edgeInjection');
// A root note records too (seed-sourced blocks exist for roots as well).
assert.equal(await injectStore.recordEdgeInjection(injectDocId, injectRoot.id, {
  at: '2026-03-02T00:00:01.000Z', bytes: 40, truncated: true, chars: 30, source: 'edge',
}), true);
assert.equal((await injectStore.get(injectDocId, injectRoot.id)).edgeInjection.source, 'edge', 'publicRoot must expose edgeInjection too');
// Idempotent: an existing record is never overwritten (first writer wins).
assert.equal(await injectStore.recordEdgeInjection(injectDocId, injectChild.id, {
  at: '2026-03-03T00:00:00.000Z', bytes: 999, truncated: true, chars: 999, source: 'edge',
}), false, 'a second recordEdgeInjection must report that nothing was written');
assert.deepEqual(JSON.parse(await fsp.readFile(injectChildFile, 'utf8')).edgeInjection, firstPayload, 'edgeInjection must never be overwritten');
// Missing/deleted notes and invalid payloads return false instead of throwing.
assert.equal(await injectStore.recordEdgeInjection(injectDocId, 'note-missing0001', firstPayload), false);
const injectFresh = await injectStore.createNode(injectDocId, {
  rootId: injectRoot.id,
  parentId: injectRoot.id,
  edge: { type: 'selection', payload: { quote: 'fresh quote' } },
});
const injectFreshFile = path.join(injectDocDir, 'notes', injectRoot.id, 'nodes', `${injectFresh.id}.json`);
assert.equal(await injectStore.recordEdgeInjection(injectDocId, injectFresh.id, { source: 'bogus', bytes: 1, chars: 1 }), false);
assert.equal(Object.hasOwn(JSON.parse(await fsp.readFile(injectFreshFile, 'utf8')), 'edgeInjection'), false, 'an invalid payload must not be persisted');
assert.equal(await injectStore.recordEdgeInjection(injectDocId, injectFresh.id, { ...firstPayload, bytes: 12, chars: 10, source: 'edge' }), true);
assert.equal(await injectStore.markDeleted(injectDocId, injectFresh.id), true);
assert.equal(await injectStore.recordEdgeInjection(injectDocId, injectFresh.id, { ...firstPayload, bytes: 9 }), false, 'a tombstoned note must not record');
// Concurrent first writers: the per-note transaction serialises them, exactly
// one wins, the JSON stays valid and no staging file is left behind.
const injectRace = await injectStore.createNode(injectDocId, {
  rootId: injectRoot.id,
  parentId: injectRoot.id,
  edge: { type: 'selection', payload: { quote: 'race quote' } },
});
const injectRaceFile = path.join(injectDocDir, 'notes', injectRoot.id, 'nodes', `${injectRace.id}.json`);
const raceResults = await Promise.all(Array.from({ length: 8 }, (_value, index) => injectStore.recordEdgeInjection(
  injectDocId,
  injectRace.id,
  { at: `2026-03-04T00:00:0${index}.000Z`, bytes: index, truncated: index % 2 === 0, chars: index, source: index % 2 === 0 ? 'seed' : 'edge' },
)));
assert.equal(raceResults.filter((value) => value === true).length, 1, 'exactly one concurrent first record may win');
const injectRaceRaw = JSON.parse(await fsp.readFile(injectRaceFile, 'utf8'));
assert.equal(typeof injectRaceRaw.edgeInjection, 'object');
const stagedInjection = (await fsp.readdir(path.dirname(injectRaceFile))).filter((name) => name.endsWith('.json.tmp'));
assert.deepEqual(stagedInjection, [], 'recording the injection must not leave staging files');
console.log('PT-13 note edgeInjection persistence/idempotency/public exposure ok');

/* ------------- PT-20: markPurged (permanent note removal) ------------------ */
// The backend of the graph `purgeNode` op: physically delete `nodes/<id>.json`
// (default), refuse root notes, and make the store report a purged note as
// missing everywhere (list/get/locate, also with includeDeleted) so the
// read-driven graph backfill can never resurrect it. `physical:false` is the
// fallback seam that writes a permanent `purged:true` record instead.
const purgeDocId = 'doc-purge';
const purgeDocDir = path.join(root, purgeDocId);
await fsp.mkdir(purgeDocDir, { recursive: true });
const purgeStore = createNoteStore({ resolveDocDir: async () => purgeDocDir, log: () => {} });
const purgeRootNote = await purgeStore.createRoot(purgeDocId, { title: '永久移除根', seed: { quote: 'purge root seed' } });
const purgeKeepNote = await purgeStore.createNode(purgeDocId, { rootId: purgeRootNote.id, parentId: purgeRootNote.id, title: '保留节点' });
const purgeGoneNote = await purgeStore.createNode(purgeDocId, { rootId: purgeRootNote.id, parentId: purgeRootNote.id, title: '待永久移除' });
const purgeGoneFile = path.join(purgeDocDir, 'notes', purgeRootNote.id, 'nodes', `${purgeGoneNote.id}.json`);
assert.ok(await fsp.stat(purgeGoneFile).then((stat) => stat.isFile()), 'fixture: the note file exists');
// Real workflow: tombstone first (graph removeNode), then purge (graph purgeNode).
assert.equal(await purgeStore.markDeleted(purgeDocId, purgeGoneNote.id, { by: 'tester', reason: '先墓碑' }), true);
assert.equal(await purgeStore.get(purgeDocId, purgeGoneNote.id, { includeDeleted: true }).then((note) => note.deleted), true);
assert.equal(await purgeStore.markPurged(purgeDocId, purgeGoneNote.id), true);
await assert.rejects(() => fsp.stat(purgeGoneFile), (error) => error.code === 'ENOENT', 'markPurged physically deletes the note file');
assert.equal(await purgeStore.get(purgeDocId, purgeGoneNote.id), null, 'a purged note reads as missing');
assert.equal(await purgeStore.get(purgeDocId, purgeGoneNote.id, { includeDeleted: true }), null, 'a purged note is not readable even with includeDeleted');
assert.equal(await purgeStore.locate(purgeDocId, purgeGoneNote.id), null, 'a purged note cannot be located');
const purgeList = await purgeStore.list(purgeDocId, { includeDeleted: true });
assert.equal(purgeList.roots.flatMap((entry) => entry.nodes ?? []).some((note) => note.id === purgeGoneNote.id), false, 'the notes list never shows a purged note again');
// The store keeps the root and the sibling note untouched.
assert.equal((await purgeStore.get(purgeDocId, purgeKeepNote.id)).id, purgeKeepNote.id);
assert.equal((await purgeStore.get(purgeDocId, purgeRootNote.id)).id, purgeRootNote.id);
// Idempotent/missing semantics match markDeleted: false, no throw.
assert.equal(await purgeStore.markPurged(purgeDocId, purgeGoneNote.id), false, 'purging an already removed note returns false');
assert.equal(await purgeStore.markPurged(purgeDocId, 'note-missing0001'), false);
// Root notes are refused: their folder hosts the note sessions/attachments.
await assert.rejects(
  () => purgeStore.markPurged(purgeDocId, purgeRootNote.id),
  (error) => error.status === 400 && /root/i.test(String(error.message)),
  'root notes cannot be purged',
);
assert.ok(await fsp.stat(path.join(purgeDocDir, 'notes', purgeRootNote.id, 'root.json')).then((stat) => stat.isFile()), 'the refused root file is untouched');
// Non-physical fallback: the file stays, but the record is permanently hidden.
const purgeFlaggedNote = await purgeStore.createNode(purgeDocId, { rootId: purgeRootNote.id, parentId: purgeRootNote.id, title: '标记移除' });
const purgeFlaggedFile = path.join(purgeDocDir, 'notes', purgeRootNote.id, 'nodes', `${purgeFlaggedNote.id}.json`);
assert.equal(await purgeStore.markPurged(purgeDocId, purgeFlaggedNote.id, { physical: false }), true);
assert.ok(await fsp.stat(purgeFlaggedFile).then((stat) => stat.isFile()), 'the fallback keeps the file');
const purgeFlaggedRaw = JSON.parse(await fsp.readFile(purgeFlaggedFile, 'utf8'));
assert.equal(purgeFlaggedRaw.purged, true, 'the fallback writes an explicit purged record');
assert.equal(typeof purgeFlaggedRaw.purgedAt, 'string');
assert.equal(await purgeStore.get(purgeDocId, purgeFlaggedNote.id, { includeDeleted: true }), null);
assert.equal(await purgeStore.locate(purgeDocId, purgeFlaggedNote.id), null);
assert.equal((await purgeStore.list(purgeDocId, { includeDeleted: true })).roots.flatMap((entry) => entry.nodes ?? []).some((note) => note.id === purgeFlaggedNote.id), false);
assert.equal(await purgeStore.markPurged(purgeDocId, purgeFlaggedNote.id, { physical: false }), true, 're-flagging a purged record is idempotent');
assert.equal(await purgeStore.markRestored(purgeDocId, purgeFlaggedNote.id), false, 'a purged record can never be restored');
console.log('PT-20 notes-store markPurged physical delete/root refusal/hide-from-list+get+locate/fallback flag ok');

// Root limit is enforced by the store (MAX_ROOTS), not silently ignored.
const limitDocDir = path.join(root, 'doc-limit');
await fsp.mkdir(limitDocDir, { recursive: true });
const limitStore = createNoteStore({ resolveDocDir: async () => limitDocDir, log: () => {} });
for (let index = 0; index < limitStore.maxRoots; index += 1) {
  await limitStore.createRoot('doc-limit', { title: `root-${index}` });
}
await assert.rejects(
  () => limitStore.createRoot('doc-limit', { title: 'overflow' }),
  (error) => error.status === 409,
);
console.log('root limit enforced at', limitStore.maxRoots);

await fsp.rm(root, { recursive: true, force: true });
console.log('test_notes: PASS (store layout/edge, session create/policy/stream/tool/usage, reuse, busy lock, stop, transcript, skill-context injection/bytes/order, base-vs-workflow, full-text-unlimited, transcript prefix strip (skill/graph/edge/evidence combined + edge-led), todo-write live/transcript, automatic titles/titleSource/updateTitle, state()/events() transcript read, legacy inspect fallback, history-only fallback, bounded pagination, lazy legacy-title migration/idempotency/write-failure degradation, PT-11 tombstones/restore/includeDeleted/reparent/deleted-parent guards/concurrent same-file writes, PT-13 edgeInjection record/idempotency/atomic/public exposure, PT-20 markPurged physical delete/root refusal/hidden from list+get+locate/fallback purged flag/unrestorable)');
process.exit(0);
