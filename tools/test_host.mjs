/**
 * Local smoke test for the Paper PDF Translator host half.
 * Mocks the Cordis services so HTTP routing, token injection, and tool
 * registration can be exercised without loading the entire DSH Host.
 *
 *   node tools/test_host.mjs
 */
import { Readable } from 'node:stream';
import { spawnSync } from 'node:child_process';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
// PT-15: the deterministic fallback title is the same helper the host uses, so
// the mocked-LLM smoke test compares exact titles without duplicating the rule.
import { fallbackNodeTitle } from '../lib/note-naming.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const pluginDir = path.resolve(here, '..');
const workspace = path.resolve(pluginDir, '..', 'tools-test-workspace');
await fsp.mkdir(workspace, { recursive: true });
// PT-15: the smoke test used to require a paper from the workspace (outside the
// checkout), which kept it out of CI. Prefer that real paper when present; fall
// back to the bundled synthetic fixture so the test is self-contained.
const externalPaper = process.env.PT_TEST_PDF || path.resolve(pluginDir, '..', 'arxiv_attention.pdf');
const bundledPaper = path.resolve(pluginDir, 'tools', 'fixtures', 'sample-paper.pdf');
const sourcePaper = await fsp.stat(externalPaper).then(() => externalPaper).catch(() => bundledPaper);
await fsp.copyFile(sourcePaper, path.join(workspace, 'arxiv_attention.pdf'));
// WORKBENCH-UX-03: a workspace PDF that is NOT registered in the material
// library, used to prove the duplicate guard also matches by resolved sourcePath.
await fsp.copyFile(sourcePaper, path.join(workspace, 'path-dup.pdf'));
// Reset only the material library before the plugin loads: each run starts from
// an empty tree, while historical jobs in the test workspace are preserved.
await fsp.rm(path.join(workspace, '.dsh-paper-translator', 'library'), { recursive: true, force: true });
await fsp.rm(path.join(workspace, '.dsh-paper-translator', 'settings.json'), { force: true });
await fsp.rm(path.join(workspace, 'custom-docs'), { recursive: true, force: true });
await fsp.rm(path.join(workspace, '.dsh-paper-translator', 'viewer-state.json'), { force: true });
await fsp.rm(path.join(workspace, '.dsh-paper-translator', 'viewer-state.json.bak'), { force: true });
// Reset the runtime skill store: each run must start from the 5 bundle seeds.
await fsp.rm(path.join(workspace, '.dsh-paper-translator', 'skills'), { recursive: true, force: true });

const effects = [];
let route;
let tap;
let tool;
// B8: mutable test doubles. `sessionHost` is enabled only for the skill-context
// stream section (the earlier notes tests rely on the session service being
// absent). `holdNewJobs` parks the Python resolution so jobs can be held in
// queued/running state for the per-job DELETE contract.
const hostListeners = [];
const capturedPrompts = [];
let sessionHost = null;
// PT-11: fake Host `workspaceController` + the read-only archive set that the
// real `workspaceRegistry` service exposes. `workspaceControllerState.failCode`
// simulates a refuse-with-code; `workspaceControllerHost` is nulled to prove the
// 503 degradation when the Host composition lacks the service.
const workspaceControllerState = {
  archivedSessionIds: [],
  calls: [],
  failCode: null,
  activeActivity: null,
};
let workspaceControllerHost = null;
function fakeWorkspaceController() {
  return {
    async archiveSession(request) {
      workspaceControllerState.calls.push({ method: 'archiveSession', request: { ...request } });
      if (workspaceControllerState.failCode) {
        const error = new Error(`mock workspace failure: ${workspaceControllerState.failCode}`);
        error.code = workspaceControllerState.failCode;
        if (workspaceControllerState.failCode === 'workspace/session-active') {
          error.details = { sessionId: request?.sessionId, activity: workspaceControllerState.activeActivity ?? { turn: { id: 'turn-mock' } } };
        }
        throw error;
      }
      if (!workspaceControllerState.archivedSessionIds.includes(request.sessionId)) {
        workspaceControllerState.archivedSessionIds.push(String(request.sessionId));
      }
      return { archivedSessionIds: [...workspaceControllerState.archivedSessionIds] };
    },
    async unarchiveSession(request) {
      workspaceControllerState.calls.push({ method: 'unarchiveSession', request: { ...request } });
      if (workspaceControllerState.failCode) {
        const error = new Error(`mock workspace failure: ${workspaceControllerState.failCode}`);
        error.code = workspaceControllerState.failCode;
        throw error;
      }
      workspaceControllerState.archivedSessionIds = workspaceControllerState.archivedSessionIds
        .filter((id) => id !== String(request.sessionId));
      return { archivedSessionIds: [...workspaceControllerState.archivedSessionIds] };
    },
  };
}
workspaceControllerHost = fakeWorkspaceController();
let holdNewJobs = false;
const heldPythonResolvers = [];
// Read-only archive set the real `workspaceRegistry` service exposes; nulled in
// the 503 degradation test so `/notes/<id>/session` must report archived:null.
// PT-12: the getter counts reads so a notes list can be proven to read the
// archive set once per request instead of once per note.
let workspaceRegistryReads = 0;
const workspaceRegistryService = {
  get archivedSessionIds() {
    workspaceRegistryReads += 1;
    return [...workspaceControllerState.archivedSessionIds];
  },
};
let workspaceRegistryHost = workspaceRegistryService;
// Workbench launch contract: `ctx.get('webServer')` exposes the documented
// `getOrigin()`/`protocol` only while the launch section runs, so the rest of
// the smoke test keeps its historical "no origin" health shape.
const webServerFacts = { origin: '', protocol: 'http:' };
const ctx = {
  effect(callback) {
    const disposer = callback();
    effects.push(disposer);
    return disposer;
  },
  get(name) {
    if (name === 'workingDirectory') return { defaultDirectory: workspace };
    if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'mock', model: 'mock-model' }) };
    if (name === 'sessionController') return sessionHost ?? undefined;
    // PT-11: fake Host services the plugin reaches lazily through ctx.get().
    if (name === 'workspaceController') return workspaceControllerHost ?? undefined;
    if (name === 'workspaceRegistry') return workspaceRegistryHost ?? undefined;
    if (name === 'webServer') {
      if (!webServerFacts.origin) return undefined;
      return { getOrigin: () => webServerFacts.origin, protocol: webServerFacts.protocol };
    }
    if (name === 'connection') {
      return {
        admit(request) {
          return String(request.headers?.cookie ?? '').includes('dsh_session=valid')
            ? { peer: { id: 'mock-peer' } }
            : { rejection: 401 };
        },
      };
    }
    return undefined;
  },
  on(name, fn) {
    if (name === 'session/event') {
      hostListeners.push(fn);
      return () => {
        const index = hostListeners.indexOf(fn);
        if (index >= 0) hostListeners.splice(index, 1);
      };
    }
    return () => {};
  },
  webServer: {
    register(value) {
      route = value;
      return () => {};
    },
    tapIndex(callback) {
      tap = callback;
      return () => {};
    },
  },
  tools: {
    register(definition) {
      tool = definition;
      return () => {};
    },
  },
  subprocess: {
    async resolveExecutable(value) {
      if (holdNewJobs) {
        return new Promise((resolve) => {
          heldPythonResolvers.push(() => resolve(value));
        });
      }
      return value;
    },
    /**
     * PT-15: the host gates job creation on `environment.requirePython()`, which
     * probes a real interpreter through this service. This smoke test has no
     * repository-external fixture and must stay offline, so the Python
     * environment probe returns a deterministic ready report; every other
     * command still proves that the plugin never runs a subprocess here.
     */
    spawn(spec) {
      const argv = Array.isArray(spec?.argv) ? spec.argv.map(String) : [];
      if (argv.some((part) => part.includes('env_probe.py'))) {
        const report = {
          protocol: 1,
          ok: true,
          python: {
            ok: true,
            executable: 'mock-python',
            version: '3.14.2',
            versionInfo: [3, 14, 2],
            implementation: 'CPython',
            platform: 'mocked',
            machine: 'AMD64',
            architecture: '64bit',
            isVenv: false,
            basePrefix: '',
            prefix: '',
          },
          pip: { ok: true, version: '25.0', detail: '' },
          modules: {
            fitz: { ok: true, version: '1.28.0', package: 'PyMuPDF', detail: '' },
            pymupdf: { ok: true, version: '1.28.0', detail: '' },
          },
        };
        const text = `${JSON.stringify(report)}\n`;
        return {
          collected: {
            stdout: { readFrom: () => ({ text }) },
            stderr: { readFrom: () => ({ text: '' }) },
          },
          done: Promise.resolve({ exitCode: 0, signal: null }),
          terminate() {},
          kill() {},
        };
      }
      // A job held for the "running" contract test must stay parked inside the
      // pipeline instead of failing on the mocked subprocess: return a handle
      // whose terminal promise only settles when cancel terminates it.
      if (holdNewJobs) {
        let settle;
        const done = new Promise((resolve) => { settle = resolve; });
        const finish = () => settle({ exitCode: 130, signal: 'SIGTERM' });
        try {
          if (spec?.signal) {
            if (spec.signal.aborted) finish();
            else spec.signal.addEventListener('abort', finish, { once: true });
          }
        } catch { /* ignore */ }
        return {
          collected: {
            stdout: { readFrom: () => ({ text: '' }) },
            stderr: { readFrom: () => ({ text: 'cancelled' }) },
          },
          done,
          terminate: finish,
          kill: finish,
        };
      }
      throw new Error('subprocess must not run for this smoke test');
    },
  },
  llm: { stream() { throw new Error('llm must not run for this smoke test'); } },
  web: { search() { throw new Error('web must not run for this smoke test'); } },
  logger: { info() {}, error() {} },
};

const module = await import(pathToFileURL(path.join(pluginDir, 'index.js')).href);
module.apply(ctx, { workspaceDir: workspace, targetLang: 'zh-CN' });
await new Promise((resolve) => setTimeout(resolve, 50));

if (!route) throw new Error('route was not registered');
if (!tap) throw new Error('index tap was not registered');
if (!tool) throw new Error('tool was not registered');
if (tool.name !== 'paper_translate') throw new Error(`unexpected tool name: ${tool.name}`);
if (!Array.isArray(tool.parameters.required) || tool.parameters.required[0] !== 'path') throw new Error('tool parameters are malformed');

const html = tap('<html><head><title>x</title></head><body></body></html>');
const tokenMatch = html.match(/__DSH_PAPER_TRANSLATOR_TOKEN__=([^;]+);/);
if (!tokenMatch) throw new Error('token was not injected into index html');
const token = JSON.parse(tokenMatch[1]);
console.log('token injected, length', token.length);
const refreshedHtml = tap(html);
const refreshedMatch = refreshedHtml.match(/__DSH_PAPER_TRANSLATOR_TOKEN__=([^;]+);/);
if (!refreshedMatch) throw new Error(`re-tapped index lost the token bootstrap: ${refreshedHtml.slice(0, 300)}`);
const refreshedToken = JSON.parse(refreshedMatch[1]);
if (refreshedHtml.match(/__DSH_PAPER_TRANSLATOR_TOKEN__/g)?.length !== 1) throw new Error('token bootstrap was duplicated');
if (refreshedToken !== token) throw new Error('token bootstrap replacement changed the active token');
// A stale bootstrap from a previous plugin instance is replaced, not kept.
const staleBootstrap = '<html><head><script>window.__DSH_PAPER_TRANSLATOR_TOKEN__="stale.token.old.instance";window.__DSH_PAPER_TRANSLATOR_FILE_TOKEN__="stale-file";window.__DSH_PAPER_TRANSLATOR_BASE__="/paper-translator/";</script></head><body></body></html>';
const replacedHtml = tap(staleBootstrap);
if (replacedHtml.includes('stale.token.old.instance') || replacedHtml.includes('stale-file')) throw new Error('tapIndex kept a stale bootstrap from a previous instance');
if (!replacedHtml.includes(JSON.stringify(token)) || replacedHtml.match(/__DSH_PAPER_TRANSLATOR_TOKEN__/g)?.length !== 1) throw new Error('tapIndex did not replace the stale bootstrap with the current token');
const fileTokenMatch = html.match(/__DSH_PAPER_TRANSLATOR_FILE_TOKEN__=("[^"]+")/);
if (!fileTokenMatch) throw new Error('the file-link token was not injected into index html');
const fileToken = JSON.parse(fileTokenMatch[1]);
if (fileToken === token || fileToken.length !== 32) throw new Error('the file-link token must be a separate 32-char secret');

function makeRequest(method, url, body = null, headers = {}) {
  const request = Readable.from(body ? [Buffer.from(body)] : []);
  request.method = method;
  request.url = url;
  request.headers = { host: '127.0.0.1:54127', ...headers };
  return request;
}

function makeResponse() {
  const chunks = [];
  const response = {
    headersSent: false,
    statusCode: 0,
    headers: {},
    writeHead(status, headers = {}) {
      this.statusCode = status;
      this.headers = headers;
      this.headersSent = true;
    },
    end(chunk) {
      if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      this.finished = true;
    },
    write(chunk) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
    },
    on() {},
    once() {},
    emit() {},
    body() {
      return Buffer.concat(chunks).toString('utf8');
    },
  };
  return response;
}

async function call(method, url, body, headers, peer) {
  const req = makeRequest(method, url, body, headers);
  const res = makeResponse();
  await route.handler(req, res, peer);
  while (!res.finished) await new Promise((resolve) => setTimeout(resolve, 5));
  return res;
}

const unauthorized = await call('GET', '/paper-translator/api/health');
console.log('unauthorized status', unauthorized.statusCode);
if (unauthorized.statusCode !== 401) throw new Error('expected 401 without token or cookie');

// DSH 0.4 carrier contract (regression for the Desktop 401 / workbench window
// failures that recurred on every DSH upgrade):
//  - the route declares an `auth` policy: assets and plugin-credentialed
//    requests are anonymous, everything else needs a Harness Peer;
//  - a carrier-admitted Peer is sufficient even when the shell strips
//    Sec-Fetch-Site and never ran tapIndex (Desktop's dsh-app:// forwarder);
//  - the standalone workbench is launched with a one-time, 60 s nonce that is
//    redeemed for a server-side HttpOnly session cookie; health carries no
//    token; `?token=` only authenticates file-stream links.
if (typeof route.auth !== 'function') throw new Error('the paper-translator route must declare a carrier auth policy');
const authFor = (pathAndQuery, headers = {}, method = 'GET') => route.auth({
  headers: { host: '127.0.0.1:54127', ...headers },
  method,
  url: new URL(pathAndQuery, 'http://x'),
  transport: 'http',
});
const peer = { id: 'carrier-peer' };
if (authFor('/paper-translator/assets/workbench.html') !== 'anonymous') throw new Error('assets must be anonymous at the carrier');
if (authFor('/paper-translator/api/health') !== 'required') throw new Error('credential-less API requests must require a Harness Peer');
if (authFor('/paper-translator/api/health', { 'x-paper-translator-token': token }) !== 'anonymous') throw new Error('token-header API requests must pass the carrier');
if (authFor('/paper-translator/api/health', { 'x-paper-translator-token': 'wrong' }) !== 'required') throw new Error('a wrong token must not pass the carrier anonymously');

// `?token=` is a file-stream credential only (iframe/src/download links), and
// it is a separate secret: neither token works in the other's place.
const queryToken = `token=${encodeURIComponent(fileToken)}`;
if (authFor(`/paper-translator/api/file?job=paper-x&name=a.html&${queryToken}`) !== 'anonymous') throw new Error('file-token job file links must pass the carrier');
if (authFor(`/paper-translator/api/library/documents/doc-1/file?${queryToken}`) !== 'anonymous') throw new Error('file-token library file links must pass the carrier');
for (const method of ['POST', 'PUT', 'DELETE']) {
  if (authFor(`/paper-translator/api/library/documents/doc-1/file?${queryToken}`, {}, method) !== 'required') throw new Error(`the read-only file token must not admit ${method}`);
}
const queryFile = await call('GET', `/paper-translator/api/file?job=paper-missing&name=translated.html&${queryToken}`);
if (queryFile.statusCode === 401 || queryFile.statusCode === 403) throw new Error(`the file token must authenticate file links at the handler, got ${queryFile.statusCode}`);
if (authFor(`/paper-translator/api/file?job=paper-x&name=a.html&token=${encodeURIComponent(token)}`) !== 'required') throw new Error('the API token must not work as a file-link query token');
if (authFor('/paper-translator/api/health', { 'x-paper-translator-token': fileToken }) !== 'required') throw new Error('the file-link token must not work as the API header credential');
const fileTokenAsHeader = await call('GET', '/paper-translator/api/library', null, { 'x-paper-translator-token': fileToken });
if (fileTokenAsHeader.statusCode !== 401) throw new Error(`the file-link token must not authenticate API routes as a header, got ${fileTokenAsHeader.statusCode}`);
for (const method of ['GET', 'POST']) {
  for (const apiPath of ['/paper-translator/api/health', '/paper-translator/api/library', '/paper-translator/api/library/documents/doc-1', '/paper-translator/api/library/documents/doc-1/preview', '/paper-translator/api/file/extra', '/paper-translator/api/workbench/launch']) {
    for (const candidate of [fileToken, token]) {
      if (authFor(`${apiPath}?token=${encodeURIComponent(candidate)}`, {}, method) !== 'required') throw new Error(`a query token must not admit ${method} ${apiPath}`);
    }
  }
}
const queryHealth = await call('GET', `/paper-translator/api/health?${queryToken}`);
if (queryHealth.statusCode !== 401) throw new Error(`a query token must not authenticate non-file API routes, got ${queryHealth.statusCode}`);
const queryLaunch = await call('POST', `/paper-translator/api/workbench/launch?${queryToken}`, '{}');
if (queryLaunch.statusCode !== 401) throw new Error(`a query token must not mint a launch, got ${queryLaunch.statusCode}`);

// Harness page path: a carrier-admitted Peer is enough, and health carries no
// token, nonce or authenticated URL.
const desktopForwarded = await call('GET', '/paper-translator/api/health', null, {}, peer);
if (desktopForwarded.statusCode !== 200) throw new Error(`a carrier-admitted Peer without Sec-Fetch-Site/token must pass, got ${desktopForwarded.statusCode}`);
const desktopHealthText = desktopForwarded.body();
const desktopHealth = JSON.parse(desktopHealthText);
if (Object.hasOwn(desktopHealth, 'authToken') || Object.hasOwn(desktopHealth, 'workbenchUrl')) throw new Error('health must not expose a token or an authenticated workbench URL');
if (desktopHealthText.includes(token)) throw new Error('health leaks the plugin token');
if (desktopHealthText.includes(fileToken)) throw new Error('health leaks the file-link token');
if (desktopHealth.workbenchLaunch?.apiVersion !== 1 || desktopHealth.workbenchLaunch?.nonceTtlMs !== 60000) throw new Error(`health must advertise the workbench launch API: ${JSON.stringify(desktopHealth.workbenchLaunch)}`);

// Launch minting needs the documented origin; without it the host answers 503.
const noOriginLaunch = await call('POST', '/paper-translator/api/workbench/launch', '{}', {}, peer);
if (noOriginLaunch.statusCode !== 503) throw new Error(`launch without a web origin must be 503, got ${noOriginLaunch.statusCode}`);
webServerFacts.origin = 'http://127.0.0.1:54127';
const mintLaunch = async (headers = {}, options = {}) => {
  const launchPeer = Object.hasOwn(options, 'peer') ? options.peer : peer;
  const launchRoute = options.route ?? route;
  const req = makeRequest('POST', '/paper-translator/api/workbench/launch', '{}', headers);
  const response = makeResponse();
  await launchRoute.handler(req, response, launchPeer);
  while (!response.finished) await new Promise((resolve) => setTimeout(resolve, 5));
  if (response.statusCode !== 200) throw new Error(`workbench launch failed: ${response.statusCode} ${response.body()}`);
  if (!String(response.headers['Cache-Control'] ?? '').includes('no-store')) throw new Error('launch responses must be no-store');
  const launchUrl = new URL(JSON.parse(response.body()).url);
  if (launchUrl.origin !== webServerFacts.origin || launchUrl.pathname !== '/paper-translator/assets/workbench.html') throw new Error(`launch URL is wrong: ${launchUrl}`);
  if (launchUrl.searchParams.has('token') || launchUrl.toString().includes(token) || launchUrl.toString().includes(fileToken)) throw new Error('the launch URL must not carry a plugin token');
  const nonce = launchUrl.searchParams.get('launch') ?? '';
  if (nonce.length !== 32) throw new Error(`launch nonce is malformed: ${nonce.length}`);
  return nonce;
};
const callOn = async (targetRoute, method, url, headers = {}) => {
  const req = makeRequest(method, url, null, headers);
  const res = makeResponse();
  await targetRoute.handler(req, res, undefined);
  while (!res.finished) await new Promise((resolve) => setTimeout(resolve, 5));
  return res;
};
const redeem = (nonce, method = 'GET', targetRoute = route) => callOn(targetRoute, method, `/paper-translator/assets/workbench.html?launch=${encodeURIComponent(nonce)}&lang=zh-CN`);
const sessionOf = (response) => {
  const cookie = String(response.headers['Set-Cookie'] ?? '');
  const match = cookie.match(/^pt_wb_54127=([A-Za-z0-9_-]{32});/);
  return { cookie, session: match ? match[1] : '' };
};

// Who may mint: Peer or token header; never a workbench cookie, a query token,
// a GET, or an anonymous caller.
if (authFor('/paper-translator/api/workbench/launch', {}, 'POST') !== 'required') throw new Error('anonymous launch must require a Peer');
if (authFor('/paper-translator/api/workbench/launch', { 'x-paper-translator-token': token }, 'POST') !== 'anonymous') throw new Error('token-header launch must pass the carrier');
const anonymousLaunch = await call('POST', '/paper-translator/api/workbench/launch', '{}');
if (anonymousLaunch.statusCode !== 401) throw new Error(`anonymous launch must be 401, got ${anonymousLaunch.statusCode}`);
const getLaunch = await call('GET', '/paper-translator/api/workbench/launch', null, {}, peer);
if (getLaunch.statusCode !== 405) throw new Error(`GET launch must be 405, got ${getLaunch.statusCode}`);
const crossSiteLaunch = await call('POST', '/paper-translator/api/workbench/launch', '{}', { 'sec-fetch-site': 'cross-site' }, peer);
if (crossSiteLaunch.statusCode !== 403) throw new Error(`cross-site launch must be 403, got ${crossSiteLaunch.statusCode}`);
// Desktop strips Sec-Fetch-Site; a foreign Origin alone must still be refused.
const foreignOriginLaunch = await call('POST', '/paper-translator/api/workbench/launch', '{}', { origin: 'https://evil.example' }, peer);
if (foreignOriginLaunch.statusCode !== 403) throw new Error(`foreign-Origin launch must be 403, got ${foreignOriginLaunch.statusCode}`);
const foreignOriginApi = await call('GET', '/paper-translator/api/health', null, { origin: 'http://127.0.0.1:9999' }, peer);
if (foreignOriginApi.statusCode !== 403) throw new Error(`foreign-Origin API requests must be 403, got ${foreignOriginApi.statusCode}`);
const sameOriginApi = await call('GET', '/paper-translator/api/health', null, { origin: 'http://127.0.0.1:54127' }, peer);
if (sameOriginApi.statusCode !== 200) throw new Error(`same-Origin API requests must pass, got ${sameOriginApi.statusCode}`);
// Token header without any Peer (old carriers / header-capable callers).
await mintLaunch({ 'x-paper-translator-token': token }, { peer: undefined });

// Nonce: redeemed once into an HttpOnly session cookie, then dead.
const nonceA = await mintLaunch();
if (authFor(`/paper-translator/api/health?launch=${nonceA}`) !== 'required') throw new Error('a launch nonce must not be an API credential');
const nonceApi = await call('GET', `/paper-translator/api/library?launch=${nonceA}`);
if (nonceApi.statusCode !== 401) throw new Error(`a launch nonce must not authenticate the API, got ${nonceApi.statusCode}`);
const headRedeem = await redeem(nonceA, 'HEAD');
if (headRedeem.headers['Set-Cookie']) throw new Error('HEAD must not redeem a launch nonce');
const readerWithNonce = await call('GET', `/paper-translator/assets/reader.html?launch=${nonceA}`);
if (readerWithNonce.headers['Set-Cookie']) throw new Error('only workbench.html may redeem a launch nonce');
const firstRedeem = await redeem(nonceA);
const { cookie: launchCookie, session: sessionA } = sessionOf(firstRedeem);
if (firstRedeem.statusCode !== 200 || !sessionA) throw new Error(`workbench launch did not mint the session cookie: ${launchCookie}`);
if (sessionA === token || sessionA === nonceA) throw new Error('the session cookie must be a fresh server-side id');
if (!/HttpOnly/.test(launchCookie) || !/SameSite=Strict/.test(launchCookie) || !/Path=\/paper-translator(;|$)/.test(launchCookie) || !/Max-Age=43200/.test(launchCookie)) throw new Error(`session cookie attributes are wrong: ${launchCookie}`);
if (/Secure/.test(launchCookie)) throw new Error('an http listener must not mark the cookie Secure');
const secondRedeem = await redeem(nonceA);
if (secondRedeem.statusCode !== 200 || secondRedeem.headers['Set-Cookie']) throw new Error('a launch nonce must be redeemable only once');
const forgedRedeem = await redeem('A'.repeat(32));
if (forgedRedeem.headers['Set-Cookie']) throw new Error('an unknown launch nonce must not mint a cookie');
const tokenRedeem = await call('GET', `/paper-translator/assets/workbench.html?token=${encodeURIComponent(token)}`);
if (tokenRedeem.headers['Set-Cookie']) throw new Error('the plugin token must no longer mint a workbench cookie');

// Session cookie: API access for this listener port and same-origin only, and
// it cannot mint further launches.
const sessionCookie = `other=1; pt_wb_54127=${sessionA}`;
if (authFor('/paper-translator/api/health', { cookie: sessionCookie }) !== 'anonymous') throw new Error('the workbench session cookie must pass the carrier');
if (authFor('/paper-translator/api/health', { host: '127.0.0.1:9999', cookie: sessionCookie }) !== 'required') throw new Error('the session cookie is scoped to its listener port');
// Another local port is `same-site`: the cookie alone must not pass the DSH
// carrier there (the handler-level loopback heuristic only serves old carriers).
if (authFor('/paper-translator/api/health', { cookie: sessionCookie, 'sec-fetch-site': 'same-site' }) !== 'required') throw new Error('the session cookie must not authenticate requests from another local port');
if (authFor('/paper-translator/api/workbench/launch', { cookie: sessionCookie }, 'POST') !== 'required') throw new Error('a workbench session must not pass the carrier for launch minting');
const cookieApi = await call('GET', '/paper-translator/api/library', null, { cookie: sessionCookie });
if (cookieApi.statusCode !== 200) throw new Error(`the session cookie must authenticate API requests, got ${cookieApi.statusCode}`);
for (const site of ['same-site', 'cross-site']) {
  const labeled = await call('GET', '/paper-translator/api/library', null, { cookie: sessionCookie, 'sec-fetch-site': site, host: 'localhost.example:54127' });
  if (labeled.statusCode !== 401 && labeled.statusCode !== 403) throw new Error(`a ${site} request must not authenticate with the session cookie at the handler, got ${labeled.statusCode}`);
}
const cookieFile = await call('GET', '/paper-translator/api/file?job=paper-missing&name=translated.html', null, { cookie: sessionCookie });
if (cookieFile.statusCode === 401 || cookieFile.statusCode === 403) throw new Error(`the session cookie must authenticate file previews, got ${cookieFile.statusCode}`);
const cookieLaunch = await call('POST', '/paper-translator/api/workbench/launch', '{}', { cookie: sessionCookie });
if (cookieLaunch.statusCode !== 401) throw new Error(`a workbench session must not mint launches, got ${cookieLaunch.statusCode}`);
const wrongCookieApi = await call('GET', '/paper-translator/api/library', null, { cookie: `pt_wb_54127=${'B'.repeat(32)}` });
if (wrongCookieApi.statusCode !== 401) throw new Error(`an unknown session cookie must be refused, got ${wrongCookieApi.statusCode}`);
const tokenAsCookie = await call('GET', '/paper-translator/api/library', null, { cookie: `pt_wb_54127=${token}` });
if (tokenAsCookie.statusCode !== 401) throw new Error(`the plugin token must not work as a session cookie, got ${tokenAsCookie.statusCode}`);

// Expiry: a nonce older than 60 s and a session older than 12 h are refused.
const realNow = Date.now;
try {
  const staleNonce = await mintLaunch();
  const sessionB = sessionOf(await redeem(await mintLaunch())).session;
  if (!sessionB) throw new Error('second session was not minted');
  Date.now = () => realNow() + 61 * 1000;
  const staleRedeem = await redeem(staleNonce);
  if (staleRedeem.headers['Set-Cookie']) throw new Error('an expired launch nonce must not mint a cookie');
  Date.now = () => realNow() + 12 * 60 * 60 * 1000 + 1000;
  const staleSession = await call('GET', '/paper-translator/api/library', null, { cookie: `pt_wb_54127=${sessionB}` });
  if (staleSession.statusCode !== 401) throw new Error(`an expired workbench session must be refused, got ${staleSession.statusCode}`);
} finally {
  Date.now = realNow;
}

// https listener: the session cookie is Secure.
webServerFacts.protocol = 'https:';
const secureCookie = sessionOf(await redeem(await mintLaunch())).cookie;
webServerFacts.protocol = 'http:';
if (!/; Secure/.test(secureCookie)) throw new Error(`an https listener must mark the session cookie Secure: ${secureCookie}`);

const crossSitePeer = await call('GET', '/paper-translator/api/health', null, { 'sec-fetch-site': 'cross-site' }, peer);
if (crossSitePeer.statusCode !== 403) throw new Error(`cross-site requests stay refused even with a Peer, got ${crossSitePeer.statusCode}`);
webServerFacts.origin = '';
console.log('DSH 0.4 carrier auth contract ok');

// Static assets: the reader.html entry point must never be served from a
// stale (up to 24h) browser cache after a plugin reload; other static assets
// keep their long cache.
const readerAsset = await call('GET', '/paper-translator/assets/reader.html');
console.log('reader.html asset status', readerAsset.statusCode, 'cache', readerAsset.headers['Cache-Control']);
if (readerAsset.statusCode !== 200) throw new Error('reader.html asset was not served');
if (String(readerAsset.headers['Cache-Control'] ?? '') !== 'no-store') {
  throw new Error(`reader.html Cache-Control is ${readerAsset.headers['Cache-Control']}, expected no-store`);
}
const compareAsset = await call('GET', '/paper-translator/assets/compare.js');
if (compareAsset.statusCode !== 200 || !compareAsset.body().includes('PTCompare')) {
  throw new Error(`compare.js asset was not served (${compareAsset.statusCode})`);
}
const compareCss = await call('GET', '/paper-translator/assets/compare.css');
// PT-06 contract §8: the workbench CSS now styles the shared doc-reader DOM
// (#wb-compare .dr-root); the legacy .cmp-* rules may be dropped.
const compareCssBody = compareCss.body();
if (compareCss.statusCode !== 200 || !(compareCssBody.includes('.cmp-root') || compareCssBody.includes('.dr-root'))) {
  throw new Error(`compare.css asset was not served (${compareCss.statusCode})`);
}
const workbenchAsset = await call('GET', '/paper-translator/assets/workbench.js');
// PT-06 contract §8: the workbench reads the ReaderModelV2 (`/reader`) instead
// of the legacy compare model; keep accepting the old marker until the
// workbench wiring lands so this asset check never blocks on ordering.
const workbenchBody = workbenchAsset.body();
if (workbenchAsset.statusCode !== 200 || !(workbenchBody.includes('/reader') || workbenchBody.includes('compare-model'))) {
  throw new Error('workbench.js does not reference the reader/compare model API');
}
const katexAsset = await call('GET', '/paper-translator/assets/katex/katex.min.css');
if (katexAsset.statusCode !== 200) throw new Error('katex.min.css asset was not served');
if (!String(katexAsset.headers['Cache-Control'] ?? '').includes('max-age=86400')) {
  throw new Error(`katex asset Cache-Control is ${katexAsset.headers['Cache-Control']}, expected the long cache`);
}

const cookieAuth = await call('GET', '/paper-translator/api/health', null, { cookie: 'dsh_session=valid' });
console.log('cookie-auth status', cookieAuth.statusCode);
if (cookieAuth.statusCode !== 200) throw new Error('the DSH browser-cookie authentication path is not active');

