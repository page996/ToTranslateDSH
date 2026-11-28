/**
 * B4 note sessions: every note node is a real DSH session.
 *
 * Uses only documented public APIs (sessionController/approval/events) and only
 * touches sessions this module created. No monkey-patching, wrapping or Proxy of
 * Host services, globals or frozen objects (2026-10-24 incident rule).
 *
 * Session lifecycle:
 *   state({sessionId|address}, signal) -> exists/active/running?  (never activates)
 *   events({address, maxMessages, beforeSeq?}, signal) -> history page
 *   create({sessionId, cwd, agentPreset:'standard'})  for a new note
 *   resolveAgent(sessionId) -> live Agent (resumes cold Sessions)
 *   approval.setPolicy(agent, 'never') -> fail-closed; boundaries reject fast
 *   prompt({requestId, sessionId, mode:'queue', content:[{type:'text',text}]}, signal)
 *
 * Session history is read through the current
 * `@deepseek-ai/dsh-api-session-controller` Host API: `state()` for passive
 * existence/activity and `events()` for message-aligned history pages
 * (`{cursor, records:[{type:'event', event}], hasMore}`). That Host service has
 * NO `inspect()`; `inspect(sessionId)` remains only as a fallback for older Host
 * compositions. Neither read activates the Agent.
 *
 * Streaming: agent-scoped `agent/assistant-stream` frames give live text deltas;
 * host-level `session/event` (filtered to our own session ids) gives tool calls,
 * tool results, usage and turn end.
 *
 * Turn attribution (PT-13 §1): because a prompt is queued, a previous turn
 * (including one abandoned by a timeout) can still publish its `turn/end` after
 * this call starts listening. The session-log cursor is read before the prompt
 * and only a `turn/start` at/after that cursor arms the request; without a
 * matching start, or with a stale seq, a `turn/end` is logged and ignored. A
 * timed-out turn is also cancelled server-side (one error frame, then cancel).
 */
import crypto from 'node:crypto';

const PROMPT_TIMEOUT_MS = 10 * 60 * 1000;
const MAX_EVENT_TEXT = 60000;
const MAX_TODOS = 200;
const TODO_STATUSES = new Set(['pending', 'in_progress', 'completed']);
// PT-08 revise: transcript window. The Host counts user/assistant messages for
// `maxMessages`; we keep the old public bounds (default 300, hard cap 800) and
// allow a bounded number of backwards pages only as a defensive fallback.
const DEFAULT_TRANSCRIPT_LIMIT = 300;
const MAX_TRANSCRIPT_MESSAGES = 800;
const MAX_HISTORY_PAGES = 4;

function clip(value, max) {
  const text = String(value == null ? '' : value);
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** Missing Session detection for both old and current Host error shapes. */
function isSessionNotFound(error) {
  const code = error && typeof error === 'object' ? String(error.code ?? '') : '';
  if (code === 'session/not-found' || code === 'SESSION_QUERY_SESSION_NOT_FOUND') return true;
  return /not[- ]?found/i.test(String(error && error.message ? error.message : error ?? ''));
}

/**
 * Host history reads address a Session through `address`; current Host releases
 * also expose passive `state({sessionId})`. Sending both representations keeps
 * the same call working across Host generations (extra fields are ignored).
 */
function historyRequest(sessionId, extra = {}) {
  return { address: { kind: 'session', sessionId }, sessionId, ...extra };
}

/** A fresh non-cancelled signal for a short passive read. */
function readSignal() {
  return new AbortController().signal;
}


/**
 * PT-08 §H3: normalize the Host `todo/write` payload (`data.todos`) into the
 * `{content, status}` list the note UI (live NDJSON + transcript) consumes.
 */
function sanitizeTodos(value) {
  if (!Array.isArray(value)) return [];
  const todos = [];
  for (const item of value.slice(0, MAX_TODOS)) {
    if (!item || typeof item !== 'object') continue;
    const content = clip(item.content ?? '', 4000);
    const status = TODO_STATUSES.has(item.status) ? item.status : clip(item.status ?? 'pending', 20);
    todos.push({ content, status });
  }
  return todos;
}

function textFromContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('');
}

