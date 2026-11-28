/**
 * Module-level test for the PT-11 file approval gateway.
 *
 *   node tools/test_gateway.mjs
 *
 * Uses a throwaway directory tree for impact statistics and a mock audit
 * recorder; never touches the real plugin state or the Host.
 */
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createGateway } from '../lib/gateway.js';

const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'pt-gateway-'));
const docDir = path.join(root, 'doc-aaaaaaaaaaaa');
await fsp.mkdir(docDir, { recursive: true });
const DOC = 'doc-aaaaaaaaaaaa';
const DOC2 = 'doc-bbbbbbbbbbbb';

const resolveDocDir = async () => docDir;
const silent = () => {};

function recordingAudit() {
  const entries = [];
  return {
    entries,
    audit: {
      append: async (docId, entry) => {
        entries.push({ docId, entry });
        return { id: `aud-${entries.length.toString(16)}`, at: new Date().toISOString() };
      },
    },
  };
}

function makeClock(startMs = Date.parse('2026-01-01T00:00:00.000Z')) {
  let current = startMs;
  return {
    now: () => current,
    advance: (ms) => { current += ms; },
  };
}

const results = [];
async function check(name, fn) {
  try {
    await fn();
    results.push(['ok', name]);
  } catch (error) {
    results.push(['FAIL', name, error?.message ?? String(error)]);
  }
}

/** Await a rejection and assert the structured error fields. */
async function expectError(promise, expected, label = '') {
  let error = null;
  try {
    await promise;
  } catch (caught) {
    error = caught;
  }
  assert.ok(error, `expected a rejection${label ? ` (${label})` : ''}`);
  const tag = label || 'error';
  for (const [key, value] of Object.entries(expected)) {
    assert.equal(error[key], value, `${tag} field ${key}: got ${JSON.stringify(error[key])} (message: ${error.message})`);
  }
  return error;
}

async function writeFixture(relative, content) {
  const target = path.join(docDir, relative);
  await fsp.mkdir(path.dirname(target), { recursive: true });
  await fsp.writeFile(target, content);
  return target;
}

/* ------------------------------------------------------------------ mint */

await check('mint returns a pending approval, a 5 minute TTL and a mint audit entry', async () => {
  const recorder = recordingAudit();
  const gateway = createGateway({ audit: recorder.audit, resolveDocDir, log: silent });
  const before = Date.now();
  const minted = await gateway.mint(DOC, { op: 'write', path: 'notes/shape.json', bytes: 7, actor: { kind: 'user' } });
  const after = Date.now();
  assert.match(minted.approvalId, /^apr-[a-f0-9]{16}$/);
  assert.equal(minted.status, 'pending');
  const expires = Date.parse(minted.expiresAt);
  assert.ok(
    expires >= before + 300000 - 1000 && expires <= after + 300000 + 1000,
    `mint TTL should be 5 minutes: ${minted.expiresAt}`,
  );
  assert.deepEqual(minted.summary, {
    op: 'write',
    path: 'notes/shape.json',
    recursive: false,
    bookkeeping: true,
    exists: false,
    kind: null,
    files: 0,
    bytes: 7,
    truncated: false,
    existingBytes: null,
  });
  assert.equal(recorder.entries.length, 1);
  const [{ docId: auditDocId, entry }] = recorder.entries;
  assert.equal(auditDocId, DOC);
  assert.equal(entry.op, 'file.approval.mint');
  assert.deepEqual(entry.actor, { kind: 'user' });
  assert.equal(entry.target.path, 'notes/shape.json');
  assert.equal(entry.detail.approvalId, minted.approvalId);
  assert.equal(entry.affected.operation, 'write');
  assert.equal(entry.affected.exists, false);
  assert.equal(entry.affected.bytes, 7);
  const listed = await gateway.list(DOC);
  assert.equal(listed.length, 1);
  assert.equal(listed[0].approvalId, minted.approvalId);
});