const health = await call('GET', '/paper-translator/api/health', null, { 'x-paper-translator-token': token });
console.log('health status', health.statusCode, health.body().slice(0, 160));
if (health.statusCode !== 200) throw new Error('health route failed');
const healthJson = JSON.parse(health.body());
if (!healthJson.ok || !healthJson.workspace) throw new Error('health payload malformed');
if (healthJson.stageReasoning?.inlineRepair !== 'low') throw new Error('health misses the inline-stage reasoning budget');
if (healthJson.usageAccounting !== true) throw new Error('health does not advertise usage accounting');
if (healthJson.batchApi !== true) throw new Error('health does not advertise the batch API');
if (healthJson.version !== '1.14.3') throw new Error(`health plugin version is ${healthJson.version}, expected 1.14.3`);
if (healthJson.codegen !== 'v1.25.1-inspector-stale-selection') throw new Error(`health codegen is ${healthJson.codegen}`);
// PT-16: Model settings surface is advertised and the settings file is state only.
if (healthJson.modelsApi?.version !== 1 || healthJson.modelsApi?.configurable !== true || typeof healthJson.modelsApi?.apiKeys !== 'object') {
  throw new Error(`health.modelsApi is malformed: ${JSON.stringify(healthJson.modelsApi)}`);
}
if (!String(healthJson.modelsApi?.configFile || '').endsWith('model-config.json')) throw new Error('health.modelsApi.configFile is wrong');
if (JSON.stringify(healthJson.modelsApi?.reasoningEfforts) !== JSON.stringify(['', 'low', 'high', 'max'])) {
  throw new Error(`health.modelsApi.reasoningEfforts is wrong: ${JSON.stringify(healthJson.modelsApi?.reasoningEfforts)}`);
}
if (!healthJson.modelsApi?.presets?.translation || !healthJson.modelsApi?.presets?.notes) {
  throw new Error('health.modelsApi.presets is missing');
}
if (healthJson.notesApi?.modelConfigurable !== true || !healthJson.notesApi?.contextBudgets) {
  throw new Error('health.notesApi does not advertise the configurable model/context budgets');
}
// PT-16: Model settings routes. The mocked Host exposes no model catalog, so the
// read reports it as unavailable, model routes are refused with a clear code and
// numeric ranges are validated before anything is written.
{
  const modelAuth = { 'x-paper-translator-token': token };
  const modelsGet = await callJson('GET', '/paper-translator/api/models', undefined, modelAuth);
  if (modelsGet.status !== 200 || modelsGet.json?.ok !== true) {
    throw new Error(`GET /models failed: ${modelsGet.status} ${modelsGet.body}`);
  }
  if (!modelsGet.json.settings?.translation || !modelsGet.json.settings?.notes || !modelsGet.json.catalog) {
    throw new Error(`GET /models payload is malformed: ${modelsGet.body.slice(0, 400)}`);
  }
  if (modelsGet.json.catalog.unavailable !== true) {
    throw new Error('the mocked Host has no model catalog, so GET /models must report it unavailable');
  }
  const badRange = await callJson('PUT', '/paper-translator/api/models', { translation: { batchChars: -1 } }, modelAuth);
  if (badRange.status !== 400 || !Array.isArray(badRange.json?.errors) || !badRange.json.errors.length) {
    throw new Error(`a negative batchChars must be 400 with errors[], got ${badRange.status} ${badRange.body}`);
  }
  const unlimitedOk = await callJson('PUT', '/paper-translator/api/models', {
    translation: { batchChars: 0, batchBlocks: 0, concurrency: 8 },
    notes: { context: { graph: 0, edge: 0, article: 0, attachments: 0 }, turnTimeoutMinutes: 0 },
  }, modelAuth);
  if (unlimitedOk.status !== 200 || unlimitedOk.json?.settings?.translation?.batchChars !== 0) {
    throw new Error(`0 (unlimited) budgets must be accepted, got ${unlimitedOk.status} ${unlimitedOk.body}`);
  }
  if (JSON.stringify(unlimitedOk.json?.reasoningEfforts) !== JSON.stringify(['', 'low', 'high', 'max'])) {
    // The empty first value is the explicit "DSH default" option.
    throw new Error(`models reasoningEfforts is wrong: ${JSON.stringify(unlimitedOk.json?.reasoningEfforts)}`);
  }
  const badRoute = await callJson('PUT', '/paper-translator/api/models', {
    notes: { provider: 'mock-provider', model: 'mock-model' },
  }, modelAuth);
  if (badRoute.status !== 400 || badRoute.json?.code !== 'models/catalog-unavailable') {
    throw new Error(`a model route without a catalog must be 400 models/catalog-unavailable, got ${badRoute.status} ${badRoute.body}`);
  }
  const noKeyRef = await callJson('POST', '/paper-translator/api/models/api-key', {
    provider: 'missing-provider',
    apiKey: 'sk-test',
  }, modelAuth);
  if (noKeyRef.status !== 400 || noKeyRef.json?.code !== 'models/no-api-key-ref') {
    throw new Error(`an API key for a provider without a declared ref must be 400 models/no-api-key-ref, got ${noKeyRef.status} ${noKeyRef.body}`);
  }
  const reset = await callJson('POST', '/paper-translator/api/models/reset', {}, modelAuth);
  if (reset.status !== 200 || reset.json?.ok !== true) throw new Error(`POST /models/reset failed: ${reset.status} ${reset.body}`);
  console.log('model settings routes (GET/catalog-unavailable/range/API-key ref guards/reset) ok');
  // Leave no test-only model settings behind in the shared test workspace.
  await fsp.rm(path.join(workspace, '.dsh-paper-translator', 'model-config.json'), { force: true });
}
if (healthJson.viewerState !== true) throw new Error('health does not advertise the viewer-state API');
// PT-07 §C1: the active-view API is process-local (never persisted).
if (healthJson.activeView?.apiVersion !== 1 || healthJson.activeView?.persistent !== false || healthJson.activeView?.scope !== 'process') {
  throw new Error(`health activeView descriptor is wrong: ${JSON.stringify(healthJson.activeView)}`);
}
console.log('health activeView', JSON.stringify(healthJson.activeView));
// PT-04: vision pipeline + quality gate are part of the health contract.
if (!Array.isArray(healthJson.equationRepairModes) || !healthJson.equationRepairModes.includes('vision')) {
  throw new Error(`health misses the vision equation mode: ${JSON.stringify(healthJson.equationRepairModes)}`);
}
if (healthJson.qaMode !== 'full') throw new Error(`health qaMode is ${healthJson.qaMode}, expected full`);
if (healthJson.qualityGate?.version !== 1 || healthJson.qualityGate?.blocksReadiness !== true) {
  throw new Error(`health qualityGate descriptor is wrong: ${JSON.stringify(healthJson.qualityGate)}`);
}
if (healthJson.stageReasoning?.equationVision !== 'low' || healthJson.stageReasoning?.qaVision !== 'high') {
  throw new Error(`health stageReasoning is wrong: ${JSON.stringify(healthJson.stageReasoning)}`);
}
if (healthJson.visionPipeline?.equationRebuild !== true || healthJson.visionPipeline?.pageQa !== true) {
  throw new Error(`health visionPipeline is wrong: ${JSON.stringify(healthJson.visionPipeline)}`);
}
// WORKBENCH-UX-03: shared translation defaults for console + workbench.
if (!healthJson.defaults || typeof healthJson.defaults !== 'object') throw new Error('health misses the translation defaults');
const healthDefaults = healthJson.defaults;
if (healthDefaults.targetLang !== 'zh-CN') throw new Error(`health default targetLang is ${healthDefaults.targetLang}`);
// T5 contract §3: maxTerms=0 means "the model decides the glossary size".
if (healthDefaults.maxTerms !== 0) throw new Error(`health default maxTerms is ${healthDefaults.maxTerms}`);
if (healthDefaults.equationRepair !== 'vision') throw new Error(`health default equationRepair is ${healthDefaults.equationRepair}`);
if (healthDefaults.qaMode !== 'full') throw new Error(`health default qaMode is ${healthDefaults.qaMode}`);
if (healthDefaults.reasoningEffort !== null) throw new Error(`health default reasoningEffort is ${healthDefaults.reasoningEffort}`);
if (healthDefaults.translateReferences !== false) throw new Error(`health default translateReferences is ${healthDefaults.translateReferences}`);
if (!Object.hasOwn(healthDefaults, 'translateReferences')) throw new Error('health defaults must expose translateReferences');
if (!Object.hasOwn(healthDefaults, 'qaMode')) throw new Error('health defaults must expose qaMode');
// T5 glossary contract: display fields only, no confidence.
if (healthJson.glossaryApi?.version !== 2) throw new Error(`health glossaryApi version is ${healthJson.glossaryApi?.version}`);
if (healthJson.glossaryApi?.confidence !== false) throw new Error('health glossaryApi must not advertise confidence');
if (healthJson.glossaryApi?.maxTerms !== 'auto') throw new Error(`health glossaryApi maxTerms is ${healthJson.glossaryApi?.maxTerms}`);
if (healthJson.glossaryApi?.searchesPerTerm !== 1) throw new Error('health glossaryApi must advertise one search per term');
const displayFields = healthJson.glossaryApi?.displayFields ?? [];
for (const field of ['term', 'translation', 'domain', 'definition', 'usage', 'sources']) {
  if (!displayFields.includes(field)) throw new Error(`health glossaryApi displayFields misses ${field}`);
}
console.log('health glossaryApi', JSON.stringify(healthJson.glossaryApi));
console.log('health defaults', JSON.stringify(healthDefaults));
// B8: skill dock contract.
if (healthJson.notesSkills?.sealed !== true || healthJson.notesSkills?.scope !== 'plugin-internal') {
  throw new Error(`health notesSkills scope is wrong: ${JSON.stringify(healthJson.notesSkills)}`);
}
if (healthJson.notesSkills?.apiVersion !== 2 || healthJson.notesSkills?.editable !== true) {
  throw new Error('health does not advertise the editable skills API');
}
if (healthJson.notesSkills?.store !== '.dsh-paper-translator/skills') {
  throw new Error(`health skills store is ${healthJson.notesSkills?.store}`);
}
if (healthJson.notesSkills?.count !== 5 || healthJson.notesSkills?.base !== 0 || healthJson.notesSkills?.workflow !== 5) {
  throw new Error(`health skill counts are wrong: ${JSON.stringify(healthJson.notesSkills)}`);
}
if (healthJson.notesSkills?.injectionEvent !== 'skill-context' || healthJson.notesSkills?.previewApi !== true) {
  throw new Error('health does not advertise skill-context / preview');
}
if (healthJson.notesSkills?.scopeTiers?.base !== 'always' || healthJson.notesSkills?.scopeTiers?.workflow !== 'code-mode') {
  throw new Error('health does not advertise the base/workflow tiers');
}
// PT-07 §B1: injection is full-text and unlimited (budget 0 = no cap).
if (healthJson.notesSkills?.injection !== 'full' || healthJson.notesSkills?.budget !== 0) {
  throw new Error(`health does not advertise full/unlimited skill injection: ${JSON.stringify(healthJson.notesSkills)}`);
}
// PT-08 §H1: the note composer selects a SET of workflow skills per turn.
if (healthJson.notesSkills?.selection !== 'multi' || healthJson.notesSkills?.maxSelected !== 20) {
  throw new Error(`health does not advertise multi-select skills: ${JSON.stringify(healthJson.notesSkills)}`);
}
console.log('health notesSkills', JSON.stringify(healthJson.notesSkills));
if (healthJson.notesApi?.version !== 2 || healthJson.notesApi?.docScoped !== true || healthJson.notesApi?.sessions !== true) {
  throw new Error('health does not advertise the B4 notes API');
}
// PT-19 §5: persistent file memory is advertised statically (capability only).
if (healthJson.notesApi?.fileMemory !== true || healthJson.notesApi?.fileMemoryLimit !== 100) {
  throw new Error(`health does not advertise file memory: ${JSON.stringify(healthJson.notesApi)}`);
}
const healthFileMemoryApi = healthJson.fileMemoryApi;
if (healthFileMemoryApi?.context !== 'file-memory' || healthFileMemoryApi?.limit !== 100
  || healthFileMemoryApi?.previewChars !== 5000 || healthFileMemoryApi?.artifactKind !== 'file-memory'
  || !Array.isArray(healthFileMemoryApi?.tools)
  || !healthFileMemoryApi.tools.includes('file_memory_list') || !healthFileMemoryApi.tools.includes('file_memory_read')) {
  throw new Error(`health fileMemoryApi descriptor is wrong: ${JSON.stringify(healthFileMemoryApi)}`);
}
console.log('health file memory capability ok');
if (healthJson.graphApi?.version !== 1 || healthJson.graphApi?.docScoped !== true) {
  throw new Error('health does not advertise the B5 graph API');
}
// PT-11 §7: server-side graph mutation capability matrix + file gateway + session API.
const healthMutations = healthJson.graphApi?.mutations;
if (healthMutations?.softDelete !== true || healthMutations?.restore !== true
  || healthMutations?.removeEdge !== true || healthMutations?.reparent !== true
  || healthMutations?.pruneKeep !== true || healthMutations?.notesTombstone !== true) {
  throw new Error(`health graphApi.mutations is incomplete: ${JSON.stringify(healthMutations)}`);
}
if (!Array.isArray(healthMutations?.policies) || ['refuse', 'cascade', 'prune'].some((policy) => !healthMutations.policies.includes(policy))) {
  throw new Error(`health graphApi.mutations.policies is wrong: ${JSON.stringify(healthMutations?.policies)}`);
}
if (healthMutations?.audit !== 'graph/audit.jsonl' || healthMutations?.agentScope !== 'own-subtree') {
  throw new Error(`health graphApi.mutations audit/scope is wrong: ${JSON.stringify(healthMutations)}`);
}
// PT-12 §3: static UI capability descriptor of the live-graph client.
const healthGraphUi = healthJson.graphApi?.ui;
if (healthGraphUi?.compact !== true || healthGraphUi?.liveStatus !== true
  || healthGraphUi?.auditPanel !== true || healthGraphUi?.showDeleted !== true) {
  throw new Error(`health graphApi.ui is incomplete: ${JSON.stringify(healthGraphUi)}`);
}
if (!Array.isArray(healthGraphUi?.mutations)
  || ['removeNode', 'restoreNode', 'removeEdge', 'reparentNode', 'updateNode']
    .some((op) => !healthGraphUi.mutations.includes(op))) {
  throw new Error(`health graphApi.ui.mutations is wrong: ${JSON.stringify(healthGraphUi?.mutations)}`);
}
// PT-13 §3: static memory-injection budget + snapshot-retention metadata.
const healthGraphContext = healthJson.graphApi?.context;
if (healthGraphContext?.edgeInjection !== 'edge-context'
  || healthGraphContext?.budget?.graph !== 0
  || healthGraphContext?.budget?.edge !== 0
  || healthGraphContext?.snapshotRetention !== 8) {
  throw new Error(`health graphApi.context is wrong: ${JSON.stringify(healthGraphContext)}`);
}
if (healthJson.fileGateway?.version !== 1
  || healthJson.fileGateway?.mode !== 'mint-approve'
  || healthJson.fileGateway?.ttlMs !== 300000
  || ['notes', 'graph', 'evidence'].some((dir) => !healthJson.fileGateway?.reserved?.includes(dir))
  || ['write', 'delete', 'mkdir'].some((op) => !healthJson.fileGateway?.approvals?.includes(op))) {
  throw new Error(`health fileGateway descriptor is wrong: ${JSON.stringify(healthJson.fileGateway)}`);
}
if (healthJson.sessionApi?.archive !== true || healthJson.sessionApi?.unarchive !== true
  || healthJson.sessionApi?.hardDelete !== false || healthJson.sessionApi?.native !== 'workspaceController') {
  throw new Error(`health sessionApi descriptor is wrong: ${JSON.stringify(healthJson.sessionApi)}`);
}
console.log('health graph mutations/fileGateway/sessionApi', JSON.stringify({ mutations: healthMutations, ui: healthGraphUi, fileGateway: healthJson.fileGateway, sessionApi: healthJson.sessionApi }));
if (healthJson.evidenceApi?.version !== 1 || healthJson.evidenceApi?.docScoped !== true || healthJson.evidenceApi?.blobs !== 'sha256') {
  throw new Error('health does not advertise the B6 evidence API');
}
if (healthJson.workspaceApi !== true) throw new Error('health does not advertise the workspace API');
if (!healthJson.docsRoot || !healthJson.docsRoot.root) throw new Error('health does not expose the docsRoot');
if (!Object.hasOwn(healthJson, 'origin')) throw new Error('health does not expose the host origin field');
if (healthJson.libraryApi !== true) throw new Error('health does not advertise the library API');
if (!healthJson.library || healthJson.library.folders !== 0 || healthJson.library.documents !== 0) {
  throw new Error(`health library counts are not empty: ${JSON.stringify(healthJson.library)}`);
}
if (healthJson.library.dir !== '.dsh-paper-translator/library') {
  throw new Error(`health library dir is ${healthJson.library.dir}`);
}
console.log('health library', JSON.stringify(healthJson.library));

/* ------------------------------------------------ B8 runtime skills API */
// Runtime store seeded from the bundle; CRUD, validation, preview and restore.
// The base skill created here is reused by the notes injection tests below.
const skillsUrl = '/paper-translator/api/skills';
const skillsAuth = { 'x-paper-translator-token': token };
async function skillsJson(method, url, payload = undefined, headers = skillsAuth) {
  const response = await call(method, url, payload === undefined ? null : Buffer.from(JSON.stringify(payload)), {
    ...headers,
    'content-type': 'application/json',
  });
  let json = null;
  try { json = JSON.parse(response.body()); } catch { /* non-JSON */ }
  return { response, json, status: response.statusCode, body: response.body() };
}

const skillsUnauthorized = await call('GET', skillsUrl);
if (skillsUnauthorized.statusCode !== 401) throw new Error(`skills without auth must be 401, got ${skillsUnauthorized.statusCode}`);
const skillsCrossSite = await call('POST', `${skillsUrl}/preview`, Buffer.from(JSON.stringify({ mode: 'chat' })), {
  ...skillsAuth,
  'content-type': 'application/json',
  'sec-fetch-site': 'cross-site',
});
if (skillsCrossSite.statusCode !== 403) throw new Error(`cross-site skills request must be 403, got ${skillsCrossSite.statusCode}`);
console.log('skills auth statuses', skillsUnauthorized.statusCode, skillsCrossSite.statusCode);

const skillList = await skillsJson('GET', skillsUrl);
if (skillList.status !== 200 || skillList.json?.ok !== true) throw new Error(`skills list failed: ${skillList.status} ${skillList.body}`);
const skillsPayload = skillList.json;
if (skillsPayload.apiVersion !== 2 || skillsPayload.sealed !== true || skillsPayload.scope !== 'plugin-internal' || skillsPayload.editable !== true) {
  throw new Error(`skills list metadata is wrong: ${skillList.body}`);
}
if (skillsPayload.store?.path !== '.dsh-paper-translator/skills' || skillsPayload.store?.exists !== true) {
  throw new Error(`skills store descriptor is wrong: ${JSON.stringify(skillsPayload.store)}`);
}
if (skillsPayload.tiers?.base !== 'always' || skillsPayload.tiers?.workflow !== 'code-mode') {
  throw new Error(`skills tiers are wrong: ${JSON.stringify(skillsPayload.tiers)}`);
}
if (skillsPayload.count !== 5 || skillsPayload.base !== 0 || skillsPayload.workflow !== 5) {
  throw new Error(`initial skill counts are wrong: ${JSON.stringify({ count: skillsPayload.count, base: skillsPayload.base, workflow: skillsPayload.workflow })}`);
}
if (skillsPayload.skills.length !== 5) throw new Error('skills list length is not 5');
const expectedSeedOrder = ['delivery-base', 'delivery-build', 'delivery-verify', 'delivery-revise', 'docs-owner'];
if (skillsPayload.skills.map((skill) => skill.id).join(',') !== expectedSeedOrder.join(',')) {
  throw new Error(`skills list order is wrong: ${skillsPayload.skills.map((skill) => skill.id).join(',')}`);
}
for (const skill of skillsPayload.skills) {
  if (skill.name !== skill.id) throw new Error(`skill ${skill.id} misses its legacy name alias`);
  if (skill.scope !== 'workflow' || skill.enabled !== true || skill.builtin !== true) {
    throw new Error(`seed skill ${skill.id} is malformed: ${JSON.stringify(skill)}`);
  }
  if (!(skill.bytes > 1000) || !skill.title || !skill.updatedAt) throw new Error(`seed skill ${skill.id} misses metadata`);
  if (Object.hasOwn(skill, 'content')) throw new Error(`skills list must not embed content (${skill.id})`);
}
const skillDetail = await skillsJson('GET', `${skillsUrl}/delivery-base`);
if (skillDetail.status !== 200 || !skillDetail.json?.skill) throw new Error(`skill detail failed: ${skillDetail.status}`);
if (!String(skillDetail.json.skill.content).startsWith('# Delivery Base')) {
  throw new Error(`skill detail content is unexpected: ${String(skillDetail.json.skill.content).slice(0, 60)}`);
}
if (skillDetail.json.skill.references?.[0]?.name !== 'references/task-card-template.md') {
  throw new Error(`skill detail references are wrong: ${JSON.stringify(skillDetail.json.skill.references)}`);
}
const skillMissing = await skillsJson('GET', `${skillsUrl}/no-such-skill`);
if (skillMissing.status !== 404) throw new Error(`unknown skill detail must be 404, got ${skillMissing.status}`);

const skillCreate = await skillsJson('POST', skillsUrl, {
  title: 'Test Base Style',
  description: 'house base style',
  scope: 'base',
  content: 'BASE-SKILL-CONTENT',
  order: 0,
});
if (skillCreate.status !== 200) throw new Error(`skill create failed: ${skillCreate.status} ${skillCreate.body}`);
const createdSkill = skillCreate.json.skill;
if (createdSkill.id !== 'test-base-style' || createdSkill.name !== 'test-base-style') {
  throw new Error(`slugified skill id is wrong: ${JSON.stringify(createdSkill)}`);
}
if (createdSkill.scope !== 'base' || createdSkill.enabled !== true || createdSkill.order !== 0 || createdSkill.builtin !== false) {
  throw new Error(`created skill defaults are wrong: ${JSON.stringify(createdSkill)}`);
}
const skillDuplicate = await skillsJson('POST', skillsUrl, { id: 'test-base-style', title: 'dup', content: 'x' });
if (skillDuplicate.status !== 409) throw new Error(`duplicate skill must be 409, got ${skillDuplicate.status}`);
const skillInvalidBodies = [
  { title: '', content: 'x' },
  { title: 'x', content: '' },
  { title: 'x', content: 'x', scope: 'nope' },
  { title: 'x', content: 'x', order: 10001 },
  { title: 'x', content: 'x', id: 'Bad_ID' },
  { title: 'x'.repeat(121), content: 'x' },
  { title: 'x', content: 'x'.repeat(200001) },
];
for (const payload of skillInvalidBodies) {
  const rejected = await skillsJson('POST', skillsUrl, payload);
  if (rejected.status !== 400) throw new Error(`invalid skill body must be 400, got ${rejected.status} for ${JSON.stringify(payload).slice(0, 60)}`);
}
const skillPatch = await skillsJson('PATCH', `${skillsUrl}/test-base-style`, { description: 'patched base style', order: 7, enabled: true });
if (skillPatch.status !== 200 || skillPatch.json.skill.description !== 'patched base style' || skillPatch.json.skill.order !== 7) {
  throw new Error(`skill patch failed: ${skillPatch.status} ${skillPatch.body}`);
}
const skillPatchUnknown = await skillsJson('PATCH', `${skillsUrl}/no-such-skill`, { title: 'x' });
if (skillPatchUnknown.status !== 404) throw new Error(`patching an unknown skill must be 404, got ${skillPatchUnknown.status}`);
const skillPatchEmpty = await skillsJson('PATCH', `${skillsUrl}/test-base-style`, {});
if (skillPatchEmpty.status !== 400) throw new Error(`an empty skill patch must be 400, got ${skillPatchEmpty.status}`);

// Injection preview uses the exact same builder as the real per-turn injection.
const previewChat = await skillsJson('POST', `${skillsUrl}/preview`, { mode: 'chat' });
if (previewChat.status !== 200 || !previewChat.json?.context) throw new Error(`chat preview failed: ${previewChat.status} ${previewChat.body}`);
const chatPreview = previewChat.json.context;
if (chatPreview.mode !== 'chat' || !String(chatPreview.text).startsWith('[skill-context]')) {
  throw new Error(`chat preview block is malformed: ${previewChat.body}`);
}
if (!chatPreview.text.includes('BASE-SKILL-CONTENT') || chatPreview.text.includes('## Skill: delivery-base')) {
  throw new Error(`chat preview must contain base and exclude workflow skills: ${chatPreview.text.slice(0, 200)}`);
}
if (chatPreview.bytes !== Buffer.byteLength(chatPreview.text, 'utf8')) throw new Error('preview bytes do not match its text');
// PT-07 §B1: full-text, unlimited injection (maxChars 0 = no cap).
if (chatPreview.budget?.maxChars !== 0 || chatPreview.budget?.usedChars !== chatPreview.text.length
  || chatPreview.budget?.clipped !== false || chatPreview.budget?.unlimited !== true) {
  throw new Error(`preview budget is wrong (expected unlimited): ${JSON.stringify(chatPreview.budget)}`);
}
if (chatPreview.skills.length !== 1 || chatPreview.skills[0].id !== 'test-base-style' || chatPreview.skills[0].scope !== 'base') {
  throw new Error(`chat preview skill list is wrong: ${JSON.stringify(chatPreview.skills)}`);
}
const previewCode = await skillsJson('POST', `${skillsUrl}/preview`, { mode: 'code' });
if (previewCode.status !== 200) throw new Error(`code preview failed: ${previewCode.status}`);
const codePreview = previewCode.json.context;
if (!codePreview.text.includes('BASE-SKILL-CONTENT')) {
  throw new Error('code preview must contain base and workflow skills');
}
// PT-07 §B1: every enabled workflow skill is injected in full — no budget, no
// truncation; the block ends with the last workflow skill's reference text.
for (const seedId of expectedSeedOrder) {
  if (!codePreview.text.includes(`## Skill: ${seedId} (workflow)`)) {
    throw new Error(`code preview must inject every enabled workflow skill, missing ${seedId}`);
  }
}
if (codePreview.text.length <= chatPreview.text.length) throw new Error('code preview should inject more text than chat preview');
if (codePreview.bytes !== Buffer.byteLength(codePreview.text, 'utf8')) throw new Error('code preview bytes do not match its text');
if (codePreview.budget?.maxChars !== 0 || codePreview.budget?.clipped !== false || codePreview.budget?.unlimited !== true) {
  throw new Error(`code preview budget must be unlimited: ${JSON.stringify(codePreview.budget)}`);
}
const docsOwnerDetail = await skillsJson('GET', `${skillsUrl}/docs-owner`);
const docsOwnerReferences = docsOwnerDetail.json?.skill?.references ?? [];
const docsOwnerTail = String(
  docsOwnerReferences.length
    ? docsOwnerReferences[docsOwnerReferences.length - 1].content
    : docsOwnerDetail.json?.skill?.content,
).trim();
if (!docsOwnerTail || !codePreview.text.endsWith(docsOwnerTail)) {
  throw new Error('code preview must end with the full text of the last workflow skill (no truncation)');
}
const previewExplicit = await skillsJson('POST', `${skillsUrl}/preview`, { mode: 'code', skill: 'docs-owner' });
if (previewExplicit.status !== 200) throw new Error(`explicit preview failed: ${previewExplicit.status}`);
const explicitPreview = previewExplicit.json.context;
if (explicitPreview.skills.map((entry) => entry.id).join(',') !== 'test-base-style,docs-owner') {
  throw new Error(`explicit preview skills are wrong: ${JSON.stringify(explicitPreview.skills)}`);
}
if (explicitPreview.text.includes('## Skill: delivery-build')) throw new Error('explicit preview must not inject other workflow skills');
const previewBadMode = await skillsJson('POST', `${skillsUrl}/preview`, { mode: 'reading' });
if (previewBadMode.status !== 400) throw new Error(`invalid preview mode must be 400, got ${previewBadMode.status}`);
const previewBadSkill = await skillsJson('POST', `${skillsUrl}/preview`, { mode: 'code', skill: 'no-such-skill' });
if (previewBadSkill.status !== 400) throw new Error(`unknown preview skill must be 400, got ${previewBadSkill.status}`);
const previewBaseSkill = await skillsJson('POST', `${skillsUrl}/preview`, { mode: 'code', skill: 'test-base-style' });
if (previewBaseSkill.status !== 400) throw new Error(`a base skill cannot be explicitly selected, got ${previewBaseSkill.status}`);

// Built-in restore: delete then restore, unknown ids 404, no overwrite.
const skillDelete = await skillsJson('DELETE', `${skillsUrl}/delivery-revise`);
if (skillDelete.status !== 200 || skillDelete.json.removed?.id !== 'delivery-revise') throw new Error('skill delete failed');
const deletedDetail = await skillsJson('GET', `${skillsUrl}/delivery-revise`);
if (deletedDetail.status !== 404) throw new Error(`deleted skill must be 404, got ${deletedDetail.status}`);
const restoreOne = await skillsJson('POST', `${skillsUrl}/restore`, { id: 'delivery-revise' });
if (restoreOne.status !== 200 || restoreOne.json.restored?.join(',') !== 'delivery-revise') throw new Error(`restore failed: ${restoreOne.status} ${restoreOne.body}`);
const restoreAgain = await skillsJson('POST', `${skillsUrl}/restore`, {});
if (restoreAgain.status !== 200 || restoreAgain.json.restored.length !== 0) throw new Error('restore must not overwrite existing skills');
const restoreUnknown = await skillsJson('POST', `${skillsUrl}/restore`, { id: 'no-such-skill' });
if (restoreUnknown.status !== 404) throw new Error(`unknown built-in restore must be 404, got ${restoreUnknown.status}`);
const transientSkill = await skillsJson('POST', skillsUrl, { title: 'Transient Skill', scope: 'workflow', content: 'TRANSIENT' });
const transientDelete = await skillsJson('DELETE', `${skillsUrl}/${transientSkill.json.skill.id}`);
if (transientDelete.status !== 200 || transientDelete.json.removed?.id !== transientSkill.json.skill.id) throw new Error('transient skill delete failed');
const skillsAfter = await skillsJson('GET', skillsUrl);
if (skillsAfter.json.count !== 6 || skillsAfter.json.base !== 1 || skillsAfter.json.workflow !== 5) {
  throw new Error(`skill counts after CRUD are wrong: ${JSON.stringify({ count: skillsAfter.json.count, base: skillsAfter.json.base, workflow: skillsAfter.json.workflow })}`);
}
console.log('skills API CRUD/preview/restore ok, count', skillsAfter.json.count);

// Viewer-state API for the standalone workbench window: GET all / GET key /
// PUT roundtrip, field whitelist and clamping, plus negative cases.
const viewerAuth = { 'x-paper-translator-token': token };
const viewerEmpty = await call('GET', '/paper-translator/api/viewer-state', null, viewerAuth);
if (viewerEmpty.statusCode !== 200) throw new Error('viewer-state list route failed');
const viewerEmptyJson = JSON.parse(viewerEmpty.body());
if (!viewerEmptyJson.ok || typeof viewerEmptyJson.states !== 'object') throw new Error('viewer-state list payload malformed');
const viewerKey = 'doc:doc-aaaaaaaaaaaa';
const viewerPut = await call('PUT', '/paper-translator/api/viewer-state', Buffer.from(JSON.stringify({
  key: viewerKey,
  state: { width: 1600, height: 900, left: 40, top: 20, compare: true, zoomSrc: 120, zoomTgt: 100, sidebarWidth: 420, view: 'reader', junk: 'dropped' },
})), { ...viewerAuth, 'content-type': 'application/json' });
if (viewerPut.statusCode !== 200) throw new Error(`viewer-state PUT failed: ${viewerPut.statusCode} ${viewerPut.body()}`);
const viewerPutJson = JSON.parse(viewerPut.body());
if (!viewerPutJson.state || viewerPutJson.state.width !== 1600 || viewerPutJson.state.sidebarWidth !== 420) {
  throw new Error(`viewer-state PUT roundtrip malformed: ${viewerPut.body()}`);
}
if (Object.hasOwn(viewerPutJson.state, 'junk')) throw new Error('viewer-state kept an unknown field');
const viewerGet = await call('GET', '/paper-translator/api/viewer-state?key=' + encodeURIComponent(viewerKey), null, viewerAuth);
if (viewerGet.statusCode !== 200) throw new Error('viewer-state key route failed');
const viewerGetJson = JSON.parse(viewerGet.body());
if (!viewerGetJson.state || viewerGetJson.state.zoomSrc !== 120) throw new Error(`viewer-state key payload malformed: ${viewerGet.body()}`);
const viewerMissing = await call('GET', '/paper-translator/api/viewer-state?key=' + encodeURIComponent('doc:doc-bbbbbbbbbbbb'), null, viewerAuth);
if (viewerMissing.statusCode !== 200 || JSON.parse(viewerMissing.body()).state !== null) throw new Error('missing viewer-state key must answer state:null');
const viewerBadGet = await call('GET', '/paper-translator/api/viewer-state?key=not-a-key', null, viewerAuth);
console.log('viewer-state bad key status', viewerBadGet.statusCode);
if (viewerBadGet.statusCode !== 400) throw new Error('invalid viewer-state key must be 400');
const viewerBadPut = await call('PUT', '/paper-translator/api/viewer-state', Buffer.from(JSON.stringify({ key: 'bad key', state: {} })), { ...viewerAuth, 'content-type': 'application/json' });
if (viewerBadPut.statusCode !== 400) throw new Error('invalid viewer-state PUT key must be 400');
const viewerEmptyState = await call('PUT', '/paper-translator/api/viewer-state', Buffer.from(JSON.stringify({ key: viewerKey, state: {} })), { ...viewerAuth, 'content-type': 'application/json' });
if (viewerEmptyState.statusCode !== 400) throw new Error('empty viewer-state payload must be 400');
const viewerClamp = await call('PUT', '/paper-translator/api/viewer-state', Buffer.from(JSON.stringify({ key: viewerKey, state: { width: 1, zoomSrc: 999 } })), { ...viewerAuth, 'content-type': 'application/json' });
const clamped = JSON.parse(viewerClamp.body()).state;
if (clamped.width !== 400 || clamped.zoomSrc !== 240) throw new Error(`viewer-state clamping failed: ${viewerClamp.body()}`);
const viewerOversize = await call('PUT', '/paper-translator/api/viewer-state', Buffer.from(JSON.stringify({ key: viewerKey, state: { view: 'x'.repeat(20 * 1024) } })), { ...viewerAuth, 'content-type': 'application/json' });
console.log('viewer-state oversize status', viewerOversize.statusCode);
if (viewerOversize.statusCode !== 413) throw new Error('oversized viewer-state body must be 413');

/* ------------------------------------ PT-07 C1: process-local active view */
// Which paper is open, shared by the Harness page and the workbench window.
// Memory only (never persisted); PUT replaces the whole view and bumps rev.
const activeViewUrl = '/paper-translator/api/active-view';
const activeViewAuth = { 'x-paper-translator-token': token };
async function activeViewCall(method, payload) {
  return call(method, activeViewUrl, payload === undefined ? null : Buffer.from(typeof payload === 'string' ? payload : JSON.stringify(payload)), {
    ...activeViewAuth,
    'content-type': 'application/json',
  });
}
async function activeViewJson(method, payload) {
  const response = await activeViewCall(method, payload);
  let json = null;
  try { json = JSON.parse(response.body()); } catch { /* non-JSON */ }
  return { response, json, status: response.statusCode, body: response.body() };
}

const activeUnauthorized = await call('GET', activeViewUrl);
if (activeUnauthorized.statusCode !== 401) throw new Error(`active-view without auth must be 401, got ${activeUnauthorized.statusCode}`);
const activeUnauthorizedPut = await call('PUT', activeViewUrl, Buffer.from('{"docId":"doc-aaaaaaaaaaaa"}'));
if (activeUnauthorizedPut.statusCode !== 401) throw new Error(`active-view PUT without auth must be 401, got ${activeUnauthorizedPut.statusCode}`);
const activeCrossSite = await call('GET', activeViewUrl, null, { ...activeViewAuth, 'sec-fetch-site': 'cross-site' });
if (activeCrossSite.statusCode !== 403) throw new Error(`cross-site active-view must be 403, got ${activeCrossSite.statusCode}`);
console.log('active-view auth statuses', activeUnauthorized.statusCode, activeUnauthorizedPut.statusCode, activeCrossSite.statusCode);

const activeInitial = await activeViewJson('GET');
if (activeInitial.status !== 200 || activeInitial.json?.ok !== true) throw new Error(`active-view GET failed: ${activeInitial.status} ${activeInitial.body}`);
if (activeInitial.json.apiVersion !== 1 || activeInitial.json.persistent !== false) {
  throw new Error(`active-view descriptor is wrong: ${activeInitial.body}`);
}
if (activeInitial.json.view !== null || activeInitial.json.updatedAt !== null) {
  throw new Error(`initial active view must be empty: ${activeInitial.body}`);
}
if (activeInitial.json.rev !== 0) throw new Error(`initial active-view rev is ${activeInitial.json.rev}`);
console.log('active-view initial', activeInitial.body);

const activeDoc = await activeViewJson('PUT', { docId: 'doc-aaaaaaaaaaaa' });
if (activeDoc.status !== 200 || activeDoc.json?.ok !== true) throw new Error(`active-view PUT docId failed: ${activeDoc.status} ${activeDoc.body}`);
if (activeDoc.json.view?.docId !== 'doc-aaaaaaaaaaaa' || activeDoc.json.view?.jobId !== null) {
  throw new Error(`active-view PUT docId payload is wrong: ${activeDoc.body}`);
}
if (typeof activeDoc.json.view?.at !== 'string' || typeof activeDoc.json.updatedAt !== 'string') {
  throw new Error(`active-view timestamps are wrong: ${activeDoc.body}`);
}
if (activeDoc.json.rev !== 1) throw new Error(`active-view rev after first PUT is ${activeDoc.json.rev}`);
const activeDocGet = await activeViewJson('GET');
if (JSON.stringify(activeDocGet.json.view) !== JSON.stringify(activeDoc.json.view) || activeDocGet.json.rev !== 1) {
  throw new Error(`active-view GET does not round-trip the PUT: ${activeDocGet.body}`);
}

// PUT jobId replaces the doc view (omitted fields are cleared, so opening a job
// after a document never keeps a stale doc as the primary key).
const activeJob = await activeViewJson('PUT', { jobId: 'paper-20260101000000-abcdef' });
if (activeJob.json.view?.docId !== null || activeJob.json.view?.jobId !== 'paper-20260101000000-abcdef') {
  throw new Error(`active-view PUT jobId payload is wrong: ${activeJob.body}`);
}
if (activeJob.json.rev !== 2) throw new Error(`active-view rev after jobId PUT is ${activeJob.json.rev}`);

