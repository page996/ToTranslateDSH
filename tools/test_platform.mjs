#!/usr/bin/env node
/**
 * PT-16 cross-platform resolution tests.
 *
 *   node tools/test_platform.mjs
 *
 * Pure Node, no network, no real Python/Chrome and no npm dependencies:
 *
 *  - `venvPythonPath` / `commonPythonCandidates` / `commonChromiumCandidates`
 *    are asserted for win32, darwin and linux from any host (the Windows
 *    directory scan is driven by an injected `readdir`, so the result never
 *    depends on what the CI runner happens to have installed);
 *  - `resolvePython` / `resolveChrome` candidate order is asserted through a
 *    stub `ctx.subprocess`, with the platform and environment injected;
 *  - `runChromePdf` is exercised with a stub `spawn` inside a job directory
 *    whose name contains a space and CJK characters, to lock the argv contract
 *    (one argv element per argument, no shell quoting, escaped `file://` URL);
 *  - `lib/workspace.js` platform-neutral path rules are asserted: Windows
 *    reserved device names and the case-insensitive reserved-path guard.
 *
 * The cross-platform GitHub Actions job runs this file on ubuntu-latest,
 * macos-latest and windows-latest.
 */
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  CHROMIUM_COMMANDS,
  chromiumExecutableFrom,
  commonChromiumCandidates,
  commonPythonCandidates,
  createEnvironment,
  dshRuntimePythonCandidates,
  venvPythonPath,
} from '../lib/env.js';
import {
  chromeCandidatesFor,
  pythonCandidatesFor,
  resolveChrome,
  resolvePython,
  runChromePdf,
} from '../lib/pipeline.js';
import { createWorkspace, isBookkeepingPath, normalizeRelative } from '../lib/workspace.js';

const results = [];
async function check(name, fn) {
  try {
    await fn();
    results.push(['ok', name]);
  } catch (error) {
    results.push(['FAIL', name, error?.stack || String(error)]);
  }
}

/** Directory entries as `fs.readdirSync(..., { withFileTypes: true })` returns them. */
const dirEntries = (names) => names.map((name) => ({ name, isDirectory: () => true }));

/**
 * Stub subprocess service: records every `resolveExecutable` candidate and
 * resolves exactly one target (or none, to exercise the failure path).
 */
function stubSubprocess(resolveTarget = null) {
  const calls = [];
  const ctx = {
    subprocess: {
      resolveExecutable: async (candidate) => {
        calls.push(candidate);
        if (resolveTarget !== null && candidate === resolveTarget) return candidate;
        throw new Error(`not found: ${candidate}`);
      },
    },
  };
  return { ctx, calls };
}

/* ------------------------------------------------------------- venv path */

await check('venvPythonPath: Scripts/python.exe on win32, bin/python on darwin/linux', () => {
  assert.equal(venvPythonPath('win32', 'C:\\venvs\\paper'), 'C:\\venvs\\paper\\Scripts\\python.exe');
  assert.equal(venvPythonPath('darwin', '/venvs/paper'), '/venvs/paper/bin/python');
  assert.equal(venvPythonPath('linux', '/venvs/paper'), '/venvs/paper/bin/python');
  // Historical one-argument form keeps using the host platform.
  assert.equal(venvPythonPath('/venvs/paper'), venvPythonPath(process.platform, '/venvs/paper'));
});

/* ------------------------------------------------------- python candidates */

