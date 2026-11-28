/**
 * PT-16 regression: the vision helpers must forward the route's session id.
 *
 * Provider gateways such as opencode-go route every request by an
 * `x-opencode-session` header derived from `GenerateOptions.sessionId`; a
 * missing id makes the page-QA and equation-vision calls fail with
 * `MissingSessionID` even though the text pipeline works. This test uses a
 * fake Host `ctx` and asserts the exact `/sessionId/` field on both vision
 * request builders.
 *
 *   node tools/test_vision_session.mjs
 */
import assert from 'node:assert/strict';
import { reconstructEquationBatchFromImages, reconstructEquationFromImage } from '../lib/visual.js';

function makeCtx(calls) {
  return {
    get(name) {
      if (name === 'attachments') {
        return {
          async saveImage({ name, mediaType }) {
            return { type: 'image', attachment: { id: `att-${name}`, mediaType } };
          },
        };
      }
      if (name === 'llm') return null; // unused: ctx.llm is read directly below
      return undefined;
    },
    llm: {
      async *stream(request) {
        calls.push(request);
        yield { type: 'text-delta', text: JSON.stringify({ id: 'b1', kind: 'equation', latex: 'E = mc^2', equations: [] }) };
        yield { type: 'finish', reason: { kind: 'stop' } };
      },
    },
  };
}

{
  const calls = [];
  const ctx = makeCtx(calls);
  const route = { provider: 'mock-provider', model: 'mock-model', sessionId: 'pt-job-test-1' };
  try {
    await reconstructEquationFromImage(ctx, route, {
      data: Buffer.from([1, 2, 3]),
      name: 'eq-1.png',
      page: 1,
      equationId: 'b1',
      requestImages: true,
    });
  } catch {
    /* parser strictness is irrelevant here; the request must already be captured */
  }
  assert.equal(calls.length, 1, 'one vision request expected');
  assert.equal(calls[0].sessionId, 'pt-job-test-1', 'single-image vision call must forward route.sessionId');
  assert.equal(calls[0].provider, 'mock-provider');
  assert.equal(calls[0].model, 'mock-model');
}

{
  const calls = [];
  const ctx = makeCtx(calls);
  const route = { provider: 'mock-provider', model: 'mock-model', sessionId: 'pt-job-test-2' };
  try {
    await reconstructEquationBatchFromImages(ctx, route, [
      { id: 'b1', data: Buffer.from([1]), name: 'b1.png', page: 1 },
    ]);
  } catch {
    /* same: only the request matters */
  }
  assert.equal(calls.length, 1, 'one batched vision request expected');
  assert.equal(calls[0].sessionId, 'pt-job-test-2', 'batched vision call must forward route.sessionId');
}

{
  // No session id on the route -> the request carries none (default behavior is
  // preserved for providers that do not need conversation routing).
  const calls = [];
  const ctx = makeCtx(calls);
  try {
    await reconstructEquationFromImage(ctx, { provider: 'p', model: 'm' }, {
      data: Buffer.from([1]),
      name: 'eq-none.png',
    });
  } catch { /* ignore */ }
  assert.equal(calls.length, 1);
  assert.equal(calls[0].sessionId, undefined, 'an absent route.sessionId must stay absent');
}

console.log('test_vision_session: PASS (single/batched vision requests forward route.sessionId; absent stays absent)');