// Both fields: docId is the primary key and jobId is stored for the workbench.
const activeBoth = await activeViewJson('PUT', { docId: 'doc-bbbbbbbbbbbb', jobId: 'paper-20260101000000-abcdef' });
if (activeBoth.json.view?.docId !== 'doc-bbbbbbbbbbbb' || activeBoth.json.view?.jobId !== 'paper-20260101000000-abcdef') {
  throw new Error(`active-view PUT both payload is wrong: ${activeBoth.body}`);
}
if (activeBoth.json.rev !== 3) throw new Error(`active-view rev after both PUT is ${activeBoth.json.rev}`);

// Clearing: nulls and empty/whitespace strings both reset the view to null.
const activeClear = await activeViewJson('PUT', { docId: null, jobId: null });
if (activeClear.json.view !== null || activeClear.json.rev !== 4) {
  throw new Error(`active-view clear failed: ${activeClear.body}`);
}
const activeClearEmpty = await activeViewJson('PUT', { docId: '   ' });
if (activeClearEmpty.json.view !== null || activeClearEmpty.json.rev !== 5) {
  throw new Error(`active-view empty-string clear failed: ${activeClearEmpty.body}`);
}

// Negative bodies: at least one field, string-or-null ids, 1..120 chars,
// pattern ^[A-Za-z0-9._:-]+$, object body only.
const activeInvalidBodies = [
  {},
  { foo: 'bar' },
  { docId: 42 },
  { jobId: ['x'] },
  { docId: 'has space' },
  { docId: 'a/b' },
  { docId: 'x'.repeat(121) },
];
for (const payload of activeInvalidBodies) {
  const rejected = await activeViewJson('PUT', payload);
  if (rejected.status !== 400 || rejected.json?.ok !== false) {
    throw new Error(`invalid active-view body must be 400, got ${rejected.status} for ${JSON.stringify(payload).slice(0, 60)}: ${rejected.body}`);
  }
}
const activeArrayBody = await activeViewJson('PUT', []);
if (activeArrayBody.status !== 400) throw new Error(`an array active-view body must be 400, got ${activeArrayBody.status}`);
const activeStringBody = await call('PUT', activeViewUrl, Buffer.from(JSON.stringify('just-a-string')), { ...activeViewAuth, 'content-type': 'application/json' });
if (activeStringBody.statusCode !== 400) throw new Error(`a non-object active-view body must be 400, got ${activeStringBody.statusCode}`);
const activeBadJson = await call('PUT', activeViewUrl, Buffer.from('{"docId":'), { ...activeViewAuth, 'content-type': 'application/json' });
if (activeBadJson.statusCode !== 400) throw new Error(`invalid JSON active-view body must be 400, got ${activeBadJson.statusCode}`);
const activeOversize = await activeViewJson('PUT', { docId: 'a'.repeat(5000) });
if (activeOversize.status !== 413) throw new Error(`oversized active-view body must be 413, got ${activeOversize.status}`);
const activePost = await activeViewCall('POST', { docId: 'doc-aaaaaaaaaaaa' });
if (activePost.statusCode !== 405) throw new Error(`POST active-view must be 405, got ${activePost.statusCode}`);
const activeAfterNegative = await activeViewJson('GET');
if (activeAfterNegative.json.rev !== 5 || activeAfterNegative.json.view !== null) {
  throw new Error(`rejected active-view writes must not mutate state: ${activeAfterNegative.body}`);
}

// The state must live in memory only: no active-view file anywhere in the
// plugin state directory (or workspace root).
const activeViewDiskState = await activeViewJson('PUT', { docId: 'doc-cccccccccccc' });
if (activeViewDiskState.json.rev !== 6 || activeViewDiskState.json.view?.docId !== 'doc-cccccccccccc') {
  throw new Error(`final active-view PUT is wrong: ${activeViewDiskState.body}`);
}
const activeStateEntries = await fsp.readdir(path.join(workspace, '.dsh-paper-translator')).catch(() => []);
const activeWorkspaceEntries = await fsp.readdir(workspace).catch(() => []);
if ([...activeStateEntries, ...activeWorkspaceEntries].some((entry) => /active[-_]?view/i.test(entry))) {
  throw new Error(`active view must never be persisted to disk (found in ${[...activeStateEntries, ...activeWorkspaceEntries].join(',')})`);
}
console.log('active-view GET/PUT/rev/clear/negative/disk-memory-only ok');


// Batch API contract: list works, an empty batch is rejected, unknown ids 404.
const batches = await call('GET', '/paper-translator/api/batches', null, { 'x-paper-translator-token': token });
if (batches.statusCode !== 200) throw new Error('batch list route failed');
const batchList = JSON.parse(batches.body());
if (!batchList.ok || !Array.isArray(batchList.batches)) throw new Error('batch list payload malformed');
console.log('batch list status', batches.statusCode, 'count', batchList.batches.length);
const emptyBatch = await call('POST', '/paper-translator/api/batches', Buffer.from(JSON.stringify({ paths: [] })), {
  'x-paper-translator-token': token,
  'content-type': 'application/json',
});
console.log('empty batch status', emptyBatch.statusCode);
if (emptyBatch.statusCode !== 400) throw new Error('an empty batch must be rejected with 400');
const unknownBatch = await call('GET', '/paper-translator/api/batches/batch-doesnotexist', null, { 'x-paper-translator-token': token });
console.log('unknown batch status', unknownBatch.statusCode);
if (unknownBatch.statusCode !== 404) throw new Error('unknown batch id must be 404');

const pdfs = await call('GET', '/paper-translator/api/pdfs', null, { 'x-paper-translator-token': token });
const pdfJson = JSON.parse(pdfs.body());
console.log('pdf count', pdfJson.pdfs.length, pdfJson.pdfs.map((item) => item.path).slice(0, 3));
if (!pdfJson.pdfs.some((item) => item.path.endsWith('arxiv_attention.pdf'))) throw new Error('PDF listing did not include the test paper');

const upload = await call('POST', '/paper-translator/api/upload?name=copy.pdf', Buffer.from('%PDF-1.4\n'), { 'x-paper-translator-token': token });
console.log('upload status', upload.statusCode, upload.body());
if (upload.statusCode !== 200) throw new Error('upload failed');

/* ------------------------------------------------ material library backend */
// The library is an independent viewer backend: folders/documents/source-PDF
// streams, with a read-only document<->job join. No job may be started for
// these endpoints; the only job POSTs below use mocked services that fail fast.
const auth = { 'x-paper-translator-token': token };
const libraryUrl = '/paper-translator/api/library';
const PDF_BODY = Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n');

async function callJson(method, url, payload, headers = auth) {
  const response = await call(method, url, payload === undefined ? null : Buffer.from(JSON.stringify(payload)), {
    ...headers,
    'content-type': 'application/json',
  });
  let json = null;
  try { json = JSON.parse(response.body()); } catch { /* non-JSON response */ }
  return { response, json, status: response.statusCode, body: response.body() };
}

const libraryUnauthorized = await call('GET', libraryUrl);
if (libraryUnauthorized.statusCode !== 401) throw new Error(`library without auth must be 401, got ${libraryUnauthorized.statusCode}`);
const libraryCrossSite = await call('GET', libraryUrl, null, { ...auth, 'sec-fetch-site': 'cross-site' });
if (libraryCrossSite.statusCode !== 403) throw new Error(`cross-site library request must be 403, got ${libraryCrossSite.statusCode}`);
console.log('library auth statuses', libraryUnauthorized.statusCode, libraryCrossSite.statusCode);

const emptyLibrary = await callJson('GET', libraryUrl);
if (emptyLibrary.status !== 200 || !emptyLibrary.json?.ok) throw new Error(`empty library GET failed: ${emptyLibrary.status} ${emptyLibrary.body}`);
if (emptyLibrary.json.library.version !== 1) throw new Error('library version is not 1');
if (emptyLibrary.json.library.folders.length !== 0 || emptyLibrary.json.library.documents.length !== 0) {
  throw new Error('library did not start empty');
}
if (emptyLibrary.json.counts.folders !== 0 || emptyLibrary.json.counts.documents !== 0
  || emptyLibrary.json.counts.translated !== 0 || emptyLibrary.json.counts.running !== 0) {
  throw new Error(`empty library counts are malformed: ${JSON.stringify(emptyLibrary.json.counts)}`);
}
console.log('library empty status', emptyLibrary.status, JSON.stringify(emptyLibrary.json.counts));

const createdFolder = await callJson('POST', `${libraryUrl}/folders`, { name: '璁烘枃' });
if (createdFolder.status !== 200 || !createdFolder.json?.folder) throw new Error(`create folder failed: ${createdFolder.status} ${createdFolder.body}`);
const rootFolder = createdFolder.json.folder;
if (!/^fold-[a-f0-9]{12}$/.test(rootFolder.id)) throw new Error(`folder id is malformed: ${rootFolder.id}`);
if (rootFolder.name !== '璁烘枃' || rootFolder.parentId !== null) throw new Error('created folder payload is malformed');
const childFolderRes = await callJson('POST', `${libraryUrl}/folders`, { name: '瀛愭枃浠跺す', parentId: rootFolder.id });
if (childFolderRes.status !== 200 || childFolderRes.json.folder.parentId !== rootFolder.id) {
  throw new Error(`create child folder failed: ${childFolderRes.status} ${childFolderRes.body}`);
}
const childFolder = childFolderRes.json.folder;
const duplicateFolder = await callJson('POST', `${libraryUrl}/folders`, { name: '璁烘枃' });
if (duplicateFolder.status !== 409 || duplicateFolder.json.ok !== false) {
  throw new Error(`duplicate folder must be 409, got ${duplicateFolder.status}`);
}
console.log('folders created', rootFolder.id, childFolder.id, 'duplicate status', duplicateFolder.status);

// The upload route takes a raw PDF body, not JSON.
const uploadDocRes = await call(
  'POST',
  `${libraryUrl}/documents?name=${encodeURIComponent('uploaded.pdf')}&folderId=${encodeURIComponent(rootFolder.id)}`,
  PDF_BODY,
  auth,
);
const uploadedDoc = JSON.parse(uploadDocRes.body()).document;
if (uploadDocRes.statusCode !== 200) throw new Error(`library upload failed: ${uploadDocRes.statusCode} ${uploadDocRes.body()}`);
if (!/^doc-[a-f0-9]{12}$/.test(uploadedDoc.id)) throw new Error(`document id is malformed: ${uploadedDoc.id}`);
if (uploadedDoc.origin !== 'upload' || uploadedDoc.name !== 'uploaded.pdf' || uploadedDoc.bytes !== PDF_BODY.length) {
  throw new Error(`uploaded document is malformed: ${JSON.stringify(uploadedDoc)}`);
}
if (uploadedDoc.folderId !== rootFolder.id) throw new Error('uploaded document is not in its folder');
const duplicateUpload = await call(
  'POST',
  `${libraryUrl}/documents?name=${encodeURIComponent('uploaded.pdf')}&folderId=${encodeURIComponent(rootFolder.id)}`,
  PDF_BODY,
  auth,
);
if (duplicateUpload.statusCode !== 409) throw new Error(`duplicate upload must be 409, got ${duplicateUpload.statusCode}`);
console.log('library upload', uploadedDoc.id, 'bytes', uploadedDoc.bytes);

const libraryAfterUpload = await callJson('GET', libraryUrl);
if (libraryAfterUpload.status !== 200) throw new Error('library GET after upload failed');
const listDoc = libraryAfterUpload.json.library.documents.find((item) => item.id === uploadedDoc.id);
if (!listDoc) throw new Error('uploaded document missing from the library tree');
if (listDoc.status !== 'untranslated' || listDoc.translation !== null) {
  throw new Error(`new document status is ${listDoc.status}/${JSON.stringify(listDoc.translation)}`);
}
if (libraryAfterUpload.json.counts.documents !== 1 || libraryAfterUpload.json.counts.folders !== 2) {
  throw new Error(`library counts are wrong: ${JSON.stringify(libraryAfterUpload.json.counts)}`);
}
console.log('library tree', JSON.stringify(libraryAfterUpload.json.counts), 'doc status', listDoc.status);

const detailRes = await callJson('GET', `${libraryUrl}/documents/${uploadedDoc.id}`);
if (detailRes.status !== 200 || detailRes.json.document.id !== uploadedDoc.id) throw new Error('document detail failed');
if (detailRes.json.translation !== null || !Array.isArray(detailRes.json.jobs) || detailRes.json.jobs.length !== 0) {
  throw new Error('untranslated document detail is malformed');
}
console.log('document detail translation', detailRes.json.translation, 'jobs', detailRes.json.jobs.length);

// PATCH: rename, then move into the child folder.
const renamedRes = await callJson('PATCH', `${libraryUrl}/documents/${uploadedDoc.id}`, { name: 'renamed.pdf' });
if (renamedRes.status !== 200 || renamedRes.json.document.name !== 'renamed.pdf') throw new Error('document rename failed');
const movedRes = await callJson('PATCH', `${libraryUrl}/documents/${uploadedDoc.id}`, { folderId: childFolder.id });
if (movedRes.status !== 200 || movedRes.json.document.folderId !== childFolder.id) throw new Error('document move failed');
const renamedFolder = await callJson('PATCH', `${libraryUrl}/folders/${childFolder.id}`, { name: '瀛愭枃浠跺す2' });
if (renamedFolder.status !== 200 || renamedFolder.json.folder.name !== '瀛愭枃浠跺す2') throw new Error('folder rename failed');
console.log('document rename/move + folder rename ok');

// Source-PDF stream: full 200, HEAD, single Range 206, unsatisfiable 416, download.
const fileUrl = `${libraryUrl}/documents/${uploadedDoc.id}/file`;
const fullFile = await call('GET', fileUrl, null, auth);
if (fullFile.statusCode !== 200) throw new Error(`source pdf GET failed: ${fullFile.statusCode}`);
if (fullFile.headers['Content-Type'] !== 'application/pdf') throw new Error(`source pdf content type is ${fullFile.headers['Content-Type']}`);
if (fullFile.headers['Cache-Control'] !== 'no-store') throw new Error('source pdf must not be cached');
if (fullFile.headers['X-Content-Type-Options'] !== 'nosniff') throw new Error('source pdf misses nosniff');
if (fullFile.body() !== PDF_BODY.toString('utf8')) throw new Error('source pdf body mismatch');
const headFile = await call('HEAD', fileUrl, null, auth);
if (headFile.statusCode !== 200 || headFile.body() !== '') throw new Error('source pdf HEAD failed');
if (Number(headFile.headers['Content-Length']) !== PDF_BODY.length) throw new Error('source pdf HEAD content-length mismatch');
const rangeFile = await call('GET', fileUrl, null, { ...auth, range: 'bytes=0-3' });
if (rangeFile.statusCode !== 206) throw new Error(`range GET must be 206, got ${rangeFile.statusCode}`);
if (rangeFile.headers['Content-Range'] !== `bytes 0-3/${PDF_BODY.length}`) {
  throw new Error(`range content-range is ${rangeFile.headers['Content-Range']}`);
}
if (rangeFile.body() !== PDF_BODY.subarray(0, 4).toString('utf8')) throw new Error('range body mismatch');
const badRange = await call('GET', fileUrl, null, { ...auth, range: `bytes=${PDF_BODY.length + 10}-` });
if (badRange.statusCode !== 416) throw new Error(`unsatisfiable range must be 416, got ${badRange.statusCode}`);
const downloadFile = await call('GET', `${fileUrl}?download=1`, null, viewerAuth);
if (!String(downloadFile.headers['Content-Disposition'] ?? '').startsWith('attachment;')) {
  throw new Error('download=1 misses the attachment disposition');
}
const missingDoc = await callJson('GET', `${libraryUrl}/documents/doc-000000000000`);
if (missingDoc.status !== 404) throw new Error(`unknown document must be 404, got ${missingDoc.status}`);
console.log('source pdf full/head/range/download ok, bytes', PDF_BODY.length);

// Workspace import: only registers the existing PDF, never copies it.
const importRes = await callJson('POST', `${libraryUrl}/import`, { path: 'arxiv_attention.pdf', folderId: rootFolder.id });
if (importRes.status !== 200) throw new Error(`workspace import failed: ${importRes.status} ${importRes.body}`);
const importedDoc = importRes.json.document;
if (importedDoc.origin !== 'workspace' || importedDoc.path !== 'arxiv_attention.pdf') {
  throw new Error(`imported document is malformed: ${JSON.stringify(importedDoc)}`);
}
const duplicateImport = await callJson('POST', `${libraryUrl}/import`, { path: 'arxiv_attention.pdf' });
if (duplicateImport.status !== 409 || duplicateImport.json.docId !== importedDoc.id) {
  throw new Error(`duplicate import must be 409 with docId, got ${duplicateImport.status} ${duplicateImport.body}`);
}
const escapeImport = await callJson('POST', `${libraryUrl}/import`, { path: '../outside.pdf' });
if (escapeImport.status !== 400) throw new Error(`escaping import must be 400, got ${escapeImport.status}`);
console.log('workspace import', importedDoc.id, 'duplicate/escape statuses', duplicateImport.status, escapeImport.status);

/* ------------------------------------------- per-document workspaces (B2) */
const wsBase = `${libraryUrl}/documents/${uploadedDoc.id}/files`;
const wsRoot = await callJson('GET', wsBase, undefined, auth);
if (wsRoot.status !== 200) throw new Error(`workspace file root list failed: ${wsRoot.status} ${wsRoot.body}`);
const wsRootNames = wsRoot.json.entries.map((entry) => entry.name);
for (const dir of ['source', 'work', 'output', 'notes', 'graph', 'evidence']) {
  if (!wsRootNames.includes(dir)) throw new Error(`workspace root is missing the ${dir} folder: ${wsRootNames.join(',')}`);
}
const wsUpload = await call('POST', `${wsBase}?path=work/note.txt`, Buffer.from('hello workspace'), auth);
if (wsUpload.statusCode !== 200) throw new Error(`workspace upload failed: ${wsUpload.statusCode} ${wsUpload.body()}`);
const wsWork = await callJson('GET', `${wsBase}?path=work`, undefined, auth);
if (wsWork.status !== 200 || !wsWork.json.entries.some((entry) => entry.name === 'note.txt')) {
  throw new Error('workspace upload did not appear in the listing');
}
const wsContent = await call('GET', `${wsBase}/content?path=work/note.txt`, null, auth);
if (wsContent.statusCode !== 200 || wsContent.body() !== 'hello workspace') throw new Error('workspace file content mismatch');
const wsRange = await call('GET', `${wsBase}/content?path=work/note.txt`, null, { ...auth, range: 'bytes=0-4' });
if (wsRange.statusCode !== 206 || wsRange.body() !== 'hello') throw new Error(`workspace Range failed: ${wsRange.statusCode} ${wsRange.body()}`);
const wsEscape = await callJson('GET', `${wsBase}?path=../`, undefined, auth);
if (wsEscape.status !== 400) throw new Error(`escaping workspace path must be 400, got ${wsEscape.status}`);
const wsMkdir = await callJson('POST', `${wsBase}/mkdir`, { path: 'work/tmpdir' }, auth);
if (wsMkdir.status !== 200) throw new Error(`workspace mkdir failed: ${wsMkdir.status} ${wsMkdir.body}`);
await call('POST', `${wsBase}?path=work/tmpdir/inner.txt`, Buffer.from('x'), auth);
const wsNonEmpty = await callJson('DELETE', `${wsBase}?path=work/tmpdir`, undefined, auth);
if (wsNonEmpty.status !== 409) throw new Error(`non-empty workspace folder delete must be 409, got ${wsNonEmpty.status}`);
const wsRecursive = await callJson('DELETE', `${wsBase}?path=work/tmpdir&recursive=1`, undefined, auth);
if (wsRecursive.status !== 200) throw new Error(`recursive workspace folder delete failed: ${wsRecursive.status} ${wsRecursive.body}`);
const wsDeleteFile = await callJson('DELETE', `${wsBase}?path=work/note.txt`, undefined, auth);
if (wsDeleteFile.status !== 200) throw new Error('workspace file delete failed');

// Settings: default docsRoot, a valid change for new documents, and rejects.
const settingsDefault = await callJson('GET', '/paper-translator/api/settings', undefined, auth);
if (settingsDefault.status !== 200 || !settingsDefault.json.settings?.docsRootRelative) throw new Error('settings GET failed');
const settingsSet = await callJson('PUT', '/paper-translator/api/settings', { docsRoot: 'custom-docs' }, auth);
if (settingsSet.status !== 200 || !String(settingsSet.json.settings.docsRootRelative).endsWith('custom-docs')) {
  throw new Error(`settings PUT failed: ${settingsSet.status} ${settingsSet.body}`);
}
const escapedSettings = await callJson('PUT', '/paper-translator/api/settings', { docsRoot: '../outside-docs' }, auth);
if (escapedSettings.status !== 400) throw new Error(`escaping docsRoot must be 400, got ${escapedSettings.status}`);
const overlapSettings = await callJson('PUT', '/paper-translator/api/settings', { docsRoot: '.dsh-paper-translator/library/files' }, auth);
if (overlapSettings.status !== 400) throw new Error(`overlapping docsRoot must be 400, got ${overlapSettings.status}`);

// Word documents are accepted and materialised, but preview needs the optional
// officeToPdf provider (absent in the mocked context -> 503, not a crash).
const docxUpload = await call('POST', `${libraryUrl}/documents?name=notes.docx`, Buffer.from('fake docx bytes'), auth);
if (docxUpload.statusCode !== 200) throw new Error(`docx upload failed: ${docxUpload.statusCode} ${docxUpload.body()}`);
const docxDoc = JSON.parse(docxUpload.body()).document;
if (docxDoc.format !== 'docx') throw new Error(`docx document format is ${docxDoc.format}`);
if (!String(docxDoc.workspace).includes('custom-docs')) throw new Error(`new document workspace did not follow docsRoot: ${docxDoc.workspace}`);
const docxPreview = await call('GET', `${libraryUrl}/documents/${docxDoc.id}/preview`, null, auth);
if (docxPreview.statusCode !== 503) throw new Error(`office preview without the provider must be 503, got ${docxPreview.statusCode}`);
const badUpload = await call('POST', `${libraryUrl}/documents?name=notes.txt`, Buffer.from('x'), auth);
if (badUpload.statusCode !== 400) throw new Error(`non-pdf/docx upload must be 400, got ${badUpload.statusCode}`);
// Deleting a document with ?workspace=1 also removes its workspace folder.
const wsDocxDelete = await callJson('DELETE', `${libraryUrl}/documents/${docxDoc.id}?workspace=1`, undefined, auth);
if (wsDocxDelete.status !== 200 || wsDocxDelete.json.removed?.workspace !== true) throw new Error('workspace-aware document delete failed');
console.log('workspace files/settings/docx ok');

// Security: directory junctions inside the workspace must not escape it through
// the HTTP file API, and docsRoot must reject parent overlaps / links / non-strings.
const docWorkspaceDir = path.join(workspace, uploadedDoc.workspace);
if (process.platform === 'win32') {
  const outside = path.join(workspace, 'b2-outside');
  await fsp.mkdir(outside, { recursive: true });
  await fsp.writeFile(path.join(outside, 'secret.txt'), 'outside secret');
  const junction = path.join(docWorkspaceDir, 'work', 'jt');
  await fsp.mkdir(path.join(docWorkspaceDir, 'work'), { recursive: true });
  const made = spawnSync('cmd', ['/c', 'mklink', '/J', junction, outside], { encoding: 'utf8' });
  if (made.status === 0) {
    try {
      const readEscape = await call('GET', `${libraryUrl}/documents/${uploadedDoc.id}/files/content?path=work/jt/secret.txt`, null, auth);
      if (readEscape.statusCode !== 400) throw new Error(`junction read escape must be 400, got ${readEscape.statusCode}: ${readEscape.body()}`);
      const writeEscape = await call('POST', `${libraryUrl}/documents/${uploadedDoc.id}/files?path=work/jt/x.txt`, Buffer.from('x'), auth);
      if (writeEscape.statusCode !== 400) throw new Error(`junction write escape must be 400, got ${writeEscape.statusCode}`);
      const deleteEscape = await callJson('DELETE', `${libraryUrl}/documents/${uploadedDoc.id}/files?path=work/jt/secret.txt`, undefined, auth);
      if (deleteEscape.status !== 400) throw new Error(`junction delete escape must be 400, got ${deleteEscape.status}`);
      const recursiveEscape = await callJson('DELETE', `${libraryUrl}/documents/${uploadedDoc.id}/files?path=work/jt&recursive=1`, undefined, auth);
      if (recursiveEscape.status !== 400) throw new Error(`junction recursive escape must be 400, got ${recursiveEscape.status}`);
      const secrets = await fsp.readFile(path.join(outside, 'secret.txt'), 'utf8');
      if (secrets !== 'outside secret') throw new Error('outside file was modified through a junction');
      // A docsRoot junction must not escape the workspace (target outside it).
      const tempOutside = await fsp.mkdtemp(path.join(os.tmpdir(), 'pt-b2-outside-'));
      const docsJunction = path.join(workspace, 'docs-junction');
      const madeDocs = spawnSync('cmd', ['/c', 'mklink', '/J', docsJunction, tempOutside], { encoding: 'utf8' });
      if (madeDocs.status === 0) {
        const linkRoot = await callJson('PUT', '/paper-translator/api/settings', { docsRoot: 'docs-junction' }, auth);
        if (linkRoot.status !== 400) throw new Error(`docsRoot junction escape must be 400, got ${linkRoot.status}`);
        spawnSync('cmd', ['/c', 'rmdir', docsJunction], { encoding: 'utf8' });
      }
      await fsp.rm(tempOutside, { recursive: true, force: true });
    } finally {
      spawnSync('cmd', ['/c', 'rmdir', junction], { encoding: 'utf8' });
    }
  } else {
    console.log('skip junction HTTP checks (mklink unavailable)');
  }
}
const overlapRootA = await callJson('PUT', '/paper-translator/api/settings', { docsRoot: '.dsh-paper-translator' }, auth);
if (overlapRootA.status !== 400) throw new Error(`docsRoot parent overlap must be 400, got ${overlapRootA.status}`);
const overlapRootB = await callJson('PUT', '/paper-translator/api/settings', { docsRoot: '.dsh-paper-translator/library' }, auth);
if (overlapRootB.status !== 400) throw new Error(`docsRoot library overlap must be 400, got ${overlapRootB.status}`);
const nonStringRoot = await callJson('PUT', '/paper-translator/api/settings', { docsRoot: 123 }, auth);
if (nonStringRoot.status !== 400) throw new Error(`non-string docsRoot must be 400, got ${nonStringRoot.status}`);
const reservedWrite = await call('POST', `${wsBase}?path=doc.json`, Buffer.from('{}'), auth);
if (reservedWrite.statusCode !== 400) throw new Error(`writing doc.json must be 400, got ${reservedWrite.statusCode}`);
const reservedPreview = await call('POST', `${wsBase}?path=output/preview/x.pdf`, Buffer.from('%PDF'), auth);
if (reservedPreview.statusCode !== 400) throw new Error(`writing output/preview must be 400, got ${reservedPreview.statusCode}`);
const reservedDelete = await callJson('DELETE', `${wsBase}?path=doc.json`, undefined, auth);
if (reservedDelete.status !== 400) throw new Error(`deleting doc.json must be 400, got ${reservedDelete.status}`);
const reservedList = await callJson('GET', `${wsBase}?path=output/preview`, undefined, auth);
if (reservedList.status !== 400) throw new Error(`listing output/preview must be 400, got ${reservedList.status}`);
console.log('workspace security (junction/docsRoot/reserved) ok');

// B4: document-scoped notes. The mocked Host has no sessionController, so the
// route must still create the note metadata and report the session error instead
// of crashing; the message stream then yields an error frame.
const notesBaseUrl = `${libraryUrl}/documents/${uploadedDoc.id}/notes`;
const notesEmpty = await callJson('GET', notesBaseUrl, undefined, auth);
if (notesEmpty.status !== 200 || notesEmpty.json.roots?.length !== 0) throw new Error(`doc notes list failed: ${notesEmpty.status} ${notesEmpty.body}`);
const noteRootCreate = await callJson('POST', notesBaseUrl, { title: '测试随笔', seed: { quote: 'hello' } }, auth);
if (noteRootCreate.status !== 200 || !noteRootCreate.json.note?.id?.startsWith('root-')) {
  throw new Error(`note root create failed: ${noteRootCreate.status} ${noteRootCreate.body}`);
}
const noteRoot = noteRootCreate.json.note;
if (!String(noteRoot.sessionId).startsWith('note-')) throw new Error('note root sessionId is malformed');
if (!noteRootCreate.json.session?.error) throw new Error('mock should report a session setup error');
const noteChildCreate = await callJson('POST', notesBaseUrl, {
  rootId: noteRoot.id,
  parentId: noteRoot.id,
  title: '选中节点',
  seed: { quote: 'selected sentence', sentenceIds: ['s0001'], pairId: 'p0001' },
  edge: { type: 'selection', payload: { pairId: 'p0001', quote: 'selected sentence' } },
}, auth);
if (noteChildCreate.status !== 200 || !noteChildCreate.json.note?.id?.startsWith('note-')) {
  throw new Error(`note child create failed: ${noteChildCreate.status} ${noteChildCreate.body}`);
}
const noteChild = noteChildCreate.json.note;
if (noteChild.edge?.type !== 'selection' || noteChild.edge.payload?.pairId !== 'p0001') throw new Error('note child edge was not stored');
const notesList = await callJson('GET', notesBaseUrl, undefined, auth);
if (notesList.status !== 200 || notesList.json.roots?.length !== 1 || notesList.json.roots[0].nodes?.length !== 1) {
  throw new Error(`doc notes listing malformed: ${notesList.status} ${notesList.body}`);
}
const noteDetail = await callJson('GET', `${notesBaseUrl}/${noteChild.id}`, undefined, auth);
if (noteDetail.status !== 200 || noteDetail.json.note?.id !== noteChild.id) throw new Error('note detail failed');
if (noteDetail.json.transcript?.exists !== false) throw new Error('mock transcript should not exist');
const noteSessionInfo = await callJson('GET', `${notesBaseUrl}/${noteChild.id}/session`, undefined, auth);
if (noteSessionInfo.status !== 200 || noteSessionInfo.json.session?.sessionId !== noteChild.sessionId) throw new Error('note session info failed');
const noteStream = await call('POST', `${notesBaseUrl}/${noteChild.id}/messages`, JSON.stringify({ text: 'hello' }), { ...auth, 'content-type': 'application/json' });
if (noteStream.statusCode !== 200) throw new Error(`note message stream must start with 200, got ${noteStream.statusCode}: ${noteStream.body()}`);
const streamLines = noteStream.body().trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
if (!streamLines.some((event) => event.type === 'error')) throw new Error('mock note stream should yield an error frame');
const noteEmptyMessage = await callJson('POST', `${notesBaseUrl}/${noteChild.id}/messages`, { text: '   ' }, auth);
if (noteEmptyMessage.status !== 400) throw new Error(`empty note message must be 400, got ${noteEmptyMessage.status}`);
const noteUnauthorized = await call('GET', notesBaseUrl, null);
if (noteUnauthorized.statusCode !== 401) throw new Error(`unauthenticated doc notes must be 401, got ${noteUnauthorized.statusCode}`);
const noteInvalidId = await callJson('GET', `${notesBaseUrl}/bad!id`, undefined, auth);
if (noteInvalidId.status !== 400) throw new Error(`invalid note id must be 400, got ${noteInvalidId.status}`);
const noteBadEdge = await callJson('POST', notesBaseUrl, {
  rootId: noteRoot.id,
  parentId: noteRoot.id,
  edge: { type: 'selection', payload: { blob: 'x'.repeat(20000) } },
}, auth);
if (noteBadEdge.status !== 200) throw new Error(`oversized edge payload must be accepted with truncation, got ${noteBadEdge.status} ${noteBadEdge.body}`);
if (!noteBadEdge.json.note?.edge?.payload?.truncated) throw new Error('oversized edge payload was not truncated');
const notesDirExists = await fsp.stat(path.join(workspace, uploadedDoc.workspace, 'notes', noteRoot.id, 'root.json')).then(() => true).catch(() => false);
if (!notesDirExists) throw new Error('note root folder was not created inside the document workspace');
console.log('doc notes metadata/edge/stream/negative ok');