await check('commonPythonCandidates(win32): versioned roots newest-first, then C:\\Python3xx fallbacks', () => {
  assert.deepEqual(
    commonPythonCandidates('win32', {}, { readdir: () => [] }),
    [
      'C:\\Python313\\python.exe',
      'C:\\Python312\\python.exe',
      'C:\\Python311\\python.exe',
      'C:\\Python310\\python.exe',
    ],
  );
  const scanned = commonPythonCandidates(
    'win32',
    { LOCALAPPDATA: 'D:\\ci\\AppData\\Local', ProgramFiles: 'C:\\Program Files' },
    {
      readdir: (root) => {
        if (root === 'D:\\ci\\AppData\\Local\\Programs\\Python') return dirEntries(['not-python', 'Python3']);
        if (root === 'C:\\Program Files\\Python') return dirEntries(['Python310', 'Python312']);
        return [];
      },
    },
  );
  assert.deepEqual(scanned, [
    'D:\\ci\\AppData\\Local\\Programs\\Python\\Python3\\python.exe',
    'C:\\Program Files\\Python\\Python312\\python.exe',
    'C:\\Program Files\\Python\\Python310\\python.exe',
    'C:\\Python313\\python.exe',
    'C:\\Python312\\python.exe',
    'C:\\Python311\\python.exe',
    'C:\\Python310\\python.exe',
  ]);
});

await check('commonPythonCandidates(darwin): Homebrew (arm64 + Intel), Xcode, MacPorts, framework', () => {
  const list = commonPythonCandidates('darwin', {});
  assert.deepEqual(list.slice(0, 4), [
    '/opt/homebrew/bin/python3',
    '/usr/local/bin/python3',
    '/usr/bin/python3',
    '/opt/local/bin/python3',
  ]);
  assert.ok(list.some((candidate) => candidate.includes('/Library/Frameworks/Python.framework/Versions/3.12/bin/python3')));
  assert.ok(list.every((candidate) => candidate.startsWith('/') && !candidate.includes('\\')));
});

await check('commonPythonCandidates(linux): apt /usr/bin, /usr/local and versioned names', () => {
  const list = commonPythonCandidates('linux', {});
  assert.deepEqual(list.slice(0, 3), ['/usr/bin/python3', '/usr/local/bin/python3', '/bin/python3']);
  for (const candidate of ['/usr/bin/python3.13', '/usr/bin/python3.12', '/usr/bin/python3.11', '/usr/bin/python3.10']) {
    assert.ok(list.includes(candidate), `${candidate} is missing`);
  }
  assert.ok(list.every((candidate) => candidate.startsWith('/') && !candidate.includes('\\')));
});

/* ----------------------------------------------------- chromium candidates */

await check('commonChromiumCandidates(win32): Program Files and per-user LOCALAPPDATA installs', () => {
  assert.deepEqual(commonChromiumCandidates('win32', { LOCALAPPDATA: 'D:\\ci\\AppData\\Local' }), [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'D:\\ci\\AppData\\Local\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'D:\\ci\\AppData\\Local\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\BraveSoftware\\Brave-Browser\\Application\\brave.exe',
    'C:\\Program Files\\Chromium\\Application\\chrome.exe',
  ]);
});

await check('commonChromiumCandidates(darwin): /Applications app bundles and ~/Applications', () => {
  assert.deepEqual(commonChromiumCandidates('darwin', {}), [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
  ]);
  const withHome = commonChromiumCandidates('darwin', { HOME: '/tmp/ci-home' });
  assert.equal(withHome.length, 8);
  assert.ok(withHome.includes('/tmp/ci-home/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'));
  assert.ok(withHome.every((candidate) => candidate.startsWith('/') && !candidate.includes('\\')));
});

await check('commonChromiumCandidates(linux): /usr/bin, /opt and snap locations', () => {
  const list = commonChromiumCandidates('linux', {});
  assert.deepEqual(list.slice(0, 5), [
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/microsoft-edge',
  ]);
  assert.ok(list.includes('/usr/bin/brave-browser'));
  assert.ok(list.includes('/opt/google/chrome/chrome'));
  assert.ok(list.includes('/snap/bin/chromium'));
});