await check('write impact reports whether the target exists and its current size', async () => {
  await writeFixture('notes/existing.json', 'hello');
  const gateway = createGateway({ resolveDocDir, log: silent });
  const overwrite = await gateway.mint(DOC, { op: 'write', path: 'notes/existing.json', bytes: 12 });
  assert.equal(overwrite.summary.exists, true);
  assert.equal(overwrite.summary.kind, 'file');
  assert.equal(overwrite.summary.files, 1);
  assert.equal(overwrite.summary.existingBytes, 5);
  assert.equal(overwrite.summary.bytes, 12);
  const folderTarget = await gateway.mint(DOC, { op: 'write', path: 'notes/existing.json/nested.txt' });
  assert.equal(folderTarget.summary.exists, false);
});

await check('delete impact counts files and bytes recursively; non-recursive reports direct entries', async () => {
  await writeFixture('graph/impact-tree/a.json', 'aaa'); // 3 bytes
  await writeFixture('graph/impact-tree/sub/b.json', 'bbbbb'); // 5 bytes
  await writeFixture('graph/impact-tree/sub/deep/c.json', 'ccccccc'); // 7 bytes
  const gateway = createGateway({ resolveDocDir, log: silent });
  const recursive = await gateway.mint(DOC, { op: 'delete', path: 'graph/impact-tree', recursive: true });
  assert.equal(recursive.summary.exists, true);
  assert.equal(recursive.summary.kind, 'dir');
  assert.equal(recursive.summary.recursive, true);
  assert.equal(recursive.summary.files, 3);
  assert.equal(recursive.summary.bytes, 15);
  assert.equal(recursive.summary.truncated, false);
  const direct = await gateway.mint(DOC, { op: 'delete', path: 'graph/impact-tree' });
  assert.equal(direct.summary.recursive, false);
  assert.equal(direct.summary.exists, true);
  assert.equal(direct.summary.files, 2); // a.json + sub/
  assert.equal(direct.summary.bytes, 3);
  const missing = await gateway.mint(DOC, { op: 'delete', path: 'graph/missing-tree' });
  assert.equal(missing.summary.exists, false);
  assert.equal(missing.summary.files, 0);
  assert.equal(missing.summary.bytes, 0);
  const single = await gateway.mint(DOC, { op: 'delete', path: 'graph/impact-tree/a.json' });
  assert.equal(single.summary.kind, 'file');
  assert.equal(single.summary.files, 1);
  assert.equal(single.summary.bytes, 3);
});

await check('mkdir impact reports existence', async () => {
  await fsp.mkdir(path.join(docDir, 'evidence', 'already-there'), { recursive: true });
  const gateway = createGateway({ resolveDocDir, log: silent });
  const fresh = await gateway.mint(DOC, { op: 'mkdir', path: 'evidence/brand-new' });
  assert.equal(fresh.summary.exists, false);
  assert.equal(fresh.summary.files, 0);
  assert.equal(fresh.summary.bytes, 0);
  const existing = await gateway.mint(DOC, { op: 'mkdir', path: 'evidence/already-there' });
  assert.equal(existing.summary.exists, true);
  assert.equal(existing.summary.kind, 'dir');
});

await check('recursive impact stops at the file cap and reports truncated', async () => {
  for (let index = 0; index < 6; index += 1) {
    await writeFixture(`graph/truncated-tree/file-${index}.json`, 'x');
  }
  const gateway = createGateway({ resolveDocDir, maxImpactFiles: 3, log: silent });
  const minted = await gateway.mint(DOC, { op: 'delete', path: 'graph/truncated-tree', recursive: true });
  assert.equal(minted.summary.truncated, true);
  assert.equal(minted.summary.files, 3);
});