/* ---------- PT-19 §5: persistent note file memory (routes + graph artifacts) */
// The mocked Host needs no session service for the memory routes: storage is
// plain files inside the note root folder and the graph sync degrades honestly.
const memoryRootCreate = await callJson('POST', notesBaseUrl, { title: 'PT19 文件记忆根', seed: { quote: 'file memory' } }, auth);
if (memoryRootCreate.status !== 200 || !memoryRootCreate.json.note?.id) {
  throw new Error(`PT19 memory root create failed: ${memoryRootCreate.status} ${memoryRootCreate.body}`);
}
const memoryRoot = memoryRootCreate.json.note;
const memoryBaseUrl = `${notesBaseUrl}/${memoryRoot.id}/file-memory`;
const memoryEmptyList = await callJson('GET', memoryBaseUrl, undefined, auth);
if (memoryEmptyList.status !== 200 || memoryEmptyList.json.count !== 0
  || !Array.isArray(memoryEmptyList.json.memory) || memoryEmptyList.json.limit !== 100) {
  throw new Error(`PT19 empty file-memory list is wrong: ${memoryEmptyList.status} ${memoryEmptyList.body}`);
}
const memoryTextBody = Buffer.from('PT-19 persistent memory line\nsecond line\n');
const memoryUpload = await call('POST', `${memoryBaseUrl}?name=memory-note.txt`, memoryTextBody, auth);
if (memoryUpload.statusCode !== 200) throw new Error(`PT19 file-memory upload failed: ${memoryUpload.statusCode} ${memoryUpload.body()}`);
const memoryUploadJson = JSON.parse(memoryUpload.body());
const memoryTextEntry = memoryUploadJson.entry;
if (!String(memoryTextEntry?.id ?? '').startsWith('mem-') || memoryUploadJson.count !== 1
  || memoryTextEntry.bytes !== memoryTextBody.length || memoryTextEntry.mime !== 'text/plain'
  || memoryTextEntry.preview !== memoryTextBody.toString('utf8') || !memoryTextEntry.path) {
  throw new Error(`PT19 text memory entry is malformed: ${memoryUpload.body().slice(0, 300)}`);
}
const memoryTextFile = path.join(workspace, uploadedDoc.workspace, 'notes', memoryRoot.id, 'file-memory', `${memoryTextEntry.id}-memory-note.txt`);
if (!Buffer.from(await fsp.readFile(memoryTextFile)).equals(memoryTextBody)) throw new Error('PT19 memory payload was not stored byte-identically');
// Same name re-upload overwrites the entry (same id, still one entry).
const memoryOverwriteBody = Buffer.from('overwritten memory\n');
const memoryOverwrite = await call('POST', `${memoryBaseUrl}?name=memory-note.txt`, memoryOverwriteBody, auth);
const memoryOverwriteJson = JSON.parse(memoryOverwrite.body());
if (memoryOverwrite.statusCode !== 200 || memoryOverwriteJson.overwritten !== true
  || memoryOverwriteJson.entry.id !== memoryTextEntry.id || memoryOverwriteJson.count !== 1
  || memoryOverwriteJson.entry.sha256 === memoryTextEntry.sha256) {
  throw new Error(`PT19 same-name overwrite is wrong: ${memoryOverwrite.body().slice(0, 300)}`);
}
// PDF payloads never carry a text preview.
const memoryPdfBody = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, 0x0a, 0x00, 0xff]);
const memoryPdfUpload = await call('POST', `${memoryBaseUrl}?name=memory-paper.pdf`, memoryPdfBody, auth);
const memoryPdfEntry = JSON.parse(memoryPdfUpload.body()).entry;
if (memoryPdfUpload.statusCode !== 200 || memoryPdfEntry.mime !== 'application/pdf' || memoryPdfEntry.preview !== '') {
  throw new Error(`PT19 binary memory entry is wrong: ${memoryPdfUpload.body().slice(0, 300)}`);
}
const memoryExtraBody = Buffer.from('# extra memory\n');
const memoryExtraUpload = await call('POST', `${memoryBaseUrl}?name=memory-extra.md`, memoryExtraBody, auth);
const memoryExtraEntry = JSON.parse(memoryExtraUpload.body()).entry;
if (memoryExtraUpload.statusCode !== 200 || memoryExtraEntry.mime !== 'text/markdown') {
  throw new Error(`PT19 markdown memory entry is wrong: ${memoryExtraUpload.body().slice(0, 300)}`);
}
// Request errors: invalid name 400, empty body 400, unknown memory 400, unknown note 404.
const memoryBadName = await call('POST', `${memoryBaseUrl}?name=%20%20`, Buffer.from('x'), auth);
if (memoryBadName.statusCode !== 400) throw new Error(`PT19 invalid memory name must be 400, got ${memoryBadName.statusCode}`);
const memoryEmptyBody = await call('POST', `${memoryBaseUrl}?name=empty.txt`, Buffer.alloc(0), auth);
if (memoryEmptyBody.statusCode !== 400) throw new Error(`PT19 empty memory body must be 400, got ${memoryEmptyBody.statusCode}`);
const memoryUnknownEntry = await callJson('DELETE', `${memoryBaseUrl}?memoryId=mem-unknown-0000`, undefined, auth);
if (memoryUnknownEntry.status !== 400) throw new Error(`PT19 unknown memoryId must be 400, got ${memoryUnknownEntry.status} ${memoryUnknownEntry.body}`);
const memoryUnknownNote = await callJson('GET', `${notesBaseUrl}/note-ffffffff-9999/file-memory`, undefined, auth);
if (memoryUnknownNote.status !== 404) throw new Error(`PT19 unknown note must be 404, got ${memoryUnknownNote.status}`);
// The note detail carries the visible memory list (host `path` shape).
const memoryDetail = await callJson('GET', `${notesBaseUrl}/${memoryRoot.id}`, undefined, auth);
const memoryDetailList = memoryDetail.json?.fileMemory;
if (memoryDetail.status !== 200 || !Array.isArray(memoryDetailList) || memoryDetailList.length !== 3
  || !memoryDetailList.every((entry) => entry.id && entry.name && typeof entry.preview === 'string' && entry.path)) {
  throw new Error(`PT19 note detail fileMemory is wrong: ${memoryDetail.body.slice(0, 400)}`);
}
// The graph node workScene carries the same entries as kind:'file-memory'
// artifacts; the file-memory.json index itself must stay out of the list.
const memoryGraphNode = await callJson('GET', `${libraryUrl}/documents/${uploadedDoc.id}/graph/nodes/${memoryRoot.id}`, undefined, auth);
const memoryArtifacts = memoryGraphNode.json?.node?.workScene?.artifacts ?? [];
const memoryArtifactNames = memoryArtifacts.filter((artifact) => artifact.kind === 'file-memory').map((artifact) => artifact.name).sort();
if (memoryGraphNode.status !== 200 || JSON.stringify(memoryArtifactNames) !== JSON.stringify(['memory-extra.md', 'memory-note.txt', 'memory-paper.pdf'])) {
  throw new Error(`PT19 graph workScene file-memory artifacts are wrong: ${memoryGraphNode.body.slice(0, 400)}`);
}
if (memoryArtifacts.some((artifact) => artifact.name === 'file-memory.json')) {
  throw new Error('PT19 the file-memory metadata index must not be a workScene artifact');
}
// A child note inherits the parent memory at creation (metadata only, no copy).
const memoryChildCreate = await callJson('POST', notesBaseUrl, {
  rootId: memoryRoot.id,
  parentId: memoryRoot.id,
  title: 'PT19 记忆子节点',
  seed: { quote: 'inherited memory child' },
}, auth);
if (memoryChildCreate.status !== 200) throw new Error(`PT19 memory child create failed: ${memoryChildCreate.status} ${memoryChildCreate.body}`);
const memoryChild = memoryChildCreate.json.note;
const memoryChildList = await callJson('GET', `${notesBaseUrl}/${memoryChild.id}/file-memory`, undefined, auth);
const memoryChildIds = (memoryChildList.json?.memory ?? []).map((entry) => entry.id).sort();
const memoryExpectedIds = [memoryTextEntry.id, memoryPdfEntry.id, memoryExtraEntry.id].sort();
if (memoryChildList.status !== 200 || memoryChildList.json.count !== 3 || JSON.stringify(memoryChildIds) !== JSON.stringify(memoryExpectedIds)) {
  throw new Error(`PT19 child note did not inherit the parent memory: ${memoryChildList.body.slice(0, 400)}`);
}
const memoryChildNode = await callJson('GET', `${libraryUrl}/documents/${uploadedDoc.id}/graph/nodes/${memoryChild.id}`, undefined, auth);
const memoryChildArtifactNames = (memoryChildNode.json?.node?.workScene?.artifacts ?? [])
  .filter((artifact) => artifact.kind === 'file-memory').map((artifact) => artifact.name).sort();
if (JSON.stringify(memoryChildArtifactNames) !== JSON.stringify(['memory-extra.md', 'memory-note.txt', 'memory-paper.pdf'])) {
  throw new Error(`PT19 child graph workScene does not expose inherited memory: ${memoryChildNode.body.slice(0, 400)}`);
}
// Detaching on the child keeps the parent's entry + file; the last reference
// removes both (reference counting).
const memoryChildDetach = await callJson('DELETE', `${notesBaseUrl}/${memoryChild.id}/file-memory?memoryId=${encodeURIComponent(memoryExtraEntry.id)}`, undefined, auth);
if (memoryChildDetach.status !== 200 || memoryChildDetach.json.deleted !== false
  || memoryChildDetach.json.count !== 2) {
  throw new Error(`PT19 child detach is wrong: ${memoryChildDetach.status} ${memoryChildDetach.body}`);
}
const memoryParentAfterChildDetach = await callJson('GET', memoryBaseUrl, undefined, auth);
if (memoryParentAfterChildDetach.json.count !== 3) throw new Error('PT19 child detach must not remove the parent entry');
const memoryParentDetach = await callJson('DELETE', `${memoryBaseUrl}?memoryId=${encodeURIComponent(memoryExtraEntry.id)}`, undefined, auth);
if (memoryParentDetach.status !== 200 || memoryParentDetach.json.deleted !== true
  || memoryParentDetach.json.count !== 2) {
  throw new Error(`PT19 parent detach is wrong: ${memoryParentDetach.status} ${memoryParentDetach.body}`);
}
const memoryExtraPath = path.join(workspace, uploadedDoc.workspace, 'notes', memoryRoot.id, 'file-memory', `${memoryExtraEntry.id}-memory-extra.md`);
if (await fsp.stat(memoryExtraPath).then(() => true).catch(() => false)) {
  throw new Error('PT19 the last detach must remove the memory payload');
}
const memoryChildAfterDetach = await callJson('GET', `${notesBaseUrl}/${memoryChild.id}/file-memory`, undefined, auth);
if (memoryChildAfterDetach.json?.count !== 2) throw new Error(`PT19 child memory count after detach is wrong: ${memoryChildAfterDetach.body}`);
console.log('PT19 note file-memory routes/overwrite/errors/detail/inherit/detach/graph artifacts ok');

/* ---------------------- B8: notes mode/skill validation + skill-context event */
// The mocked Host above intentionally has no session service (negative path
// covered). Enable a minimal fake session controller to exercise a real NDJSON
// turn and assert the injected `[skill-context]` block + event.
// PT-19: the fake agent records the scope-local tool definitions registered for
// each session so the file-memory tools can be invoked after a real turn.
const registeredAgentTools = new Map();
function makeFakeAgent(sessionId) {
  return {
    id: sessionId,
    ctx: {
      tools: {
        register(definition) {
          const key = String(sessionId);
          const list = registeredAgentTools.get(key) ?? [];
          if (definition && definition.name && !list.some((tool) => tool.name === definition.name)) {
            list.push(definition);
          }
          registeredAgentTools.set(key, list);
          return () => {};
        },
      },
      on() { return () => {}; },
    },
  };
}
// PT-08 revise: the fake Host keeps a per-session event log so the transcript
// route sees the same durable events the live NDJSON listeners received. The
// real sessionController exposes `state()` + `events()` and NO `inspect()`, so
// the fake exposes exactly that surface (regression: transcripts were always
// empty on the deployed Host).
const fakeSessionEvents = new Map();
const fakeSessionKnown = new Set();
function fakeSessionId(request) {
  if (request?.address && typeof request.address === 'object' && request.address.sessionId) {
    return String(request.address.sessionId);
  }
  return String(request?.sessionId ?? '');
}
function fakeSessionNotFound(sessionId) {
  const error = new Error(`session "${sessionId}" not found`);
  error.code = 'session/not-found';
  return error;
}
function recordHostEvent(sessionId, type, data) {
  const log = fakeSessionEvents.get(String(sessionId)) ?? [];
  const event = { type, data, seq: log.length, time: Date.now() };
  log.push(event);
  fakeSessionEvents.set(String(sessionId), log);
  return event;
}
/** Deployed-Host history page shape: chronological `{type:'event', event}` records. */
function fakeHostHistoryPage(sessionId, request = {}) {
  const log = fakeSessionEvents.get(String(sessionId)) ?? [];
  const maxMessages = Number.isSafeInteger(request.maxMessages) && request.maxMessages > 0 ? request.maxMessages : 50;
  const end = Number.isSafeInteger(request.beforeSeq) ? Math.min(request.beforeSeq, log.length) : log.length;
  let count = 0;
  let cut = 0;
  for (let index = end - 1; index >= 0; index -= 1) {
    const type = log[index].type;
    if (type !== 'user/message' && type !== 'assistant/message') continue;
    count += 1;
    if (count >= maxMessages) {
      cut = index;
      break;
    }
  }
  return {
    cursor: log.length ? log[log.length - 1].seq : -1,
    records: log.slice(cut, end).map((event) => ({ type: 'event', event })),
    hasMore: cut > 0,
  };
}
sessionHost = {
  async state(request) {
    const sessionId = fakeSessionId(request);
    if (!fakeSessionKnown.has(sessionId)) throw fakeSessionNotFound(sessionId);
    const log = fakeSessionEvents.get(sessionId) ?? [];
    return {
      cursor: log.length ? log[log.length - 1].seq : -1,
      active: true,
      running: false,
      queue: null,
      pendingInput: [],
    };
  },
  async events(request) {
    const sessionId = fakeSessionId(request);
    if (!fakeSessionKnown.has(sessionId)) throw fakeSessionNotFound(sessionId);
    return fakeHostHistoryPage(sessionId, request);
  },
  async create(request) {
    fakeSessionKnown.add(String(request.sessionId));
    return { sessionId: request.sessionId, agentPreset: request.agentPreset };
  },
  async resolveAgent(sessionId) {
    fakeSessionKnown.add(String(sessionId));
    return { agent: makeFakeAgent(String(sessionId)) };
  },
  async prompt(request) {
    capturedPrompts.push(request);
    setTimeout(() => {
      const session = { id: request.sessionId };
      const publish = (event) => {
        for (const listener of hostListeners) listener(session, event);
      };
      const emit = (type, data) => publish(recordHostEvent(request.sessionId, type, data));
      // PT-08 §H3: real Host order is turn-start, todo/write, then tool calls.
      emit('turn/start', { turn: 1 });
      emit('todo/write', {
        todos: [
          { content: 'inspect the workspace', status: 'in_progress' },
          { content: 'write the answer', status: 'pending' },
        ],
      });
      emit('user/message', { content: request.content, source: { kind: 'user' } });
      emit('assistant/message', { message: { content: [{ type: 'text', text: 'Mock skill reply' }] }, usage: { inputTokens: 4, outputTokens: 2 } });
      emit('turn/end', { reason: { kind: 'completed' } });
    }, 5);
    return { accepted: true };
  },
  async cancel() {
    return { accepted: true };
  },
};

const skillNoteCreate = await callJson('POST', notesBaseUrl, { title: '技能注入随笔', seed: { quote: 'skill dock' } }, auth);
if (skillNoteCreate.status !== 200 || skillNoteCreate.json.session?.error) {
  throw new Error(`skill note root create failed: ${skillNoteCreate.status} ${skillNoteCreate.body}`);
}
const skillNote = skillNoteCreate.json.note;
async function sendMessageTo(noteId, payload) {
  const response = await call('POST', `${notesBaseUrl}/${noteId}/messages`, JSON.stringify(payload), {
    ...auth,
    'content-type': 'application/json',
  });
  let lines = [];
  try {
    lines = response.body().trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
  } catch {
    lines = [];
  }
  return { response, lines, status: response.statusCode, body: response.body() };
}
async function sendNoteMessage(payload) {
  return sendMessageTo(skillNote.id, payload);
}

const badModeMessage = await sendNoteMessage({ text: 'x', mode: 'reading' });
if (badModeMessage.status !== 400) throw new Error(`invalid note mode must be 400, got ${badModeMessage.status}`);
const badSkillMessage = await sendNoteMessage({ text: 'x', mode: 'code', skill: 'no-such-skill' });
if (badSkillMessage.status !== 400) throw new Error(`unknown note skill must be 400, got ${badSkillMessage.status}`);
await callJson('PATCH', `${skillsUrl}/delivery-verify`, { enabled: false }, auth);
const disabledSkillMessage = await sendNoteMessage({ text: 'x', mode: 'code', skill: 'delivery-verify' });
if (disabledSkillMessage.status !== 400) throw new Error(`disabled note skill must be 400, got ${disabledSkillMessage.status}`);
await callJson('PATCH', `${skillsUrl}/delivery-verify`, { enabled: true }, auth);

// chat mode: base skill injected, workflow skills excluded, event before session.
const chatStream = await sendNoteMessage({ text: 'chat-mode-turn' });
if (chatStream.status !== 200) throw new Error(`chat-mode note message must be 200, got ${chatStream.status}: ${chatStream.response.body()}`);
const chatSkillEvent = chatStream.lines.find((event) => event.type === 'skill-context');
if (!chatSkillEvent) throw new Error(`chat turn missed skill-context: ${JSON.stringify(chatStream.lines.slice(0, 3))}`);
if (chatSkillEvent.mode !== 'chat') throw new Error(`chat skill event mode is ${chatSkillEvent.mode}`);
if (!String(chatSkillEvent.text).startsWith('[skill-context]')) throw new Error('chat skill context must start with [skill-context]');
if (!chatSkillEvent.text.includes('BASE-SKILL-CONTENT')) throw new Error('chat skill context misses the base skill');
if (chatSkillEvent.text.includes('## Skill: delivery-base')) throw new Error('chat mode must not inject workflow skills');
if (chatSkillEvent.bytes !== Buffer.byteLength(chatSkillEvent.text, 'utf8')) throw new Error('chat skill event bytes are wrong');
if (chatSkillEvent.budget?.maxChars !== 0 || chatSkillEvent.budget?.clipped !== false
  || chatSkillEvent.budget?.unlimited !== true || chatSkillEvent.budget?.usedChars !== chatSkillEvent.text.length) {
  throw new Error('chat skill event budget is wrong (expected unlimited)');
}
const chatSkillIndex = chatStream.lines.findIndex((event) => event.type === 'skill-context');
const chatSessionIndex = chatStream.lines.findIndex((event) => event.type === 'session');
if (!(chatSkillIndex >= 0 && chatSkillIndex < chatSessionIndex)) throw new Error('skill-context must be emitted before session');
if (chatStream.lines.some((event) => event.type === 'graph-context')) throw new Error('skill turns must not emit the legacy graph-context event');
// PT-07 §B1: preview and the real per-turn event use the same builder and must
// be byte-identical (text/bytes/skills/budget) for the same store state.
const chatPreviewFresh = await skillsJson('POST', `${skillsUrl}/preview`, { mode: 'chat' });
const chatPreviewFreshCtx = chatPreviewFresh.json.context;
if (chatPreviewFreshCtx.text !== chatSkillEvent.text
  || chatPreviewFreshCtx.bytes !== chatSkillEvent.bytes
  || JSON.stringify(chatPreviewFreshCtx.skills) !== JSON.stringify(chatSkillEvent.skills)
  || JSON.stringify(chatPreviewFreshCtx.budget) !== JSON.stringify(chatSkillEvent.budget)) {
  throw new Error('chat preview and the real skill-context event must be byte-identical');
}
const chatPrompt = capturedPrompts[capturedPrompts.length - 1].content[0].text;
if (!chatPrompt.startsWith(chatSkillEvent.text)) throw new Error('the prompt must start with the injected skill block');
if (!chatPrompt.includes('[user-message]\nchat-mode-turn')) throw new Error('the prompt must separate the user message with [user-message]');

// code mode: base + every enabled workflow skill, injected in full (no budget).
const codeStream = await sendNoteMessage({ text: 'code-mode-turn', mode: 'code' });
const codeSkillEvent = codeStream.lines.find((event) => event.type === 'skill-context');
if (!codeSkillEvent || codeSkillEvent.mode !== 'code') throw new Error('code turn missed the code-mode skill-context event');
if (!codeSkillEvent.text.includes('delivery-base')) throw new Error('code mode must inject workflow skills');
if (!codeSkillEvent.text.includes('BASE-SKILL-CONTENT')) throw new Error('code mode must keep injecting base skills');
if (codeSkillEvent.bytes !== Buffer.byteLength(codeSkillEvent.text, 'utf8')) throw new Error('code skill event bytes are wrong');
if (codeSkillEvent.budget?.maxChars !== 0 || codeSkillEvent.budget?.clipped !== false || codeSkillEvent.budget?.unlimited !== true) {
  throw new Error(`code skill event budget must be unlimited: ${JSON.stringify(codeSkillEvent.budget)}`);
}
for (const seedId of expectedSeedOrder) {
  if (!codeSkillEvent.text.includes(`## Skill: ${seedId} (workflow)`)) {
    throw new Error(`code mode must inject every enabled workflow skill in full, missing ${seedId}`);
  }
}
// Preview vs real injection: same builder + same state => byte-identical.
const codePreviewAgain = await skillsJson('POST', `${skillsUrl}/preview`, { mode: 'code' });
const codePreviewAgainCtx = codePreviewAgain.json.context;
if (codePreviewAgainCtx.text !== codeSkillEvent.text
  || codePreviewAgainCtx.bytes !== codeSkillEvent.bytes
  || JSON.stringify(codePreviewAgainCtx.skills) !== JSON.stringify(codeSkillEvent.skills)
  || JSON.stringify(codePreviewAgainCtx.budget) !== JSON.stringify(codeSkillEvent.budget)) {
  throw new Error('code preview and the real skill-context event must be byte-identical');
}
const codePrompt = capturedPrompts[capturedPrompts.length - 1].content[0].text;
if (!codePrompt.startsWith(codeSkillEvent.text)) throw new Error('code prompt must start with the injected block');
if (!codePrompt.includes('[user-message]\ncode-mode-turn')) throw new Error('code prompt must keep the user message marker');

// explicit workflow skill: only that one workflow skill (plus base skills).
const explicitStream = await sendNoteMessage({ text: 'explicit-skill-turn', mode: 'code', skill: 'docs-owner' });
const explicitSkillEvent = explicitStream.lines.find((event) => event.type === 'skill-context');
if (!explicitSkillEvent) throw new Error('explicit-skill turn missed skill-context');
if (explicitSkillEvent.skills.map((entry) => entry.id).join(',') !== 'test-base-style,docs-owner') {
  throw new Error(`explicit skill event skills are wrong: ${JSON.stringify(explicitSkillEvent.skills)}`);
}
if (explicitSkillEvent.text.includes('## Skill: delivery-build')) throw new Error('explicit skill turn must not inject other workflow skills');

// mode defaults to chat when omitted.
const defaultStream = await sendNoteMessage({ text: 'default-mode-turn' });
const defaultSkillEvent = defaultStream.lines.find((event) => event.type === 'skill-context');
if (!defaultSkillEvent || defaultSkillEvent.mode !== 'chat') throw new Error('missing mode must default to chat');

// PT-07 §B1 large-text scenario: a skill bigger than the old 24000-char content
// cap is created through the HTTP API and injected verbatim; preview and the
// real `skill-context` event remain byte-identical.
const largeSkillBody = `LARGE-API-START\n${'Z'.repeat(26000)}\nLARGE-API-END`;
const largeSkillCreate = await skillsJson('POST', skillsUrl, { title: 'Large API Skill', scope: 'base', content: largeSkillBody });
if (largeSkillCreate.status !== 200) throw new Error(`large skill create failed: ${largeSkillCreate.status} ${largeSkillCreate.body}`);
const largeStream = await sendNoteMessage({ text: 'large-skill-turn' });
const largeSkillEvent = largeStream.lines.find((event) => event.type === 'skill-context');
if (!largeSkillEvent) throw new Error('large-skill turn missed skill-context');
if (!largeSkillEvent.text.includes('LARGE-API-START') || !largeSkillEvent.text.includes('LARGE-API-END')) {
  throw new Error('the >24000-char skill must be injected in full');
}
if (largeSkillEvent.text.length <= 24000) {
  throw new Error(`large skill injection is too short (${largeSkillEvent.text.length} chars), the old cap is still applied`);
}
if (largeSkillEvent.budget?.maxChars !== 0 || largeSkillEvent.budget?.clipped !== false || largeSkillEvent.budget?.unlimited !== true) {
  throw new Error(`large skill event budget must be unlimited: ${JSON.stringify(largeSkillEvent.budget)}`);
}
if (largeSkillEvent.bytes !== Buffer.byteLength(largeSkillEvent.text, 'utf8')) throw new Error('large skill event bytes are wrong');
const largePreview = await skillsJson('POST', `${skillsUrl}/preview`, { mode: 'chat' });
const largePreviewCtx = largePreview.json.context;
if (largePreviewCtx.text !== largeSkillEvent.text
  || largePreviewCtx.bytes !== largeSkillEvent.bytes
  || JSON.stringify(largePreviewCtx.skills) !== JSON.stringify(largeSkillEvent.skills)
  || JSON.stringify(largePreviewCtx.budget) !== JSON.stringify(largeSkillEvent.budget)) {
  throw new Error('large-text preview and the real skill-context event must be byte-identical');
}
/* ------------------- PT-08 §H1: multi-select workflow skills ---------------- */
const multiStream = await sendNoteMessage({ text: 'multi-select-turn', mode: 'code', skills: ['docs-owner', 'delivery-build'] });
if (multiStream.status !== 200) throw new Error(`multi-select note message must be 200, got ${multiStream.status}: ${multiStream.body}`);
const multiEvent = multiStream.lines.find((event) => event.type === 'skill-context');
if (!multiEvent || multiEvent.mode !== 'code') throw new Error('multi-select code turn missed skill-context');
const multiWorkflowIds = multiEvent.skills.filter((entry) => entry.scope === 'workflow').map((entry) => entry.id);
if (multiWorkflowIds.join(',') !== 'delivery-build,docs-owner') {
  throw new Error(`multi-select workflow ids are wrong: ${JSON.stringify(multiWorkflowIds)}`);
}
if (!multiEvent.text.includes('## Skill: delivery-build (workflow)') || !multiEvent.text.includes('## Skill: docs-owner (workflow)')) {
  throw new Error('multi-select turn must inject the selected workflow skills');
}
if (multiEvent.text.includes('## Skill: delivery-base (workflow)')) throw new Error('unselected workflow skills must not be injected');
if (!multiEvent.text.includes('BASE-SKILL-CONTENT')) throw new Error('multi-select must keep injecting base skills');
// preview must use the same builder: same state => byte-identical context.
const multiPreview = await skillsJson('POST', `${skillsUrl}/preview`, { mode: 'code', skills: ['docs-owner', 'delivery-build'] });
if (multiPreview.status !== 200) throw new Error(`multi-select preview failed: ${multiPreview.status} ${multiPreview.body}`);
const multiPreviewCtx = multiPreview.json.context;
if (multiPreviewCtx.text !== multiEvent.text
  || multiPreviewCtx.bytes !== multiEvent.bytes
  || JSON.stringify(multiPreviewCtx.skills) !== JSON.stringify(multiEvent.skills)
  || JSON.stringify(multiPreviewCtx.budget) !== JSON.stringify(multiEvent.budget)) {
  throw new Error('multi-select preview and the real skill-context event must be byte-identical');
}
const multiPrompt = capturedPrompts[capturedPrompts.length - 1].content[0].text;
if (!multiPrompt.startsWith(multiEvent.text) || !multiPrompt.includes('[user-message]\nmulti-select-turn')) {
  throw new Error('the multi-select prompt must start with the selected skill block');
}
// duplicates are deduplicated to the same injection set.
const dedupeStream = await sendNoteMessage({ text: 'multi-select-dedupe', mode: 'code', skills: ['docs-owner', 'docs-owner', 'delivery-build'] });
const dedupeEvent = dedupeStream.lines.find((event) => event.type === 'skill-context');
if (!dedupeEvent || JSON.stringify(dedupeEvent.skills) !== JSON.stringify(multiEvent.skills)) {
  throw new Error('duplicate skill ids must be deduplicated');
}
// [] = no workflow skill, base skills still injected (code mode).
const noWorkflowStream = await sendNoteMessage({ text: 'no-workflow-turn', mode: 'code', skills: [] });
if (noWorkflowStream.status !== 200) throw new Error(`skills:[] turn must be 200, got ${noWorkflowStream.status}`);
const noWorkflowEvent = noWorkflowStream.lines.find((event) => event.type === 'skill-context');
if (!noWorkflowEvent || noWorkflowEvent.skills.some((entry) => entry.scope === 'workflow')) {
  throw new Error('skills:[] must inject no workflow skill');
}
if (!noWorkflowEvent.text.includes('BASE-SKILL-CONTENT')) throw new Error('skills:[] must still inject base skills');
// chat mode validates the selection but never injects workflow skills.
const chatMultiStream = await sendNoteMessage({ text: 'chat-multi-select', skills: ['docs-owner'] });
const chatMultiEvent = chatMultiStream.lines.find((event) => event.type === 'skill-context');
if (!chatMultiEvent || chatMultiEvent.mode !== 'chat') throw new Error('chat multi-select turn missed skill-context');
if (chatMultiEvent.skills.some((entry) => entry.scope === 'workflow') || chatMultiEvent.text.includes('## Skill: docs-owner')) {
  throw new Error('chat mode must validate but not inject the selected workflow skill');
}
// legacy `skill` still works and stays mutually exclusive with `skills`.
const legacyStream2 = await sendNoteMessage({ text: 'legacy-single-turn', mode: 'code', skill: 'docs-owner' });
const legacyEvent2 = legacyStream2.lines.find((event) => event.type === 'skill-context');
if (!legacyEvent2 || legacyEvent2.skills.filter((entry) => entry.scope === 'workflow').map((entry) => entry.id).join(',') !== 'docs-owner') {
  throw new Error('legacy single-skill selection must keep working');
}
const expect400 = async (label, payload) => {
  const response = await sendNoteMessage(payload);
  if (response.status !== 400) throw new Error(`${label} must be a plain 400, got ${response.status}: ${response.body}`);
  return response.body;
};
const conflictBody = await expect400('skill+skills conflict', { text: 'x', mode: 'code', skill: 'docs-owner', skills: ['docs-owner'] });
if (!conflictBody.includes('provide either skill or skills, not both')) throw new Error(`conflict body is wrong: ${conflictBody}`);
await expect400('non-array skills', { text: 'x', mode: 'code', skills: 'docs-owner' });
await expect400('unknown multi skill', { text: 'x', mode: 'code', skills: ['no-such-skill'] });
await expect400('base multi skill', { text: 'x', mode: 'code', skills: ['test-base-style'] });
await expect400('too many multi skills', { text: 'x', mode: 'code', skills: Array.from({ length: 21 }, (_v, index) => `wf-${index}`) });
await callJson('PATCH', `${skillsUrl}/delivery-verify`, { enabled: false }, auth);
const disabledMultiBody = await expect400('disabled multi skill', { text: 'x', mode: 'code', skills: ['delivery-verify'] });
if (!disabledMultiBody.includes('unknown or disabled skill: delivery-verify')) throw new Error(`disabled body is wrong: ${disabledMultiBody}`);
await callJson('PATCH', `${skillsUrl}/delivery-verify`, { enabled: true }, auth);
// preview applies the same validation.
const previewConflict = await skillsJson('POST', `${skillsUrl}/preview`, { mode: 'code', skill: 'docs-owner', skills: ['docs-owner'] });
if (previewConflict.status !== 400 || !String(previewConflict.body).includes('provide either skill or skills')) {
  throw new Error(`preview conflict must be 400, got ${previewConflict.status}: ${previewConflict.body}`);
}
const previewUnknown = await skillsJson('POST', `${skillsUrl}/preview`, { mode: 'code', skills: ['no-such-skill'] });
if (previewUnknown.status !== 400) throw new Error(`preview unknown skill must be 400, got ${previewUnknown.status}`);
const previewEmpty = await skillsJson('POST', `${skillsUrl}/preview`, { mode: 'code', skills: [] });
if (previewEmpty.status !== 200 || previewEmpty.json.context.skills.some((entry) => entry.scope === 'workflow')) {
  throw new Error('preview skills:[] must inject no workflow skill');
}
const previewChatMulti = await skillsJson('POST', `${skillsUrl}/preview`, { mode: 'chat', skills: ['docs-owner'] });
if (previewChatMulti.status !== 200 || previewChatMulti.json.context.skills.some((entry) => entry.scope === 'workflow')) {
  throw new Error('chat preview must validate but not inject workflow skills');
}
console.log('multi-select skills (code/chat/[]/dedupe/limit/conflict) + preview parity ok');

/* -------------------- PT-08 §H3: todo-write live forwarding ----------------- */
const liveTodo = chatStream.lines.find((event) => event.type === 'todo-write');
if (!liveTodo) throw new Error('the live NDJSON stream must forward Host todo/write events');
if (JSON.stringify(liveTodo.todos) !== JSON.stringify([
  { content: 'inspect the workspace', status: 'in_progress' },
  { content: 'write the answer', status: 'pending' },
])) {
  throw new Error(`live todo-write payload is wrong: ${JSON.stringify(liveTodo.todos)}`);
}
const liveTypesAll = chatStream.lines.map((event) => event.type);
const liveTurnStartIndex = liveTypesAll.indexOf('turn-start');
const liveTodoIndex = liveTypesAll.indexOf('todo-write');
if (!(liveTurnStartIndex >= 0 && liveTurnStartIndex < liveTodoIndex)) {
  throw new Error(`todo-write must follow turn-start in event order: ${JSON.stringify(liveTypesAll)}`);
}
// transcript: GET note returns role:"todo" snapshots with payload/seq/time.
const skillNoteDetailNow = await callJson('GET', `${notesBaseUrl}/${skillNote.id}`, undefined, auth);
if (skillNoteDetailNow.status !== 200) throw new Error(`note detail failed: ${skillNoteDetailNow.status}`);
// Regression (PT-08 revise): the deployed Host sessionController has no
// inspect(); transcript and session existence must now come from state()/events()
// and be non-empty.
if (skillNoteDetailNow.json.transcript?.exists !== true) {
  throw new Error(`transcript must exist for a real note session: ${skillNoteDetailNow.body}`);
}
if (skillNoteDetailNow.json.session?.exists !== true) {
  throw new Error(`note session must report exists:true: ${JSON.stringify(skillNoteDetailNow.json.session)}`);
}
const skillSessionInfo = await callJson('GET', `${notesBaseUrl}/${skillNote.id}/session`, undefined, auth);
if (skillSessionInfo.status !== 200 || skillSessionInfo.json.session?.exists !== true) {
  throw new Error(`GET note session must report exists:true: ${skillSessionInfo.status} ${skillSessionInfo.body}`);
}
const savedTranscript = skillNoteDetailNow.json.transcript?.messages ?? [];
const savedRoles = savedTranscript.map((message) => message.role);
for (const role of ['user', 'assistant', 'todo', 'turn-end']) {
  if (!savedRoles.includes(role)) throw new Error(`transcript misses role "${role}": ${JSON.stringify(savedRoles)}`);
}
if (!savedTranscript.some((message) => message.role === 'assistant' && message.text === 'Mock skill reply')) {
  throw new Error('transcript must carry the durable assistant reply');
}
if (!savedTranscript.some((message) => message.role === 'user' && message.text === 'chat-mode-turn')) {
  throw new Error('transcript must carry the stripped real user prompt');
}
const transcribedTodos = savedTranscript.filter((message) => message.role === 'todo');
if (!transcribedTodos.length) throw new Error('the transcript must expose todo snapshots as role:"todo"');
if (JSON.stringify(transcribedTodos[0].todos) !== JSON.stringify([
  { content: 'inspect the workspace', status: 'in_progress' },
  { content: 'write the answer', status: 'pending' },
])) {
  throw new Error(`transcript todo payload is wrong: ${JSON.stringify(transcribedTodos[0].todos)}`);
}
if (!Number.isInteger(transcribedTodos[0].seq) || transcribedTodos[0].time == null) {
  throw new Error('transcript todo entries must carry seq/time');
}
const transcriptTodoIndex = savedTranscript.findIndex((message) => message.role === 'todo');
const transcriptAssistantIndex = savedTranscript.findIndex((message) => message.role === 'assistant');
if (!(transcriptTodoIndex >= 0 && transcriptTodoIndex < transcriptAssistantIndex)) {
  throw new Error('the transcript todo snapshot must keep its event order (before the assistant reply)');
}
console.log('todo-write live event + transcript role ok');