await check('env.js and pipeline candidate lists share one implementation (no drift)', () => {
  assert.deepEqual(
    chromeCandidatesFor('darwin', {}, {}).filter((candidate) => candidate.startsWith('/Applications/')),
    commonChromiumCandidates('darwin', {}),
  );
  assert.deepEqual(
    pythonCandidatesFor('linux', {}, {}).slice(2),
    commonPythonCandidates('linux', {}),
  );
  assert.deepEqual(
    pythonCandidatesFor('darwin', {}, {}).slice(2),
    commonPythonCandidates('darwin', {}),
  );
  assert.deepEqual(
    chromeCandidatesFor('linux', {}, {}).slice(-CHROMIUM_COMMANDS.length),
    [...CHROMIUM_COMMANDS],
  );
});

/* ------------------------------------------------- python/chrome resolution */

await check('dshRuntimePythonCandidates: the Desktop runtime is detected, never hardcoded', async () => {
  // macOS/Linux layout: <runtime>/dependencies/python/bin/python3
  assert.deepEqual(
    dshRuntimePythonCandidates('darwin', { DSH_PRIMARY_RUNTIME: '/Applications/DSH.app/Contents/Resources/runtime/primary-runtime' }),
    ['/Applications/DSH.app/Contents/Resources/runtime/primary-runtime/dependencies/python/bin/python3'],
  );
  // Windows layout: <runtime>/dependencies/python/python.exe
  assert.deepEqual(
    dshRuntimePythonCandidates('win32', { DSH_PRIMARY_RUNTIME: 'C:\\DSH\\runtime\\primary-runtime' }),
    ['C:\\DSH\\runtime\\primary-runtime\\dependencies\\python\\python.exe'],
  );
  // No declared runtime (plain Node host): nothing is invented.
  assert.deepEqual(dshRuntimePythonCandidates('linux', {}), []);
  // It ranks after the user's PATH names and before the fixed install paths.
  const darwin = pythonCandidatesFor('darwin', {}, { DSH_PRIMARY_RUNTIME: '/rt' });
  assert.deepEqual(darwin.slice(0, 3), ['python3', 'python', '/rt/dependencies/python/bin/python3']);
  assert.ok(darwin.indexOf('/opt/homebrew/bin/python3') > darwin.indexOf('/rt/dependencies/python/bin/python3'));
});

await check('chromiumExecutableFrom: a macOS .app bundle expands to its executable', async () => {
  assert.equal(
    chromiumExecutableFrom('/Applications/Google Chrome.app', 'darwin'),
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  );
  assert.equal(
    chromiumExecutableFrom('/Volumes/Work/Applications/Brave Browser.app/', 'darwin'),
    '/Volumes/Work/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
  );
  // An executable path and every non-macOS platform stay untouched.
  assert.equal(
    chromiumExecutableFrom('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', 'darwin'),
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  );
  assert.equal(chromiumExecutableFrom('C:\\Chrome\\chrome.exe', 'win32'), 'C:\\Chrome\\chrome.exe');
});

await check('resolvePython(darwin/linux): config, then python3/python, then absolute install paths', async () => {
  assert.deepEqual(pythonCandidatesFor('darwin', {}, {}).slice(0, 2), ['python3', 'python']);
  assert.deepEqual(pythonCandidatesFor('linux', {}, {}).slice(0, 2), ['python3', 'python']);
  assert.deepEqual(pythonCandidatesFor('win32', { pythonPath: 'D:\\Python312\\python.exe' }, {}).slice(0, 3), [
    'D:\\Python312\\python.exe',
    'py',
    'python',
  ]);

  const darwin = stubSubprocess('/opt/homebrew/bin/python3');
  assert.equal(
    await resolvePython(darwin.ctx, {}, undefined, { platform: 'darwin', env: {} }),
    '/opt/homebrew/bin/python3',
  );
  const darwinExpected = pythonCandidatesFor('darwin', {}, {});
  assert.deepEqual(
    darwin.calls,
    darwinExpected.slice(0, darwinExpected.indexOf('/opt/homebrew/bin/python3') + 1),
  );

  const linux = stubSubprocess('/usr/bin/python3');
  assert.equal(await resolvePython(linux.ctx, {}, undefined, { platform: 'linux', env: {} }), '/usr/bin/python3');
  assert.deepEqual(linux.calls.slice(0, 2), ['python3', 'python']);

  const configured = stubSubprocess('/opt/conda/bin/python3');
  assert.equal(
    await resolvePython(configured.ctx, { pythonPath: '/opt/conda/bin/python3' }, undefined, { platform: 'darwin', env: {} }),
    '/opt/conda/bin/python3',
  );
  assert.deepEqual(configured.calls, ['/opt/conda/bin/python3']);
});