await check('mint rejects invalid operations, non-bookkeeping paths and malformed paths', async () => {
  const gateway = createGateway({ resolveDocDir, log: silent });
  await expectError(gateway.mint(DOC, { op: 'move', path: 'notes/a.json' }), { status: 400, code: 'invalid-op' }, 'invalid op');
  await expectError(gateway.mint(DOC, { op: 'write', path: 'work/a.txt' }), { status: 400, code: 'not-bookkeeping' }, 'work path');
  await expectError(gateway.mint(DOC, { op: 'write', path: 'notes2/a.json' }), { status: 400, code: 'not-bookkeeping' }, 'notes2');
  await expectError(gateway.mint(DOC, { op: 'write', path: '' }), { status: 400 }, 'empty path');
  await expectError(gateway.mint(DOC, { op: 'write', path: '../notes/x.json' }), { status: 400 }, 'escape');
  await expectError(gateway.mint(DOC, { op: 'write', path: 'C:\\Windows\\x.json' }), { status: 400 }, 'absolute');
  await expectError(gateway.mint('', { op: 'write', path: 'notes/a.json' }), { status: 400, code: 'invalid-doc-id' }, 'doc id');
});

await check('mint normalizes paths like the workspace and forces recursive=false for write/mkdir', async () => {
  const gateway = createGateway({ resolveDocDir, log: silent });
  const minted = await gateway.mint(DOC, { op: 'write', path: 'notes/../notes/./norm.json', recursive: true, bytes: 2 });
  assert.equal(minted.summary.path, 'notes/norm.json');
  assert.equal(minted.summary.recursive, false);
  const approved = await gateway.decide(DOC, minted.approvalId, { approve: true });
  assert.equal(approved.status, 'approved');
  const consumed = await gateway.consume(DOC, minted.approvalId, { op: 'write', path: 'notes//norm.json' });
  assert.deepEqual(consumed, { ok: true });
});

await check('mint degrades safely without a doc-dir resolver, audit or log', async () => {
  const logs = [];
  const gateway = createGateway({ log: (line) => logs.push(line) });
  const minted = await gateway.mint(DOC, { op: 'delete', path: 'notes/unknown.json', recursive: true });
  assert.equal(minted.status, 'pending');
  assert.equal(minted.summary.exists, null);
  assert.equal(minted.summary.degraded, true);
  assert.ok(logs.some((line) => line.includes('resolveDocDir')), `expected resolveDocDir warning, got: ${logs.join(' | ')}`);
  assert.ok(logs.some((line) => line.includes('audit is unavailable')), 'expected audit warning');
  const decided = await gateway.decide(DOC, minted.approvalId, { approve: true });
  assert.equal(decided.status, 'approved');
  assert.deepEqual(await gateway.consume(DOC, minted.approvalId, { op: 'delete', path: 'notes/unknown.json', recursive: true }), { ok: true });
});

await check('audit failures are logged but never break mint/decide/consume', async () => {
  const logs = [];
  const gateway = createGateway({
    audit: { append: async () => { throw new Error('disk full'); } },
    resolveDocDir,
    log: (line) => logs.push(line),
  });
  const minted = await gateway.mint(DOC, { op: 'write', path: 'notes/audit-fail.json' });
  assert.equal(minted.status, 'pending');
  const decided = await gateway.decide(DOC, minted.approvalId, { approve: true });
  assert.equal(decided.status, 'approved');
  assert.deepEqual(await gateway.consume(DOC, minted.approvalId, { op: 'write', path: 'notes/audit-fail.json' }), { ok: true });
  assert.equal(logs.filter((line) => line.includes('audit append failed')).length, 2, 'mint and approve must both log the audit failure');
});

/* ---------------------------------------------------------------- decide */