/* --------------------- PT-08 §H2: deterministic node naming ----------------- */
const graphApiUrl = `${libraryUrl}/documents/${uploadedDoc.id}/graph`;
const autoRootCreate = await callJson('POST', notesBaseUrl, { seed: { quote: 'Auto named from seed' } }, auth);
if (autoRootCreate.status !== 200) throw new Error(`auto-title root create failed: ${autoRootCreate.status} ${autoRootCreate.body}`);
const autoRoot = autoRootCreate.json.note;
if (autoRoot.title !== 'Auto named from seed' || autoRoot.titleSource !== 'seed') {
  throw new Error(`seed-derived root title is wrong: ${JSON.stringify({ title: autoRoot.title, titleSource: autoRoot.titleSource })}`);
}
const defaultRootCreate = await callJson('POST', notesBaseUrl, {}, auth);
const defaultRoot = defaultRootCreate.json.note;
if (defaultRoot.title !== '新随笔' || defaultRoot.titleSource !== 'default') {
  throw new Error(`default root title is wrong: ${JSON.stringify({ title: defaultRoot.title, titleSource: defaultRoot.titleSource })}`);
}
const autoChildCreate = await callJson('POST', notesBaseUrl, {
  rootId: autoRoot.id,
  parentId: autoRoot.id,
  edge: { type: 'selection', payload: { quote: 'child from edge quote' } },
}, auth);
const autoChild = autoChildCreate.json.note;
if (autoChild.title !== 'child from edge quote' || autoChild.titleSource !== 'seed') {
  throw new Error(`edge-derived child title is wrong: ${JSON.stringify({ title: autoChild.title, titleSource: autoChild.titleSource })}`);
}
const defaultChildCreate = await callJson('POST', notesBaseUrl, { rootId: autoRoot.id, parentId: autoRoot.id }, auth);
if (defaultChildCreate.json.note.title !== '随笔节点' || defaultChildCreate.json.note.titleSource !== 'default') {
  throw new Error(`default child title is wrong: ${JSON.stringify(defaultChildCreate.json.note)}`);
}
const manualRootCreate = await callJson('POST', notesBaseUrl, { title: '手动标题', seed: { quote: 'ignored seed' } }, auth);
const manualRoot = manualRootCreate.json.note;
if (manualRoot.title !== '手动标题' || manualRoot.titleSource !== 'manual') {
  throw new Error(`explicit root title is wrong: ${JSON.stringify({ title: manualRoot.title, titleSource: manualRoot.titleSource })}`);
}
// PT-15: after the first successful turn the node is renamed with the bounded
// one-line task summary (`titleSource:"summary"`). The mocked Host has no LLM,
// so the deterministic fallback title is used.
const firstMessageText = `First message title ${'x'.repeat(60)}`;
const firstMessageExpected = fallbackNodeTitle(firstMessageText);
const firstTurn = await sendMessageTo(autoRoot.id, { text: firstMessageText });
if (firstTurn.status !== 200) throw new Error(`first message on an auto-titled note must be 200, got ${firstTurn.status}: ${firstTurn.body}`);
const autoAfterFirst = await callJson('GET', `${notesBaseUrl}/${autoRoot.id}`, undefined, auth);
if (autoAfterFirst.json.note.title !== firstMessageExpected || autoAfterFirst.json.note.titleSource !== 'summary') {
  throw new Error(`first message did not summarize/name the note: ${JSON.stringify({ title: autoAfterFirst.json.note.title, titleSource: autoAfterFirst.json.note.titleSource })}`);
}
const autoRootFile = path.join(workspace, uploadedDoc.workspace, 'notes', autoRoot.id, 'root.json');
const autoRootJson = JSON.parse(await fsp.readFile(autoRootFile, 'utf8'));
if (autoRootJson.title !== firstMessageExpected || autoRootJson.titleSource !== 'summary' || typeof autoRootJson.autoTitleUpdatedAt !== 'string') {
  throw new Error(`summary title was not persisted to the note JSON: ${JSON.stringify(autoRootJson)}`);
}
// The graph node title is synced immediately (no stale graph label). Read the
// graph file directly: a later GET /graph backfills from the note store and
// would otherwise mask a missing immediate sync.
const graphFileAfterAuto = JSON.parse(await fsp.readFile(path.join(workspace, uploadedDoc.workspace, 'graph', 'graph.json'), 'utf8'));
if (graphFileAfterAuto.nodes?.[autoRoot.id]?.title !== firstMessageExpected) {
  throw new Error(`auto-naming did not sync the graph node title: ${JSON.stringify(graphFileAfterAuto.nodes?.[autoRoot.id]?.title)}`);
}
const graphAfterAuto = await callJson('GET', graphApiUrl, undefined, auth);
const autoGraphNode = graphAfterAuto.json.graph?.nodes?.find((node) => node.id === autoRoot.id);
if (!autoGraphNode || autoGraphNode.title !== firstMessageExpected) {
  throw new Error(`graph title was not synced after auto-naming: ${JSON.stringify(autoGraphNode)}`);
}
// Every completed task renames the node with that turn's one-line summary.
const secondMessageText = 'second message renames the note from its own task';
const secondExpected = fallbackNodeTitle(secondMessageText);
const secondTurn = await sendMessageTo(autoRoot.id, { text: secondMessageText });
if (secondTurn.status !== 200) throw new Error(`second message failed: ${secondTurn.status}`);
const autoAfterSecond = await callJson('GET', `${notesBaseUrl}/${autoRoot.id}`, undefined, auth);
if (autoAfterSecond.json.note.title !== secondExpected || autoAfterSecond.json.note.titleSource !== 'summary') {
  throw new Error(`a later completed turn must rename the node: ${JSON.stringify({ title: autoAfterSecond.json.note.title, titleSource: autoAfterSecond.json.note.titleSource })}`);
}
// Child seed titles also yield to the completed-turn summary; a child with a
// parent edge and an empty label gets the deterministic relation label.
const childFirstMessage = 'Child first message title';
const childTurn = await sendMessageTo(autoChild.id, { text: childFirstMessage });
if (childTurn.status !== 200) throw new Error(`child first message failed: ${childTurn.status}`);
const autoChildAfter = await callJson('GET', `${notesBaseUrl}/${autoChild.id}`, undefined, auth);
const childExpected = fallbackNodeTitle(childFirstMessage);
if (autoChildAfter.json.note.title !== childExpected
  || !['message', 'summary'].includes(autoChildAfter.json.note.titleSource)) {
  throw new Error(`child auto title was not summarized after the turn: ${JSON.stringify(autoChildAfter.json.note)}`);
}
const graphAfterChild = await callJson('GET', graphApiUrl, undefined, auth);
const autoChildEdge = graphAfterChild.json.graph?.edges?.find((edge) => edge.to === autoChild.id
  && edge.from === autoRoot.id && edge.removed !== true);
if (!autoChildEdge || !String(autoChildEdge.label ?? '').trim()) {
  throw new Error(`an empty parent-edge label must be filled after the child turn: ${JSON.stringify(autoChildEdge)}`);
}
// Explicit (manual) titles are never overwritten by a message.
const manualTurn = await sendMessageTo(manualRoot.id, { text: 'this message must not rename the manual note' });
if (manualTurn.status !== 200) throw new Error(`manual-note message failed: ${manualTurn.status}`);
const manualAfter = await callJson('GET', `${notesBaseUrl}/${manualRoot.id}`, undefined, auth);
if (manualAfter.json.note.title !== '手动标题' || manualAfter.json.note.titleSource !== 'manual') {
  throw new Error(`a manual title must never be overwritten: ${JSON.stringify(manualAfter.json.note)}`);
}
// The document notes list exposes the latest title.
const listAfterTitles = await callJson('GET', notesBaseUrl, undefined, auth);
const listedAuto = listAfterTitles.json.roots.find((root) => root.id === autoRoot.id);
if (!listedAuto || listedAuto.title !== secondExpected) {
  throw new Error('the notes list must expose the latest summary title');
}
// G11: GraphPatch updateNode {title} also writes the note JSON (titleSource
// manual); the graph node and the notes list then agree.
const g11Create = await callJson('POST', notesBaseUrl, { title: 'G11 原题' }, auth);
const g11Note = g11Create.json.note;
const g11Title = 'G11 同步后标题';
const g11Patch = await callJson('POST', `${graphApiUrl}/patches`, {
  ops: [{ op: 'updateNode', noteId: g11Note.id, title: g11Title }],
}, auth);
if (g11Patch.status !== 200 || g11Patch.json.ok !== true || g11Patch.json.titlesSynced !== 1) {
  throw new Error(`G11 graph patch failed: ${g11Patch.status} ${g11Patch.body}`);
}
const g11NoteAfter = await callJson('GET', `${notesBaseUrl}/${g11Note.id}`, undefined, auth);
if (g11NoteAfter.json.note.title !== g11Title || g11NoteAfter.json.note.titleSource !== 'manual') {
  throw new Error(`G11 graph patch did not write the note title: ${JSON.stringify(g11NoteAfter.json.note)}`);
}
const g11NoteJson = JSON.parse(await fsp.readFile(path.join(workspace, uploadedDoc.workspace, 'notes', g11Note.id, 'root.json'), 'utf8'));
if (g11NoteJson.title !== g11Title || g11NoteJson.titleSource !== 'manual') {
  throw new Error(`G11 did not persist titleSource:"manual" to the note JSON: ${JSON.stringify(g11NoteJson)}`);
}
const g11GraphFile = JSON.parse(await fsp.readFile(path.join(workspace, uploadedDoc.workspace, 'graph', 'graph.json'), 'utf8'));
if (g11GraphFile.nodes?.[g11Note.id]?.title !== g11Title) throw new Error('G11 graph.json title is wrong');
const g11Graph = await callJson('GET', graphApiUrl, undefined, auth);
const g11GraphNode = g11Graph.json.graph?.nodes?.find((node) => node.id === g11Note.id);
if (!g11GraphNode || g11GraphNode.title !== g11Title) throw new Error('G11 graph node title is wrong');
const g11List = await callJson('GET', notesBaseUrl, undefined, auth);
const g11Listed = g11List.json.roots.find((root) => root.id === g11Note.id);
if (!g11Listed || g11Listed.title !== g11Title) throw new Error('G11 notes list title is wrong');
// Overlong titles are clamped identically on both sides (≤200 chars).
const longGraphTitle = 'L'.repeat(260);
const longPatch = await callJson('POST', `${graphApiUrl}/patches`, {
  ops: [{ op: 'updateNode', noteId: g11Note.id, title: longGraphTitle }],
}, auth);
if (longPatch.status !== 200 || longPatch.json.titlesSynced !== 1) throw new Error(`long title patch failed: ${longPatch.body}`);
const longNoteAfter = await callJson('GET', `${notesBaseUrl}/${g11Note.id}`, undefined, auth);
const longGraphAfter = await callJson('GET', graphApiUrl, undefined, auth);
const longGraphNode = longGraphAfter.json.graph?.nodes?.find((node) => node.id === g11Note.id);
if (longNoteAfter.json.note.title.length !== 200 || !longGraphNode || longGraphNode.title !== longNoteAfter.json.note.title) {
  throw new Error(`long titles must be clamped identically: note=${longNoteAfter.json.note.title.length} graph=${longGraphNode?.title?.length}`);
}
// A manual GraphPatch title survives the next user message.
const g11Message = await sendMessageTo(g11Note.id, { text: 'message after the manual graph title' });
if (g11Message.status !== 200) throw new Error(`message on manually titled note failed: ${g11Message.status}`);
const g11AfterMessage = await callJson('GET', `${notesBaseUrl}/${g11Note.id}`, undefined, auth);
if (g11AfterMessage.json.note.title !== longNoteAfter.json.note.title || g11AfterMessage.json.note.titleSource !== 'manual') {
  throw new Error('a manual graph-patch title must survive later messages');
}
console.log('deterministic auto titles + first-message naming + G11 graph/note title sync ok');

/* ------------- PT-08 R2: legacy titles migrate lazily on HTTP reads ---------- */
const notesFilesDir = path.join(workspace, uploadedDoc.workspace, 'notes');
const graphJsonPath = path.join(workspace, uploadedDoc.workspace, 'graph', 'graph.json');
async function rewriteLegacyNoteJson(file, title) {
  const json = JSON.parse(await fsp.readFile(file, 'utf8'));
  json.title = title;
  delete json.titleSource;
  delete json.autoTitleUpdatedAt;
  await fsp.writeFile(file, `${JSON.stringify(json, null, 2)}\n`, 'utf8');
  return json;
}
// Root with a seed: the creation-time placeholder migrates to the derived seed
// title on GET /notes and the graph node title is patched through applyPatch.
const httpLegacyRootCreate = await callJson('POST', notesBaseUrl, { title: '临时旧标题', seed: { quote: 'Legacy HTTP seed title' } }, auth);
const httpLegacyRoot = httpLegacyRootCreate.json.note;
const httpLegacyRootFile = path.join(notesFilesDir, httpLegacyRoot.id, 'root.json');
await rewriteLegacyNoteJson(httpLegacyRootFile, '随笔 2026/11/6 20:07:50');
const graphBeforeMigration = JSON.parse(await fsp.readFile(graphJsonPath, 'utf8'));
if (graphBeforeMigration.nodes?.[httpLegacyRoot.id]?.title !== '临时旧标题') {
  throw new Error(`legacy graph fixture title is wrong: ${JSON.stringify(graphBeforeMigration.nodes?.[httpLegacyRoot.id]?.title)}`);
}
const legacyListResponse = await callJson('GET', notesBaseUrl, undefined, auth);
const legacyListedRoot = legacyListResponse.json.roots.find((root) => root.id === httpLegacyRoot.id);
if (!legacyListedRoot || legacyListedRoot.title !== 'Legacy HTTP seed title' || legacyListedRoot.titleSource !== 'seed') {
  throw new Error(`legacy root was not migrated on list: ${JSON.stringify(legacyListedRoot)}`);
}
const migratedRootJson = JSON.parse(await fsp.readFile(httpLegacyRootFile, 'utf8'));
if (migratedRootJson.title !== 'Legacy HTTP seed title' || migratedRootJson.titleSource !== 'seed') {
  throw new Error(`legacy root migration was not persisted: ${JSON.stringify(migratedRootJson)}`);
}
const graphAfterMigration = JSON.parse(await fsp.readFile(graphJsonPath, 'utf8'));
if (graphAfterMigration.nodes?.[httpLegacyRoot.id]?.title !== 'Legacy HTTP seed title') {
  throw new Error('graph node title was not synced after the legacy-title migration');
}
// Idempotent: an identical second GET must not rewrite the note or the graph.
const rootFileContentAfterMigration = await fsp.readFile(httpLegacyRootFile, 'utf8');
const graphFileContentAfterMigration = await fsp.readFile(graphJsonPath, 'utf8');
await callJson('GET', notesBaseUrl, undefined, auth);
if (await fsp.readFile(httpLegacyRootFile, 'utf8') !== rootFileContentAfterMigration) {
  throw new Error('the second GET rewrote the already-migrated note JSON');
}
if (await fsp.readFile(graphJsonPath, 'utf8') !== graphFileContentAfterMigration) {
  throw new Error('the second GET wrote the graph after the migration');
}

// Detail route: a no-seed legacy root migrates to the canonical default title
// (titleSource:"default"), and the H2 first-message naming still applies after.
const legacyDefaultRootCreate = await callJson('POST', notesBaseUrl, { title: '临时旧标题2' }, auth);
const legacyDefaultRoot = legacyDefaultRootCreate.json.note;
const legacyDefaultRootFile = path.join(notesFilesDir, legacyDefaultRoot.id, 'root.json');
await rewriteLegacyNoteJson(legacyDefaultRootFile, '随笔 2026/11/6 20:09:18');
const legacyDetailResponse = await callJson('GET', `${notesBaseUrl}/${legacyDefaultRoot.id}`, undefined, auth);
if (legacyDetailResponse.json.note?.title !== '新随笔' || legacyDetailResponse.json.note?.titleSource !== 'default') {
  throw new Error(`no-seed legacy root detail migration is wrong: ${JSON.stringify(legacyDetailResponse.json.note)}`);
}
if (JSON.parse(await fsp.readFile(graphJsonPath, 'utf8')).nodes?.[legacyDefaultRoot.id]?.title !== '新随笔') {
  throw new Error('graph node title was not synced for the default-migrated root');
}
const postMigrationTurn = await sendMessageTo(legacyDefaultRoot.id, { text: 'first message after migration' });
if (postMigrationTurn.status !== 200) throw new Error(`post-migration message failed: ${postMigrationTurn.status}`);
const postMigrationDetail = await callJson('GET', `${notesBaseUrl}/${legacyDefaultRoot.id}`, undefined, auth);
if (postMigrationDetail.json.note?.title !== fallbackNodeTitle('first message after migration')
  || postMigrationDetail.json.note?.titleSource !== 'summary') {
  throw new Error(`post-turn naming must still apply after a default migration: ${JSON.stringify(postMigrationDetail.json.note)}`);
}

// Child note: the detail route migrates the edge-derived title and syncs the graph.
const legacyChildParentCreate = await callJson('POST', notesBaseUrl, { title: 'legacy child parent', seed: { quote: 'parent' } }, auth);
const legacyChildParent = legacyChildParentCreate.json.note;
const legacyChildCreate = await callJson('POST', notesBaseUrl, {
  rootId: legacyChildParent.id,
  parentId: legacyChildParent.id,
  title: '临时子标题',
  edge: { type: 'selection', payload: { quote: 'Legacy child edge quote' } },
}, auth);
const legacyChild = legacyChildCreate.json.note;
const legacyChildFile = path.join(notesFilesDir, legacyChildParent.id, 'nodes', `${legacyChild.id}.json`);
await rewriteLegacyNoteJson(legacyChildFile, '随笔节点');
const legacyChildDetail = await callJson('GET', `${notesBaseUrl}/${legacyChild.id}`, undefined, auth);
if (legacyChildDetail.json.note?.title !== 'Legacy child edge quote' || legacyChildDetail.json.note?.titleSource !== 'seed') {
  throw new Error(`legacy child detail migration is wrong: ${JSON.stringify(legacyChildDetail.json.note)}`);
}
if (JSON.parse(await fsp.readFile(graphJsonPath, 'utf8')).nodes?.[legacyChild.id]?.title !== 'Legacy child edge quote') {
  throw new Error('graph node title was not synced for the migrated child');
}

// A manual title is never migrated even when it looks like a placeholder, and a
// normal list read writes neither the note JSON nor the graph.
const manualPlaceholderCreate = await callJson('POST', notesBaseUrl, { title: '随笔 2026/11/6 20:20:00' }, auth);
const manualPlaceholder = manualPlaceholderCreate.json.note;
if (manualPlaceholder.titleSource !== 'manual') throw new Error('manual fixture must keep titleSource manual');
const manualRootFile = path.join(notesFilesDir, manualPlaceholder.id, 'root.json');
const manualFileBefore = await fsp.readFile(manualRootFile, 'utf8');
const graphFileBeforePlainRead = await fsp.readFile(graphJsonPath, 'utf8');
const plainListResponse = await callJson('GET', notesBaseUrl, undefined, auth);
const plainListedManual = plainListResponse.json.roots.find((root) => root.id === manualPlaceholder.id);
if (!plainListedManual || plainListedManual.title !== '随笔 2026/11/6 20:20:00' || plainListedManual.titleSource !== 'manual') {
  throw new Error('a manual placeholder-like title must not be migrated');
}
if (await fsp.readFile(manualRootFile, 'utf8') !== manualFileBefore) {
  throw new Error('manual note JSON was rewritten by a normal read');
}
if (await fsp.readFile(graphJsonPath, 'utf8') !== graphFileBeforePlainRead) {
  throw new Error('a normal list read must not write the graph');
}
console.log('legacy title lazy migration + graph sync + idempotency ok');

/* ============ PT-13 §3: honest edge-first injection + awaited graph sync ==== */
const pt13GraphUrl = `${libraryUrl}/documents/${uploadedDoc.id}/graph`;
// PT-17: the default edge budget is now unlimited; this PT-13 section keeps
// asserting the truncation contract with an explicit 4000-byte budget.
const pt13BudgetPut = await callJson('PUT', '/paper-translator/api/models', {
  notes: { context: { graph: 5000, edge: 4000, article: 2200, attachments: 1200 } },
}, auth);
if (pt13BudgetPut.status !== 200) throw new Error(`PT-17 edge budget fixture failed: ${pt13BudgetPut.status} ${pt13BudgetPut.body}`);
function pt13Frame(lines, type) {
  return lines.find((event) => event.type === type);
}
function pt13IndexOf(lines, type) {
  return lines.findIndex((event) => event.type === type);
}
function pt13EdgeBlockFromPrompt(prompt) {
  const start = prompt.indexOf('[edge-context]');
  const marker = prompt.lastIndexOf('\n[user-message]\n');
  if (start < 0 || marker < 0 || marker <= start) return '';
  return prompt.slice(start, marker);
}

// A child note created from a reader selection injects one explicit
// `[edge-context]` block built from its creation-time seed. The NDJSON order is
// skill-context -> graph-context (parent chain) -> edge-context -> session.
const pt13ChildTurn = await sendMessageTo(noteChild.id, { text: 'PT-13 edge-first turn' });
if (pt13ChildTurn.status !== 200) throw new Error(`PT-13 child turn must be 200, got ${pt13ChildTurn.status}: ${pt13ChildTurn.body}`);
const pt13SkillIndex = pt13IndexOf(pt13ChildTurn.lines, 'skill-context');
const pt13GraphIndex = pt13IndexOf(pt13ChildTurn.lines, 'graph-context');
const pt13EdgeIndex = pt13IndexOf(pt13ChildTurn.lines, 'edge-context');
const pt13SessionIndex = pt13IndexOf(pt13ChildTurn.lines, 'session');
if (!(pt13SkillIndex >= 0 && pt13GraphIndex > pt13SkillIndex && pt13EdgeIndex > pt13GraphIndex && pt13SessionIndex > pt13EdgeIndex)) {
  throw new Error(`PT-13 NDJSON context order is wrong: ${JSON.stringify(pt13ChildTurn.lines.map((event) => event.type))}`);
}
const pt13EdgeEvent = pt13ChildTurn.lines[pt13EdgeIndex];
if (pt13EdgeEvent.source !== 'seed') throw new Error(`PT-13 edge-context source is ${pt13EdgeEvent.source}, expected seed`);
if (pt13EdgeEvent.truncated !== false) throw new Error('PT-13 small seed must not be truncated');
if (!(Number.isInteger(pt13EdgeEvent.bytes) && pt13EdgeEvent.bytes > 0 && pt13EdgeEvent.bytes <= 4000)) {
  throw new Error(`PT-13 edge-context bytes are wrong: ${JSON.stringify(pt13EdgeEvent)}`);
}
if (!(Number.isInteger(pt13EdgeEvent.chars) && pt13EdgeEvent.chars > 0)) {
  throw new Error(`PT-13 edge-context chars are wrong: ${JSON.stringify(pt13EdgeEvent)}`);
}
const pt13ChildPrompt = capturedPrompts[capturedPrompts.length - 1].content[0].text;
const pt13EdgeBlock = pt13EdgeBlockFromPrompt(pt13ChildPrompt);
if (!pt13EdgeBlock.startsWith('[edge-context]\n来源: seed\n引用: selected sentence')) {
  throw new Error(`PT-13 edge block content is wrong: ${JSON.stringify(pt13EdgeBlock)}`);
}
if (!pt13EdgeBlock.includes('句对: p0001/s0001')) {
  throw new Error(`PT-13 edge block must carry the sentence-pair ids: ${JSON.stringify(pt13EdgeBlock)}`);
}
if (Buffer.byteLength(pt13EdgeBlock, 'utf8') !== pt13EdgeEvent.bytes || pt13EdgeBlock.length !== pt13EdgeEvent.chars) {
  throw new Error(`PT-13 edge-context event must describe the injected block exactly (block=${Buffer.byteLength(pt13EdgeBlock, 'utf8')}B/${pt13EdgeBlock.length}ch event=${pt13EdgeEvent.bytes}B/${pt13EdgeEvent.chars}ch)`);
}
if (!(pt13ChildPrompt.indexOf('[skill-context]') < pt13ChildPrompt.indexOf('[graph-context]')
  && pt13ChildPrompt.indexOf('[graph-context]') < pt13ChildPrompt.indexOf('[edge-context]')
  && pt13ChildPrompt.indexOf('[edge-context]') < pt13ChildPrompt.indexOf('\n[user-message]\n'))) {
  throw new Error('PT-13 prompt blocks must be ordered skill -> graph -> edge -> user-message');
}
// The done frame carries the awaited sync outcome; the graph node is already
// refreshed when `done` is written (no fire-and-forget timer any more).
const pt13ChildDone = pt13Frame(pt13ChildTurn.lines, 'done');
if (pt13ChildDone?.graphSync?.ok !== true || pt13ChildDone.graphSync.attempts !== 1) {
  throw new Error(`PT-13 done.graphSync is wrong: ${JSON.stringify(pt13ChildDone?.graphSync)}`);
}
const pt13ChildNode = await callJson('GET', `${pt13GraphUrl}/nodes/${noteChild.id}`, undefined, auth);
if (pt13ChildNode.status !== 200 || pt13ChildNode.json.node?.workScene?.lastAssistant !== 'Mock skill reply') {
  throw new Error(`PT-13 awaited sync must update the graph workScene before done: ${pt13ChildNode.body}`);
}

// The first real injection is persisted as additive note JSON metadata and
// exposed through both the note detail and the notes list.
const pt13ChildDetail = await callJson('GET', `${notesBaseUrl}/${noteChild.id}`, undefined, auth);
const pt13Injection = pt13ChildDetail.json.note?.edgeInjection;
if (!pt13Injection || pt13Injection.source !== 'seed')
  throw new Error(`PT-13 note detail edgeInjection is missing: ${pt13ChildDetail.body}`);
if (pt13Injection.bytes !== pt13EdgeEvent.bytes || pt13Injection.chars !== pt13EdgeEvent.chars || pt13Injection.truncated !== false) {
  throw new Error(`PT-13 note detail edgeInjection does not match the event: ${JSON.stringify(pt13Injection)}`);
}
if (typeof pt13Injection.at !== 'string' || !Number.isFinite(Date.parse(pt13Injection.at))) {
  throw new Error(`PT-13 edgeInjection.at is not an ISO timestamp: ${JSON.stringify(pt13Injection)}`);
}
const pt13ChildDir = path.join(workspace, uploadedDoc.workspace, 'notes', noteRoot.id, 'nodes');
const pt13ChildJson = JSON.parse(await fsp.readFile(path.join(pt13ChildDir, `${noteChild.id}.json`), 'utf8'));
if (JSON.stringify(pt13ChildJson.edgeInjection) !== JSON.stringify(pt13Injection)) {
  throw new Error(`PT-13 edgeInjection was not persisted to the note JSON: ${JSON.stringify(pt13ChildJson.edgeInjection)}`);
}
const pt13ListAfter = await callJson('GET', notesBaseUrl, undefined, auth);
const pt13ListedChild = (pt13ListAfter.json.roots ?? []).flatMap((root) => [root, ...(root.nodes ?? [])]).find((note) => note.id === noteChild.id);
if (!pt13ListedChild || pt13ListedChild.edgeInjection?.bytes !== pt13EdgeEvent.bytes) {
  throw new Error('PT-13 notes list must expose the edgeInjection metadata');
}
// Later turns re-inject the same block (honest, per turn) but must never
// overwrite the recorded first-injection provenance.
const pt13SecondTurn = await sendMessageTo(noteChild.id, { text: 'PT-13 second turn' });
if (pt13SecondTurn.status !== 200 || !pt13Frame(pt13SecondTurn.lines, 'edge-context')) {
  throw new Error(`PT-13 later turns must still inject edge-context: ${pt13SecondTurn.status} ${pt13SecondTurn.body}`);
}
const pt13ChildJsonAgain = JSON.parse(await fsp.readFile(path.join(pt13ChildDir, `${noteChild.id}.json`), 'utf8'));
if (JSON.stringify(pt13ChildJsonAgain.edgeInjection) !== JSON.stringify(pt13Injection)) {
  throw new Error('PT-13 edgeInjection must be idempotent and never overwritten');
}
if (pt13Frame(pt13SecondTurn.lines, 'done')?.graphSync?.ok !== true) {
  throw new Error('PT-13 the second turn must report a successful graphSync');
}

// A note without seed/edge gets no edge-context event and no edgeInjection key
// (the public field reads as null).
const pt13PlainTurn = await sendMessageTo(defaultRoot.id, { text: 'PT-13 plain turn' });
if (pt13PlainTurn.status !== 200) throw new Error(`PT-13 plain turn must be 200, got ${pt13PlainTurn.status}: ${pt13PlainTurn.body}`);
if (pt13Frame(pt13PlainTurn.lines, 'edge-context')) {
  throw new Error('PT-13 a note without seed/edge must not emit edge-context');
}
const pt13PlainFile = path.join(notesFilesDir, defaultRoot.id, 'root.json');
const pt13PlainJson = JSON.parse(await fsp.readFile(pt13PlainFile, 'utf8'));
if (Object.hasOwn(pt13PlainJson, 'edgeInjection')) throw new Error('PT-13 a note without seed/edge must not store edgeInjection');
const pt13PlainDetail = await callJson('GET', `${notesBaseUrl}/${defaultRoot.id}`, undefined, auth);
if (pt13PlainDetail.json.note?.edgeInjection !== null) {
  throw new Error(`PT-13 public edgeInjection must read as null when absent: ${pt13PlainDetail.body}`);
}
if (pt13Frame(pt13PlainTurn.lines, 'done')?.graphSync?.ok !== true) throw new Error('PT-13 plain turn graphSync must succeed');

// The 4000-byte budget clips an oversized selection by characters and reports
// `truncated:true` + the exact injected byte/char count. A short quote keeps the
// 来源/引用/句对/页 lines intact; the long text body overflows into the marker.
const pt13BigCreate = await callJson('POST', notesBaseUrl, {
  rootId: noteRoot.id,
  parentId: noteRoot.id,
  edge: {
    type: 'selection',
    payload: { quote: 'short ref', text: '选'.repeat(3000), pairId: 'p9999', sentenceIds: ['s0001', 's0002'], page: 7 },
  },
}, auth);
if (pt13BigCreate.status !== 200) throw new Error(`PT-13 oversized-seed note create failed: ${pt13BigCreate.status} ${pt13BigCreate.body}`);
const pt13BigNote = pt13BigCreate.json.note;
const pt13BigTurn = await sendMessageTo(pt13BigNote.id, { text: 'PT-13 oversized seed turn' });
if (pt13BigTurn.status !== 200) throw new Error(`PT-13 oversized-seed turn failed: ${pt13BigTurn.status} ${pt13BigTurn.body}`);
const pt13BigEvent = pt13Frame(pt13BigTurn.lines, 'edge-context');
if (!pt13BigEvent || pt13BigEvent.truncated !== true || pt13BigEvent.source !== 'edge') {
  throw new Error(`PT-13 oversized edge-context must be truncated with source edge: ${JSON.stringify(pt13BigEvent)}`);
}
if (!(pt13BigEvent.bytes <= 4000 && pt13BigEvent.bytes > 3000)) {
  throw new Error(`PT-13 truncated edge-context bytes are wrong: ${pt13BigEvent.bytes}`);
}
const pt13BigPrompt = capturedPrompts[capturedPrompts.length - 1].content[0].text;
const pt13BigBlock = pt13EdgeBlockFromPrompt(pt13BigPrompt);
if (!/…\[truncated \d+ bytes\]$/.test(pt13BigBlock)) {
  throw new Error(`PT-13 truncated edge block must end with the honest marker: ${JSON.stringify(pt13BigBlock.slice(-80))}`);
}
if (Buffer.byteLength(pt13BigBlock, 'utf8') !== pt13BigEvent.bytes || pt13BigBlock.length !== pt13BigEvent.chars) {
  throw new Error('PT-13 truncated edge-context event must match the injected block');
}
if (!pt13BigBlock.startsWith('[edge-context]\n来源: edge.selection\n引用: short ref')
  || !pt13BigBlock.includes('句对: p9999/s0001,s0002') || !pt13BigBlock.includes('\n页: 7')) {
  throw new Error(`PT-13 edge block must carry 来源/引用/句对/页: ${JSON.stringify(pt13BigBlock.slice(0, 160))}`);
}
const pt13BigDetail = await callJson('GET', `${notesBaseUrl}/${pt13BigNote.id}`, undefined, auth);
if (pt13BigDetail.json.note?.edgeInjection?.truncated !== true
  || pt13BigDetail.json.note.edgeInjection.bytes !== pt13BigEvent.bytes) {
  throw new Error(`PT-13 truncated edgeInjection is not persisted honestly: ${pt13BigDetail.body}`);
}
await callJson('POST', '/paper-translator/api/models/reset', {}, auth);
console.log('PT-13 edge-context frame order/budget/provenance ok');

// A failed graph sync is visible in done.graphSync (ok:false, 2 attempts) but
// never breaks the NDJSON stream. A dedicated document keeps the healthy graph
// fixtures untouched: its `graph` path is sabotaged into a plain file so every
// graph write fails deterministically.
const pt13FailUpload = await call('POST', `${libraryUrl}/documents?name=pt13-fail.pdf`, PDF_BODY, auth);
const pt13FailDoc = JSON.parse(pt13FailUpload.body()).document;
if (!pt13FailDoc?.id) throw new Error(`PT-13 failure document upload failed: ${pt13FailUpload.statusCode} ${pt13FailUpload.body()}`);
const pt13FailDir = path.join(workspace, pt13FailDoc.workspace);
await fsp.mkdir(pt13FailDir, { recursive: true });
// The workspace resolver mkdirs the reserved `graph` folder on every access, so
// keep that folder but replace the graph store's own `snapshots` subfolder with
// a plain file: every graph read/write then fails deterministically while note
// metadata still works.
await fsp.rm(path.join(pt13FailDir, 'graph', 'snapshots'), { recursive: true, force: true });
await fsp.writeFile(path.join(pt13FailDir, 'graph', 'snapshots'), 'not a directory', 'utf8');
const pt13FailNoteCreate = await callJson('POST', `${libraryUrl}/documents/${pt13FailDoc.id}/notes`, { title: 'PT-13 sync failure' }, auth);
if (pt13FailNoteCreate.status !== 200) throw new Error(`PT-13 failure note create failed: ${pt13FailNoteCreate.status} ${pt13FailNoteCreate.body}`);
const pt13FailNote = pt13FailNoteCreate.json.note;
const pt13FailTurn = await callJson('POST', `${libraryUrl}/documents/${pt13FailDoc.id}/notes/${pt13FailNote.id}/messages`, { text: 'PT-13 failing sync turn' }, auth);
if (pt13FailTurn.status !== 200) throw new Error(`PT-13 failing-sync turn must stay a normal 200 stream, got ${pt13FailTurn.status}: ${pt13FailTurn.body}`);
let pt13FailLines = [];
try {
  pt13FailLines = pt13FailTurn.body.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
} catch {
  throw new Error(`PT-13 failing-sync stream is not NDJSON: ${pt13FailTurn.body.slice(0, 300)}`);
}
const pt13FailDone = pt13Frame(pt13FailLines, 'done');
if (!pt13FailDone) throw new Error('PT-13 a failed graph sync must still end with a done frame');
if (pt13FailDone.graphSync?.ok !== false || pt13FailDone.graphSync.attempts !== 2) {
  throw new Error(`PT-13 done.graphSync failure shape is wrong: ${JSON.stringify(pt13FailDone.graphSync)}`);
}
if (typeof pt13FailDone.graphSync.error !== 'string' || !pt13FailDone.graphSync.error) {
  throw new Error(`PT-13 done.graphSync must carry the failure reason: ${JSON.stringify(pt13FailDone.graphSync)}`);
}
if (pt13Frame(pt13FailLines, 'error')) throw new Error('PT-13 a failed graph sync must not add an error frame');
const pt13FailDelete = await callJson('DELETE', `${libraryUrl}/documents/${pt13FailDoc.id}?workspace=1`, undefined, auth);
if (pt13FailDelete.status !== 200) throw new Error(`PT-13 failure document cleanup failed: ${pt13FailDelete.status} ${pt13FailDelete.body}`);
console.log('PT-13 done.graphSync failure degradation ok');

// A transcript read failure must keep the previous workScene.lastAssistant
// instead of overwriting it with an empty string (G7). Nulling the mocked Host
// sessionController makes the post-turn transcript read throw while the note
// already owns a synced workScene with a real reply.
const pt13FallbackCreate = await callJson('POST', notesBaseUrl, {
  rootId: noteRoot.id,
  parentId: noteRoot.id,
  title: 'PT-13 fallback note',
  seed: { quote: 'PT-13 fallback seed' },
}, auth);
if (pt13FallbackCreate.status !== 200) throw new Error(`PT-13 fallback note create failed: ${pt13FallbackCreate.status} ${pt13FallbackCreate.body}`);
const pt13FallbackNote = pt13FallbackCreate.json.note;
const pt13FallbackTurn = await sendMessageTo(pt13FallbackNote.id, { text: 'PT-13 fallback first turn' });
if (pt13FallbackTurn.status !== 200 || pt13Frame(pt13FallbackTurn.lines, 'done')?.graphSync?.ok !== true) {
  throw new Error(`PT-13 fallback seed turn must sync successfully: ${pt13FallbackTurn.status} ${pt13FallbackTurn.body}`);
}
const pt13FallbackNodeBefore = await callJson('GET', `${pt13GraphUrl}/nodes/${pt13FallbackNote.id}`, undefined, auth);
if (pt13FallbackNodeBefore.json.node?.workScene?.lastAssistant !== 'Mock skill reply') {
  throw new Error(`PT-13 fallback fixture workScene is wrong: ${pt13FallbackNodeBefore.body}`);
}
const pt13SessionHostRef = sessionHost;
sessionHost = null;
const pt13FallbackBroken = await sendMessageTo(pt13FallbackNote.id, { text: 'PT-13 transcript read failure turn' });
sessionHost = pt13SessionHostRef;
if (pt13FallbackBroken.status !== 200) throw new Error(`PT-13 failed-transcript turn must stay a 200 stream, got ${pt13FallbackBroken.status}: ${pt13FallbackBroken.body}`);
if (!pt13Frame(pt13FallbackBroken.lines, 'error')) throw new Error('PT-13 failed-transcript turn must report an error frame');
if (pt13Frame(pt13FallbackBroken.lines, 'done')) throw new Error('PT-13 an error turn must not write a done frame');
const pt13FallbackNodeAfter = await callJson('GET', `${pt13GraphUrl}/nodes/${pt13FallbackNote.id}`, undefined, auth);
if (pt13FallbackNodeAfter.json.node?.workScene?.lastAssistant !== 'Mock skill reply') {
  throw new Error(`PT-13 a failed transcript read must not clear lastAssistant: ${pt13FallbackNodeAfter.body}`);
}
console.log('PT-13 transcript-failure lastAssistant fallback ok');