function reasonSummary(reason) {
  if (!reason || typeof reason !== 'object') return { kind: 'unknown' };
  const out = { kind: String(reason.kind ?? 'unknown') };
  if (reason.kind === 'error' && reason.error) {
    out.error = { code: reason.error.code ?? '', message: clip(reason.error.message ?? '', 600) };
  }
  if (reason.kind === 'aborted' && reason.reason) {
    out.cancel = reason.reason.kind ?? 'aborted';
  }
  return out;
}

function httpError(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}

export function createNoteSessions({ ctx, log, promptTimeoutMs } = {}) {
  const logLine = typeof log === 'function' ? log : () => {};
  // PT-13 §1: production keeps the 10-minute wall; the additive option is a
  // test seam for the timeout->cancel path (never a public API).
  // PT-16: the value may also be a getter so the Model settings panel can change
  // the note turn timeout without reloading the plugin.
  const staticPromptTimeout = Number.isFinite(promptTimeoutMs) && promptTimeoutMs > 0
    ? promptTimeoutMs
    : PROMPT_TIMEOUT_MS;
  function promptTimeoutNow() {
    if (typeof promptTimeoutMs !== 'function') return staticPromptTimeout;
    try {
      const value = Number(promptTimeoutMs());
      // PT-17: 0 means "no turn timeout" (Model settings default); a positive
      // value is the wall-clock deadline; invalid values fall back.
      if (value === 0) return 0;
      return Number.isFinite(value) && value > 0 ? value : staticPromptTimeout;
    } catch {
      return staticPromptTimeout;
    }
  }
  const sessions = new Map();
  const busy = new Set();
  // PT-16: last model selection applied per note session, keyed by the exact
  // selection so a settings change is applied once and an unchanged one is not
  // re-sent on every turn.
  const appliedModelKeys = new Map();

  function service(name) {
    try {
      return ctx && typeof ctx.get === 'function' ? ctx.get(name) : undefined;
    } catch {
      return undefined;
    }
  }

  function controller() {
    const sc = service('sessionController');
    if (!sc) throw httpError(503, 'sessionController is unavailable in this Host composition');
    return sc;
  }

  /**
   * PT-08 revise: passive existence/activity read through the current Host API.
   * The deployed sessionController (`@deepseek-ai/dsh-api-session-controller`)
   * exposes `state()` and `events()` and has no `inspect()`; the old
   * `inspect()` call therefore always failed and existence was reported false.
   * `inspect()` is retained only as a fallback for older Host compositions.
   *
   * @returns {Promise<{cursor: number|null, state: object|null, meta?: object|null}|null>}
   *   null when the Session does not exist / cannot be read.
   */
  async function inspectSession(sessionId) {
    const sc = controller();
    if (typeof sc.state === 'function') {
      try {
        const state = await sc.state(historyRequest(sessionId), readSignal());
        if (!state || typeof state !== 'object') return null;
        return {
          cursor: Number.isSafeInteger(state.cursor) ? state.cursor : null,
          state,
        };
      } catch (error) {
        if (!isSessionNotFound(error)) {
          logLine(`notes: session state read failed for ${sessionId}: ${error?.message ?? error}`);
        }
        return null;
      }
    }
    if (typeof sc.inspect === 'function') {
      try {
        const info = await sc.inspect(sessionId);
        if (!info) return null;
        return { cursor: null, state: null, meta: info.meta ?? info.header ?? null };
      } catch {
        return null;
      }
    }
    if (typeof sc.events === 'function') {
      // History-only composition: a successful page read establishes existence.
      try {
        const window = await readHistoryWindow(sessionId, 1);
        if (!window) return null;
        return { cursor: window.cursor, state: null };
      } catch {
        return null;
      }
    }
    return null;
  }

  /**
   * Read one message-aligned history window through the current Host API.
   * The Host returns chronological records `{type:'event', event}` ending at the
   * observed log end (or the supplied `beforeSeq`) and keeps older events
   * reachable through `hasMore`. Each page normally already satisfies the
   * message budget; additional (bounded) pages are only a defensive fallback
   * for logs whose page carries fewer events than requested.
   *
   * @returns {Promise<{records: Array<{type:string,event:object}>, cursor: number|null, hasMore: boolean}|null>}
   *   null when the Session does not exist.
   */
  async function readHistoryWindow(sessionId, maxMessages) {
    const sc = controller();
    if (typeof sc.events !== 'function') return null;
    const pages = [];
    const seenBoundaries = new Set();
    let beforeSeq;
    let cursor = null;
    let hasMore = false;
    let recordCount = 0;
    for (let pageIndex = 0; pageIndex < MAX_HISTORY_PAGES; pageIndex += 1) {
      const extra = { maxMessages };
      if (Number.isSafeInteger(beforeSeq) && beforeSeq > 0) extra.beforeSeq = beforeSeq;
      let result;
      try {
        result = await sc.events(historyRequest(sessionId, extra), readSignal());
      } catch (error) {
        if (isSessionNotFound(error)) return null;
        throw error;
      }
      if (!result || typeof result !== 'object') break;
      if (cursor === null && Number.isSafeInteger(result.cursor)) cursor = result.cursor;
      const records = Array.isArray(result.records) ? result.records : [];
      pages.unshift(records);
      recordCount += records.length;
      hasMore = Boolean(result.hasMore);
      if (!hasMore || !records.length) break;
      const firstEvent = records.find((record) => record && typeof record === 'object' && record.event)?.event;
      const firstSeq = firstEvent && Number.isSafeInteger(firstEvent.seq) ? firstEvent.seq : null;
      if (firstSeq === null || firstSeq <= 0 || seenBoundaries.has(firstSeq)) break;
      seenBoundaries.add(firstSeq);
      beforeSeq = firstSeq;
      if (recordCount >= maxMessages) break;
    }
    return { records: pages.flat(), cursor, hasMore };
  }

  async function ensure(note) {
    const cached = sessions.get(note.sessionId);
    if (cached && cached.agent) return cached;
    const sc = controller();
    const existing = await inspectSession(note.sessionId);
    if (!existing) {
      try {
        await sc.create({ sessionId: note.sessionId, cwd: note.cwd, agentPreset: 'standard' });
      } catch (error) {
        // The Session may have been created concurrently; inspect again below.
        logLine(`notes: create session ${note.sessionId} returned ${error?.message ?? error}`);
      }
    }
    let resolved = await sc.resolveAgent(note.sessionId);
    if (!resolved || resolved.error || !resolved.agent) {
      try {
        await sc.create({ sessionId: note.sessionId, cwd: note.cwd, agentPreset: 'standard' });
      } catch {
        /* keep the original error below */
      }
      resolved = await sc.resolveAgent(note.sessionId);
    }
    if (!resolved || resolved.error || !resolved.agent) {
      const error = new Error(`could not resolve the note session (${resolved?.error?.code ?? 'unknown'})`);
      error.status = 409;
      throw error;
    }
    const state = {
      sessionId: note.sessionId,
      cwd: note.cwd,
      agentPreset: 'standard',
      agent: resolved.agent,
      active: false,
      controller: null,
      startedAt: Date.now(),
    };
    try {
      const approval = service('approval');
      if (approval && typeof approval.setPolicy === 'function') {
        approval.setPolicy(resolved.agent, 'never');
        state.approval = 'never';
      } else {
        state.approval = 'unavailable';
        logLine('notes: approval service unavailable; approval policy not pinned');
      }
    } catch (error) {
      state.approval = 'failed';
      logLine(`notes: could not pin approval policy: ${error?.message ?? error}`);
    }
    sessions.set(note.sessionId, state);
    logLine(`notes: session ${note.sessionId} ready (approval=${state.approval})`);
    return state;
  }

  function sessionInfo(note) {
    const state = sessions.get(note.sessionId);
    return {
      sessionId: note.sessionId,
      exists: Boolean(state && state.agent),
      agentPreset: state?.agentPreset ?? 'standard',
      approval: state?.approval ?? 'never',
      cwd: note.cwd,
      active: Boolean(state && state.active),
    };
  }

  /**
   * PT-16: apply the configured note-assistant model selection through the
   * documented `sessionController.selectModel` seam. A no-op when no explicit
   * route is configured or when this exact selection was already applied to the
   * session. Failures are reported to the caller and never fail the turn.
   */
  async function applyModelSelection(note, modelProvider) {
    if (typeof modelProvider !== 'function') return { applied: false, reason: 'unconfigured' };
    let selection = null;
    try {
      selection = await modelProvider();
    } catch (error) {
      return { applied: false, error: String(error?.message ?? error).slice(0, 300) };
    }
    if (!selection || !selection.provider || !selection.model) return { applied: false, reason: 'follow-default' };
    const key = `${selection.provider}/${selection.model}/${selection.reasoningEffort || ''}`;
    if (appliedModelKeys.get(note.sessionId) === key) {
      return { applied: true, cached: true, selection: { ...selection } };
    }
    let sc;
    try {
      sc = controller();
    } catch (error) {
      return { applied: false, error: String(error?.message ?? error).slice(0, 300) };
    }
    if (typeof sc.selectModel !== 'function') {
      logLine(`notes: sessionController.selectModel is unavailable; keeping the session model for ${note.sessionId}`);
      return { applied: false, reason: 'unsupported' };
    }
    try {
      await sc.selectModel({
        sessionId: note.sessionId,
        provider: String(selection.provider),
        model: String(selection.model),
        ...(selection.reasoningEffort ? { reasoningEffort: String(selection.reasoningEffort) } : {}),
      });
      appliedModelKeys.set(note.sessionId, key);
      logLine(`notes: model selection applied for ${note.sessionId}: ${key}`);
      return { applied: true, selection: { ...selection } };
    } catch (error) {
      const message = String(error?.message ?? error).slice(0, 500);
      logLine(`notes: model selection failed for ${note.sessionId} (${key}): ${message}`);
      return { applied: false, error: message, selection: { ...selection } };
    }
  }

  function emit(callback, payload) {
    try {
      callback(payload);
    } catch (error) {
      logLine(`notes: stream callback failed: ${error?.message ?? error}`);
    }
  }

  /**
   * Send one prompt into the note session and stream normalized NDJSON events.
   * Returns a promise that settles when the turn ends, the caller aborts, or the
   * prompt times out. The note session stays alive for the next message.
   */
  async function sendMessage(note, text, { onEvent, signal, contextProvider, toolProvider, modelProvider } = {}) {
    const message = String(text == null ? '' : text).trim();
    if (!message) throw httpError(400, 'a message is required');
    if (busy.has(note.sessionId)) throw httpError(409, 'this note is already generating a reply');
    busy.add(note.sessionId);
    let state = null;
    try {
      state = await ensure(note);
    } catch (error) {
      busy.delete(note.sessionId);
      throw error;
    }
    if (state.active) {
      busy.delete(note.sessionId);
      throw httpError(409, 'this note is already generating a reply');
    }
    const callback = typeof onEvent === 'function' ? onEvent : () => {};
    // PT-16: apply the Model settings note-assistant selection before the turn.
    // The controller's selectModel also saves the deployment default (platform
    // behavior); a failure only logs and the turn keeps the session's model.
    let modelOutcome = null;
    if (typeof modelProvider === 'function') {
      try {
        modelOutcome = await applyModelSelection(note, modelProvider);
      } catch (error) {
        modelOutcome = { applied: false, error: String(error?.message ?? error).slice(0, 300) };
        logLine(`notes: model selection failed for ${note.sessionId}: ${modelOutcome.error}`);
      }
    }
    // B5/B6: register scope-local graph/evidence tools on this agent only (never
    // global). Re-attempt on each prompt is cheap and heals agents that were
    // resumed before a plugin reload registered the current tool set.
    if (typeof toolProvider === 'function' && state.agent && state.agent.ctx && state.agent.ctx.tools) {
      try {
        const definitions = await toolProvider();
        for (const definition of Array.isArray(definitions) ? definitions : []) {
          if (!definition || !definition.name || typeof definition.execute !== 'function') continue;
          try {
            state.agent.ctx.tools.register(definition);
          } catch (error) {
            if (!/duplicate|already|exists/i.test(String(error?.message ?? error))) {
              logLine(`notes: could not register tool ${definition.name}: ${error?.message ?? error}`);
            }
          }
        }
        state.toolsRegistered = true;
      } catch (error) {
        state.toolsRegistered = false;
        logLine(`notes: could not register agent tools: ${error?.message ?? error}`);
      }
    } else if (typeof toolProvider === 'function') {
      logLine(`notes: agent tools unavailable; skipped graph/evidence tool registration for ${note.sessionId}`);
    }
    let prompts = message;
    try {
      if (typeof contextProvider === 'function') {
        const context = await contextProvider();
        if (context && context.text) {
          prompts = `${context.text}\n[user-message]\n${message}`;
          // B8: a context provider may describe the exact context events the UI
          // should see (for example `skill-context` with the injected text). The
          // legacy single `graph-context` event stays as the fallback so older
          // providers keep their behavior.
          const providedEvents = Array.isArray(context.events) ? context.events.filter(Boolean) : [];
          if (providedEvents.length) {
            for (const event of providedEvents) emit(callback, event);
          } else {
            emit(callback, { type: 'graph-context', bytes: context.bytes ?? Buffer.byteLength(context.text, 'utf8') });
          }
        }
      }
    } catch (error) {
      logLine(`notes: prompt context failed: ${error?.message ?? error}`);
    }
    const sc = controller();
    const abort = new AbortController();
    const onAbort = () => {
      try { abort.abort(); } catch { /* ignore */ }
    };
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
    state.active = true;
    state.controller = abort;
    let offStream = null;
    let offHost = null;
    let finishResolve;
    const finished = new Promise((resolve) => { finishResolve = resolve; });
    let sawDelta = false;
    let textAccum = '';
    let usage = null;
    let toolCount = 0;
    // PT-13 §1 turn attribution. `startCursor` is the session-log cursor read
    // right before the prompt; `sawTurnStart` proves a fresh turn began after
    // it; `settled` freezes the turn handlers once this request has converged.
    let startCursor = null;
    let sawTurnStart = false;
    let settled = false;

    try {
      if (state.agent && state.agent.ctx && typeof state.agent.ctx.on === 'function') {
        offStream = state.agent.ctx.on('agent/assistant-stream', (payload) => {
          try {
            if (!payload || payload.agent?.id !== note.sessionId) return;
            const frame = payload.frame;
            if (!frame) return;
            if (frame.type !== 'chunk') return;
            const chunk = frame.chunk;
            if (!chunk || typeof chunk !== 'object') return;
            if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
              sawDelta = true;
              textAccum += chunk.text;
              emit(callback, { type: 'text-delta', text: chunk.text });
            } else if (chunk.type === 'reasoning-delta' && typeof chunk.text === 'string') {
              emit(callback, { type: 'reasoning-delta', text: chunk.text });
            }
          } catch (error) {
            logLine(`notes: stream frame error: ${error?.message ?? error}`);
          }
        });
      }
      offHost = ctx.on('session/event', (session, event) => {
        try {
          if (!session || session.id !== note.sessionId || !event) return;
          const data = event.data ?? {};
          // PT-13 §1: seq is a defensive comparison only — an older Host
          // generation may omit it, so an absent/non-integer seq degrades to
          // "no comparison", never to an accidental match.
          const seq = Number.isSafeInteger(event.seq) ? event.seq : null;
          // PT-13 §1: "comparable" needs both numbers *and* one seq space. The
          // request header / user message of a fresh prompt are appended after
          // the cursor was read, so seeing one at/below the cursor proves the
          // Host's cursor and live seqs are not comparable (legacy or mocked
          // transports that restart seq numbering); then degrade to the
          // turn/start gate instead of misreading every new turn as stale.
          if (startCursor !== null && seq !== null && seq <= startCursor
            && (event.type === 'request/header' || event.type === 'user/message')) {
            logLine(`notes: session ${note.sessionId} cursor ${startCursor} is not comparable with live seq ${seq}; using turn/start attribution`);
            startCursor = null;
          }
          const staleSeq = seq !== null && startCursor !== null && seq <= startCursor;
          switch (event.type) {
            case 'turn/start':
              // An old turn's start (at/before the pre-prompt cursor) must not
              // arm this request; ignore it without NDJSON noise.
              if (settled) {
                logLine(`notes: ignoring turn/start after settle for ${note.sessionId}`);
                break;
              }
              if (staleSeq) {
                logLine(`notes: ignoring stale turn/start seq=${event.seq} for ${note.sessionId} (startCursor=${startCursor})`);
                break;
              }
              sawTurnStart = true;
              emit(callback, { type: 'turn-start', turn: data.turn ?? null });
              break;
            // PT-08 §H3: the Host session records `todo_write` as a durable
            // `todo/write` snapshot; forward it immediately (event order is
            // preserved: turn-start, todo-write, tool-call...).
            case 'todo/write':
              emit(callback, { type: 'todo-write', todos: sanitizeTodos(data.todos) });
              break;
            case 'request/header': {
              const tools = Array.isArray(data.header?.tools) ? data.header.tools : [];
              emit(callback, {
                type: 'request-header',
                toolCount: tools.length,
                tools: tools.map((tool) => tool?.name).filter(Boolean).slice(0, 60),
                provider: data.header?.config?.provider ?? null,
                model: data.header?.config?.model ?? null,
              });
              break;
            }
            case 'user/message':
              emit(callback, { type: 'user-message', text: clip(textFromContent(data.content), MAX_EVENT_TEXT) });
              break;
            case 'assistant/message': {
              const message = data.message ?? {};
              const full = textFromContent(message.content);
              if (full) {
                textAccum = full;
                if (!sawDelta) emit(callback, { type: 'text-delta', text: full });
                emit(callback, { type: 'assistant-final', text: clip(full, MAX_EVENT_TEXT), usage: data.usage ?? null });
              }
              if (data.usage) usage = data.usage;
              break;
            }
            case 'tool/call': {
              toolCount += 1;
              emit(callback, {
                type: 'tool-call',
                callId: String(data.callId ?? ''),
                name: clip(data.name ?? 'tool', 120),
                arguments: clip(data.arguments ?? '', 4000),
              });
              break;
            }
            case 'tool/result': {
              const message = data.message ?? {};
              emit(callback, {
                type: 'tool-result',
                callId: String(message.toolCallId ?? ''),
                text: clip(textFromContent(message.content), 8000),
                isError: Boolean(message.isError),
                error: data.error ? { code: data.error.code ?? '', reason: clip(data.error.reason ?? '', 600) } : null,
              });
              break;
            }
            case 'turn/end': {
              // PT-13 §1: only the turn this request started may settle it.
              if (settled) {
                logLine(`notes: ignoring turn/end after settle for ${note.sessionId}`);
                break;
              }
              if (!sawTurnStart) {
                logLine(`notes: ignoring turn/end without a matching turn/start for ${note.sessionId}`);
                break;
              }
              if (staleSeq) {
                logLine(`notes: ignoring stale turn/end seq=${event.seq} for ${note.sessionId} (startCursor=${startCursor})`);
                break;
              }
              settled = true;
              const reason = reasonSummary(data.reason);
              emit(callback, { type: 'turn-end', reason, usage, toolCount });
              finishResolve({ reason });
              break;
            }
            case 'assistant/attempt':
              break;
            default:
              break;
          }
        } catch (error) {
          logLine(`notes: host event error: ${error?.message ?? error}`);
        }
      });

      emit(callback, {
        type: 'session',
        sessionId: note.sessionId,
        agentPreset: 'standard',
        approval: state.approval,
        cwd: note.cwd,
      });
      // PT-13 §1: read where the session log ends before the prompt is queued.
      // A Host without a readable cursor degrades to "a fresh turn/start must be
      // seen" (startCursor stays null); a read failure never blocks the turn.
      try {
        const before = await inspectSession(note.sessionId);
        startCursor = before && Number.isSafeInteger(before.cursor) ? before.cursor : null;
      } catch (error) {
        startCursor = null;
        logLine(`notes: start cursor read failed for ${note.sessionId}: ${error?.message ?? error}`);
      }
      const requestId = `note-req-${crypto.randomUUID()}`;
      await sc.prompt({
        requestId,
        sessionId: note.sessionId,
        mode: 'queue',
        content: [{ type: 'text', text: prompts }],
      }, abort.signal);
      emit(callback, { type: 'accepted' });
      let timer = null;
      const timeoutMs = promptTimeoutNow();
      const timeout = new Promise((resolve) => {
        // PT-17: 0 / negative means unlimited — only turn-end or abort settles.
        if (!(timeoutMs > 0)) return;
        timer = setTimeout(() => resolve({ reason: { kind: 'timeout' } }), timeoutMs);
      });
      const aborted = new Promise((resolve) => {
        if (abort.signal.aborted) resolve({ reason: { kind: 'aborted', cancel: 'caller' } });
        else abort.signal.addEventListener('abort', () => resolve({ reason: { kind: 'aborted', cancel: 'caller' } }), { once: true });
      });
      const result = await Promise.race([finished, timeout, aborted]);
      clearTimeout(timer);
      // PT-13 §1: the request has converged (turn end, caller abort or timeout),
      // so every later session event belongs to no live request of ours — the
      // handlers stay installed until `finally` but must not emit frames.
      settled = true;
      const reason = result && result.reason ? result.reason : { kind: 'completed' };
      if (reason.kind === 'aborted') {
        try {
          await sc.cancel({ sessionId: note.sessionId });
        } catch (error) {
          logLine(`notes: cancel failed: ${error?.message ?? error}`);
        }
      }
      if (reason.kind === 'timeout') {
        emit(callback, { type: 'error', message: 'note turn timed out' });
        // PT-13 §1 (G3): a timed-out turn is cancelled server-side, not just
        // reported; the error frame is already out and a cancel failure only
        // logs (the returned reason stays `timeout`).
        try {
          await sc.cancel({ sessionId: note.sessionId });
        } catch (error) {
          logLine(`notes: cancel after timeout failed: ${error?.message ?? error}`);
        }
      }
      return { accepted: true, reason, usage, toolCount, model: modelOutcome };
    } catch (error) {
      emit(callback, {
        type: 'error',
        message: clip(error?.message ?? String(error), 1000),
        status: error?.status ?? null,
      });
      throw error;
    } finally {
      state.active = false;
      state.controller = null;
      busy.delete(note.sessionId);
      try { if (offStream) offStream(); } catch { /* ignore */ }
      try { if (offHost) offHost(); } catch { /* ignore */ }
      if (signal) signal.removeEventListener('abort', onAbort);
    }
  }

  function isBusy(sessionId) {
    return busy.has(sessionId);
  }

  async function stop(note) {
    const state = sessions.get(note.sessionId);
    if (state && state.controller) {
      try { state.controller.abort(); } catch { /* ignore */ }
    }
    try {
      await controller().cancel({ sessionId: note.sessionId });
    } catch (error) {
      logLine(`notes: stop cancel failed: ${error?.message ?? error}`);
    }
    return { stopped: true, active: Boolean(state && state.active) };
  }

  /** Read the conversation from the authoritative DSH session log. */
  async function transcript(note, { limit = DEFAULT_TRANSCRIPT_LIMIT } = {}) {
    const maxMessages = Math.max(20, Math.min(Number(limit) || DEFAULT_TRANSCRIPT_LIMIT, MAX_TRANSCRIPT_MESSAGES));
    const sc = controller();
    let records = [];
    let header = null;
    if (typeof sc.events === 'function') {
      // Current Host: passive, message-aligned history pages. A successful read
      // (even of an empty log) establishes existence; a missing Session throws
      // the Host's `session/not-found`.
      let window;
      try {
        window = await readHistoryWindow(note.sessionId, maxMessages);
      } catch (error) {
        logLine(`notes: session history read failed for ${note.sessionId}: ${error?.message ?? error}`);
        return { events: [], messages: [], exists: false, header: null };
      }
      if (!window) return { events: [], messages: [], exists: false, header: null };
      records = window.records;
      header = window.cursor === null ? null : { cursor: window.cursor };
    } else if (typeof sc.inspect === 'function') {
      // Legacy Host composition (and older mocked Hosts): inspect() carries both
      // existence and the session log.
      let info = null;
      try {
        info = await sc.inspect(note.sessionId);
      } catch {
        info = null;
      }
      if (!info) return { events: [], messages: [], exists: false, header: null };
      header = info.meta ?? info.header ?? null;
      records = (Array.isArray(info.events) ? info.events : []).map((event) => ({ type: 'event', event }));
    } else {
      return { events: [], messages: [], exists: false, header: null };
    }
    const events = [];
    for (const record of records) {
      const event = record && typeof record === 'object' ? record.event : null;
      if (!event || !event.type) continue;
      events.push(event);
    }
    const messages = [];
    for (const event of events) {
      if (!event || !event.type) continue;
      const data = event.data ?? {};
      if (event.type === 'user/message') {
        // The Host injects runtime/skill/time context as extra user/message
        // events; only a message whose source kind is `user` is the real prompt.
        const sourceKind = data && data.source && typeof data.source === 'object' ? data.source.kind : null;
        if (sourceKind && sourceKind !== 'user') continue;
        let text = textFromContent(data.content);
        // PT-13 §1: strip the plugin-injected context prefix for display. The
        // plugin joins [skill-context] -> [graph-context] -> [article-context]
        // -> [edge-context] -> [attachments-context] -> [evidence-context]
        // blocks with `\n---\n` before `\n[user-message]\n`, so only a known
        // block tag at the very start marks a prefixed prompt (in any
        // subset/order); real user text is only cut when both hold.
        const marker = '\n[user-message]\n';
        const CONTEXT_TAGS = [
          '[skill-context]',
          '[graph-context]',
          '[article-context]',
          '[edge-context]',
          '[attachments-context]',
          '[evidence-context]',
        ];
        const hasContextPrefix = CONTEXT_TAGS.some((tag) => text.startsWith(tag));
        if (hasContextPrefix && text.includes(marker)) text = text.slice(text.indexOf(marker) + marker.length);
        messages.push({ role: 'user', text: clip(text, MAX_EVENT_TEXT), seq: event.seq ?? null, time: event.time ?? null });
      } else if (event.type === 'assistant/message') {
        const message = data.message ?? {};
        messages.push({
          role: 'assistant',
          text: clip(textFromContent(message.content), MAX_EVENT_TEXT),
          usage: data.usage ?? null,
          seq: event.seq ?? null,
          time: event.time ?? null,
        });
      } else if (event.type === 'tool/call') {
        messages.push({
          role: 'tool-call',
          name: clip(data.name ?? 'tool', 120),
          arguments: clip(data.arguments ?? '', 8000),
          seq: event.seq ?? null,
          time: event.time ?? null,
        });
      } else if (event.type === 'tool/result') {
        const message = data.message ?? {};
        messages.push({
          role: 'tool',
          text: clip(textFromContent(message.content), 12000),
          isError: Boolean(message.isError),
          seq: event.seq ?? null,
          time: event.time ?? null,
        });
      } else if (event.type === 'todo/write') {
        // PT-08 §H3: transcript keeps the todo snapshot in event order so the
        // history renderer can show the latest plan under its turn.
        messages.push({
          role: 'todo',
          todos: sanitizeTodos(data.todos),
          seq: event.seq ?? null,
          time: event.time ?? null,
        });
      } else if (event.type === 'turn/end') {
        messages.push({ role: 'turn-end', reason: reasonSummary(data.reason), seq: event.seq ?? null, time: event.time ?? null });
      }
    }
    const bounded = messages.slice(-maxMessages);
    // Host-injected context (runtime/skill/time preambles) arrives as extra
    // user/message events inside one turn. Keep only the last consecutive user
    // message so the sidebar shows the actual prompt per turn.
    const collapsed = [];
    for (const message of bounded) {
      if (message.role === 'user' && collapsed.length && collapsed[collapsed.length - 1].role === 'user') {
        collapsed[collapsed.length - 1] = message;
        continue;
      }
      collapsed.push(message);
    }
    return {
      exists: true,
      header,
      messages: collapsed,
      eventCount: events.length,
    };
  }

  async function dispose(note) {
    const state = sessions.get(note.sessionId);
    if (state) sessions.delete(note.sessionId);
    appliedModelKeys.delete(note.sessionId);
  }

  return {
    ensure,
    sendMessage,
    stop,
    isBusy,
    transcript,
    inspect: inspectSession,
    sessionInfo,
    dispose,
  };
}