await check('decide approves once with audit and never executes the injected executors', async () => {
  const recorder = recordingAudit();
  const executorCalls = [];
  const gateway = createGateway({
    audit: recorder.audit,
    resolveDocDir,
    log: silent,
    executors: {
      writeFile: (...args) => executorCalls.push(['writeFile', ...args]),
      deleteEntry: (...args) => executorCalls.push(['deleteEntry', ...args]),
      makeDirectory: (...args) => executorCalls.push(['makeDirectory', ...args]),
    },
  });
  const minted = await gateway.mint(DOC, { op: 'write', path: 'notes/decide.json' });
  const first = await gateway.decide(DOC, minted.approvalId, { approve: true, actor: { kind: 'user' } });
  assert.equal(first.status, 'approved');
  assert.equal(first.approval.status, 'approved');
  assert.equal(first.approval.approvalId, minted.approvalId);
  assert.ok(first.approval.approvedAt);
  assert.equal(Date.parse(first.approval.expiresAt) - Date.parse(first.approval.approvedAt), 60000);
  const approveEntries = recorder.entries.filter(({ entry }) => entry.op === 'file.approval.approve');
  assert.equal(approveEntries.length, 1);
  assert.equal(approveEntries[0].docId, DOC);
  assert.deepEqual(approveEntries[0].entry.actor, { kind: 'user' });
  assert.equal(approveEntries[0].entry.target.path, 'notes/decide.json');
  assert.equal(approveEntries[0].entry.detail.approvalId, minted.approvalId);
  const second = await gateway.decide(DOC, minted.approvalId, { approve: true });
  assert.equal(second.status, 'approved');
  assert.equal(recorder.entries.filter(({ entry }) => entry.op === 'file.approval.approve').length, 1);
  assert.deepEqual(await gateway.consume(DOC, minted.approvalId, { op: 'write', path: 'notes/decide.json' }), { ok: true });
  const afterConsume = await gateway.decide(DOC, minted.approvalId, { approve: true });
  assert.equal(afterConsume.status, 'approved');
  assert.equal(afterConsume.approval.status, 'consumed');
  assert.equal(executorCalls.length, 0, `gateway must not execute: ${JSON.stringify(executorCalls)}`);
});

await check('deny records the decision, audits it and permanently blocks consume', async () => {
  const recorder = recordingAudit();
  const gateway = createGateway({ audit: recorder.audit, resolveDocDir, log: silent });
  const minted = await gateway.mint(DOC, { op: 'write', path: 'notes/denied.json' });
  const decided = await gateway.decide(DOC, minted.approvalId, { approve: false, actor: { kind: 'user' } });
  assert.equal(decided.status, 'denied');
  assert.equal(decided.approval.status, 'denied');
  const denyEntries = recorder.entries.filter(({ entry }) => entry.op === 'file.approval.deny');
  assert.equal(denyEntries.length, 1);
  assert.equal(denyEntries[0].entry.detail.approvalId, minted.approvalId);
  assert.equal((await gateway.list(DOC)).length, 0);
  await expectError(
    gateway.consume(DOC, minted.approvalId, { op: 'write', path: 'notes/denied.json' }),
    { status: 409, code: 'approval-denied' },
    'denied consume',
  );
});

await check('decide reports unknown ids and rejects a missing approve boolean', async () => {
  const gateway = createGateway({ resolveDocDir, log: silent });
  const unknown = await gateway.decide(DOC, 'apr-0000000000000000', { approve: true });
  assert.deepEqual(unknown, { status: 'unknown', approval: null });
  const unknownDoc = await gateway.decide('doc-never-seen', 'apr-0000000000000000', { approve: true });
  assert.deepEqual(unknownDoc, { status: 'unknown', approval: null });
  const minted = await gateway.mint(DOC, { op: 'write', path: 'notes/no-decision.json' });
  await expectError(gateway.decide(DOC, minted.approvalId, {}), { status: 400, code: 'invalid-decision' }, 'missing approve');
  assert.equal((await gateway.list(DOC)).length, 1, 'a rejected decision must keep the approval pending');
  assert.equal((await gateway.decide(DOC, minted.approvalId, { approve: false })).status, 'denied');
});

/* --------------------------------------------------------------- consume */