/* ---------- PT-19 §5: note-agent file_memory_list / file_memory_read tools --- */
// The fake session agent records the scope-local tools registered per session.
// One real turn on the PT-19 memory note captures them and proves the
// `[file-memory]` block is injected before the user message.
const memoryToolTurn = await sendMessageTo(memoryRoot.id, { text: 'PT-19 file memory tools' });
if (memoryToolTurn.status !== 200) {
  throw new Error(`PT19 memory-note turn must stay a normal 200 stream, got ${memoryToolTurn.status}: ${memoryToolTurn.body}`);
}
const memoryContextFrame = pt13Frame(memoryToolTurn.lines, 'file-memory');
if (!memoryContextFrame || memoryContextFrame.count !== 2 || memoryContextFrame.truncated !== false
  || typeof memoryContextFrame.bytes !== 'number' || memoryContextFrame.bytes <= 0) {
  throw new Error(`PT19 [file-memory] context frame is wrong: ${JSON.stringify(memoryContextFrame)}`);
}
const memoryPromptText = capturedPrompts[capturedPrompts.length - 1].content[0].text;
if (!memoryPromptText.includes('[file-memory]')
  || !memoryPromptText.includes('memory-note.txt') || !memoryPromptText.includes('memory-paper.pdf')
  || !memoryPromptText.includes('overwritten memory')) {
  throw new Error(`PT19 prompt does not carry the file-memory block: ${memoryPromptText.slice(0, 600)}`);
}
if (!(memoryPromptText.indexOf('[file-memory]') < memoryPromptText.indexOf('\n[user-message]\n'))) {
  throw new Error('PT19 the file-memory block must be injected before the user message');
}
const memoryToolDefs = registeredAgentTools.get(String(memoryRoot.sessionId)) ?? [];
const memoryListTool = memoryToolDefs.find((definition) => definition.name === 'file_memory_list');
const memoryReadTool = memoryToolDefs.find((definition) => definition.name === 'file_memory_read');
if (!memoryListTool || !memoryReadTool) {
  throw new Error(`PT19 note agent must expose file_memory_list/read: ${memoryToolDefs.map((definition) => definition.name).join(',')}`);
}
if (memoryListTool.parameters?.type !== 'object' || memoryReadTool.parameters?.required?.[0] !== 'memoryId') {
  throw new Error('PT19 file-memory tool schemas are malformed');
}
const memoryToolList = await memoryListTool.execute({});
if (memoryToolList.ok !== true || memoryToolList.count !== 2 || !Array.isArray(memoryToolList.memory)
  || !memoryToolList.memory.every((entry) => entry.id && entry.name && entry.path)) {
  throw new Error(`PT19 file_memory_list output is wrong: ${JSON.stringify(memoryToolList).slice(0, 400)}`);
}
const memoryToolText = await memoryReadTool.execute({ memoryId: memoryTextEntry.id });
if (memoryToolText.ok !== true || memoryToolText.binary !== false
  || !String(memoryToolText.text ?? '').includes('overwritten memory') || !memoryToolText.path) {
  throw new Error(`PT19 file_memory_read text output is wrong: ${JSON.stringify(memoryToolText).slice(0, 400)}`);
}
const memoryToolBinary = await memoryReadTool.execute({ memoryId: memoryPdfEntry.id });
if (memoryToolBinary.ok !== true || memoryToolBinary.binary !== true || !memoryToolBinary.path
  || typeof memoryToolBinary.text !== 'undefined') {
  throw new Error(`PT19 file_memory_read binary output is wrong: ${JSON.stringify(memoryToolBinary).slice(0, 400)}`);
}
const memoryToolMissing = await memoryReadTool.execute({ memoryId: 'mem-unknown-0000' });
if (memoryToolMissing.ok !== false || memoryToolMissing.reason !== 'memory-not-found') {
  throw new Error(`PT19 unknown file-memory id must degrade to memory-not-found: ${JSON.stringify(memoryToolMissing)}`);
}
const memoryToolNoId = await memoryReadTool.execute({});
if (memoryToolNoId.ok !== false || memoryToolNoId.reason !== 'missing-memory-id') {
  throw new Error(`PT19 file_memory_read without memoryId must report missing-memory-id: ${JSON.stringify(memoryToolNoId)}`);
}
console.log('PT19 file_memory_list/read tools + [file-memory] context block ok');

sessionHost = null;
console.log('notes mode/skill validation + skill-context injection ok');

// B5: host-authoritative graph created from note metadata, honest edge deltas,
// snapshots, patches and queries. The mocked Host has no sessionController, but
// graph sync/backfill only needs the note store.
const graphBaseUrl = `${libraryUrl}/documents/${uploadedDoc.id}/graph`;
const graphSummary = await callJson('GET', graphBaseUrl, undefined, auth);
if (graphSummary.status !== 200) throw new Error(`graph summary failed: ${graphSummary.status} ${graphSummary.body}`);
const graphData = graphSummary.json.graph;
if (graphData.counts.nodes < 2 || graphData.counts.edges < 1) {
  throw new Error(`graph backfill missing nodes/edges: ${JSON.stringify(graphData.counts)}`);
}
if (!graphData.nodes.some((node) => node.kind === 'root')) throw new Error('graph is missing the root node');
const childGraphNode = graphData.nodes.find((node) => node.id === noteChild.id);
if (!childGraphNode) throw new Error('graph is missing the child note node');
const childNodeDetail = await callJson('GET', `${graphBaseUrl}/nodes/${noteChild.id}`, undefined, auth);
if (childNodeDetail.status !== 200 || !childNodeDetail.json.node) throw new Error('graph node detail failed');
if (!childNodeDetail.json.context?.text?.includes('测试随笔')) {
  throw new Error(`graph node context does not include the parent: ${childNodeDetail.body}`);
}
const childEdge = childNodeDetail.json.incoming.find((edge) => edge.to === noteChild.id);
if (!childEdge) throw new Error('graph child edge missing');
if (childEdge.delta?.pairId !== 'p0001' || !childEdge.checksum?.match(/^[a-f0-9]{64}$/)) {
  throw new Error(`graph edge delta/checksum malformed: ${JSON.stringify(childEdge)}`);
}
const edgeDetail = await callJson('GET', `${graphBaseUrl}/edges/${childEdge.id}`, undefined, auth);
if (edgeDetail.status !== 200 || edgeDetail.json.edge.id !== childEdge.id) throw new Error('graph edge detail failed');
if (!edgeDetail.json.snapshots || !Object.keys(edgeDetail.json.snapshots).length) throw new Error('graph edge snapshots missing');
const graphQuery = await callJson('GET', `${graphBaseUrl}/query?start=${encodeURIComponent(noteRoot.id)}&relation=out&depth=2`, undefined, auth);
if (graphQuery.status !== 200 || !graphQuery.json.nodes?.length || !graphQuery.json.edges?.length) throw new Error('graph query failed');
const graphBadQuery = await callJson('GET', `${graphBaseUrl}/query?start=${encodeURIComponent(noteRoot.id)}&relation=sideways`, undefined, auth);
if (graphBadQuery.status !== 400) throw new Error(`invalid graph relation must be 400, got ${graphBadQuery.status}`);
const graphBackfillEdges = graphData.edges;
if (!graphBackfillEdges.every((edge) => Boolean(edge.baseSnapshot))) throw new Error('backfilled graph edge is missing baseSnapshot');
const graphPatch = await callJson('POST', `${graphBaseUrl}/patches`, {
  ops: [
    { op: 'setWorkScene', noteId: noteRoot.id, workScene: { objective: 'B5 目标', artifacts: [{ name: 'a.txt', bytes: 3 }], lastAssistant: '结论' } },
    { op: 'takeSnapshot', noteId: noteRoot.id },
    { op: 'addReference', from: noteRoot.id, to: noteChild.id, delta: { ref: true } },
  ],
}, auth);
if (graphPatch.status !== 200 || graphPatch.json.ok !== true) throw new Error(`graph patch failed: ${graphPatch.status} ${graphPatch.body}`);
if (!graphPatch.json.graph.counts.references) throw new Error('graph patch did not record the reference edge');
// PT-08 R3 (P1/B11/E4b): the read endpoints that run backfill (GET /graph,
// GET /graph/export — the graph tab mount path) must preserve an existing
// node's workScene/updatedAt/title/sessionId, and a settled backfill must not
// rewrite graph.json.
const nodeBeforeBackfillReads = await callJson('GET', `${graphBaseUrl}/nodes/${noteRoot.id}`, undefined, auth);
if (nodeBeforeBackfillReads.status !== 200 || !nodeBeforeBackfillReads.json.node) throw new Error('graph node detail before export failed');
if (nodeBeforeBackfillReads.json.node.workScene?.lastAssistant !== '结论'
  || nodeBeforeBackfillReads.json.node.workScene?.artifacts?.[0]?.name !== 'a.txt') {
  throw new Error(`graph workScene fixture is wrong: ${JSON.stringify(nodeBeforeBackfillReads.json.node.workScene)}`);
}
// Settle any read-driven reconstruction once, then capture the exact bytes.
await callJson('GET', graphBaseUrl, undefined, auth);
const graphFileBeforeBackfillReads = await fsp.readFile(graphJsonPath, 'utf8');
const nodeSettled = await callJson('GET', `${graphBaseUrl}/nodes/${noteRoot.id}`, undefined, auth);
const settledScene = nodeSettled.json.node.workScene;
const settledUpdatedAt = nodeSettled.json.node.updatedAt;
const settledTitle = nodeSettled.json.node.title;
const settledSessionId = nodeSettled.json.node.sessionId;
const exportRead = await callJson('GET', `${graphBaseUrl}/export`, undefined, auth);
if (exportRead.status !== 200) throw new Error(`graph export read failed: ${exportRead.status} ${exportRead.body}`);
const nodeAfterExportRead = await callJson('GET', `${graphBaseUrl}/nodes/${noteRoot.id}`, undefined, auth);
if (JSON.stringify(nodeAfterExportRead.json.node.workScene) !== JSON.stringify(settledScene)) {
  throw new Error(`GET /graph/export clobbered the root workScene: ${JSON.stringify(nodeAfterExportRead.json.node.workScene)}`);
}
if (nodeAfterExportRead.json.node.updatedAt !== settledUpdatedAt) throw new Error('GET /graph/export refreshed the root updatedAt');
if (nodeAfterExportRead.json.node.title !== settledTitle || nodeAfterExportRead.json.node.sessionId !== settledSessionId) {
  throw new Error('GET /graph/export overwrote the root title/sessionId');
}
if (await fsp.readFile(graphJsonPath, 'utf8') !== graphFileBeforeBackfillReads) {
  throw new Error('GET /graph/export rewrote a settled graph.json');
}
const summaryRead = await callJson('GET', graphBaseUrl, undefined, auth);
if (summaryRead.status !== 200) throw new Error(`graph summary read failed: ${summaryRead.status}`);
const nodeAfterSummaryRead = await callJson('GET', `${graphBaseUrl}/nodes/${noteRoot.id}`, undefined, auth);
if (JSON.stringify(nodeAfterSummaryRead.json.node.workScene) !== JSON.stringify(settledScene)) {
  throw new Error(`GET /graph clobbered the root workScene: ${JSON.stringify(nodeAfterSummaryRead.json.node.workScene)}`);
}
if (nodeAfterSummaryRead.json.node.updatedAt !== settledUpdatedAt) throw new Error('GET /graph refreshed the root updatedAt');
if (await fsp.readFile(graphJsonPath, 'utf8') !== graphFileBeforeBackfillReads) {
  throw new Error('GET /graph rewrote a settled graph.json');
}
const graphBadPatch = await callJson('POST', `${graphBaseUrl}/patches`, { ops: [{ op: 'setWorkScene', noteId: 'note-missing', workScene: {} }] }, auth);
if (graphBadPatch.status !== 404) throw new Error(`unknown graph node patch must be 404, got ${graphBadPatch.status}`);
const graphExport = await callJson('GET', `${graphBaseUrl}/export`, undefined, auth);
if (graphExport.status !== 200 || !graphExport.json.graph?.nodes) throw new Error('graph export failed');
const graphUnauthorized = await call('GET', graphBaseUrl, null);
if (graphUnauthorized.statusCode !== 401) throw new Error(`unauthenticated graph must be 401, got ${graphUnauthorized.statusCode}`);
const graphFileExists = await fsp.stat(path.join(workspace, uploadedDoc.workspace, 'graph', 'graph.json')).then(() => true).catch(() => false);
if (!graphFileExists) throw new Error('graph.json was not created inside the document workspace');
const snapshotFiles = await fsp.readdir(path.join(workspace, uploadedDoc.workspace, 'graph', 'snapshots')).catch(() => []);
if (!snapshotFiles.length) throw new Error('graph snapshots were not content-addressed on disk');
// PT-08 R3 (P2/D25): a soft-deleted node is not a valid query start (404,
// matching the summary/query visibility rules); whole-graph queries keep
// filtering deleted nodes and dangling edges.
const p2NoteCreate = await callJson('POST', notesBaseUrl, { title: 'P2 软删节点' }, auth);
if (p2NoteCreate.status !== 200) throw new Error(`P2 note create failed: ${p2NoteCreate.status} ${p2NoteCreate.body}`);
const p2Note = p2NoteCreate.json.note;
const p2Delete = await callJson('POST', `${graphBaseUrl}/patches`, { ops: [{ op: 'removeNode', noteId: p2Note.id, confirm: true }] }, auth);
if (p2Delete.status !== 200) throw new Error(`P2 soft delete failed: ${p2Delete.status} ${p2Delete.body}`);
if (!String(p2Delete.json.auditId ?? '').startsWith('aud-')) throw new Error(`P2 soft delete was not audited: ${p2Delete.body}`);
const deletedStartQuery = await callJson('GET', `${graphBaseUrl}/query?start=${encodeURIComponent(p2Note.id)}&relation=out&depth=2`, undefined, auth);
if (deletedStartQuery.status !== 404) throw new Error(`deleted query start must be 404, got ${deletedStartQuery.status}`);
const unknownStartQuery = await callJson('GET', `${graphBaseUrl}/query?start=${encodeURIComponent('note-does-not-exist')}&relation=out&depth=2`, undefined, auth);
if (unknownStartQuery.status !== 404) throw new Error(`unknown query start must be 404, got ${unknownStartQuery.status}`);
const wholeGraphQuery = await callJson('GET', `${graphBaseUrl}/query`, undefined, auth);
if (wholeGraphQuery.status !== 200) throw new Error(`whole graph query failed: ${wholeGraphQuery.status} ${wholeGraphQuery.body}`);
if (wholeGraphQuery.json.nodes.some((node) => node.id === p2Note.id || node.deleted === true)) {
  throw new Error('whole-graph query must filter deleted nodes');
}
if (wholeGraphQuery.json.edges.some((edge) => edge.dangling === true)) {
  throw new Error('whole-graph query must filter dangling edges');
}
const rootWalkAfterDelete = await callJson('GET', `${graphBaseUrl}/query?start=${encodeURIComponent(noteRoot.id)}&relation=out&depth=4`, undefined, auth);
if (rootWalkAfterDelete.status !== 200 || rootWalkAfterDelete.json.nodes.some((node) => node.id === p2Note.id)) {
  throw new Error('the start walk must not reach deleted nodes');
}
console.log('graph backfill non-clobber + deleted-start 404 ok');
console.log('graph nodes/edges/snapshots/patch/query/export/negative ok');

/* ============ PT-11: graph mutations / audit / notes tombstones (HTTP) ==== */
// A dedicated subtree so the assertions never depend on the older fixtures:
// pt11Root -> pt11Child, plus a grandchild for the reparent check.
const pt11RootCreate = await callJson('POST', notesBaseUrl, { title: 'PT11 根' }, auth);
if (pt11RootCreate.status !== 200) throw new Error(`PT11 root create failed: ${pt11RootCreate.status} ${pt11RootCreate.body}`);
const pt11RootNote = pt11RootCreate.json.note;
const pt11ChildCreate = await callJson('POST', notesBaseUrl, {
  rootId: pt11RootNote.id,
  parentId: pt11RootNote.id,
  title: 'PT11 子',
}, auth);
if (pt11ChildCreate.status !== 200) throw new Error(`PT11 child create failed: ${pt11ChildCreate.status} ${pt11ChildCreate.body}`);
const pt11ChildNote = pt11ChildCreate.json.note;
await callJson('GET', graphBaseUrl, undefined, auth); // backfill the new subtree

// removeNode requires confirm:true (400 graph/confirm-required, code透出).
const pt11MissingConfirm = await callJson('POST', `${graphBaseUrl}/patches`, {
  ops: [{ op: 'removeNode', noteId: pt11ChildNote.id }],
}, auth);
if (pt11MissingConfirm.status !== 400 || pt11MissingConfirm.json?.code !== 'graph/confirm-required') {
  throw new Error(`removeNode without confirm must be 400 graph/confirm-required: ${pt11MissingConfirm.status} ${pt11MissingConfirm.body}`);
}
if (!String(pt11MissingConfirm.json?.error ?? '').includes('confirm')) {
  throw new Error(`confirm-required error text is wrong: ${pt11MissingConfirm.body}`);
}
// A parent with children refuses the default `refuse` policy with code/details/children.
const pt11ChildrenRefuse = await callJson('POST', `${graphBaseUrl}/patches`, {
  ops: [{ op: 'removeNode', noteId: pt11RootNote.id, confirm: true }],
}, auth);
if (pt11ChildrenRefuse.status !== 409 || pt11ChildrenRefuse.json?.code !== 'graph/node-has-children') {
  throw new Error(`removeNode with children must be 409 graph/node-has-children: ${pt11ChildrenRefuse.status} ${pt11ChildrenRefuse.body}`);
}
const pt11ChildSummary = pt11ChildrenRefuse.json?.children;
if (pt11ChildSummary?.count !== 1 || !Array.isArray(pt11ChildSummary.ids) || pt11ChildSummary.ids[0] !== pt11ChildNote.id) {
  throw new Error(`node-has-children children payload is wrong: ${JSON.stringify(pt11ChildSummary)}`);
}
if (pt11ChildrenRefuse.json?.details?.children?.count !== 1) {
  throw new Error(`node-has-children details.children is missing: ${pt11ChildrenRefuse.body}`);
}

// Soft-delete the leaf: audited, note JSON tombstoned, hidden by default.
const pt11ChildDelete = await callJson('POST', `${graphBaseUrl}/patches`, {
  ops: [{ op: 'removeNode', noteId: pt11ChildNote.id, confirm: true, reason: 'PT-11 测试软删' }],
}, auth);
if (pt11ChildDelete.status !== 200 || pt11ChildDelete.json?.ok !== true) {
  throw new Error(`PT11 soft delete failed: ${pt11ChildDelete.status} ${pt11ChildDelete.body}`);
}
const pt11DeleteAuditId = pt11ChildDelete.json.auditId;
if (!String(pt11DeleteAuditId ?? '').startsWith('aud-')) throw new Error(`soft delete returned no auditId: ${pt11ChildDelete.body}`);
if (pt11ChildDelete.json.results?.[0]?.op !== 'removeNode') throw new Error('soft delete results shape is wrong');
if (pt11ChildDelete.json.notesSynced?.nodes !== 1) {
  throw new Error(`soft delete did not tombstone the note JSON: ${JSON.stringify(pt11ChildDelete.json.notesSynced)}`);
}
if (pt11ChildDelete.json.graph?.counts?.deleted < 1) throw new Error('graph summary does not count deleted nodes');
const pt11DeletedNode = await callJson('GET', `${graphBaseUrl}/nodes/${pt11ChildNote.id}`, undefined, auth);
if (pt11DeletedNode.status !== 404) throw new Error(`deleted node detail must be 404, got ${pt11DeletedNode.status}`);
const pt11DeletedNodeIncl = await callJson('GET', `${graphBaseUrl}/nodes/${pt11ChildNote.id}?includeDeleted=1`, undefined, auth);
if (pt11DeletedNodeIncl.status !== 200 || pt11DeletedNodeIncl.json?.node?.deleted !== true) {
  throw new Error(`includeDeleted node detail failed: ${pt11DeletedNodeIncl.status} ${pt11DeletedNodeIncl.body}`);
}
if (!pt11DeletedNodeIncl.json?.incoming?.some((edge) => edge.to === pt11ChildNote.id && edge.dangling === true)) {
  throw new Error(`includeDeleted node detail must show the dangling parent edge: ${pt11DeletedNodeIncl.body}`);
}
const pt11DeletedNote = await callJson('GET', `${notesBaseUrl}/${pt11ChildNote.id}`, undefined, auth);
if (pt11DeletedNote.status !== 404) throw new Error(`deleted note detail must be 404, got ${pt11DeletedNote.status}`);
const pt11DeletedNoteIncl = await callJson('GET', `${notesBaseUrl}/${pt11ChildNote.id}?includeDeleted=1`, undefined, auth);
if (pt11DeletedNoteIncl.status !== 200 || pt11DeletedNoteIncl.json?.note?.deleted !== true) {
  throw new Error(`includeDeleted note detail failed: ${pt11DeletedNoteIncl.status} ${pt11DeletedNoteIncl.body}`);
}
if (typeof pt11DeletedNoteIncl.json?.note?.deletedAt !== 'string') {
  throw new Error('tombstoned note is missing deletedAt');
}
const pt11ListDefault = await callJson('GET', notesBaseUrl, undefined, auth);
const pt11RootInDefault = pt11ListDefault.json.roots?.find((rootEntry) => rootEntry.id === pt11RootNote.id);
if (!pt11RootInDefault) throw new Error('PT11 root missing from the default notes list');
if (pt11RootInDefault.nodes.some((node) => node.id === pt11ChildNote.id)) {
  throw new Error('the default notes list must filter tombstoned nodes');
}
const pt11ListDeleted = await callJson('GET', `${notesBaseUrl}?includeDeleted=1`, undefined, auth);
const pt11RootInDeleted = pt11ListDeleted.json.roots?.find((rootEntry) => rootEntry.id === pt11RootNote.id);
const pt11DeletedListed = pt11RootInDeleted?.nodes.find((node) => node.id === pt11ChildNote.id);
if (!pt11DeletedListed || pt11DeletedListed.deleted !== true) {
  throw new Error(`includeDeleted=1 notes list must keep the tombstone: ${pt11ListDeleted.body}`);
}
// A tombstoned note refuses new turns BEFORE the NDJSON stream opens (plain JSON).
// PT-13: the awaited post-turn sync must not change this contract — no stream, no
// done/graphSync frame, just the mapped 409.
const pt11DeletedMessage = await callJson('POST', `${notesBaseUrl}/${pt11ChildNote.id}/messages`, { text: 'hello?' }, auth);
if (pt11DeletedMessage.status !== 409 || pt11DeletedMessage.json?.code !== 'note/deleted') {
  throw new Error(`message to a deleted note must be 409 note/deleted: ${pt11DeletedMessage.status} ${pt11DeletedMessage.body}`);
}
if (String(pt11DeletedMessage.body).includes('graphSync') || String(pt11DeletedMessage.response?.headers?.['Content-Type'] ?? '').includes('ndjson')) {
  throw new Error(`message to a deleted note must stay a plain JSON 409 with no graphSync: ${pt11DeletedMessage.body}`);
}
// A tombstoned parent refuses new children (409, mapped code).
const pt11DeletedParentChild = await callJson('POST', notesBaseUrl, {
  rootId: pt11RootNote.id,
  parentId: pt11ChildNote.id,
  title: '不允许的子节点',
}, auth);
if (pt11DeletedParentChild.status !== 409 || pt11DeletedParentChild.json?.code !== 'note/parent-deleted') {
  throw new Error(`child under a deleted parent must be 409 note/parent-deleted: ${pt11DeletedParentChild.status} ${pt11DeletedParentChild.body}`);
}

// Audit route: newest-first, node filter, paging cursor.
const pt11Audit = await callJson('GET', `${graphBaseUrl}/audit?limit=5`, undefined, auth);
if (pt11Audit.status !== 200 || !Array.isArray(pt11Audit.json?.entries)) {
  throw new Error(`graph audit read failed: ${pt11Audit.status} ${pt11Audit.body}`);
}
if (pt11Audit.json.entries[0]?.id !== pt11DeleteAuditId) {
  throw new Error(`graph audit must be newest-first: ${JSON.stringify(pt11Audit.json.entries.map((entry) => entry.id))}`);
}
if (typeof pt11Audit.json.hasMore !== 'boolean' || !Object.hasOwn(pt11Audit.json, 'next')) {
  throw new Error(`graph audit paging fields are missing: ${pt11Audit.body}`);
}
const pt11AuditByNode = await callJson('GET', `${graphBaseUrl}/audit?limit=10&nodeId=${encodeURIComponent(pt11ChildNote.id)}`, undefined, auth);
if (pt11AuditByNode.status !== 200 || !pt11AuditByNode.json.entries.some((entry) => entry.id === pt11DeleteAuditId)) {
  throw new Error(`graph audit nodeId filter missed the delete entry: ${pt11AuditByNode.status} ${pt11AuditByNode.body}`);
}
if (!pt11AuditByNode.json.entries.every((entry) => entry.op === 'removeNode' || entry.op === 'restoreNode')) {
  throw new Error(`graph audit nodeId filter returned unrelated ops: ${JSON.stringify(pt11AuditByNode.json.entries.map((entry) => entry.op))}`);
}
const pt11AuditPage1 = await callJson('GET', `${graphBaseUrl}/audit?limit=1`, undefined, auth);
if (pt11AuditPage1.json.entries.length !== 1 || typeof pt11AuditPage1.json.next !== 'string') {
  throw new Error(`graph audit cursor page is wrong: ${pt11AuditPage1.body}`);
}
const pt11AuditPage2 = await callJson('GET', `${graphBaseUrl}/audit?limit=1&before=${encodeURIComponent(pt11AuditPage1.json.next)}`, undefined, auth);
if (pt11AuditPage2.json.entries.length !== 1 || pt11AuditPage2.json.entries[0].id === pt11AuditPage1.json.entries[0].id) {
  throw new Error(`graph audit before cursor did not page backwards: ${pt11AuditPage2.body}`);
}

// Restore the tombstone: node + note JSON become visible again.
const pt11Restore = await callJson('POST', `${graphBaseUrl}/patches`, {
  ops: [{ op: 'restoreNode', noteId: pt11ChildNote.id, confirm: true }],
}, auth);
if (pt11Restore.status !== 200 || !String(pt11Restore.json.auditId ?? '').startsWith('aud-')) {
  throw new Error(`restoreNode failed: ${pt11Restore.status} ${pt11Restore.body}`);
}
if (pt11Restore.json.notesSynced?.nodes !== 1) throw new Error('restoreNode did not clear the note tombstone');
const pt11RestoredNote = await callJson('GET', `${notesBaseUrl}/${pt11ChildNote.id}`, undefined, auth);
if (pt11RestoredNote.status !== 200 || pt11RestoredNote.json?.note?.deleted === true) {
  throw new Error(`restored note is not visible: ${pt11RestoredNote.status} ${pt11RestoredNote.body}`);
}
const pt11RestoredNode = await callJson('GET', `${graphBaseUrl}/nodes/${pt11ChildNote.id}`, undefined, auth);
if (pt11RestoredNode.status !== 200 || pt11RestoredNode.json?.node?.deleted === true) {
  throw new Error('restored graph node is not visible');
}

// removeEdge: removed edges are 404 unless includeDeleted=1; both ends stay visible.
const pt11Reference = await callJson('POST', `${graphBaseUrl}/patches`, {
  ops: [{ op: 'addReference', from: pt11RootNote.id, to: pt11ChildNote.id, delta: { ref: 'pt11' } }],
}, auth);
if (pt11Reference.status !== 200 || !String(pt11Reference.json.auditId ?? '').startsWith('aud-')) {
  throw new Error(`reference edge patch failed: ${pt11Reference.status} ${pt11Reference.body}`);
}
const pt11EdgeId = pt11Reference.json.results?.[0]?.edgeId;
if (!pt11EdgeId) throw new Error('reference edge patch returned no edgeId');
const pt11EdgeBefore = await callJson('GET', `${graphBaseUrl}/edges/${pt11EdgeId}`, undefined, auth);
if (pt11EdgeBefore.status !== 200 || pt11EdgeBefore.json?.edge?.id !== pt11EdgeId) {
  throw new Error('reference edge detail failed before removal');
}
const pt11RemoveEdge = await callJson('POST', `${graphBaseUrl}/patches`, {
  ops: [{ op: 'removeEdge', edgeId: pt11EdgeId, confirm: true, reason: 'PT-11 测试移除边' }],
}, auth);
if (pt11RemoveEdge.status !== 200 || !String(pt11RemoveEdge.json.auditId ?? '').startsWith('aud-')) {
  throw new Error(`removeEdge failed: ${pt11RemoveEdge.status} ${pt11RemoveEdge.body}`);
}
const pt11RemovedEdge = await callJson('GET', `${graphBaseUrl}/edges/${pt11EdgeId}`, undefined, auth);
if (pt11RemovedEdge.status !== 404) throw new Error(`removed edge detail must be 404, got ${pt11RemovedEdge.status}`);
const pt11RemovedEdgeIncl = await callJson('GET', `${graphBaseUrl}/edges/${pt11EdgeId}?includeDeleted=1`, undefined, auth);
if (pt11RemovedEdgeIncl.status !== 200 || pt11RemovedEdgeIncl.json?.edge?.removed !== true) {
  throw new Error(`includeDeleted edge detail failed: ${pt11RemovedEdgeIncl.status} ${pt11RemovedEdgeIncl.body}`);
}
// Node detail applies the same edge visibility: removed edges are hidden by
// default and only appear with includeDeleted=1.
const pt11NodeEdgesDefault = await callJson('GET', `${graphBaseUrl}/nodes/${pt11ChildNote.id}`, undefined, auth);
if (pt11NodeEdgesDefault.json?.incoming?.some((edge) => edge.id === pt11EdgeId)) {
  throw new Error('default node detail must filter removed edges');
}
const pt11NodeEdgesIncl = await callJson('GET', `${graphBaseUrl}/nodes/${pt11ChildNote.id}?includeDeleted=1`, undefined, auth);
if (!pt11NodeEdgesIncl.json?.incoming?.some((edge) => edge.id === pt11EdgeId && edge.removed === true)) {
  throw new Error('includeDeleted node detail must show removed edges');
}
const pt11RemovedEdgeAudit = await callJson('GET', `${graphBaseUrl}/audit?limit=5`, undefined, auth);
if (!pt11RemovedEdgeAudit.json.entries.some((entry) => entry.op === 'removeEdge')) {
  throw new Error('removeEdge was not audited');
}

// reparentNode: the note JSON parentId follows the graph move; both are audited.
const pt11GrandchildCreate = await callJson('POST', notesBaseUrl, {
  rootId: pt11RootNote.id,
  parentId: pt11ChildNote.id,
  title: 'PT11 孙',
}, auth);
if (pt11GrandchildCreate.status !== 200) throw new Error(`PT11 grandchild create failed: ${pt11GrandchildCreate.status} ${pt11GrandchildCreate.body}`);
const pt11GrandchildNote = pt11GrandchildCreate.json.note;
await callJson('GET', graphBaseUrl, undefined, auth);
const pt11Reparent = await callJson('POST', `${graphBaseUrl}/patches`, {
  ops: [{ op: 'reparentNode', noteId: pt11GrandchildNote.id, parentId: pt11RootNote.id, confirm: true }],
}, auth);
if (pt11Reparent.status !== 200 || !String(pt11Reparent.json.auditId ?? '').startsWith('aud-')) {
  throw new Error(`reparentNode failed: ${pt11Reparent.status} ${pt11Reparent.body}`);
}
if (pt11Reparent.json.notesSynced?.reparented !== 1) {
  throw new Error(`reparentNode did not update the note JSON: ${JSON.stringify(pt11Reparent.json.notesSynced)}`);
}
const pt11ReparentedNote = await callJson('GET', `${notesBaseUrl}/${pt11GrandchildNote.id}`, undefined, auth);
if (pt11ReparentedNote.status !== 200 || pt11ReparentedNote.json?.note?.parentId !== pt11RootNote.id) {
  throw new Error(`note JSON parentId did not follow reparent: ${pt11ReparentedNote.status} ${pt11ReparentedNote.body}`);
}
const pt11AuditLast = await callJson('GET', `${graphBaseUrl}/audit?limit=10`, undefined, auth);
for (const expectedOp of ['removeNode', 'restoreNode', 'removeEdge', 'reparentNode']) {
  if (!pt11AuditLast.json.entries.some((entry) => entry.op === expectedOp)) {
    throw new Error(`audit journal is missing a ${expectedOp} entry`);
  }
}
const pt11ActorKinds = new Set(pt11AuditLast.json.entries.map((entry) => entry.actor?.kind));
if (pt11ActorKinds.has('agent')) throw new Error('HTTP patches must be audited as the user actor, not agent');
// Cleanup exercises the cascade policy (descendants tombstoned together).
const pt11Cascade = await callJson('POST', `${graphBaseUrl}/patches`, {
  ops: [{ op: 'removeNode', noteId: pt11RootNote.id, confirm: true, policy: 'cascade', reason: 'PT-11 测试清理' }],
}, auth);
if (pt11Cascade.status !== 200) throw new Error(`cascade cleanup failed: ${pt11Cascade.status} ${pt11Cascade.body}`);
if (!pt11Cascade.json.affected?.nodes?.includes(pt11RootNote.id)) throw new Error('cascade did not report the deleted subtree');
if (pt11Cascade.json.notesSynced?.nodes < 2) throw new Error('cascade did not tombstone every descendant note JSON');
const pt11AuditFile = path.join(workspace, uploadedDoc.workspace, 'graph', 'audit.jsonl');
if (!await fsp.stat(pt11AuditFile).then((stat) => stat.isFile()).catch(() => false)) {
  throw new Error('graph/audit.jsonl was not written inside the document workspace');
}
console.log('PT-11 graph mutations/audit/notes tombstones ok');