await check('resolvePython(win32): the py launcher is tried before python', async () => {
  const byPy = stubSubprocess('py');
  assert.equal(await resolvePython(byPy.ctx, {}, undefined, { platform: 'win32', env: {} }), 'py');
  assert.deepEqual(byPy.calls, ['py']);

  const configured = stubSubprocess('D:\\Python312\\python.exe');
  assert.equal(
    await resolvePython(configured.ctx, { pythonPath: 'D:\\Python312\\python.exe' }, undefined, { platform: 'win32', env: {} }),
    'D:\\Python312\\python.exe',
  );
  assert.deepEqual(configured.calls, ['D:\\Python312\\python.exe']);
});

await check('resolvePython failure names every candidate and stays platform-neutral', async () => {
  const stub = stubSubprocess(null);
  await assert.rejects(
    () => resolvePython(stub.ctx, {}, undefined, { platform: 'linux', env: {} }),
    (error) => /No usable Python interpreter/.test(error.message) && error.message.includes('/usr/bin/python3'),
  );
  assert.deepEqual(stub.calls, pythonCandidatesFor('linux', {}, {}));
});

await check('resolveChrome: config, then DSH_CHROME_PATH/CHROME_PATH, then install paths and PATH names', async () => {
  const darwin = stubSubprocess('/Applications/Brave Browser.app/Contents/MacOS/Brave Browser');
  assert.equal(
    await resolveChrome(darwin.ctx, {}, undefined, { platform: 'darwin', env: {} }),
    '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
  );
  const darwinExpected = chromeCandidatesFor('darwin', {}, {});
  assert.deepEqual(
    darwin.calls,
    darwinExpected.slice(0, darwinExpected.indexOf('/Applications/Brave Browser.app/Contents/MacOS/Brave Browser') + 1),
  );
  assert.ok(darwin.calls.includes('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'));
  assert.ok(darwin.calls.includes('/Applications/Chromium.app/Contents/MacOS/Chromium'));

  const linux = stubSubprocess('/snap/bin/chromium');
  assert.equal(await resolveChrome(linux.ctx, {}, undefined, { platform: 'linux', env: {} }), '/snap/bin/chromium');
  assert.ok(linux.calls.includes('/usr/bin/google-chrome'));
  assert.ok(linux.calls.includes('/usr/bin/chromium-browser'));

  const override = stubSubprocess('/opt/custom/chrome');
  assert.equal(
    await resolveChrome(
      override.ctx,
      {},
      undefined,
      { platform: 'linux', env: { DSH_CHROME_PATH: '/opt/custom/chrome', CHROME_PATH: '/ignored/chrome' } },
    ),
    '/opt/custom/chrome',
  );
  assert.deepEqual(override.calls, ['/opt/custom/chrome']);

  const config = stubSubprocess('/custom/chrome');
  assert.equal(
    await resolveChrome(
      config.ctx,
      { chromePath: '/custom/chrome' },
      undefined,
      { platform: 'darwin', env: { DSH_CHROME_PATH: '/env/chrome' } },
    ),
    '/custom/chrome',
  );
  assert.deepEqual(config.calls, ['/custom/chrome']);
});