await check('consume is one-shot and requires a prior approval', async () => {
  const gateway = createGateway({ resolveDocDir, log: silent });
  const minted = await gateway.mint(DOC, { op: 'write', path: 'notes/consume.json' });
  await expectError(
    gateway.consume(DOC, minted.approvalId, { op: 'write', path: 'notes/consume.json' }),
    { status: 409, code: 'approval-not-approved' },
    'pending consume',
  );
  await expectError(
    gateway.consume(DOC, 'apr-1111111111111111', { op: 'write', path: 'notes/consume.json' }),
    { status: 409, code: 'approval-unknown' },
    'unknown approval',
  );
  await expectError(gateway.consume('', minted.approvalId, { op: 'write', path: 'notes/consume.json' }), {
    status: 400,
    code: 'invalid-doc-id',
  }, 'missing doc id');
  await gateway.decide(DOC, minted.approvalId, { approve: true });
  assert.deepEqual(await gateway.consume(DOC, minted.approvalId, { op: 'write', path: 'notes/consume.json' }), { ok: true });
  await expectError(
    gateway.consume(DOC, minted.approvalId, { op: 'write', path: 'notes/consume.json' }),
    { status: 409, code: 'approval-consumed' },
    'replayed consume',
  );
});

await check('consume rejects op/path/recursive mismatches with 403 and keeps the approval usable', async () => {
  const gateway = createGateway({ resolveDocDir, log: silent });
  const del = await gateway.mint(DOC, { op: 'delete', path: 'notes/mismatch', recursive: true });
  await gateway.decide(DOC, del.approvalId, { approve: true });
  await expectError(
    gateway.consume(DOC, del.approvalId, { op: 'write', path: 'notes/mismatch', recursive: true }),
    { status: 403, code: 'approval-mismatch' },
    'op mismatch',
  );
  await expectError(
    gateway.consume(DOC, del.approvalId, { op: 'delete', path: 'notes/other', recursive: true }),
    { status: 403, code: 'approval-mismatch' },
    'path mismatch',
  );
  await expectError(
    gateway.consume(DOC, del.approvalId, { op: 'delete', path: 'notes/mismatch', recursive: false }),
    { status: 403, code: 'approval-mismatch' },
    'recursive mismatch',
  );
  const mismatchError = await expectError(
    gateway.consume(DOC, del.approvalId, { op: 'delete', path: 'notes/mismatch', recursive: false }),
    { status: 403, code: 'approval-mismatch' },
    'details',
  );
  assert.deepEqual(mismatchError.details.expected, { op: 'delete', path: 'notes/mismatch', recursive: true });
  assert.deepEqual(mismatchError.details.received, { op: 'delete', path: 'notes/mismatch', recursive: false });
  assert.deepEqual(await gateway.consume(DOC, del.approvalId, { op: 'delete', path: 'notes/mismatch', recursive: true }), { ok: true });

  const mkdir = await gateway.mint(DOC, { op: 'mkdir', path: 'notes/mismatch-dir' });
  await gateway.decide(DOC, mkdir.approvalId, { approve: true });
  await expectError(
    gateway.consume(DOC, mkdir.approvalId, { op: 'mkdir', path: 'notes/mismatch-dir-other' }),
    { status: 403, code: 'approval-mismatch' },
    'mkdir path mismatch',
  );
  assert.deepEqual(await gateway.consume(DOC, mkdir.approvalId, { op: 'mkdir', path: 'notes/mismatch-dir' }), { ok: true });

  // Query-string spellings of the recursive flag are accepted on both sides.
  const flagApproval = await gateway.mint(DOC, { op: 'delete', path: 'notes/flag-dir', recursive: '1' });
  assert.equal(flagApproval.summary.recursive, true);
  await gateway.decide(DOC, flagApproval.approvalId, { approve: true });
  assert.deepEqual(
    await gateway.consume(DOC, flagApproval.approvalId, { op: 'delete', path: 'notes/flag-dir', recursive: true }),
    { ok: true },
  );
});

/* -------------------------------------------------------------------- TTL */