/* ============ PT-11: bookkeeping file approvals (mint/approve/deny) ======== */
const approvalsBase = `${libraryUrl}/documents/${uploadedDoc.id}/file-approvals`;
const guardedWritePath = `${wsBase}?path=notes/pt11-probe.json`;
// Without an approval the raw file route refuses with the structured 409 body.
const unapprovedBookkeepingWrite = await call('POST', guardedWritePath, Buffer.from('{"probe":true}'), auth);
if (unapprovedBookkeepingWrite.statusCode !== 409) {
  throw new Error(`unapproved bookkeeping write must be 409, got ${unapprovedBookkeepingWrite.statusCode}: ${unapprovedBookkeepingWrite.body()}`);
}
const unapprovedWriteJson = JSON.parse(unapprovedBookkeepingWrite.body());
if (unapprovedWriteJson.code !== 'approval-required' || unapprovedWriteJson.op !== 'write'
  || unapprovedWriteJson.path !== 'notes/pt11-probe.json' || typeof unapprovedWriteJson.hint !== 'string') {
  throw new Error(`approval-required body is wrong: ${unapprovedBookkeepingWrite.body()}`);
}
if (!unapprovedWriteJson.details || unapprovedWriteJson.details.op !== 'write') {
  throw new Error('approval-required details are missing');
}
// Non-bookkeeping paths keep working without any approval.
const plainWrite = await call('POST', `${wsBase}?path=work/pt11-plain.txt`, Buffer.from('plain'), auth);
if (plainWrite.statusCode !== 200) throw new Error(`plain work write must stay approval-free: ${plainWrite.statusCode}`);
// Mint -> pending approval with impact summary.
const mintedWrite = await callJson('POST', approvalsBase, {
  op: 'write',
  path: 'notes/pt11-probe.json',
  bytes: Buffer.byteLength('{"probe":true}'),
}, auth);
if (mintedWrite.status !== 200 || !String(mintedWrite.json?.approval?.approvalId ?? '').startsWith('apr-')) {
  throw new Error(`file approval mint failed: ${mintedWrite.status} ${mintedWrite.body}`);
}
const writeApprovalId = mintedWrite.json.approval.approvalId;
if (mintedWrite.json.approval.status !== 'pending' || mintedWrite.json.approval.summary?.bookkeeping !== true) {
  throw new Error(`minted approval shape is wrong: ${mintedWrite.body}`);
}
const pendingApprovals = await callJson('GET', approvalsBase, undefined, auth);
if (pendingApprovals.status !== 200 || !pendingApprovals.json.approvals.some((approval) => approval.approvalId === writeApprovalId)) {
  throw new Error(`pending approval list failed: ${pendingApprovals.status} ${pendingApprovals.body}`);
}
// A pending (not yet approved) approval cannot be consumed.
const prematureWrite = await call('POST', guardedWritePath, Buffer.from('{"probe":true}'), {
  ...auth,
  'x-pt-approval': writeApprovalId,
});
if (prematureWrite.statusCode !== 409) throw new Error(`unapproved replay must be 409, got ${prematureWrite.statusCode}`);
if (JSON.parse(prematureWrite.body()).code !== 'approval-not-approved') {
  throw new Error(`pending replay code is wrong: ${prematureWrite.body()}`);
}
// Approve -> one-shot grant; replay with X-PT-Approval executes and audits.
const approvedWrite = await callJson('POST', `${approvalsBase}/${writeApprovalId}/approve`, {}, auth);
if (approvedWrite.status !== 200 || approvedWrite.json?.status !== 'approved') {
  throw new Error(`file approval approve failed: ${approvedWrite.status} ${approvedWrite.body}`);
}
const approvedWriteReplay = await call('POST', guardedWritePath, Buffer.from('{"probe":true}'), {
  ...auth,
  'x-pt-approval': writeApprovalId,
});
if (approvedWriteReplay.statusCode !== 200) {
  throw new Error(`approved bookkeeping write must succeed, got ${approvedWriteReplay.statusCode}: ${approvedWriteReplay.body()}`);
}
const probeFile = path.join(workspace, uploadedDoc.workspace, 'notes', 'pt11-probe.json');
if (await fsp.readFile(probeFile, 'utf8') !== '{"probe":true}') throw new Error('approved write did not reach the bookkeeping path');
// One-shot: the same approval cannot be replayed.
const reusedWrite = await call('POST', guardedWritePath, Buffer.from('{"probe":true}'), {
  ...auth,
  'x-pt-approval': writeApprovalId,
});
if (reusedWrite.statusCode !== 409 || JSON.parse(reusedWrite.body()).code !== 'approval-consumed') {
  throw new Error(`reused approval must be 409 approval-consumed: ${reusedWrite.statusCode} ${reusedWrite.body()}`);
}
// Deny: the replay must fail and must not touch the file.
const mintedDeny = await callJson('POST', approvalsBase, { op: 'write', path: 'notes/pt11-denied.json', bytes: 2 }, auth);
const denyApprovalId = mintedDeny.json?.approval?.approvalId;
const deniedDecision = await callJson('POST', `${approvalsBase}/${denyApprovalId}/deny`, {}, auth);
if (deniedDecision.status !== 200 || deniedDecision.json?.status !== 'denied') {
  throw new Error(`file approval deny failed: ${deniedDecision.status} ${deniedDecision.body}`);
}
const deniedReplay = await call('POST', `${wsBase}?path=notes/pt11-denied.json`, Buffer.from('no'), {
  ...auth,
  'x-pt-approval': denyApprovalId,
});
if (deniedReplay.statusCode !== 409 || JSON.parse(deniedReplay.body()).code !== 'approval-denied') {
  throw new Error(`denied replay must be 409 approval-denied: ${deniedReplay.statusCode} ${deniedReplay.body()}`);
}
if (await fsp.stat(path.join(workspace, uploadedDoc.workspace, 'notes', 'pt11-denied.json')).then(() => true).catch(() => false)) {
  throw new Error('a denied write must not create the file');
}
const unknownApprovalDecision = await callJson('POST', `${approvalsBase}/apr-0000000000000000/approve`, {}, auth);
if (unknownApprovalDecision.status !== 404 || unknownApprovalDecision.json?.code !== 'approval-unknown') {
  throw new Error(`unknown approval decision must be 404 approval-unknown: ${unknownApprovalDecision.status} ${unknownApprovalDecision.body}`);
}
// Delete + mkdir go through the same mint/approve/consume flow.
const mintedDelete = await callJson('POST', approvalsBase, { op: 'delete', path: 'notes/pt11-probe.json' }, auth);
const deleteApprovalId = mintedDelete.json?.approval?.approvalId;
if (!deleteApprovalId) throw new Error(`delete approval mint failed: ${mintedDelete.body}`);
// The approval query-string form is accepted as well.
await callJson('POST', `${approvalsBase}/${deleteApprovalId}/approve`, {}, auth);
const approvedDelete = await callJson('DELETE', `${wsBase}?path=notes/pt11-probe.json&approval=${encodeURIComponent(deleteApprovalId)}`, undefined, auth);
if (approvedDelete.status !== 200) throw new Error(`approved bookkeeping delete failed: ${approvedDelete.status} ${approvedDelete.body}`);
if (await fsp.stat(probeFile).then(() => true).catch(() => false)) throw new Error('approved delete did not remove the file');
const mintedMkdir = await callJson('POST', approvalsBase, { op: 'mkdir', path: 'graph/pt11-dir' }, auth);
const mkdirApprovalId = mintedMkdir.json?.approval?.approvalId;
await callJson('POST', `${approvalsBase}/${mkdirApprovalId}/approve`, {}, auth);
const approvedMkdir = await callJson('POST', `${wsBase}/mkdir`, { path: 'graph/pt11-dir' }, { ...auth, 'x-pt-approval': mkdirApprovalId });
if (approvedMkdir.status !== 200) throw new Error(`approved bookkeeping mkdir failed: ${approvedMkdir.status} ${approvedMkdir.body}`);
if (!await fsp.stat(path.join(workspace, uploadedDoc.workspace, 'graph', 'pt11-dir')).then((stat) => stat.isDirectory()).catch(() => false)) {
  throw new Error('approved mkdir did not create the bookkeeping folder');
}
// Executed bookkeeping mutations are audited as user file.* entries.
const fileAudit = await callJson('GET', `${graphBaseUrl}/audit?limit=30`, undefined, auth);
const fileOps = fileAudit.json.entries.filter((entry) => String(entry.op).startsWith('file.'));
for (const expectedOp of ['file.approval.mint', 'file.approval.approve', 'file.approval.deny', 'file.write', 'file.delete', 'file.mkdir']) {
  if (!fileOps.some((entry) => entry.op === expectedOp)) throw new Error(`audit journal is missing ${expectedOp}`);
}
if (fileOps.some((entry) => entry.actor?.kind !== 'user')) throw new Error('file approvals/executions must be audited as user');
if (!fileOps.some((entry) => entry.op === 'file.write' && entry.target?.path === 'notes/pt11-probe.json')) {
  throw new Error('file.write audit entry is missing its target path');
}
console.log('PT-11 file approvals (mint/approve/deny/consume/audit) ok');

/* ============ PT-11: note session archive/unarchive + 503 degradation ====== */
const pt11ArchiveRootCreate = await callJson('POST', notesBaseUrl, { title: 'PT11 归档会话' }, auth);
if (pt11ArchiveRootCreate.status !== 200) throw new Error(`archive note create failed: ${pt11ArchiveRootCreate.status} ${pt11ArchiveRootCreate.body}`);
const pt11ArchiveNote = pt11ArchiveRootCreate.json.note;
const archiveUrl = `${notesBaseUrl}/${pt11ArchiveNote.id}/session/archive`;
const unarchiveUrl = `${notesBaseUrl}/${pt11ArchiveNote.id}/session/unarchive`;
const archiveSessionBefore = await callJson('GET', `${notesBaseUrl}/${pt11ArchiveNote.id}/session`, undefined, auth);
if (archiveSessionBefore.status !== 200 || archiveSessionBefore.json?.session?.archived !== false) {
  throw new Error(`session archived state should start false: ${archiveSessionBefore.status} ${archiveSessionBefore.body}`);
}
const archived = await callJson('POST', archiveUrl, { stopActivity: true }, auth);
if (archived.status !== 200 || archived.json?.archived !== true) {
  throw new Error(`note session archive failed: ${archived.status} ${archived.body}`);
}
if (!Array.isArray(archived.json.archivedSessionIds) || !archived.json.archivedSessionIds.includes(pt11ArchiveNote.sessionId)) {
  throw new Error(`archive response misses archivedSessionIds: ${archived.body}`);
}
if (workspaceControllerState.calls.at(-1)?.request?.stopActivity !== true) {
  throw new Error('stopActivity was not forwarded to workspaceController.archiveSession');
}
const archivedState = await callJson('GET', `${notesBaseUrl}/${pt11ArchiveNote.id}/session`, undefined, auth);
if (archivedState.json?.session?.archived !== true) {
  throw new Error(`GET /session must report archived=true: ${archivedState.status} ${archivedState.body}`);
}
const archiveAudit = await callJson('GET', `${graphBaseUrl}/audit?limit=20&nodeId=${encodeURIComponent(pt11ArchiveNote.id)}`, undefined, auth);
if (!archiveAudit.json.entries.some((entry) => entry.op === 'session.archive')) {
  throw new Error('session archive was not audited');
}
const unarchived = await callJson('POST', unarchiveUrl, {}, auth);
if (unarchived.status !== 200 || unarchived.json?.archived !== false) {
  throw new Error(`note session unarchive failed: ${unarchived.status} ${unarchived.body}`);
}
const unarchivedState = await callJson('GET', `${notesBaseUrl}/${pt11ArchiveNote.id}/session`, undefined, auth);
if (unarchivedState.json?.session?.archived !== false) {
  throw new Error('GET /session must report archived=false after unarchive');
}
const unarchiveAudit = await callJson('GET', `${graphBaseUrl}/audit?limit=20&nodeId=${encodeURIComponent(pt11ArchiveNote.id)}`, undefined, auth);
if (!unarchiveAudit.json.entries.some((entry) => entry.op === 'session.unarchive')) {
  throw new Error('session unarchive was not audited');
}
// A running-work refusal maps to 409 session-active with the Host activity.
workspaceControllerState.failCode = 'workspace/session-active';
const activeArchive = await callJson('POST', archiveUrl, {}, auth);
if (activeArchive.status !== 409 || activeArchive.json?.code !== 'session-active') {
  throw new Error(`session-active archive must be 409 session-active: ${activeArchive.status} ${activeArchive.body}`);
}
if (!activeArchive.json.details?.activity) throw new Error('session-active details.activity is missing');
// stopActivity:true forwards the stop request and succeeds once the fake allows it.
workspaceControllerState.failCode = null;
const stoppedArchive = await callJson('POST', archiveUrl, { stopActivity: true }, auth);
if (stoppedArchive.status !== 200) throw new Error(`stopActivity archive failed: ${stoppedArchive.status} ${stoppedArchive.body}`);
if (workspaceControllerState.calls.at(-1)?.request?.stopActivity !== true) {
  throw new Error('the stopActivity request was not propagated');
}
// Missing Host service degrades to a structured 503 (no crash, no local delete);
// with no readable archive set either, GET /session reports archived:null.
workspaceControllerHost = null;
workspaceRegistryHost = null;
const unavailableArchive = await callJson('POST', archiveUrl, {}, auth);
if (unavailableArchive.status !== 503 || unavailableArchive.json?.code !== 'session-api-unavailable') {
  throw new Error(`missing workspaceController must be 503 session-api-unavailable: ${unavailableArchive.status} ${unavailableArchive.body}`);
}
const unavailableGet = await callJson('GET', `${notesBaseUrl}/${pt11ArchiveNote.id}/session`, undefined, auth);
if (unavailableGet.status !== 200 || unavailableGet.json?.session?.archived !== null) {
  throw new Error(`GET /session archived must degrade to null without the registry: ${unavailableGet.status} ${unavailableGet.body}`);
}
workspaceControllerHost = fakeWorkspaceController();
workspaceRegistryHost = workspaceRegistryService;
// Restore the deterministic state for any later assertion.
await callJson('POST', unarchiveUrl, {}, auth).catch(() => {});
console.log('PT-11 note session archive/unarchive + 503 degradation ok');

/* ============ PT-12: notes archived metadata (list roots+nodes, detail) ===== */
// `archived` is a read-only field derived from the Host workspaceRegistry archive
// set: one registry read decorates a whole list response (roots + their nodes)
// and the detail note. A reduced Host composition (no registry / no readable
// archive set) reports archived:false instead of failing the request, and the
// derived flag is never persisted into the note JSON.
function collectListedNotes(json) {
  const notes = [];
  for (const root of Array.isArray(json?.roots) ? json.roots : []) {
    notes.push(root);
    if (Array.isArray(root.nodes)) notes.push(...root.nodes);
  }
  return notes;
}
const pt12RootCreate = await callJson('POST', notesBaseUrl, { title: 'PT12 归档元数据根', seed: { quote: 'PT12 archived meta' } }, auth);
if (pt12RootCreate.status !== 200) throw new Error(`PT12 archived root create failed: ${pt12RootCreate.status} ${pt12RootCreate.body}`);
const pt12RootNote = pt12RootCreate.json.note;
const pt12ChildCreate = await callJson('POST', notesBaseUrl, {
  rootId: pt12RootNote.id,
  parentId: pt12RootNote.id,
  title: 'PT12 归档元数据子节点',
  seed: { quote: 'PT12 archived child' },
}, auth);
if (pt12ChildCreate.status !== 200) throw new Error(`PT12 archived child create failed: ${pt12ChildCreate.status} ${pt12ChildCreate.body}`);
const pt12ChildNote = pt12ChildCreate.json.note;
// Negative: nothing archived -> every listed root/child note reports archived:false
// (a real boolean, not a missing field) and the list reads the archive set once.
workspaceRegistryReads = 0;
const pt12ListBefore = await callJson('GET', notesBaseUrl, undefined, auth);
if (pt12ListBefore.status !== 200) throw new Error(`PT12 notes list failed: ${pt12ListBefore.status} ${pt12ListBefore.body}`);
if (workspaceRegistryReads !== 1) throw new Error(`the notes list must read the archive set once, got ${workspaceRegistryReads} reads`);
const pt12NotesBefore = collectListedNotes(pt12ListBefore.json);
if (!pt12NotesBefore.length) throw new Error('PT12 notes list is empty');
const pt12WrongBefore = pt12NotesBefore.filter((note) => note.archived !== false);
if (pt12WrongBefore.length) throw new Error(`every note must start archived:false: ${JSON.stringify(pt12WrongBefore.map((note) => [note.id, note.archived]))}`);
const pt12RootListedBefore = pt12NotesBefore.find((note) => note.id === pt12RootNote.id);
const pt12ChildListedBefore = pt12NotesBefore.find((note) => note.id === pt12ChildNote.id);
if (!pt12RootListedBefore || !pt12ChildListedBefore) throw new Error('PT12 notes are missing from the list');
if (pt12RootListedBefore.archived !== false || pt12ChildListedBefore.archived !== false) {
  throw new Error(`PT12 list nodes must start archived:false: ${JSON.stringify([pt12RootListedBefore.archived, pt12ChildListedBefore.archived])}`);
}
workspaceRegistryReads = 0;
const pt12DetailBefore = await callJson('GET', `${notesBaseUrl}/${pt12ChildNote.id}`, undefined, auth);
if (pt12DetailBefore.status !== 200 || pt12DetailBefore.json?.note?.archived !== false) {
  throw new Error(`note detail must report archived:false: ${pt12DetailBefore.status} ${pt12DetailBefore.body}`);
}
if (workspaceRegistryReads !== 1) throw new Error(`the note detail must read the archive set once, got ${workspaceRegistryReads} reads`);
const pt12RootDetailBefore = await callJson('GET', `${notesBaseUrl}/${pt12RootNote.id}`, undefined, auth);
if (pt12RootDetailBefore.status !== 200 || pt12RootDetailBefore.json?.note?.archived !== false) {
  throw new Error(`root detail must report archived:false: ${pt12RootDetailBefore.status} ${pt12RootDetailBefore.body}`);
}
// Positive: the fake Host archive set is the single source of truth for the
// derived flag (read-only projection; nothing is written to the note JSON).
workspaceControllerState.archivedSessionIds.push(String(pt12ChildNote.sessionId));
const pt12ListArchived = await callJson('GET', notesBaseUrl, undefined, auth);
if (pt12ListArchived.status !== 200) throw new Error(`PT12 archived notes list failed: ${pt12ListArchived.status} ${pt12ListArchived.body}`);
const pt12NotesArchived = collectListedNotes(pt12ListArchived.json);
const pt12RootListedAfter = pt12NotesArchived.find((note) => note.id === pt12RootNote.id);
const pt12ChildListedAfter = pt12NotesArchived.find((note) => note.id === pt12ChildNote.id);
if (pt12RootListedAfter?.archived !== false) throw new Error('an unarchived root must stay archived:false next to an archived child');
if (pt12ChildListedAfter?.archived !== true) throw new Error(`an archived child must be archived:true in the list: ${JSON.stringify(pt12ChildListedAfter)}`);
const pt12ListArchivedIncl = await callJson('GET', `${notesBaseUrl}?includeDeleted=1`, undefined, auth);
if (pt12ListArchivedIncl.status !== 200) throw new Error(`PT12 includeDeleted=1 notes list failed: ${pt12ListArchivedIncl.status}`);
const pt12ChildListedIncl = collectListedNotes(pt12ListArchivedIncl.json).find((note) => note.id === pt12ChildNote.id);
if (pt12ChildListedIncl?.archived !== true) throw new Error('the archived flag must survive includeDeleted=1');
const pt12DetailArchived = await callJson('GET', `${notesBaseUrl}/${pt12ChildNote.id}`, undefined, auth);
if (pt12DetailArchived.status !== 200 || pt12DetailArchived.json?.note?.archived !== true) {
  throw new Error(`archived detail must report archived:true: ${pt12DetailArchived.status} ${pt12DetailArchived.body}`);
}
const pt12RootDetailArchived = await callJson('GET', `${notesBaseUrl}/${pt12RootNote.id}`, undefined, auth);
if (pt12RootDetailArchived.status !== 200 || pt12RootDetailArchived.json?.note?.archived !== false) {
  throw new Error(`unarchived root detail must report archived:false: ${pt12RootDetailArchived.status}`);
}
const pt12RootDetailChild = (pt12RootDetailArchived.json?.note?.nodes ?? []).find((node) => node.id === pt12ChildNote.id);
if (pt12RootDetailChild?.archived !== true) throw new Error('root detail children must carry the derived archived flag');
const pt12ChildFile = JSON.parse(await fsp.readFile(
  path.join(workspace, uploadedDoc.workspace, 'notes', pt12RootNote.id, 'nodes', `${pt12ChildNote.id}.json`),
  'utf8',
));
if (Object.hasOwn(pt12ChildFile, 'archived')) throw new Error('archived must stay a derived field, not be persisted into the note JSON');
// Missing Host service -> list/detail still 200 with archived:false (no 500).
workspaceRegistryHost = null;
const pt12ListNoRegistry = await callJson('GET', notesBaseUrl, undefined, auth);
if (pt12ListNoRegistry.status !== 200) throw new Error(`notes list without the registry must stay 200, got ${pt12ListNoRegistry.status} ${pt12ListNoRegistry.body}`);
const pt12WrongNoRegistry = collectListedNotes(pt12ListNoRegistry.json).filter((note) => note.archived !== false);
if (pt12WrongNoRegistry.length) throw new Error(`missing registry must read archived:false: ${JSON.stringify(pt12WrongNoRegistry.map((note) => [note.id, note.archived]))}`);
const pt12DetailNoRegistry = await callJson('GET', `${notesBaseUrl}/${pt12ChildNote.id}`, undefined, auth);
if (pt12DetailNoRegistry.status !== 200 || pt12DetailNoRegistry.json?.note?.archived !== false) {
  throw new Error(`note detail without the registry must stay 200 archived:false: ${pt12DetailNoRegistry.status} ${pt12DetailNoRegistry.body}`);
}
// A registry object without a readable archive set behaves the same (no throw).
workspaceRegistryHost = {};
const pt12ListNoArchiveSet = await callJson('GET', notesBaseUrl, undefined, auth);
if (pt12ListNoArchiveSet.status !== 200) throw new Error(`notes list without an archive set must stay 200, got ${pt12ListNoArchiveSet.status}`);
const pt12WrongNoArchiveSet = collectListedNotes(pt12ListNoArchiveSet.json).filter((note) => note.archived !== false);
if (pt12WrongNoArchiveSet.length) throw new Error('an unreadable archive set must read archived:false');
workspaceRegistryHost = workspaceRegistryService;
// Restore the deterministic Host state for any later assertion.
workspaceControllerState.archivedSessionIds = workspaceControllerState.archivedSessionIds
  .filter((id) => id !== String(pt12ChildNote.sessionId));
console.log('PT-12 notes archived metadata (list roots+nodes, detail, single registry read, missing registry -> false) ok');

// B6: document-level public evidence tree (shared by all notes of the document).
const evidenceBaseUrl = `${libraryUrl}/documents/${uploadedDoc.id}/evidence`;
const evidenceAdd = await callJson('POST', evidenceBaseUrl, {
  kind: 'quote',
  title: 'B6 quote',
  text: 'RLHF typically begins by SFT.',
  tags: ['rlhf', 'quote'],
  noteId: noteRoot.id,
  source: { noteId: noteRoot.id, quote: 'RLHF typically begins by SFT.' },
}, auth);
if (evidenceAdd.status !== 200 || !evidenceAdd.json.id?.startsWith('ev_') || evidenceAdd.json.hash?.length !== 64) {
  throw new Error(`evidence add failed: ${evidenceAdd.status} ${evidenceAdd.body}`);
}
const evidenceId = evidenceAdd.json.id;
const evidenceDedupe = await callJson('POST', evidenceBaseUrl, { kind: 'quote', text: 'RLHF typically begins by SFT.' }, auth);
if (evidenceDedupe.json.id !== evidenceId || evidenceDedupe.json.deduped !== true) throw new Error('evidence add is not idempotent');
const evidenceList = await callJson('GET', evidenceBaseUrl, undefined, auth);
if (evidenceList.status !== 200 || evidenceList.json.evidence?.counts?.entries !== 1) throw new Error(`evidence list failed: ${evidenceList.status} ${evidenceList.body}`);
const evidenceGet = await callJson('GET', `${evidenceBaseUrl}/${evidenceId}`, undefined, auth);
if (evidenceGet.status !== 200 || !String(evidenceGet.json.blob?.text || '').includes('RLHF')) throw new Error('evidence get/blob failed');
const evidenceQuery = await callJson('GET', `${evidenceBaseUrl}/query?query=rlhf&tags=quote`, undefined, auth);
if (evidenceQuery.status !== 200 || !evidenceQuery.json.items?.some((item) => item.id === evidenceId)) throw new Error('evidence query failed');
const evidenceLink = await callJson('POST', `${evidenceBaseUrl}/links`, { evidenceId, noteId: noteChild.id, relation: 'cited-by' }, auth);
if (evidenceLink.status !== 200 || evidenceLink.json.ok !== true) throw new Error('evidence link failed');
const evidenceExport = await callJson('GET', `${evidenceBaseUrl}/export`, undefined, auth);
if (evidenceExport.status !== 200 || !evidenceExport.json.tree?.entries?.[evidenceId]) throw new Error('evidence export failed');
const evidenceBadKind = await callJson('POST', evidenceBaseUrl, { kind: 'wat', text: 'x' }, auth);
if (evidenceBadKind.status !== 400) throw new Error(`invalid evidence kind must be 400, got ${evidenceBadKind.status}`);
const evidenceTooLarge = await callJson('POST', evidenceBaseUrl, { kind: 'quote', text: 'x'.repeat(600 * 1024) }, auth);
if (evidenceTooLarge.status !== 413) throw new Error(`oversized evidence must be 413, got ${evidenceTooLarge.status}`);
const evidenceMissing = await callJson('GET', `${evidenceBaseUrl}/ev_0000000000000000`, undefined, auth);
if (evidenceMissing.status !== 404) throw new Error(`unknown evidence must be 404, got ${evidenceMissing.status}`);
const evidenceUnauthorized = await call('GET', evidenceBaseUrl, null);
if (evidenceUnauthorized.statusCode !== 401) throw new Error(`unauthenticated evidence must be 401, got ${evidenceUnauthorized.statusCode}`);
const evidenceTreeExists = await fsp.stat(path.join(workspace, uploadedDoc.workspace, 'evidence', 'tree.json')).then(() => true).catch(() => false);
if (!evidenceTreeExists) throw new Error('evidence tree.json was not created inside the document workspace');
const evidenceBlobExists = await fsp.stat(path.join(workspace, uploadedDoc.workspace, 'evidence', 'blobs', evidenceAdd.json.hash)).then(() => true).catch(() => false);
if (!evidenceBlobExists) throw new Error('evidence blob was not content-addressed on disk');
// Binary evidence must be base64 on read; HTTP base64 bodies are accepted too.
const binaryEvidence = await callJson('POST', evidenceBaseUrl, { kind: 'file', title: 'source pdf', path: 'source/source.pdf' }, auth);
if (binaryEvidence.status !== 200) throw new Error(`binary evidence add failed: ${binaryEvidence.status} ${binaryEvidence.body}`);
const binaryEvidenceGet = await callJson('GET', `${evidenceBaseUrl}/${binaryEvidence.json.id}`, undefined, auth);
if (binaryEvidenceGet.status !== 200 || binaryEvidenceGet.json.blob?.encoding !== 'base64') {
  throw new Error(`binary evidence must use base64: ${binaryEvidenceGet.status} ${binaryEvidenceGet.body}`);
}
const sourceSize = await fsp.stat(path.join(workspace, uploadedDoc.workspace, 'source', 'source.pdf')).then((stat) => stat.size);
if (binaryEvidenceGet.json.blob.bytes !== sourceSize) throw new Error('binary evidence size mismatch');
const decodedBinary = Buffer.from(binaryEvidenceGet.json.blob.text, 'base64');
if (decodedBinary.subarray(0, 4).toString('utf8') !== '%PDF') throw new Error('binary evidence base64 payload is not the source PDF');
const base64Evidence = await callJson('POST', evidenceBaseUrl, { kind: 'quote', title: 'base64 body', base64: Buffer.from('from base64 body').toString('base64') }, auth);
if (base64Evidence.status !== 200) throw new Error(`base64 evidence add failed: ${base64Evidence.status}`);
const base64Get = await callJson('GET', `${evidenceBaseUrl}/${base64Evidence.json.id}`, undefined, auth);
if (base64Get.json.blob?.text !== 'from base64 body') throw new Error('base64 evidence body was not stored correctly');
console.log('evidence binary/base64 ok');
console.log('evidence add/dedupe/list/get/query/link/export/negative ok');


// POST /api/jobs with docId: the job must carry and persist the library link.
// The mocked subprocess throws, so the job fails fast without any LLM call.
async function waitJobTerminal(jobId) {
  let state = null;
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const polled = await callJson('GET', `/paper-translator/api/jobs/${jobId}`);
    state = polled.json.job;
    if (['completed', 'failed', 'cancelled'].includes(state?.status)) return state;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`job ${jobId} did not settle (last status ${state?.status})`);
}

const docJobRes = await callJson('POST', '/paper-translator/api/jobs', { docId: importedDoc.id, targetLang: 'en' });
if (docJobRes.status !== 200 || !docJobRes.json.job) throw new Error(`docId job create failed: ${docJobRes.status} ${docJobRes.body}`);
const docJob = docJobRes.json.job;
if (docJob.docId !== importedDoc.id) throw new Error(`job docId is ${docJob.docId}, expected ${importedDoc.id}`);
const docJobState = await waitJobTerminal(docJob.id);
if (!['failed', 'cancelled'].includes(docJobState.status)) {
  throw new Error(`mocked subprocess job should fail fast, got ${docJobState.status}`);
}
// PT-04 ready semantics (contract §1): a failed job is never readable, never
// exposes a quality gate, and settles into the terminal `failed` phase.
if (docJobState.translationReady !== false || docJobState.compareReady !== false || docJobState.alignmentReady !== false) {
  throw new Error(
    `failed job ready flags are wrong: translationReady=${docJobState.translationReady} ` +
    `compareReady=${docJobState.compareReady} alignmentReady=${docJobState.alignmentReady}`,
  );
}
if (docJobState.phase !== 'failed') throw new Error(`failed job phase is ${docJobState.phase}, expected failed`);
if (docJobState.qualityGate !== null && docJobState.qualityGate !== undefined) {
  throw new Error(`failed job must not expose a quality gate: ${JSON.stringify(docJobState.qualityGate)}`);
}
const alignV2Missing = await callJson('GET', `/paper-translator/api/jobs/${docJob.id}/alignment-v2`);
if (alignV2Missing.status !== 404) throw new Error(`alignment-v2 for a failed job must be 404, got ${alignV2Missing.status}`);
const compareMissing = await callJson('GET', `/paper-translator/api/jobs/${docJob.id}/compare-model`);
if (compareMissing.status !== 409 && compareMissing.status !== 404) {
  throw new Error(`compare-model for a failed job must be 404/409, got ${compareMissing.status}`);
}
const unknownCompare = await callJson('GET', '/paper-translator/api/jobs/paper-000000000000/compare-model');
if (unknownCompare.status !== 404) throw new Error(`unknown compare-model job must be 404, got ${unknownCompare.status}`);
// PT-06 §1: /reader is the single ReaderModelV2 entry; failed/unknown jobs must
// never fabricate a reader model.
const readerMissing = await callJson('GET', `/paper-translator/api/jobs/${docJob.id}/reader`);
if (readerMissing.status !== 404 && readerMissing.status !== 409) {
  throw new Error(`reader for a failed job must be 404/409, got ${readerMissing.status}`);
}
const unknownReader = await callJson('GET', '/paper-translator/api/jobs/paper-000000000000/reader');
if (unknownReader.status !== 404) throw new Error(`unknown reader job must be 404, got ${unknownReader.status}`);
if (docJobState.docId !== importedDoc.id) throw new Error('job docId was not persisted to job.json');
const pathJobRes = await callJson('POST', '/paper-translator/api/jobs', { path: 'arxiv_attention.pdf', targetLang: 'en' });
if (pathJobRes.status !== 200 || pathJobRes.json.job.docId !== importedDoc.id) {
  throw new Error(`path-based job did not record the matching docId: ${pathJobRes.status} ${pathJobRes.body}`);
}
const pathJobState = await waitJobTerminal(pathJobRes.json.job.id);
if (!['failed', 'cancelled'].includes(pathJobState.status)) throw new Error('path-based mocked job did not fail fast');
// T5 contract §3: maxTerms=0/omitted means "the model decides"; explicit values
// keep the legacy 4-64 soft-cap semantics (never a hard backend cap).
async function createJobWithMaxTerms(payload) {
  const created = await callJson('POST', '/paper-translator/api/jobs', { path: 'arxiv_attention.pdf', ...payload });
  if (created.status !== 200 || !created.json?.job) throw new Error(`maxTerms job create failed: ${created.status} ${created.body}`);
  const settled = await waitJobTerminal(created.json.job.id);
  await callJson('DELETE', `/paper-translator/api/jobs/${created.json.job.id}`);
  return settled;
}
const termBudgetChecks = [
  await createJobWithMaxTerms({ maxTerms: 0 }),
  await createJobWithMaxTerms({}),
  await createJobWithMaxTerms({ maxTerms: 2 }),
  await createJobWithMaxTerms({ maxTerms: 100 }),
  await createJobWithMaxTerms({ maxTerms: 12 }),
];
const expectedBudgets = [0, 0, 4, 64, 12];
termBudgetChecks.forEach((state, index) => {
  if (state.maxTerms !== expectedBudgets[index]) {
    throw new Error(`maxTerms normalization: requested/case ${index} -> ${state.maxTerms}, expected ${expectedBudgets[index]}`);
  }
});
console.log('maxTerms normalization ok', termBudgetChecks.map((state) => state.maxTerms).join(','));
const unknownDocJob = await callJson('POST', '/paper-translator/api/jobs', { docId: 'doc-000000000000' });
if (unknownDocJob.status !== 404) throw new Error(`unknown docId job must be 404, got ${unknownDocJob.status}`);
console.log('job docId create/persist/path-match', docJob.id, pathJobRes.json.job.id, 'unknown status', unknownDocJob.status);

// A doc with a finished/failed job now reports failed translation status.
const libraryWithJobs = await callJson('GET', libraryUrl);
const importedListDoc = libraryWithJobs.json.library.documents.find((item) => item.id === importedDoc.id);
if (importedListDoc.status !== 'failed') throw new Error(`imported document status is ${importedListDoc.status}, expected failed`);
if (importedListDoc.translation?.jobId == null) throw new Error('failed document misses its translation summary');
console.log('library status after failed jobs', importedListDoc.status, importedListDoc.translation.status);

/* -------------------------------- B7: per-job delete (queue history cleanup) */
async function waitJobStatus(jobId, statuses) {
  let state = null;
  for (let attempt = 0; attempt < 400; attempt += 1) {
    const polled = await callJson('GET', `/paper-translator/api/jobs/${jobId}`);
    state = polled.json?.job;
    if (statuses.includes(state?.status)) return state;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`job ${jobId} never reached ${statuses.join('/')} (last ${state?.status})`);
}

const deleteUnknownJob = await callJson('DELETE', '/paper-translator/api/jobs/paper-doesnotexist');
if (deleteUnknownJob.status !== 404) throw new Error(`deleting an unknown job must be 404, got ${deleteUnknownJob.status}`);

// Settled (failed) job: remove the record and its directory; a queued persist
// must never recreate the directory afterwards.
const deletableJobId = docJob.id;
const deletableDir = path.join(workspace, '.dsh-paper-translator', 'jobs', deletableJobId);
await fsp.access(deletableDir); // the failed job left a directory behind
const deleteSettled = await callJson('DELETE', `/paper-translator/api/jobs/${deletableJobId}`);
if (deleteSettled.status !== 200 || deleteSettled.json.ok !== true || deleteSettled.json.removed?.id !== deletableJobId) {
  throw new Error(`settled job delete failed: ${deleteSettled.status} ${deleteSettled.body}`);
}
const deletedJobGet = await callJson('GET', `/paper-translator/api/jobs/${deletableJobId}`);
if (deletedJobGet.status !== 404) throw new Error(`deleted job must be 404, got ${deletedJobGet.status}`);
const jobsAfterDelete = await callJson('GET', '/paper-translator/api/jobs');
if (jobsAfterDelete.json.jobs.some((job) => job.id === deletableJobId)) throw new Error('deleted job is still listed');
await new Promise((resolve) => setTimeout(resolve, 150));
const recreated = await fsp.access(deletableDir).then(() => true).catch(() => false);
if (recreated) throw new Error('deleted job directory was recreated by a queued persist');
const deleteAgain = await callJson('DELETE', `/paper-translator/api/jobs/${deletableJobId}`);
if (deleteAgain.status !== 404) throw new Error(`re-deleting a job must be 404, got ${deleteAgain.status}`);
console.log('job DELETE settled + directory cleanup ok');