await check('resolveChrome(win32): Program Files candidates before PATH command names', async () => {
  const env = { LOCALAPPDATA: 'D:\\ci\\AppData\\Local' };
  const expected = chromeCandidatesFor('win32', {}, env);
  assert.deepEqual(expected.slice(0, 3), [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'D:\\ci\\AppData\\Local\\Google\\Chrome\\Application\\chrome.exe',
  ]);
  assert.deepEqual(expected.slice(-CHROMIUM_COMMANDS.length), [...CHROMIUM_COMMANDS]);

  const stub = stubSubprocess(null);
  await assert.rejects(
    () => resolveChrome(stub.ctx, {}, undefined, { platform: 'win32', env }),
    /No headless Chrome/,
  );
  assert.deepEqual(stub.calls, expected);

  const edge = stubSubprocess('C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe');
  assert.equal(
    await resolveChrome(edge.ctx, {}, undefined, { platform: 'win32', env }),
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  );
  assert.equal(edge.calls[edge.calls.length - 1], 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe');
});

/* --------------------------------------------------------- Chrome PDF argv */

await check('runChromePdf: argv array and escaped file URL survive spaces and CJK paths', async () => {
  const jobRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'pt-chrome-'));
  const jobDir = path.join(jobRoot, '论文 job 01');
  await fsp.mkdir(jobDir, { recursive: true });
  const htmlPath = path.join(jobDir, 'translated.print.html');
  await fsp.writeFile(htmlPath, '<!doctype html><title>platform test</title>', 'utf8');
  const spawned = [];
  const ctx = {
    subprocess: {
      spawn(request) {
        spawned.push(request);
        const printArg = request.argv.find((arg) => arg.startsWith('--print-to-pdf='));
        const target = printArg.slice('--print-to-pdf='.length);
        return {
          collected: {
            stdout: { readFrom: () => ({ text: '' }) },
            stderr: { readFrom: () => ({ text: '' }) },
          },
          // Simulate a headless browser that wrote the PDF before exiting.
          done: (async () => {
            await fsp.writeFile(target, '%PDF-1.7 stub');
            return { exitCode: 0 };
          })(),
          terminate() {},
          waitForExit: async () => true,
        };
      },
    },
  };
  try {
    const printed = await runChromePdf(ctx, { chrome: '/usr/bin/chromium', jobDir });
    assert.equal(printed.file, 'translated.pdf');
    assert.equal(spawned.length, 1);
    const request = spawned[0];
    assert.ok(Array.isArray(request.argv), 'the browser is spawned from an argv array');
    assert.equal(request.argv[0], '/usr/bin/chromium');
    for (const flag of ['--headless=new', '--disable-gpu', '--no-sandbox', '--no-pdf-header-footer', '--run-all-compositor-stages-before-draw']) {
      assert.ok(request.argv.includes(flag), `missing ${flag}`);
    }
    const profileArg = request.argv.find((arg) => arg.startsWith('--user-data-dir='));
    assert.ok(profileArg, 'missing --user-data-dir');
    assert.equal(profileArg.slice('--user-data-dir='.length), path.join(jobDir, '.chrome-profile'));
    const pdfArg = request.argv.find((arg) => arg.startsWith('--print-to-pdf='));
    assert.ok(pdfArg, 'missing --print-to-pdf');
    assert.equal(pdfArg.slice('--print-to-pdf='.length), path.join(jobDir, 'translated.pdf.chrome.pdf'));
    // One argv element per argument: no shell quoting is applied anywhere.
    assert.ok(!request.argv.some((arg) => /^["']|["']$/.test(arg)), 'argv elements must not carry shell quotes');
    const url = request.argv[request.argv.length - 1];
    assert.equal(url, pathToFileURL(htmlPath).href);
    assert.ok(url.startsWith('file:///'), `unexpected file URL: ${url}`);
    assert.ok(url.includes('%20'), 'spaces must be percent-encoded in the file URL');
    assert.ok(!url.includes(' '), 'the file URL must not contain raw spaces');
    assert.ok(decodeURIComponent(url).includes('论文 job 01'), 'the CJK job path must round-trip through the URL');
  } finally {
    await fsp.rm(jobRoot, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------ workspace.js */

await check('normalizeRelative rejects Windows reserved device names on every platform', () => {
  for (const name of ['CON', 'con.txt', 'work/PRN', 'aux', 'NUL.md', 'COM1.log', 'lpt9.pdf', 'work/CON.']) {
    assert.throws(() => normalizeRelative(name), (error) => error.status === 400, name);
  }
  for (const name of ['conclusion.md', 'auxiliary.pdf', 'work/constants.json', 'work/console.log']) {
    assert.equal(normalizeRelative(name), name);
  }
});

await check('workspace reserved bookkeeping paths are matched case-insensitively', async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'pt-workspace-platform-'));
  const workspaceRoot = path.join(root, 'workspace');
  const stateRoot = path.join(workspaceRoot, '.dsh-paper-translator');
  await fsp.mkdir(path.join(stateRoot, 'library', 'files'), { recursive: true });
  const uploadRel = '.dsh-paper-translator/library/files/source.pdf';
  await fsp.writeFile(path.join(workspaceRoot, uploadRel), '%PDF-1.4 fake', 'utf8');
  const docId = 'doc-0123456789ab';
  const documents = new Map([[
    docId,
    {
      id: docId,
      name: 'paper.pdf',
      path: uploadRel,
      origin: 'upload',
      format: 'pdf',
      bytes: 14,
      sha256: 'f'.repeat(64),
      workspace: `.dsh-paper-translator/library/docs/${docId}`,
    },
  ]]);
  const workspace = createWorkspace({
    stateRoot,
    workspaceRoot,
    log: () => {},
    maxBytes: 1024 * 1024,
    resolveDocument: async (id) => (documents.has(id) ? { document: documents.get(id) } : null),
  });
  try {
    // NTFS and default APFS/HFS+ resolve these to the reserved lowercase paths.
    for (const reserved of ['DOC.JSON', 'Doc.json', 'output/PREVIEW/x.pdf', 'Output/Preview/x.pdf', 'output/JOB-a.JSON', 'source/LINK.JSON']) {
      await assert.rejects(
        () => workspace.writeFile(docId, reserved, Buffer.from('{}')),
        (error) => error.status === 400,
        reserved,
      );
    }
    // The bookkeeping approval guard is case-insensitive too.
    assert.equal(isBookkeepingPath('Graph/x.json'), true);
    await assert.rejects(
      () => workspace.writeFile(docId, 'NOTES/x.json', Buffer.from('{}')),
      (error) => error.status === 409 && error.code === 'approval-required',
    );
    // Ordinary mixed-case user paths still work.
    const saved = await workspace.writeFile(docId, 'Work/Plain.md', Buffer.from('# plain'));
    assert.equal(saved.path, 'Work/Plain.md');
    assert.equal((await workspace.statFile(docId, 'Work/Plain.md')).size, 7);
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

/**
 * Discovery must not silently move a machine onto a different interpreter than
 * the one that already satisfies the requirements: the interpreter decides the
 * PyMuPDF build that parses the PDF, and a version change changes inline-math
 * boundaries. The first *runnable* interpreter stays the fallback so the
 * install flow can build the private environment from it.
 */
await check('environment discovery prefers an interpreter that already has the modules', async () => {
  const probeJson = (name, withFitz) => JSON.stringify({
    protocol: 1,
    ok: withFitz,
    python: { ok: true, executable: name, version: '3.12.0', versionInfo: [3, 12, 0], implementation: 'CPython', platform: 'test', machine: 'arm64', architecture: '64bit', isVenv: false, basePrefix: '/', prefix: '/' },
    pip: { ok: true, version: '25.0', detail: '' },
    modules: {
      fitz: withFitz ? { ok: true, version: '1.26.5', package: 'PyMuPDF', detail: '' } : { ok: false, version: '', detail: 'No module named fitz' },
      pymupdf: { ok: withFitz, version: withFitz ? '1.26.5' : '', detail: '' },
    },
  });
  const collected = (text) => ({ chunks: [Buffer.from(text)], readFrom() { return { text, nextOffset: text.length, lossy: false }; } });
  const makeEnvironment = async (resolve) => {
    // The Host resolves a PATH command name to an absolute executable before it
    // starts the child, so the stub spawn must answer for the resolved command.
    const resolvedNames = new Map();
    const resolveAndRemember = async (value) => {
      const resolved = await resolve(value);
      resolvedNames.set(value, resolved);
      resolvedNames.set(resolved, resolved);
      return resolved;
    };
    const ctx = {
      subprocess: {
        resolveExecutable: resolveAndRemember,
        spawn: (spec) => {
          const requested = spec.argv[0];
          const command = resolvedNames.get(requested) ?? requested;
          // Anything that is not one of the two stubbed interpreters (for
          // example a real /usr/bin/python3 on the machine running the suite)
          // answers with a probe that cannot be parsed, so the scenario does not
          // depend on what the host happens to have installed.
          const text = command === 'fake-bare'
            ? probeJson(command, false)
            : command === 'fake-ready'
              ? probeJson(command, true)
              : 'not a probe report';
          const stdout = collected(text);
          const stderr = collected('');
          const handle = {
            stdout,
            stderr,
            collected: { stdout, stderr },
            done: Promise.resolve({ exitCode: 0, signal: null }),
            terminate() {},
            async waitForExit() { return true; },
          };
          return handle;
        },
      },
    };
    const stateRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'pt-discovery-'));
    const env = createEnvironment({ ctx, config: {}, pluginDir: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'), stateRoot, log: () => {} });
    const report = await env.refresh();
    await fsp.rm(stateRoot, { recursive: true, force: true }).catch(() => {});
    return report;
  };

  // The candidate order differs per platform (Windows probes `python` before
  // `python3`), so the bare interpreter is whichever name comes first there; the
  // ready one must always be the later candidate for the preference to matter.
  const bareName = process.platform === 'win32' ? 'python' : 'python3';
  const readyName = process.platform === 'win32' ? 'python3' : 'python';

  // A bare interpreter comes first on PATH, but the later one already has PyMuPDF.
  const prefersReady = await makeEnvironment(async (value) => {
    if (value === bareName) return 'fake-bare';
    if (value === readyName) return 'fake-ready';
    throw new Error(`${value} not found`);
  });
  assert.equal(prefersReady.python.path, 'fake-ready', 'discovery must pick the interpreter that already satisfies the modules');
  assert.equal(prefersReady.python.ok, true);
  assert.ok(!prefersReady.needsInstall.includes('pymupdf'), `pymupdf must not be missing, got ${JSON.stringify(prefersReady.needsInstall)}`);
  assert.ok(
    (prefersReady.python.attempts || []).some((line) => /required modules missing/.test(line)),
    'the skipped bare interpreter must stay visible in the attempts list',
  );

  // Only a bare interpreter exists: it becomes the base for the install flow.
  const fallback = await makeEnvironment(async (value) => {
    if (value === bareName) return 'fake-bare';
    throw new Error(`${value} not found`);
  });
  assert.equal(fallback.python.path, 'fake-bare');
  assert.ok(fallback.needsInstall.includes('pymupdf'), `the install flow must be offered, got ${JSON.stringify(fallback.needsInstall)}`);
});

/* ------------------------------------------------------------------ report */

let failures = 0;
for (const [status, name, detail] of results) {
  if (status === 'ok') {
    console.log('ok', name);
  } else {
    failures += 1;
    console.error('FAIL', name, detail);
  }
}
if (failures > 0) {
  console.error(`test_platform: FAIL (${failures}/${results.length} checks)`);
  process.exit(1);
}
console.log(`test_platform: PASS (${results.length} checks)`);