await check('pending approvals expire after the TTL, are audited and cannot be consumed', async () => {
  const clock = makeClock();
  const recorder = recordingAudit();
  const gateway = createGateway({
    audit: recorder.audit,
    resolveDocDir,
    now: clock.now,
    ttlMs: 1000,
    approvedTtlMs: 500,
    log: silent,
  });
  const minted = await gateway.mint(DOC, { op: 'write', path: 'notes/ttl-pending.json' });
  assert.equal(Date.parse(minted.expiresAt) - Date.parse('2026-01-01T00:00:00.000Z'), 1000);
  clock.advance(999);
  assert.equal((await gateway.list(DOC)).length, 1, 'approval must still be pending just before the TTL');
  clock.advance(1);
  const decided = await gateway.decide(DOC, minted.approvalId, { approve: true });
  assert.equal(decided.status, 'expired');
  assert.equal(decided.approval.status, 'expired');
  assert.equal((await gateway.list(DOC)).length, 0);
  const expireEntries = recorder.entries.filter(({ entry }) => entry.op === 'file.approval.expire');
  assert.equal(expireEntries.length, 1);
  assert.deepEqual(expireEntries[0].entry.actor, { kind: 'system' });
  assert.equal(expireEntries[0].entry.reason, 'ttl');
  assert.equal(expireEntries[0].entry.affected.previousStatus, 'pending');
  assert.equal(expireEntries[0].entry.detail.approvalId, minted.approvalId);
  await expectError(
    gateway.consume(DOC, minted.approvalId, { op: 'write', path: 'notes/ttl-pending.json' }),
    { status: 409, code: 'approval-expired' },
    'expired consume',
  );
});

await check('an approved grant must be consumed inside the 60 second window', async () => {
  const clock = makeClock();
  const recorder = recordingAudit();
  const gateway = createGateway({
    audit: recorder.audit,
    resolveDocDir,
    now: clock.now,
    ttlMs: 5000,
    approvedTtlMs: 600,
    log: silent,
  });
  const minted = await gateway.mint(DOC, { op: 'delete', path: 'notes/ttl-approved', recursive: true });
  const decided = await gateway.decide(DOC, minted.approvalId, { approve: true });
  assert.equal(decided.status, 'approved');
  assert.equal(Date.parse(decided.approval.expiresAt) - Date.parse(decided.approval.approvedAt), 600);
  clock.advance(601);
  await expectError(
    gateway.consume(DOC, minted.approvalId, { op: 'delete', path: 'notes/ttl-approved', recursive: true }),
    { status: 409, code: 'approval-expired' },
    'late consume',
  );
  const expireEntries = recorder.entries.filter(({ entry }) => entry.op === 'file.approval.expire');
  assert.equal(expireEntries.length, 1);
  assert.equal(expireEntries[0].entry.reason, 'consume-window');
  assert.equal(expireEntries[0].entry.affected.previousStatus, 'approved');
  assert.equal((await gateway.decide(DOC, minted.approvalId, { approve: true })).status, 'expired');
});

/* --------------------------------------------------------------- listing */

await check('list only returns pending approvals of the requested document', async () => {
  const gateway = createGateway({ resolveDocDir, log: silent });
  const first = await gateway.mint(DOC, { op: 'write', path: 'notes/list-1.json' });
  const second = await gateway.mint(DOC, { op: 'mkdir', path: 'notes/list-2' });
  const otherDoc = await gateway.mint(DOC2, { op: 'write', path: 'notes/list-other.json' });
  const listed = await gateway.list(DOC);
  assert.deepEqual(listed.map((entry) => entry.approvalId), [first.approvalId, second.approvalId]);
  assert.equal(listed[0].status, 'pending');
  assert.equal(listed[0].bookkeeping, true);
  assert.equal((await gateway.list(DOC2)).length, 1);
  assert.equal((await gateway.list(DOC2))[0].approvalId, otherDoc.approvalId);
  await gateway.decide(DOC, first.approvalId, { approve: false });
  assert.deepEqual((await gateway.list(DOC)).map((entry) => entry.approvalId), [second.approvalId]);
  await expectError(gateway.list(''), { status: 400, code: 'invalid-doc-id' }, 'list doc id');
});