// Batch entry referencing the deleted job: jobId becomes null, sourcePath stays
// (so the batch can still be resumed) and the batch is reported in `removed`.
const batchCreate = await callJson('POST', '/paper-translator/api/batches', { paths: ['arxiv_attention.pdf'] });
if (batchCreate.status !== 200 || !batchCreate.json?.batch?.id) throw new Error(`batch create for delete test failed: ${batchCreate.status} ${batchCreate.body}`);
const deleteTestBatchId = batchCreate.json.batch.id;
const deleteBatchFile = path.join(workspace, '.dsh-paper-translator', 'batches', `${deleteTestBatchId}.json`);
const batchBefore = JSON.parse(await fsp.readFile(deleteBatchFile, 'utf8'));
const batchJobId = batchBefore.entries?.[0]?.jobId;
if (!batchJobId) throw new Error('batch entry has no jobId before delete');
await waitJobTerminal(batchJobId);
const deleteBatchJob = await callJson('DELETE', `/paper-translator/api/jobs/${batchJobId}`);
if (deleteBatchJob.status !== 200) throw new Error(`batch job delete failed: ${deleteBatchJob.status} ${deleteBatchJob.body}`);
if (!Array.isArray(deleteBatchJob.json.removed?.batchIds) || !deleteBatchJob.json.removed.batchIds.includes(deleteTestBatchId)) {
  throw new Error(`removed.batchIds is wrong: ${deleteBatchJob.body}`);
}
const batchAfter = JSON.parse(await fsp.readFile(deleteBatchFile, 'utf8'));
if (batchAfter.entries[0].jobId !== null) throw new Error('batch entry jobId was not cleared');
if (batchAfter.entries[0].sourcePath !== 'arxiv_attention.pdf') throw new Error('batch entry sourcePath was lost');
const batchDetailAfter = await callJson('GET', `/paper-translator/api/batches/${deleteTestBatchId}`);
if (batchDetailAfter.status !== 200) throw new Error(`batch detail after delete failed: ${batchDetailAfter.status}`);
const batchJobDirGone = await fsp.access(path.join(workspace, '.dsh-paper-translator', 'jobs', batchJobId)).then(() => true).catch(() => false);
if (batchJobDirGone) throw new Error('batch job directory was not removed');
console.log('job DELETE batch ref cleared', deleteTestBatchId);

// queued/running jobs are rejected with 409 until cancelled; after cancellation
// the settled record can be deleted normally.
holdNewJobs = true;
const runningJobRes = await callJson('POST', '/paper-translator/api/jobs', { path: 'arxiv_attention.pdf' });
if (runningJobRes.status !== 200) throw new Error(`held job create failed: ${runningJobRes.status} ${runningJobRes.body}`);
const runningJobId = runningJobRes.json.job.id;
// A different source file: since WORKBENCH-UX-03 the duplicate guard rejects a
// second live job for the same document/sourcePath.
const queuedJobRes = await callJson('POST', '/paper-translator/api/jobs', { path: 'path-dup.pdf' });
if (queuedJobRes.status !== 200) throw new Error(`queued job create failed: ${queuedJobRes.status} ${queuedJobRes.body}`);
const queuedJobId = queuedJobRes.json.job.id;
await waitJobStatus(runningJobId, ['running']);
await waitJobStatus(queuedJobId, ['queued']);
const deleteRunning = await callJson('DELETE', `/paper-translator/api/jobs/${runningJobId}`);
if (deleteRunning.status !== 409 || !String(deleteRunning.json?.error ?? '').includes('cancel')) {
  throw new Error(`deleting a running job must be 409 "cancel it before deleting", got ${deleteRunning.status} ${deleteRunning.body}`);
}
const deleteQueued = await callJson('DELETE', `/paper-translator/api/jobs/${queuedJobId}`);
if (deleteQueued.status !== 409 || !String(deleteQueued.json?.error ?? '').includes('cancel')) {
  throw new Error(`deleting a queued job must be 409 "cancel it before deleting", got ${deleteQueued.status} ${deleteQueued.body}`);
}
await callJson('POST', `/paper-translator/api/jobs/${queuedJobId}/cancel`);
await callJson('POST', `/paper-translator/api/jobs/${runningJobId}/cancel`);
holdNewJobs = false;
for (const release of heldPythonResolvers.splice(0)) release();
const runningSettled = await waitJobTerminal(runningJobId);
const queuedSettled = await waitJobTerminal(queuedJobId);
if (runningSettled.status !== 'cancelled' || queuedSettled.status !== 'cancelled') {
  throw new Error(`cancelled jobs settled as ${runningSettled.status}/${queuedSettled.status}`);
}
const deleteCancelled = await callJson('DELETE', `/paper-translator/api/jobs/${runningJobId}`);
if (deleteCancelled.status !== 200) throw new Error(`deleting a cancelled job failed: ${deleteCancelled.status} ${deleteCancelled.body}`);
const deleteQueuedSettled = await callJson('DELETE', `/paper-translator/api/jobs/${queuedJobId}`);
if (deleteQueuedSettled.status !== 200) throw new Error(`deleting a cancelled queued job failed: ${deleteQueuedSettled.status}`);
console.log('job DELETE running/queued 409 + cancel-then-delete ok');

/* ------------- WORKBENCH-UX-03: duplicate-translation 409 idempotency guard */
// The console and the workbench can both press "translate" for the same paper:
// the host must keep exactly one queued/running job and answer the duplicate with
// 409 + existingJobId. Settled jobs must never block retry / batch resume.
const createTranslation = (payload) => callJson('POST', '/paper-translator/api/jobs', payload, auth);
holdNewJobs = true;
const guardFirstDocJob = await createTranslation({ docId: importedDoc.id, targetLang: 'en' });
if (guardFirstDocJob.status !== 200) throw new Error(`guard first job create failed: ${guardFirstDocJob.status} ${guardFirstDocJob.body}`);
const guardFirstDocJobId = guardFirstDocJob.json.job.id;
await waitJobStatus(guardFirstDocJobId, ['running']);

// 1) same docId while running -> 409 with the existing job id.
const guardDuplicateDoc = await createTranslation({ docId: importedDoc.id, targetLang: 'en' });
if (guardDuplicateDoc.status !== 409) throw new Error(`duplicate docId must be 409, got ${guardDuplicateDoc.status} ${guardDuplicateDoc.body}`);
if (guardDuplicateDoc.json.ok !== false) throw new Error('duplicate 409 body must be {ok:false}');
if (guardDuplicateDoc.json.error !== 'a translation for this document is already running') {
  throw new Error(`duplicate 409 error is ${JSON.stringify(guardDuplicateDoc.json.error)}`);
}
if (guardDuplicateDoc.json.existingJobId !== guardFirstDocJobId) {
  throw new Error(`duplicate 409 existingJobId is ${guardDuplicateDoc.json.existingJobId}, expected ${guardFirstDocJobId}`);
}

// 2) path-based request resolving to the same library document -> also 409.
const guardDuplicateViaPath = await createTranslation({ path: 'arxiv_attention.pdf' });
if (guardDuplicateViaPath.status !== 409 || guardDuplicateViaPath.json.existingJobId !== guardFirstDocJobId) {
  throw new Error(`path-based duplicate must be 409 with the doc job, got ${guardDuplicateViaPath.status} ${guardDuplicateViaPath.body}`);
}

// 3) same resolved sourcePath without a library document -> 409 by sourcePath.
const guardPathJob = await createTranslation({ path: 'path-dup.pdf' });
if (guardPathJob.status !== 200) throw new Error(`path-dup first job failed: ${guardPathJob.status} ${guardPathJob.body}`);
const guardPathJobId = guardPathJob.json.job.id;
await waitJobStatus(guardPathJobId, ['queued']);
const guardDuplicatePath = await createTranslation({ path: 'path-dup.pdf' });
if (guardDuplicatePath.status !== 409 || guardDuplicatePath.json.existingJobId !== guardPathJobId) {
  throw new Error(`duplicate sourcePath must be 409 with the queued job, got ${guardDuplicatePath.status} ${guardDuplicatePath.body}`);
}

// 4) a different document is still allowed while another job is running.
const guardOtherDocJob = await createTranslation({ docId: uploadedDoc.id, targetLang: 'en' });
if (guardOtherDocJob.status !== 200) throw new Error(`a different document must be allowed: ${guardOtherDocJob.status} ${guardOtherDocJob.body}`);
const guardOtherDocJobId = guardOtherDocJob.json.job.id;
// Host-side library<->job join: the document status is derived from the live
// jobs map (no second state) and is recomputed on every GET /api/library.
const libraryWhileRunning = await callJson('GET', libraryUrl);
const uploadedWhileRunning = libraryWhileRunning.json.library.documents.find((item) => item.id === uploadedDoc.id);
if (uploadedWhileRunning?.status !== 'running') {
  throw new Error(`a queued/running job must make the document status running, got ${uploadedWhileRunning?.status}`);
}

// 5) cancel + settle closes the lifecycle: the same document may be queued again.
for (const jobId of [guardFirstDocJobId, guardPathJobId, guardOtherDocJobId]) {
  const cancelled = await callJson('POST', `/paper-translator/api/jobs/${jobId}/cancel`);
  if (cancelled.status !== 200) throw new Error(`guard cancel failed for ${jobId}: ${cancelled.status} ${cancelled.body}`);
}
// Cancelling the only job of a document must drop it back to untranslated.
const libraryAfterCancel = await callJson('GET', libraryUrl);
const uploadedAfterCancel = libraryAfterCancel.json.library.documents.find((item) => item.id === uploadedDoc.id);
if (uploadedAfterCancel?.status !== 'untranslated') {
  throw new Error(`cancelled job must recompute the document status to untranslated, got ${uploadedAfterCancel?.status}`);
}
holdNewJobs = false;
for (const release of heldPythonResolvers.splice(0)) release();
await waitJobTerminal(guardFirstDocJobId);
await waitJobTerminal(guardPathJobId);
await waitJobTerminal(guardOtherDocJobId);
holdNewJobs = true;
const guardRetryDocJob = await createTranslation({ docId: importedDoc.id, targetLang: 'zh-CN' });
if (guardRetryDocJob.status !== 200) throw new Error(`re-translation after settle must be 200, got ${guardRetryDocJob.status} ${guardRetryDocJob.body}`);
const guardRetryPathJob = await createTranslation({ path: 'path-dup.pdf' });
if (guardRetryPathJob.status !== 200) throw new Error(`path retry after settle must be 200, got ${guardRetryPathJob.status} ${guardRetryPathJob.body}`);
const guardRetryIds = [guardRetryDocJob.json.job.id, guardRetryPathJob.json.job.id];
for (const jobId of guardRetryIds) await callJson('POST', `/paper-translator/api/jobs/${jobId}/cancel`);
holdNewJobs = false;
for (const release of heldPythonResolvers.splice(0)) release();
for (const jobId of guardRetryIds) await waitJobTerminal(jobId);
for (const jobId of [guardFirstDocJobId, guardPathJobId, guardOtherDocJobId, ...guardRetryIds]) {
  const removed = await callJson('DELETE', `/paper-translator/api/jobs/${jobId}`);
  if (removed.status !== 200) throw new Error(`guard cleanup delete failed for ${jobId}: ${removed.status} ${removed.body}`);
}
// Deleting the only job of a document keeps the join consistent (no ghost row).
const libraryAfterGuardDelete = await callJson('GET', libraryUrl);
const uploadedAfterGuardDelete = libraryAfterGuardDelete.json.library.documents.find((item) => item.id === uploadedDoc.id);
if (uploadedAfterGuardDelete?.status !== 'untranslated') {
  throw new Error(`deleted job must not leave a derived status, got ${uploadedAfterGuardDelete?.status}`);
}
console.log('duplicate translation 409 guard (docId/sourcePath/settled retry/different doc) ok');

// 6) batch resume still works: the batch's previous job is settled, so resuming
// must create a fresh job instead of being blocked by the duplicate guard.
const guardBatchCreate = await callJson('POST', '/paper-translator/api/batches', { paths: ['path-dup.pdf'] });
if (guardBatchCreate.status !== 200 || !guardBatchCreate.json?.batch?.id) {
  throw new Error(`guard batch create failed: ${guardBatchCreate.status} ${guardBatchCreate.body}`);
}
const guardBatchId = guardBatchCreate.json.batch.id;
const guardBatchFile = path.join(workspace, '.dsh-paper-translator', 'batches', `${guardBatchId}.json`);
const guardBatchBefore = JSON.parse(await fsp.readFile(guardBatchFile, 'utf8'));
const guardBatchJobId = guardBatchBefore.entries?.[0]?.jobId;
if (!guardBatchJobId) throw new Error('guard batch entry has no jobId');
await waitJobTerminal(guardBatchJobId); // mocked pipeline fails fast -> settled
const guardResume = await callJson('POST', `/paper-translator/api/batches/${guardBatchId}/resume`, undefined, auth);
if (guardResume.status !== 200) throw new Error(`batch resume failed: ${guardResume.status} ${guardResume.body}`);
if (!Array.isArray(guardResume.json.created) || guardResume.json.created.length !== 1) {
  throw new Error(`batch resume did not create exactly one job: ${guardResume.body}`);
}
if ((guardResume.json.errors ?? []).length) throw new Error(`batch resume reported errors: ${JSON.stringify(guardResume.json.errors)}`);
const guardResumedJobId = guardResume.json.created[0];
await waitJobTerminal(guardResumedJobId);
await callJson('DELETE', `/paper-translator/api/jobs/${guardResumedJobId}`);
await callJson('DELETE', `/paper-translator/api/jobs/${guardBatchJobId}`);
await fsp.rm(path.join(workspace, 'path-dup.pdf'), { force: true });
console.log('batch resume still creates a new job after the previous job settled ok');

// DELETE: remove the uploaded document (library copy only), then the folders.
const deleteDoc = await callJson('DELETE', `${libraryUrl}/documents/${uploadedDoc.id}`);
if (deleteDoc.status !== 200 || deleteDoc.json.removed?.docId !== uploadedDoc.id) throw new Error('document delete failed');
const deletedFile = await call('GET', fileUrl, null, viewerAuth);
if (deletedFile.statusCode !== 404) throw new Error(`deleted document file must be 404, got ${deletedFile.statusCode}`);
const deleteImported = await callJson('DELETE', `${libraryUrl}/documents/${importedDoc.id}`);
if (deleteImported.status !== 200) throw new Error('imported document delete failed');
await fsp.access(path.join(workspace, 'arxiv_attention.pdf')); // workspace original survives removal
const nonEmptyFolder = await callJson('DELETE', `${libraryUrl}/folders/${rootFolder.id}`);
if (nonEmptyFolder.status !== 409) throw new Error(`non-empty folder delete must be 409, got ${nonEmptyFolder.status} ${nonEmptyFolder.body}`);
const recursiveFolder = await callJson('DELETE', `${libraryUrl}/folders/${rootFolder.id}?recursive=1`);
if (recursiveFolder.status !== 200 || recursiveFolder.json.removed.folders < 2) {
  throw new Error(`recursive folder delete failed: ${recursiveFolder.status} ${recursiveFolder.body}`);
}
const finalLibrary = await callJson('GET', libraryUrl);
if (finalLibrary.json.library.documents.length !== 0 || finalLibrary.json.library.folders.length !== 0) {
  throw new Error(`library is not empty after cleanup: ${JSON.stringify(finalLibrary.json.counts)}`);
}
console.log('delete/cleanup ok, removed folders', recursiveFolder.json.removed.folders);

// PT-04 reload compatibility: persist a few synthetic job.json snapshots and
// prove the second apply (which runs loadHistory) keeps historical completed
// jobs readable — including the legacy snapshot format that has no
// alignmentStage, while broken/blocked snapshots stay unreadable.
const fixtureJobsRoot = path.join(workspace, '.dsh-paper-translator', 'jobs');
const fixtureIds = ['paper-fixture-readable', 'paper-fixture-legacy-readable', 'paper-fixture-legacy-broken', 'paper-fixture-blocked'];
function makeFixtureJob(id, offset, overrides) {
  const created = new Date(Date.now() + offset).toISOString();
  return {
    id,
    batchId: null,
    docId: null,
    sourceName: `${id}.pdf`,
    sourceBytes: 1,
    targetLang: 'zh-CN',
    maxTerms: 0,
    equationRepair: 'vision',
    qaMode: 'full',
    translateReferences: false,
    status: 'completed',
    phase: 'done',
    progress: 100,
    message: 'Translation complete',
    createdAt: created,
    updatedAt: created,
    startedAt: created,
    finishedAt: created,
    logs: [],
    error: null,
    extraction: null,
    glossary: [],
    result: { warnings: [], files: { 'translated.html': 'translated.html' } },
    usage: null,
    alignmentReady: true,
    alignmentTotals: null,
    alignmentV2: null,
    htmlReady: true,
    qualityGate: { status: 'warn', checked: 10, issues: 0 },
    alignmentStage: 'final',
    translationReady: true,
    compareReady: true,
    ...overrides,
  };
}
const fixtureDefinitions = [
  // New-format snapshot with the persisted alignment stage.
  ['paper-fixture-readable', makeFixtureJob('paper-fixture-readable', 3000, {})],
  // Legacy snapshot: completed + final alignment flag, but no alignmentStage.
  ['paper-fixture-legacy-readable', makeFixtureJob('paper-fixture-legacy-readable', 2000, { alignmentStage: undefined, translationReady: undefined, compareReady: undefined })],
  // Legacy broken job (e.g. old render fallback): no htmlReady/qualityGate.
  ['paper-fixture-legacy-broken', makeFixtureJob('paper-fixture-legacy-broken', 1000, { alignmentStage: undefined, htmlReady: undefined, qualityGate: undefined, translationReady: undefined, compareReady: undefined })],
  // Completed but the quality gate blocked the reader.
  ['paper-fixture-blocked', makeFixtureJob('paper-fixture-blocked', 500, { qualityGate: { status: 'blocked', checked: 10, issues: 3 } })],
];
for (const [id, payload] of fixtureDefinitions) {
  const dir = path.join(fixtureJobsRoot, id);
  await fsp.mkdir(dir, { recursive: true });
  await fsp.writeFile(path.join(dir, 'job.json'), JSON.stringify(payload, null, 2), 'utf8');
}

// PT-06: the readable fixture gets real extraction/translations/legacy
// alignment/manifest artefacts so the Host /reader route can be exercised end to
// end (ReaderModelV2 assembly). alignment-v2 is deliberately absent: the first
// request must build it lazily and persist it, exactly like legacy jobs.
const readerFixtureDir = path.join(fixtureJobsRoot, 'paper-fixture-readable');
await fsp.mkdir(path.join(readerFixtureDir, 'assets'), { recursive: true });
const readerFixtureExtraction = {
  schema_version: 1,
  source: {
    page_count: 3,
    title: 'A Study of Things',
    authors: ['A. Author', 'B. Author'],
    abstract: 'This paper studies things. It does so carefully.',
  },
  pages: [{ number: 1 }, { number: 2 }, { number: 3 }],
  blocks: [
    { id: 'b0001', kind: 'title', page: 1, bbox: [100, 90, 500, 130], text: '2. A Study of Things', style: { size: 1.72, weight: 'bold', italic: false, align: 'center', firstIndent: 0, leftIndent: 0, lineHeight: 1.3, spaceBefore: 0, spaceAfter: 1.2, listKind: 'ordered', listMarker: '2.' } },
    { id: 'b0002', kind: 'authors', page: 1, bbox: [150, 140, 450, 155], text: 'A. Author, B. Author' },
    { id: 'b0003', kind: 'abstract', page: 1, bbox: [90, 170, 510, 240], text: 'This paper studies things. It does so carefully.' },
    { id: 'b0004', kind: 'heading', page: 2, level: 1, number: '1', bbox: [90, 80, 300, 100], text: '1 Introduction', style: { size: 1.45, weight: 'bold', italic: false, align: 'left', firstIndent: 0, leftIndent: 0, lineHeight: 1.2, spaceBefore: 1.5, spaceAfter: 0.6, listKind: 'ordered', listMarker: '1.' } },
    { id: 'b0005', kind: 'paragraph', page: 2, bbox: [90, 110, 510, 160], text: 'First sentence here. Second sentence follows.', style: { size: 1.0, weight: 'normal', italic: false, align: 'justify', firstIndent: 1.0, leftIndent: 0, lineHeight: 1.5, spaceBefore: 0.3, spaceAfter: 0.3, listKind: 'none', listMarker: '' } },
    { id: 'b0006', kind: 'paragraph', page: 2, bbox: [90, 170, 510, 200], text: 'This block is not translated.' },
    { id: 'b0007', kind: 'figure', page: 2, bbox: [100, 260, 400, 380], figure: { image: 'assets/fig1.png', width: 100, height: 80, caption: 'Figure 1: A thing.', caption_block_id: 'b0008' } },
    { id: 'b0008', kind: 'caption', page: 2, bbox: [100, 390, 400, 410], text: 'Figure 1: A thing.' },
    { id: 'b0009', kind: 'equation', page: 3, bbox: [200, 80, 420, 100], math: { latex: 'E=mc^2', number: '1' } },
    { id: 'b0010', kind: 'code', page: 3, code_lang: 'python', text: 'print(1)\n' },
    { id: 'b0011', kind: 'footnote', page: 3, text: 'A footnote.', marker: '1' },
    { id: 'b0012', kind: 'reference', page: 3, text: '[1] A. Author. A paper. 2020.' },
    { id: 'b0013', kind: 'front_matter', page: 1, text: 'arXiv:1234.5678' },
  ],
  glossary_candidates: [],
};
const readerFixtureTranslations = {
  target_lang: 'zh-CN',
  source_lang: 'en',
  meta: {
    title: '事物的研究',
    authors: 'A. Author, B. Author',
    abstract: '本文研究事物。它做得很仔细。',
    untranslatedIds: ['b0006'],
  },
  blocks: {
    b0001: '事物的研究',
    b0003: '本文研究事物。它做得很仔细。',
    b0004: '1 引言',
    b0005: '第一句在这里。第二句紧随其后。',
    b0008: '图 1：一个事物。',
  },
  tables: {},
  glossary: [{ term: 'thing', translation: '事物', domain: '', definition: '', usage: '', sources: [] }],
};
const readerFixtureLegacyAlignment = { version: 1, source_lang: 'en', target_lang: 'zh-CN', blocks: {} };
const readerFixtureManifest = {
  version: 1,
  assets: [{ index: 1, id: 'fig-001', kind: 'figure', blockId: 'b0007', lockedImage: 'assets/locked/asset-001-fig-001.png', width: 100, height: 80, orientation: 'landscape', rotation: 0 }],
};
await fsp.writeFile(path.join(readerFixtureDir, 'extraction.json'), JSON.stringify(readerFixtureExtraction, null, 2), 'utf8');
await fsp.writeFile(path.join(readerFixtureDir, 'translations.json'), JSON.stringify(readerFixtureTranslations, null, 2), 'utf8');
await fsp.writeFile(path.join(readerFixtureDir, 'alignment.json'), JSON.stringify(readerFixtureLegacyAlignment, null, 2), 'utf8');
await fsp.writeFile(path.join(readerFixtureDir, 'assets', 'manifest.json'), JSON.stringify(readerFixtureManifest, null, 2), 'utf8');

// WORKBENCH-UX-03: health.defaults must be sourced from the plugin config (not
// hardcoded). A second apply with a custom config proves the mapping end to end.
// Like a real plugin reload, the first instance's effects are disposed first.
const firstRoute = route;
// Positive control immediately before dispose, on the old instance: a fresh
// session works and a fresh pending nonce is redeemable (proved on a sibling
// nonce, since redeeming consumes it).
webServerFacts.origin = 'http://127.0.0.1:54127';
const reloadProbe = {
  token,
  session: sessionOf(await redeem(await mintLaunch({}, { route: firstRoute }), 'GET', firstRoute)).session,
  pendingNonce: await mintLaunch({}, { route: firstRoute }),
};
const siblingNonce = await mintLaunch({}, { route: firstRoute });
webServerFacts.origin = '';
if (!reloadProbe.session) throw new Error('reload probe: no session minted before dispose');
if (!sessionOf(await redeem(siblingNonce, 'GET', firstRoute)).session) throw new Error('reload probe: a fresh nonce must be redeemable before dispose');
const beforeDispose = await callOn(firstRoute, 'GET', '/paper-translator/api/library', { cookie: `pt_wb_54127=${reloadProbe.session}` });
if (beforeDispose.statusCode !== 200) throw new Error(`reload probe: the session must be valid right before dispose, got ${beforeDispose.statusCode}`);
const disposeErrors = [];
for (const disposer of effects.splice(0)) {
  try {
    if (typeof disposer === 'function') await disposer();
  } catch (error) {
    disposeErrors.push(error);
  }
}
if (disposeErrors.length) throw new Error(`plugin dispose threw: ${disposeErrors.map((error) => error?.message ?? error).join('; ')}`);
// Same old route, same instant: dispose itself revoked the session and nonce.
const afterDispose = await callOn(firstRoute, 'GET', '/paper-translator/api/library', { cookie: `pt_wb_54127=${reloadProbe.session}` });
if (afterDispose.statusCode !== 401) throw new Error(`a disposed instance must revoke workbench sessions, got ${afterDispose.statusCode}`);
if ((await redeem(reloadProbe.pendingNonce, 'GET', firstRoute)).headers['Set-Cookie']) throw new Error('a disposed instance must revoke pending launch nonces');
module.apply(ctx, {
  workspaceDir: workspace,
  targetLang: 'ja',
  maxTerms: 20,
  equationRepair: 'auto',
  reasoningEffort: 'low',
  translateReferences: true,
});
await new Promise((resolve) => setTimeout(resolve, 80));
const customHtml = tap('<html><head></head><body></body></html>');
const customTokenMatch = customHtml.match(/__DSH_PAPER_TRANSLATOR_TOKEN__=([^;]+);/);
if (!customTokenMatch) throw new Error('the config-sourced plugin instance did not inject a token');
const customToken = JSON.parse(customTokenMatch[1]);
// Reload rotation: a fresh token, and nothing minted by the previous instance
// (token, workbench session, pending launch nonce) is accepted any more.
{
  const probe = reloadProbe;
  if (customToken === probe.token) throw new Error('the plugin token must rotate on every apply (reload)');
  const oldToken = await call('GET', '/paper-translator/api/health', null, { 'x-paper-translator-token': probe.token });
  if (oldToken.statusCode !== 401) throw new Error(`the previous instance token must be refused after reload, got ${oldToken.statusCode}`);
  const oldSession = await call('GET', '/paper-translator/api/library', null, { cookie: `pt_wb_54127=${probe.session}` });
  if (oldSession.statusCode !== 401) throw new Error(`a workbench session must not survive a reload, got ${oldSession.statusCode}`);
  const oldNonce = await call('GET', `/paper-translator/assets/workbench.html?launch=${probe.pendingNonce}`);
  if (oldNonce.headers['Set-Cookie']) throw new Error('a launch nonce must not survive a reload');
  const peerAfterReload = await call('GET', '/paper-translator/api/health', null, {}, { id: 'carrier-peer' });
  if (peerAfterReload.statusCode !== 200) throw new Error(`the Harness Peer path must keep working after reload, got ${peerAfterReload.statusCode}`);
  console.log('reload rotation ok: token rotated, sessions/nonces revoked, Peer path intact');
}
const customHealth = await call('GET', '/paper-translator/api/health', null, { 'x-paper-translator-token': customToken });
if (customHealth.statusCode !== 200) throw new Error(`config-sourced health failed: ${customHealth.statusCode}`);
const customDefaults = JSON.parse(customHealth.body()).defaults;
if (customDefaults.targetLang !== 'ja') throw new Error(`config-sourced targetLang is ${customDefaults.targetLang}`);
if (customDefaults.maxTerms !== 20) throw new Error(`config-sourced maxTerms is ${customDefaults.maxTerms}`);
if (customDefaults.equationRepair !== 'auto') throw new Error(`config-sourced equationRepair is ${customDefaults.equationRepair}`);
if (customDefaults.reasoningEffort !== 'low') throw new Error(`config-sourced reasoningEffort is ${customDefaults.reasoningEffort}`);
if (customDefaults.translateReferences !== true) throw new Error(`config-sourced translateReferences is ${customDefaults.translateReferences}`);
console.log('health defaults sourced from config ok', JSON.stringify(customDefaults));

// The reloaded instance must expose the fixture jobs with correct readiness.
async function fetchReloadedJobs() {
  const response = await call('GET', '/paper-translator/api/jobs', null, { 'x-paper-translator-token': customToken });
  if (response.statusCode !== 200) throw new Error(`reloaded jobs list failed: ${response.statusCode}`);
  return JSON.parse(response.body()).jobs ?? [];
}
let reloadedById = new Map();
for (let attempt = 0; attempt < 100; attempt += 1) {
  reloadedById = new Map((await fetchReloadedJobs()).map((item) => [item.id, item]));
  if (fixtureIds.every((id) => reloadedById.has(id))) break;
  await new Promise((resolve) => setTimeout(resolve, 25));
}
for (const id of fixtureIds) {
  if (!reloadedById.has(id)) throw new Error(`reloaded instance did not load fixture job ${id}`);
}
const expectReadable = (id, expected) => {
  const item = reloadedById.get(id);
  if (item.readerReady !== expected || item.translationReady !== expected || item.compareReady !== expected) {
    throw new Error(
      `reloaded job ${id} readiness is wrong: readerReady=${item.readerReady} ` +
      `translationReady=${item.translationReady} compareReady=${item.compareReady} (expected ${expected})`,
    );
  }
  return item;
};
const readableAfterReload = expectReadable('paper-fixture-readable', true);
expectReadable('paper-fixture-legacy-readable', true);
expectReadable('paper-fixture-legacy-broken', false);
expectReadable('paper-fixture-blocked', false);
if (readableAfterReload.alignmentReady !== true) throw new Error('reloaded readable job lost its alignment snapshot');
if (readableAfterReload.qualityGate?.status !== 'warn') throw new Error('reloaded readable job lost its quality gate');
console.log('reload readiness ok: new/legacy readable=true, legacy-broken/blocked=false');

// PT-06 contract §4: GET /reader returns ReaderModelV2 assembled by the Host.
// The fixture has no alignment-v2 on disk, so this request must lazily build and
// persist it, then map its sentences/pairs onto the document blocks.
const readerHeaders = { 'x-paper-translator-token': customToken };
const readerFirst = await call('GET', '/paper-translator/api/jobs/paper-fixture-readable/reader', null, readerHeaders);
if (readerFirst.statusCode !== 200) throw new Error(`reader route failed: ${readerFirst.statusCode} ${readerFirst.body()}`);
const readerJson = JSON.parse(readerFirst.body());
if (readerJson.ok !== true || !readerJson.reader) throw new Error(`reader payload malformed: ${readerFirst.body().slice(0, 200)}`);
const readerModel = readerJson.reader;
if (readerModel.version !== 2) throw new Error(`reader version is ${readerModel.version}, expected 2`);
if (readerModel.jobId !== 'paper-fixture-readable') throw new Error(`reader jobId is ${readerModel.jobId}`);
if (readerModel.sourceTitle !== 'A Study of Things' || readerModel.title !== '事物的研究') {
  throw new Error(`reader title fields are wrong: ${readerModel.sourceTitle} / ${readerModel.title}`);
}
if (readerModel.authorsSource !== 'A. Author, B. Author') throw new Error(`reader authorsSource is ${readerModel.authorsSource}`);
if (readerModel.abstractTarget !== '本文研究事物。它做得很仔细。') throw new Error('reader abstractTarget is wrong');
if (readerModel.counts?.pages !== 3 || readerModel.counts?.blocks !== readerModel.blocks.length) {
  throw new Error(`reader counts are wrong: ${JSON.stringify(readerModel.counts)}`);
}
if (readerModel.counts.figures !== 1 || readerModel.counts.tables !== 0 || readerModel.counts.equations !== 1) {
  throw new Error(`reader counts miss floats/equations: ${JSON.stringify(readerModel.counts)}`);
}
const readerKinds = readerModel.blocks.map((block) => block.kind);
for (const kind of ['title', 'authors', 'abstract', 'heading', 'paragraph', 'figure', 'equation', 'code', 'footnote', 'reference', 'other']) {
  if (!readerKinds.includes(kind)) throw new Error(`reader blocks miss ${kind} (got ${readerKinds.join(',')})`);
}
if (readerKinds.includes('front_matter')) throw new Error('reader must map front_matter to other');
if (readerModel.blocks.some((block) => block.id === 'b0008')) throw new Error('referenced caption must not be a standalone reader block');
for (const block of readerModel.blocks) {
  if (!block.style || typeof block.style !== 'object') throw new Error(`reader block ${block.id} has no style`);
  if (typeof block.style.size !== 'number' || block.style.size < 0.65 || block.style.size > 2.6) {
    throw new Error(`reader block ${block.id} style.size is invalid: ${block.style.size}`);
  }
  if (!['left', 'justify', 'center', 'right'].includes(block.style.align)) {
    throw new Error(`reader block ${block.id} style.align is invalid: ${block.style.align}`);
  }
  if (!Array.isArray(block.sentences?.source) || !Array.isArray(block.sentences?.target)) {
    throw new Error(`reader block ${block.id} misses sentences`);
  }
  if (!Array.isArray(block.pairs)) throw new Error(`reader block ${block.id} misses pairs`);
}
// Contract §4.3 rule 3: list recognition is only for paragraph/other, so a
// title/heading that starts with an ordinal ("2. ...") stays a plain block even
// if an extraction style claims a list marker.
const readerTitle = readerModel.blocks.find((block) => block.kind === 'title');
const readerHeading = readerModel.blocks.find((block) => block.kind === 'heading');
if (readerTitle.style.listKind !== 'none' || readerTitle.style.listMarker !== '') {
  throw new Error(`reader title must not be a list: ${JSON.stringify(readerTitle.style)}`);
}
if (readerHeading.style.listKind !== 'none' || readerHeading.style.listMarker !== '') {
  throw new Error(`reader heading must not be a list: ${JSON.stringify(readerHeading.style)}`);
}
const readerParagraph = readerModel.blocks.find((block) => block.id === 'b0005');
if (readerParagraph.pairs.length !== 2) throw new Error(`reader paragraph pairs=${readerParagraph.pairs.length}, expected 2`);
const readerCovered = readerParagraph.pairs.flatMap((pair) => [...pair.source, ...pair.target]);
if (new Set(readerCovered).size !== readerCovered.length) throw new Error('reader paragraph sentence ids repeat across pairs');
if (readerCovered.length !== 4) throw new Error('reader paragraph pairs do not cover every sentence exactly once');
const readerUntranslated = readerModel.blocks.find((block) => block.id === 'b0006');
if (readerUntranslated.untranslated !== true || readerUntranslated.pairs.length !== 0) {
  throw new Error('untranslated reader block is not honest');
}
const readerFigure = readerModel.blocks.find((block) => block.id === 'b0007');
if (!String(readerFigure.asset?.url ?? '').startsWith('/paper-translator/api/file?')) {
  throw new Error(`reader figure asset url is wrong: ${readerFigure.asset?.url}`);
}
if (readerModel.blocks.find((block) => block.id === 'b0009').latex !== 'E=mc^2') throw new Error('reader equation latex is wrong');
if (JSON.stringify(readerModel).includes('<script')) throw new Error('reader model carries HTML');
if (readerModel.alignment?.version !== 1) throw new Error('reader legacy alignment field is missing');
const readerAlignmentV2 = JSON.parse(await fsp.readFile(path.join(readerFixtureDir, 'alignment-v2.json'), 'utf8'));
if (readerAlignmentV2.version !== 2 || readerAlignmentV2.generator !== 'compare-v2.4') {
  throw new Error('the reader did not lazily build/persist alignment-v2');
}
const readerSecond = await call('GET', '/paper-translator/api/jobs/paper-fixture-readable/reader', null, readerHeaders);
if (readerSecond.statusCode !== 200) throw new Error(`second reader request failed: ${readerSecond.statusCode}`);
if (readerSecond.body() !== readerFirst.body()) throw new Error('two /reader requests returned different models');
console.log('reader v2 host model ok: front blocks/style/sentences/pairs/lazy alignment-v2/deterministic');
for (const id of fixtureIds) {
  await fsp.rm(path.join(fixtureJobsRoot, id), { recursive: true, force: true });
}

console.log('smoke test passed');
process.exit(0);