await check('returned approval objects are copies of the internal state', async () => {
  const gateway = createGateway({ resolveDocDir, log: silent });
  const minted = await gateway.mint(DOC, { op: 'write', path: 'notes/copy.json' });
  minted.summary.path = 'tampered';
  minted.summary.files = 99;
  const [listed] = await gateway.list(DOC);
  assert.equal(listed.summary.path, 'notes/copy.json');
  assert.equal(listed.summary.files, 0);
  listed.summary.path = 'tampered-again';
  const listedAgain = await gateway.list(DOC);
  assert.equal(listedAgain[0].summary.path, 'notes/copy.json');
});

/* -------------------------------------------------------- pending limit */

await check('at most 20 pending approvals per document (denied ones free a slot)', async () => {
  const gateway = createGateway({ resolveDocDir, log: silent });
  const mintedIds = [];
  for (let index = 0; index < 20; index += 1) {
    const minted = await gateway.mint(DOC, { op: 'write', path: `notes/cap-${index}.json` });
    mintedIds.push(minted.approvalId);
  }
  assert.equal((await gateway.list(DOC)).length, 20);
  await expectError(
    gateway.mint(DOC, { op: 'write', path: 'notes/cap-overflow.json' }),
    { status: 429, code: 'approval-limit' },
    'pending limit',
  );
  await gateway.decide(DOC, mintedIds[0], { approve: false });
  const replacement = await gateway.mint(DOC, { op: 'write', path: 'notes/cap-overflow.json' });
  assert.equal(replacement.status, 'pending');
  assert.equal((await gateway.list(DOC)).length, 20);
  const otherDoc = await gateway.mint(DOC2, { op: 'write', path: 'notes/cap-other-doc.json' });
  assert.equal(otherDoc.status, 'pending', 'the cap is per document');
});

/* ------------------------------------------------------------- executor */

await check('the injected executors are never invoked by any gateway method', async () => {
  const executorCalls = [];
  const gateway = createGateway({
    resolveDocDir,
    log: silent,
    executors: {
      writeFile: (...args) => executorCalls.push(['writeFile', ...args]),
      deleteEntry: (...args) => executorCalls.push(['deleteEntry', ...args]),
      makeDirectory: (...args) => executorCalls.push(['makeDirectory', ...args]),
    },
  });
  const write = await gateway.mint(DOC, { op: 'write', path: 'notes/exec-write.json' });
  const remove = await gateway.mint(DOC, { op: 'delete', path: 'notes/exec-dir', recursive: true });
  const folder = await gateway.mint(DOC, { op: 'mkdir', path: 'notes/exec-dir' });
  await gateway.list(DOC);
  await gateway.decide(DOC, write.approvalId, { approve: true });
  await gateway.decide(DOC, remove.approvalId, { approve: false });
  await gateway.decide(DOC, folder.approvalId, { approve: true });
  await gateway.consume(DOC, write.approvalId, { op: 'write', path: 'notes/exec-write.json' });
  await gateway.consume(DOC, folder.approvalId, { op: 'mkdir', path: 'notes/exec-dir' });
  assert.equal(executorCalls.length, 0, `executors must stay untouched: ${JSON.stringify(executorCalls)}`);
});

/* ---------------------------------------------------------------- report */

await fsp.rm(root, { recursive: true, force: true }).catch(() => {});

let failures = 0;
for (const [status, name, detail] of results) {
  if (status === 'ok') console.log('ok', name);
  else {
    failures += 1;
    console.error('FAIL', name, detail);
  }
}
if (failures > 0) process.exit(1);
console.log(`test_gateway: PASS (${results.length} checks)`);
process.exit(0);
