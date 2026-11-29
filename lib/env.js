/**
 * Environment discovery and dependency bootstrap for the Paper PDF Translator.
 *
 * The plugin no longer ships machine-specific paths (earlier builds hardcoded one
 * and one Chrome install). Nothing here is machine specific any more:
 *
 *  - the interpreter and the browser are discovered from explicit config, the
 *    plugin's own virtual environment, PATH, and the platform's install
 *    locations, in that order;
 *  - `python/env_probe.py` reports the interpreter version and which Python
 *    modules are importable, in one subprocess, as JSON;
 *  - the UI can create a private virtual environment under the plugin
 *    workspace (or any directory the user names) and install ONLY the missing
 *    packages from the plugin's own fixed manifest. The browser never gets to
 *    choose a pip package name.
 *
 * Everything in this module is host side; the client only reads the JSON report
 * and posts the actions defined in index.js.
 */
import fsp from 'node:fs/promises';
import fs from 'node:fs';
import path from 'node:path';
import { nowIso, randomId, readJson, writeJson } from './util.js';

export const ENV_PROTOCOL = 1;

/**
 * How many interpreters discovery may start before it stops looking for one that
 * already satisfies the required modules. One probe is the common case; the cap
 * only bounds the cost on a machine with several bare interpreters, where the
 * first runnable one becomes the base for the private-environment install.
 */
const MAX_DISCOVERY_PROBES = 12;

/** Interpreter floor. PyMuPDF wheels exist for 3.8+, but 3.9+ is the safe floor. */
export const MIN_PYTHON = [3, 8, 0];

/**
 * The complete list of third-party Python packages the pipeline needs.
 * The UI installs from this list only; an id here is the only thing a client
 * may ask for, so a compromised page cannot install arbitrary packages.
 */
export const PYTHON_REQUIREMENTS = [
  {
    id: 'pymupdf',
    module: 'fitz',
    probeKey: 'fitz',
    package: 'PyMuPDF',
    requirement: 'PyMuPDF>=1.24,<2',
    minVersion: '1.24.0',
    level: 'blocking',
    title: {
      zh: 'PyMuPDF（PDF 版面解析）',
      en: 'PyMuPDF (PDF layout parsing)',
    },
    why: {
      zh: '提取 PDF 的文字、公式、图表几何，并裁剪页面图片；缺少它无法开始任何翻译任务。',
      en: 'Extracts text, formula and figure geometry from the PDF and crops page images; without it no translation job can start.',
    },
  },
];

export const PIP_MIRRORS = [
  { id: 'default', url: '', title: { zh: 'PyPI 官方源', en: 'Official PyPI' } },
  {
    id: 'tuna',
    url: 'https://pypi.tuna.tsinghua.edu.cn/simple',
    title: { zh: '清华 TUNA 镜像（国内推荐）', en: 'TUNA mirror (recommended in mainland China)' },
  },
  {
    id: 'aliyun',
    url: 'https://mirrors.aliyun.com/pypi/simple/',
    title: { zh: '阿里云镜像', en: 'Aliyun mirror' },
  },
];

export const ENV_MODES = ['plugin', 'custom', 'system'];

export const PROBE_TIMEOUT_MS = 20000;
export const PROBE_TTL_MS = 45000;
export const VENV_CREATE_TIMEOUT_MS = 180000;
export const PIP_TIMEOUT_MS = 15 * 60 * 1000;
const MAX_LOG_LINES = 600;

/** An actionable environment failure; `code` is stable for the client. */
export class EnvError extends Error {
  constructor(message, { code = 'env-not-ready', details = {} } = {}) {
    super(message);
    this.name = 'EnvError';
    this.code = code;
    if (code === 'env-invalid-directory' || code === 'env-invalid-mirror') this.status = 400;
    else if (code === 'env-install-busy') this.status = 409;
    else if (code === 'env-not-ready' || code === 'env-python-missing') this.status = 412;
    else this.status = 500;
    this.details = details;
  }
}

function commandName(base, platform = process.platform) {
  if (platform !== 'win32') return base;
  return /\.exe$/i.test(base) ? base : `${base}.exe`;
}

/** Interpreter location inside a virtual environment, as platform components. */
function venvPythonRel(platform = process.platform) {
  return platform === 'win32' ? ['Scripts', 'python.exe'] : ['bin', 'python'];
}

/**
 * Absolute path of the interpreter inside a virtual environment.
 *
 * Both call shapes are supported and documented:
 *   venvPythonPath(dir)             historical one-argument form, host platform
 *   venvPythonPath(platform, dir)   explicit platform (tests, cross-platform code)
 *
 * Path joining uses the *target* platform's separator rules, so a `'win32'`
 * result contains backslashes on every host (and is byte-identical to the
 * historical `path.join(dir, 'Scripts', 'python.exe')` on Windows), while a
 * `'darwin'`/`'linux'` result always contains forward slashes. That keeps the
 * function assertable from any CI runner instead of silently inheriting the
 * host separator.
 *
 * @param {string} platform target platform id, or the environment directory when `dir` is omitted
 * @param {string} [dir] environment directory
 * @returns {string}
 */
export function venvPythonPath(platform, dir) {
  const targetDir = dir === undefined ? platform : dir;
  const targetPlatform = dir === undefined ? process.platform : platform;
  const joiner = targetPlatform === 'win32' ? path.win32 : path.posix;
  return joiner.join(String(targetDir ?? ''), ...venvPythonRel(targetPlatform));
}

function normalizePath(value) {
  const text = String(value ?? '').trim().replace(/^"(.*)"$/, '$1');
  return text;
}

function pickTitle(entry) {
  return entry?.title && typeof entry.title === 'object' ? entry.title : { zh: String(entry?.title ?? ''), en: '' };
}

/** Compare two dotted numeric versions; returns -1, 0, 1, or NaN when invalid. */
export function compareVersions(left, right) {
  const parse = (value) =>
    String(value ?? '')
      .trim()
      .replace(/^[vV]/, '')
      .split(/[.\-+]/)
      .slice(0, 3)
      .map((part) => {
        const match = String(part).match(/^\d+/);
        return match ? Number(match[0]) : NaN;
      });
  const a = parse(left);
  const b = parse(right);
  if (a.length === 0 || b.length === 0) return NaN;
  for (let index = 0; index < 3; index += 1) {
    const one = Number.isFinite(a[index]) ? a[index] : 0;
    const two = Number.isFinite(b[index]) ? b[index] : 0;
    if (one > two) return 1;
    if (one < two) return -1;
  }
  return 0;
}

function chromiumProduct(candidatePath) {
  const base = path.basename(String(candidatePath || '')).toLowerCase();
  if (base.includes('msedge')) return 'edge';
  if (base.includes('brave')) return 'brave';
  if (base.includes('chromium')) return 'chromium';
  if (base.includes('chrome')) return 'chrome';
  return 'chromium';
}

/**
 * Executable names probed on PATH when no absolute browser path exists.
 * Shared by the environment probe here and by `lib/pipeline.js`, so the two
 * resolutions cannot drift apart.
 */
export const CHROMIUM_COMMANDS = Object.freeze([
  'google-chrome',
  'google-chrome-stable',
  'chromium',
  'chromium-browser',
  'chrome',
  'msedge',
  'microsoft-edge',
  'brave-browser',
]);

/**
 * Common interpreter install locations for a platform.
 *
 * Windows output is unchanged from the original implementation: it scans the
 * per-user Python root, `Program Files\Python`, then the drive root for
 * versioned folders (newest first) and finally appends the well-known
 * `C:\Python3xx` locations. The scan is skipped silently when a root is not
 * readable, which also makes the function deterministic off Windows.
 *
 * `env` and `options.readdir` are injectable so the Windows branch can be
 * asserted on any host (and on Windows CI without depending on what the runner
 * image happens to have installed under the drive root).
 *
 * @param {string} [platform] target platform id (default `process.platform`)
 * @param {Record<string, string | undefined>} [env] environment map (default `process.env`)
 * @param {{ readdir?: (root: string) => Array<{ name: string, isDirectory: () => boolean }> }} [options]
 * @returns {string[]}
 */
export function dshRuntimePythonCandidates(platform = process.platform, env = process.env) {
  // Detected, never hardcoded: the Desktop host exports DSH_PRIMARY_RUNTIME and
  // Electron exposes process.resourcesPath. A plain Node host has neither, so
  // the list stays empty there and discovery falls back to the machine's own
  // interpreters. This is the only interpreter a clean macOS install is
  // guaranteed to have, so it must be probed live like every other candidate.
  const roots = [];
  const pushRoot = (value) => {
    const text = typeof value === 'string' ? value.trim() : '';
    if (text && !roots.includes(text)) roots.push(text);
  };
  pushRoot(env.DSH_PRIMARY_RUNTIME);
  try {
    if (typeof process.resourcesPath === 'string' && process.resourcesPath) {
      pushRoot(path.join(process.resourcesPath, 'runtime', 'primary-runtime'));
    }
  } catch {
    /* no Electron resources path on this host */
  }
  const joiner = platform === 'win32' ? path.win32 : path.posix;
  const leaf = platform === 'win32'
    ? ['dependencies', 'python', 'python.exe']
    : ['dependencies', 'python', 'bin', 'python3'];
  const out = [];
  for (const root of roots) {
    const candidate = joiner.join(root, ...leaf);
    if (!out.includes(candidate)) out.push(candidate);
  }
  return out;
}

export function commonPythonCandidates(platform = process.platform, env = process.env, options = {}) {
  const win = path.win32;
  const out = [];
  if (platform === 'win32') {
    const readdir = typeof options.readdir === 'function'
      ? options.readdir
      : (root) => fs.readdirSync(root, { withFileTypes: true });
    const roots = [];
    if (env.LOCALAPPDATA) roots.push(win.join(env.LOCALAPPDATA, 'Programs', 'Python'));
    if (env.ProgramFiles) roots.push(win.join(env.ProgramFiles, 'Python'));
    roots.push('C:\\');
    for (const root of roots) {
      let names = [];
      try {
        names = readdir(root);
      } catch {
        continue;
      }
      const dirs = names
        .filter((entry) => entry.isDirectory() && /^Python\s?3(\.\d+)?/i.test(entry.name))
        .map((entry) => win.join(root, entry.name, 'python.exe'))
        .sort();
      for (const candidate of dirs.reverse()) out.push(candidate);
    }
    out.push('C:\\Python313\\python.exe', 'C:\\Python312\\python.exe', 'C:\\Python311\\python.exe', 'C:\\Python310\\python.exe');
    return out;
  }
  if (platform === 'darwin') {
    out.push(
      '/opt/homebrew/bin/python3', // Apple Silicon Homebrew
      '/usr/local/bin/python3', // Intel Homebrew and the python.org installer
      '/usr/bin/python3', // Xcode command line tools
      '/opt/local/bin/python3', // MacPorts
      '/Library/Frameworks/Python.framework/Versions/3.13/bin/python3',
      '/Library/Frameworks/Python.framework/Versions/3.12/bin/python3',
      '/Library/Frameworks/Python.framework/Versions/3.11/bin/python3',
    );
    return out;
  }
  out.push(
    '/usr/bin/python3', // apt / dnf / apk default
    '/usr/local/bin/python3', // source or pyenv-style install
    '/bin/python3', // merged-/usr systems and containers
    '/usr/bin/python3.13',
    '/usr/bin/python3.12',
    '/usr/bin/python3.11',
    '/usr/bin/python3.10',
  );
  return out;
}

/**
 * macOS convenience: people set `chromePath` to the application bundle
 * ("/Applications/Google Chrome.app"), while the executable lives at
 * `<bundle>/Contents/MacOS/<bundle name>`. Expand a bundle path to its
 * executable so a natural macOS value is accepted instead of being rejected as
 * "not a file"; every other value is returned unchanged.
 *
 * @param {string} value configured or detected browser path
 * @param {string} [platform] target platform id (default `process.platform`)
 * @returns {string}
 */
export function chromiumExecutableFrom(value, platform = process.platform) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text || platform !== 'darwin') return text;
  const trimmed = text.replace(/\/+$/, '');
  if (!/\.app$/i.test(trimmed)) return text;
  const bundleName = trimmed.slice(trimmed.lastIndexOf('/') + 1).replace(/\.app$/i, '');
  return `${trimmed}/Contents/MacOS/${bundleName}`;
}

/**
 * Common Chromium-family browser install locations for a platform.
 *
 * Windows output is unchanged from the original implementation. macOS includes
 * the four /Applications app bundles and the per-user ~/Applications variants;
 * Linux covers the `/usr/bin` apt names plus the Google Chrome, snap and Brave
 * locations.
 *
 * @param {string} [platform] target platform id (default `process.platform`)
 * @param {Record<string, string | undefined>} [env] environment map (default `process.env`)
 * @returns {string[]}
 */
export function commonChromiumCandidates(platform = process.platform, env = process.env) {
  const win = path.win32;
  const posix = path.posix;
  if (platform === 'win32') {
    return [
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
      win.join(env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
      'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
      'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
      win.join(env.LOCALAPPDATA || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      'C:\\Program Files\\BraveSoftware\\Brave-Browser\\Application\\brave.exe',
      'C:\\Program Files\\Chromium\\Application\\chrome.exe',
    ];
  }
  if (platform === 'darwin') {
    const bundles = [
      ['Google Chrome', 'Google Chrome'],
      ['Microsoft Edge', 'Microsoft Edge'],
      ['Chromium', 'Chromium'],
      ['Brave Browser', 'Brave Browser'],
    ];
    const out = bundles.map(([bundle, binary]) => `/Applications/${bundle}.app/Contents/MacOS/${binary}`);
    if (env.HOME) {
      for (const [bundle, binary] of bundles) {
        out.push(posix.join(env.HOME, 'Applications', `${bundle}.app`, 'Contents', 'MacOS', binary));
      }
    }
    return out;
  }
  return [
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/microsoft-edge',
    '/usr/bin/brave-browser',
    '/opt/google/chrome/chrome',
    '/snap/bin/chromium',
  ];
}

/**
 * One environment service per plugin instance.
 *
 * @param {object} options
 * @param {import('@deepseek-ai/cordis').Context} options.ctx live plugin context
 * @param {object} options.config merged plugin config
 * @param {string} options.pluginDir absolute plugin package directory
 * @param {string} options.stateRoot absolute plugin state directory
 * @param {(message: string) => void} [options.log]
 */
export function createEnvironment({ ctx, config = {}, pluginDir, stateRoot, log = () => {} }) {
  const settingsFile = path.join(stateRoot, 'env-config.json');
  const probeScript = path.join(pluginDir, 'python', 'env_probe.py');
  const configured = {
    pythonPath: normalizePath(config.pythonPath),
    chromePath: normalizePath(config.chromePath),
    envDir: normalizePath(config.pythonEnvDir),
    mirror: normalizePath(config.pipMirror),
  };

  let settingsPromise = null;
  let cached = null; // { at, report }
  let discoveryCache = null; // { at, base }
  let install = null;
  let installAbort = null;
  let probing = null;

  async function loadSettings() {
    if (!settingsPromise) {
      settingsPromise = (async () => {
        const stored = await readJson(settingsFile, {});
        const value = stored && typeof stored === 'object' ? stored : {};
        return {
          mode: ENV_MODES.includes(value.mode) ? value.mode : 'plugin',
          envDir: normalizePath(value.envDir),
          mirrorId: PIP_MIRRORS.some((entry) => entry.id === value.mirrorId) ? value.mirrorId : 'default',
          pythonPath: normalizePath(value.pythonPath),
          chromePath: normalizePath(value.chromePath),
          updatedAt: typeof value.updatedAt === 'string' ? value.updatedAt : '',
        };
      })();
    }
    return settingsPromise;
  }

  async function effectiveSettings() {
    const stored = await loadSettings();
    const mode = ENV_MODES.includes(stored.mode) ? stored.mode : 'plugin';
    const envDir = stored.envDir || path.join(stateRoot, 'python-env');
    const mirrorId = stored.mirrorId || 'default';
    const mirror = PIP_MIRRORS.find((entry) => entry.id === mirrorId) || PIP_MIRRORS[0];
    return {
      mode,
      // YAML config is explicit intent and wins over the value persisted by the UI.
      pythonPath: configured.pythonPath || stored.pythonPath || '',
      chromePath: configured.chromePath || stored.chromePath || '',
      envDir,
      envDirIsDefault: !stored.envDir,
      mirrorId: configured.mirror ? 'custom' : mirrorId,
      mirrorUrl: configured.mirror || mirror.url,
      mirrorTitle: mirror.title,
      yaml: { ...configured },
      updatedAt: stored.updatedAt,
    };
  }

  async function saveSettings(patch = {}) {
    const stored = await loadSettings();
    const next = { ...stored };
    if (Object.prototype.hasOwnProperty.call(patch, 'mode') && ENV_MODES.includes(patch.mode)) next.mode = patch.mode;
    if (Object.prototype.hasOwnProperty.call(patch, 'envDir')) {
      const value = normalizePath(patch.envDir);
      if (value && !path.isAbsolute(value)) throw new EnvError('envDir must be an absolute path', { code: 'env-invalid-directory' });
      next.envDir = value;
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'mirrorId')) {
      if (!PIP_MIRRORS.some((entry) => entry.id === patch.mirrorId)) {
        throw new EnvError('unknown pip mirror id', { code: 'env-invalid-mirror' });
      }
      next.mirrorId = patch.mirrorId;
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'pythonPath')) next.pythonPath = normalizePath(patch.pythonPath);
    if (Object.prototype.hasOwnProperty.call(patch, 'chromePath')) next.chromePath = normalizePath(patch.chromePath);
    next.updatedAt = nowIso();
    await writeJson(settingsFile, next);
    settingsPromise = Promise.resolve(next);
    cached = null;
    discoveryCache = null;
    return effectiveSettings();
  }

  /** Run one managed subprocess to completion, streaming stdout lines. */
  async function run({ argv, cwd, signal, timeoutMs = PROBE_TIMEOUT_MS, label = 'command', onLine }) {
    const handle = ctx.subprocess.spawn({
      argv,
      cwd: cwd || stateRoot,
      stdio: {
        stdin: 'ignore',
        stdout: { maxBytes: 8 * 1024 * 1024 },
        stderr: { maxBytes: 8 * 1024 * 1024 },
      },
      graceMs: 4000,
      signal,
    });
    let seen = 0;
    const flush = () => {
      const text = handle.collected?.stdout?.readFrom(0)?.text ?? '';
      if (text.length <= seen) return;
      const chunk = text.slice(seen);
      seen = text.length;
      for (const line of chunk.split(/\r?\n/)) {
        if (line.trim()) onLine?.(line.trim().slice(0, 500));
      }
    };
    const timer = setInterval(flush, 400);
    timer.unref?.();
    let outcome;
    let timedOut = false;
    const deadline = new Promise((_, reject) => {
      const handleTimer = setTimeout(() => {
        timedOut = true;
        try {
          handle.terminate();
        } catch {
          /* already gone */
        }
        reject(new Error(`${label} timed out after ${Math.round(timeoutMs / 1000)}s`));
      }, timeoutMs);
      handleTimer.unref?.();
    });
    try {
      outcome = await Promise.race([handle.done, deadline]);
    } finally {
      clearInterval(timer);
      flush();
    }
    const stdout = handle.collected?.stdout?.readFrom(0)?.text ?? '';
    const stderr = handle.collected?.stderr?.readFrom(0)?.text ?? '';
    if (timedOut) throw new Error(`${label} timed out`);
    if (outcome?.exitCode !== 0) {
      const detail = (stderr || stdout).trim().split(/\r?\n/).slice(-12).join('\n');
      throw new Error(`${label} exited with code ${outcome?.exitCode}${detail ? `:\n${detail}` : ''}`.slice(0, 4000));
    }
    return { stdout, stderr, exitCode: outcome?.exitCode ?? 0 };
  }

  // macOS exposes /usr/bin/python3 as an Apple shim that opens a modal
  // "install Command Line Tools" dialog until the CLT are installed. Running it
  // from a background environment check would pop that dialog, so treat the
  // shim as absent unless the real CLT interpreter exists and let discovery
  // move on to a usable interpreter (for example the Desktop runtime below).
  const DARWIN_PYTHON_SHIM = '/usr/bin/python3';
  const DARWIN_CLT_PYTHON = '/Library/Developer/CommandLineTools/usr/bin/python3';
  async function isUsableInterpreterPath(resolved) {
    if (process.platform !== 'darwin') return true;
    let target = normalizePath(resolved);
    try {
      target = await fsp.realpath(target);
    } catch {
      /* keep the path we were given */
    }
    if (normalizePath(target) !== DARWIN_PYTHON_SHIM) return true;
    try {
      const stat = await fsp.stat(DARWIN_CLT_PYTHON);
      return stat.isFile();
    } catch {
      return false;
    }
  }

  /**
   * macOS only: an interpreter that lives inside an .app bundle is signed with
   * the app's Team ID under the hardened runtime. Such a process refuses to
   * dlopen a pip wheel (ad-hoc signed, no Team ID: "mapping process and mapped
   * file ... have different Team IDs"), so the private virtual environment must
   * hold a re-signed copy of the binary instead of a symlink to the app's.
   */
  function needsRelocatableCopy(interpreter) {
    if (process.platform !== 'darwin') return false;
    return /\.app\/Contents\//.test(normalizePath(interpreter));
  }

  /**
   * Re-sign the private venv's copied interpreter ad-hoc so it no longer carries
   * the app bundle's hardened runtime. Only the plugin's own copy is touched;
   * the installed application is never modified. Returns the signed path or ''.
   */
  async function resignAppBundleCopy(candidate, signal) {
    if (process.platform !== 'darwin') return '';
    let target = candidate;
    try {
      target = await fsp.realpath(candidate);
    } catch {
      /* sign the path we were given */
    }
    try {
      await run({
        argv: ['codesign', '--force', '--sign', '-', target],
        signal,
        timeoutMs: 60 * 1000,
        label: 'codesign (private interpreter copy)',
      });
      return target;
    } catch (error) {
      appendLog([`[env] could not re-sign ${target}: ${error?.message ?? error}`]);
      return '';
    }
  }

  async function canExecute(candidate) {
    const value = normalizePath(candidate);
    if (!value) return false;
    if (path.isAbsolute(value)) {
      try {
        const stat = await fsp.stat(value);
        return stat.isFile() && await isUsableInterpreterPath(value);
      } catch {
        return false;
      }
    }
    try {
      const resolved = await ctx.subprocess.resolveExecutable(value, undefined, undefined);
      return await isUsableInterpreterPath(resolved);
    } catch {
      return false;
    }
  }

  function baseCandidateList(settings) {
    const list = [];
    const push = (command, source, args = []) => {
      const value = normalizePath(command);
      if (!value) return;
      if (list.some((entry) => entry.command === value && entry.source === source)) return;
      list.push({ command: value, source, args });
    };
    if (settings.pythonPath) push(settings.pythonPath, 'config');
    if (process.platform === 'win32') {
      push('py', 'py-launcher', ['-3']);
      push('python', 'PATH');
      push('python3', 'PATH');
    } else {
      // POSIX convention (PEP 394): python3 is the interpreter; `python` is
      // either absent or, on older macOS, a Python 2 leftover.
      push('python3', 'PATH');
      push('python', 'PATH');
    }
    push('python3.12', 'PATH');
    push('python3.11', 'PATH');
    // A clean macOS install has neither Homebrew nor the Command Line Tools, but
    // the Desktop host always ships its own interpreter. Detect it live (env
    // variable first, Electron's resources path second) instead of assuming it.
    for (const candidate of dshRuntimePythonCandidates()) push(candidate, 'dsh-runtime');
    for (const candidate of commonPythonCandidates()) push(candidate, 'common');
    return list;
  }

  async function probeInterpreter(candidate, settings) {
    const argv = [candidate.command, ...(candidate.args || []), probeScript];
    const lines = [];
    const started = Date.now();
    try {
      const { stdout } = await run({
        argv,
        signal: undefined,
        timeoutMs: PROBE_TIMEOUT_MS,
        label: 'Python environment probe',
        onLine: (line) => lines.push(line),
      });
      const text = String(stdout || '').trim();
      const start = text.indexOf('{');
      if (start < 0) throw new Error('probe produced no JSON');
      const data = JSON.parse(text.slice(start));
      if (!data?.python?.version) throw new Error('probe report is missing the interpreter version');
      return {
        // `ok` here means "this interpreter ran the probe"; the interpreter's own
        // module readiness is `data.ok` / `data.modules`. Keep the spread first so
        // a probe that reports missing modules cannot hide a working interpreter.
        ...data,
        ok: true,
        reportOk: data.ok === true,
        command: candidate.command,
        source: candidate.source,
        elapsedMs: Date.now() - started,
      };
    } catch (error) {
      return {
        ok: false,
        command: candidate.command,
        source: candidate.source,
        error: String(error?.message ?? error).slice(0, 1200),
        lines,
        elapsedMs: Date.now() - started,
      };
    }
  }

  async function discoverBase(settings) {
    if (discoveryCache && Date.now() - discoveryCache.at < PROBE_TTL_MS) return discoveryCache.value;
    const failures = [];
    // Which interpreter the plugin runs on decides the PyMuPDF build that parses
    // the PDF, so discovery must not silently move the machine to a different
    // interpreter than the one that already works: an interpreter that already
    // satisfies the required modules wins over an earlier bare one. The first
    // runnable interpreter is kept as the fallback, because the install flow
    // needs a base interpreter to create the private environment from.
    let firstRunnable = null;
    let probes = 0;
    for (const candidate of baseCandidateList(settings)) {
      if (!(await canExecute(candidate.command))) {
        failures.push(`${candidate.command} (not found)`);
        continue;
      }
      // Keep going after the budget is exhausted so every remaining candidate
      // (notably the Desktop runtime and the fixed install paths) is at least
      // recorded in `failures`; a silent `break` hid the interpreter a clean
      // macOS install is guaranteed to have.
      if (probes >= MAX_DISCOVERY_PROBES) {
        failures.push(`${candidate.command} (probe budget exhausted)`);
        continue;
      }
      probes += 1;
      const probed = await probeInterpreter(candidate, settings);
      if (!probed.ok) {
        failures.push(`${candidate.command} (${probed.error})`);
        continue;
      }
      if (probed.reportOk) {
        const value = { ...probed, failures };
        discoveryCache = { at: Date.now(), value };
        return value;
      }
      if (!firstRunnable) firstRunnable = probed;
      failures.push(`${candidate.command} (required modules missing)`);
    }
    const value = firstRunnable ? { ...firstRunnable, failures } : { ok: false, failures };
    discoveryCache = { at: Date.now(), value };
    return value;
  }

  async function resolveChromePath(settings) {
    const tried = [];
    const candidates = [
      settings.chromePath,
      process.env.DSH_CHROME_PATH,
      process.env.CHROME_PATH,
      ...commonChromiumCandidates(),
      ...CHROMIUM_COMMANDS,
    ].filter(Boolean);
    for (const candidate of candidates) {
      const value = normalizePath(chromiumExecutableFrom(candidate));
      if (!value) continue;
      if (path.isAbsolute(value)) {
        try {
          const stat = await fsp.stat(value);
          if (stat.isFile()) return { ok: true, path: value, product: chromiumProduct(value), source: 'common' };
        } catch {
          tried.push(`${value} (not found)`);
        }
        continue;
      }
      try {
        const resolved = await ctx.subprocess.resolveExecutable(value, undefined, undefined);
        return { ok: true, path: resolved, product: chromiumProduct(resolved), source: 'PATH' };
      } catch {
        tried.push(`${value} (not on PATH)`);
      }
    }
    return { ok: false, path: '', product: '', tried };
  }

  function runtimeInterpreter(settings, base) {
    if (settings.mode === 'system') return null;
    const candidate = venvPythonPath(settings.envDir);
    try {
      return fs.statSync(candidate).isFile() ? candidate : null;
    } catch {
      return null;
    }
  }

  async function readEnvProbe(pythonPath, settings) {
    return probeInterpreter({ command: pythonPath, source: 'managed', args: [] }, settings);
  }

  function requirementItem(requirement, probe, runtimePath, mode) {
    const moduleReport = probe?.ok ? probe.modules?.[requirement.probeKey] : null;
    const found = Boolean(moduleReport?.ok);
    const version = String(moduleReport?.version || '');
    const tooOld = found && version ? compareVersions(version, requirement.minVersion) < 0 : false;
    const status = !probe?.ok ? 'unknown' : found && !tooOld ? 'ok' : 'missing';
    return {
      id: requirement.id,
      kind: 'package',
      level: requirement.level,
      status,
      title: pickTitle(requirement),
      why: requirement.why,
      package: requirement.package,
      requirement: requirement.requirement,
      version,
      minVersion: requirement.minVersion,
      found,
      detail: found
        ? tooOld
          ? `installed ${version} is older than ${requirement.minVersion}`
          : ''
        : String(moduleReport?.detail || probe?.error || 'module not importable'),
      installable: status !== 'ok',
      path: runtimePath,
      target: mode,
    };
  }

  function buildReport({ settings, base, chromium, probe, runtimePath }) {
    const items = [];
    const pythonRuns = Boolean(base?.ok);
    const pythonVersion = pythonRuns ? String(base.python?.version || '') : '';
    const pythonFloor = MIN_PYTHON.join('.');
    // The version floor is real, not documentation: an interpreter that runs but
    // is too old must fail the gate with an actionable hint instead of failing
    // later inside the Python scripts.
    const pythonTooOld = pythonRuns && pythonVersion
      ? compareVersions(pythonVersion, pythonFloor) < 0
      : false;
    const pythonOk = pythonRuns && !pythonTooOld;
    items.push({
      id: 'python',
      kind: 'runtime',
      level: 'blocking',
      status: pythonOk ? 'ok' : 'missing',
      title: { zh: `Python 运行时（${pythonFloor}+）`, en: `Python runtime (${pythonFloor}+)` },
      why: {
        zh: 'PDF 版面解析与 LaTeX 排版渲染由本地 Python 脚本完成，插件本身不内置解释器。',
        en: 'The PDF layout parser and the LaTeX typesetter are local Python scripts; the plugin does not bundle an interpreter.',
      },
      version: pythonRuns ? pythonVersion : '',
      path: pythonRuns ? String(base.python?.executable || base.command || '') : '',
      source: pythonRuns ? base.source : 'none',
      found: pythonOk,
      detail: pythonOk
        ? ''
        : pythonTooOld
          ? `Python ${pythonVersion} 低于最低版本 ${pythonFloor}`
          : `未找到可用的 Python 解释器。已尝试：${(base?.failures || []).slice(-4).join('; ')}`,
      installable: false,
      action: 'install-python',
      hint: {
        zh: `安装 Python ${pythonFloor} 及以上（Windows 可执行 winget install -e --id Python.Python.3.12；macOS 可安装 Xcode Command Line Tools、python.org 或 Homebrew 的 Python，也可使用 DSH 自带的运行时），装完后点“重新检测”。`,
        en: `Install Python ${pythonFloor}+ (on Windows: winget install -e --id Python.Python.3.12; on macOS: Xcode Command Line Tools, python.org or a Homebrew Python also work, as does the runtime shipped with DSH), then press Recheck.`,
      },
      target: 'system',
    });

    for (const requirement of PYTHON_REQUIREMENTS) {
      items.push(requirementItem(requirement, probe, runtimePath, settings.mode));
    }

    items.push({
      id: 'chromium',
      kind: 'browser',
      level: 'degraded',
      status: chromium?.ok ? 'ok' : 'missing',
      title: { zh: 'Chromium 内核浏览器（PDF 输出）', en: 'Chromium browser (PDF output)' },
      why: {
        zh: '渲染出的 LaTeX HTML 需要无头浏览器打印成 PDF；缺少时只会输出 HTML 与 Markdown，插件其余功能不受影响。',
        en: 'The LaTeX HTML is printed to PDF by a headless browser; without one only HTML and Markdown are produced, everything else still works.',
      },
      version: '',
      path: chromium?.path || '',
      source: chromium?.ok ? chromium.source : 'none',
      product: chromium?.product || '',
      found: Boolean(chromium?.ok),
      detail: chromium?.ok ? '' : '未找到 Chrome / Edge / Chromium；可通过配置项 chromePath 指定。',
      installable: false,
      action: 'install-browser',
      hint: {
        zh: '安装 Google Chrome 或 Microsoft Edge，或在插件配置里把 chromePath 指向浏览器可执行文件。',
        en: 'Install Google Chrome or Microsoft Edge, or point the plugin config chromePath at a browser executable.',
      },
      target: 'system',
    });

    const formulaHint = {
      zh: '把所有缺项一次性补齐：只安装缺失的包，已满足的不会重装。',
      en: 'Install every missing item at once: only missing packages are installed, satisfied ones are left alone.',
    };

    const blocking = items.filter((item) => item.level === 'blocking' && item.status !== 'ok');
    const degraded = items.filter((item) => item.level !== 'blocking' && item.status !== 'ok');
    return {
      protocol: ENV_PROTOCOL,
      ok: blocking.length === 0,
      checkedAt: nowIso(),
      platform: process.platform,
      arch: process.arch,
      python: {
        ok: pythonOk,
        path: pythonOk ? String(base.python?.executable || base.command || '') : '',
        version: pythonOk ? String(base.python?.version || '') : '',
        implementation: pythonOk ? String(base.python?.implementation || '') : '',
        source: pythonOk ? base.source : 'none',
        isVenv: Boolean(pythonOk && base.python?.isVenv),
        attempts: pythonOk ? base.failures || [] : base?.failures || [],
      },
      runtime: {
        path: runtimePath,
        mode: settings.mode,
        envDir: settings.mode === 'system' ? '' : settings.envDir,
        isVenv: Boolean(probe?.ok && probe.python?.isVenv),
        probeOk: Boolean(probe?.ok),
        probeError: probe?.error || '',
        modules: probe?.ok ? Object.fromEntries(Object.entries(probe.modules || {}).map(([key, value]) => [key, value])) : {},
      },
      items,
      blocking: blocking.map((item) => item.id),
      degraded: degraded.map((item) => item.id),
      needsInstall: items.filter((item) => item.installable && item.status !== 'ok').map((item) => item.id),
      hint: formulaHint,
      install: {
        mode: settings.mode,
        dir: settings.mode === 'system' ? '' : settings.envDir,
        dirIsDefault: settings.envDirIsDefault,
        managed: settings.mode !== 'system',
        exists: settings.mode === 'system' ? true : Boolean(runtimePath),
        venvPython: settings.mode === 'system' ? '' : venvPythonPath(settings.envDir),
      },
      mirror: { id: settings.mirrorId, url: settings.mirrorUrl, title: settings.mirrorTitle },
      mirrors: PIP_MIRRORS.map((entry) => ({ id: entry.id, url: entry.url, title: entry.title })),
      settings: {
        pythonPath: settings.pythonPath,
        chromePath: settings.chromePath,
        envDir: settings.envDir,
        envDirIsDefault: settings.envDirIsDefault,
        mode: settings.mode,
        mirrorId: settings.mirrorId,
        yaml: settings.yaml,
      },
    };
  }

  async function probeUncached() {
    const settings = await effectiveSettings();
    const base = await discoverBase(settings);
    const runtimePath = runtimeInterpreter(settings, base) || (base?.ok ? base.python?.executable || base.command : '');
    const probe = runtimePath ? await readEnvProbe(runtimePath, settings) : { ok: false, error: 'no interpreter available' };
    const chromium = await resolveChromePath(settings);
    const report = buildReport({ settings, base, chromium, probe, runtimePath });
    if (settings.mode !== 'system') {
      try {
        await fsp.mkdir(settings.envDir, { recursive: true });
        await fsp.access(settings.envDir, fs.constants.W_OK);
        if (report.install) report.install.writable = true;
      } catch {
        if (report.install) report.install.writable = false;
      }
    } else if (report.install) {
      report.install.writable = false;
    }
    log(
      `environment: ${report.ok ? 'ready' : 'incomplete'} (python=${report.python.path || 'none'}, missing=${report.blocking.join(',') || 'none'})`,
    );
    return report;
  }

  async function probe({ refresh = false } = {}) {
    if (!refresh && cached && Date.now() - cached.at < PROBE_TTL_MS) return cached.report;
    if (probing) return probing;
    probing = probeUncached()
      .then((report) => {
        cached = { at: Date.now(), report };
        return report;
      })
      .finally(() => {
        probing = null;
      });
    return probing;
  }

  /** Last report without probing; used by health and the job gate's fast path. */
  function cachedReport() {
    return cached ? cached.report : null;
  }

  async function requirePython() {
    const report = await probe();
    if (!report.python.ok) {
      throw new EnvError(
        'Python runtime is missing. Open the plugin page → Environment, install Python 3.10+, then recheck.',
        { code: 'env-python-missing', details: { report } },
      );
    }
    const missing = PYTHON_REQUIREMENTS.filter((requirement) => {
      const item = report.items.find((entry) => entry.id === requirement.id);
      return !item || item.status !== 'ok';
    }).map((requirement) => requirement.id);
    if (missing.length > 0) {
      throw new EnvError(
        `Python packages are missing (${missing.join(', ')}). Open the plugin page → Environment → Install missing items.`,
        { code: 'env-not-ready', details: { missing, report } },
      );
    }
    return report.runtime.path;
  }

  async function requireChrome() {
    const report = await probe();
    const item = report.items.find((entry) => entry.id === 'chromium');
    if (!item || !item.found) return null;
    return item.path;
  }

  function appendLog(lines) {
    if (!install) return;
    for (const line of lines) {
      if (!line) continue;
      install.log.push(String(line).slice(0, 900));
    }
    if (install.log.length > MAX_LOG_LINES) install.log.splice(0, install.log.length - MAX_LOG_LINES);
  }

  function step(id, title, status = 'pending', detail = '') {
    return { id, title, status, detail, startedAt: '', finishedAt: '' };
  }

  async function runStep(target, action) {
    target.status = 'running';
    target.startedAt = nowIso();
    try {
      const result = await action();
      target.status = 'ok';
      target.detail = typeof result === 'string' ? result : target.detail;
      return result;
    } catch (error) {
      target.status = 'failed';
      target.detail = String(error?.message ?? error).slice(0, 1500);
      throw error;
    } finally {
      target.finishedAt = nowIso();
    }
  }

  function installView() {
    if (!install) return null;
    return {
      id: install.id,
      status: install.status,
      startedAt: install.startedAt,
      finishedAt: install.finishedAt,
      steps: install.steps.map((entry) => ({ ...entry })),
      log: install.log.slice(-MAX_LOG_LINES),
      error: install.error,
      missingBefore: install.missingBefore,
      installed: install.installed,
      alreadySatisfied: install.alreadySatisfied,
      report: install.status === 'succeeded' ? install.report : null,
    };
  }

  async function performInstall({ ids, mode, dir, mirrorId } = {}) {
    const settings = await effectiveSettings();
    const nextMode = ENV_MODES.includes(mode) ? mode : settings.mode;
    let envDir = settings.envDir;
    if (nextMode !== 'system') {
      const value = normalizePath(dir);
      if (value && !path.isAbsolute(value)) throw new EnvError('install directory must be absolute', { code: 'env-invalid-directory' });
      envDir = value || settings.envDir;
    }
    if (mirrorId && !PIP_MIRRORS.some((entry) => entry.id === mirrorId)) {
      throw new EnvError('unknown pip mirror id', { code: 'env-invalid-mirror' });
    }
    const mirror = PIP_MIRRORS.find((entry) => entry.id === (mirrorId || settings.mirrorId)) || PIP_MIRRORS[0];

    const before = await probe({ refresh: true });
    const wanted = Array.isArray(ids) && ids.length > 0
      ? ids.filter((id) => PYTHON_REQUIREMENTS.some((requirement) => requirement.id === id))
      : before.items.filter((item) => item.installable && item.status !== 'ok').map((item) => item.id);
    const wantedRequirements = PYTHON_REQUIREMENTS.filter((requirement) => wanted.includes(requirement.id));

    install = {
      id: randomId('env'),
      status: 'running',
      startedAt: nowIso(),
      finishedAt: null,
      steps: [],
      log: [],
      error: '',
      missingBefore: before.items.filter((item) => item.installable && item.status !== 'ok').map((item) => item.id),
      installed: [],
      alreadySatisfied: wantedRequirements.length === 0,
      report: null,
    };
    const state = install;
    installAbort = new AbortController();
    const signal = installAbort.signal;

    void (async () => {
      try {
        if (wantedRequirements.length === 0) {
          appendLog([
            '[env] nothing to install: every requested dependency is already satisfied',
            wanted.length === 0 ? '[env] requested ids are all satisfied or unknown' : '',
          ]);
          state.status = 'succeeded';
          state.report = await probe({ refresh: true });
          return;
        }

        const base = await discoverBase(settings);
        if (!base?.ok) throw new EnvError('A Python interpreter is required before packages can be installed.', { code: 'env-python-missing' });

        let targetPython = base.python?.executable || base.command;
        if (nextMode !== 'system') {
          const createStep = step('venv', {
            zh: `创建独立 Python 环境：${envDir}`,
            en: `Create private Python environment: ${envDir}`,
          });
          state.steps.push(createStep);
          targetPython = await runStep(createStep, async () => {
            const candidate = venvPythonPath(envDir);
            try {
              const stat = await fsp.stat(candidate);
              if (stat.isFile()) {
                appendLog(`[env] reusing existing environment ${candidate}`);
                return candidate;
              }
            } catch {
              /* create below */
            }
            await fsp.mkdir(path.dirname(envDir), { recursive: true });
            appendLog(`[env] creating virtual environment at ${envDir}`);
            const basePython = base.python?.executable || base.command;
            await run({
              // macOS: an interpreter that lives inside an .app bundle is signed
              // with the app's Team ID under the hardened runtime, and such a
              // process refuses to dlopen a pip wheel (ad-hoc signed, no Team
              // ID). Copy the binary instead of symlinking it and ad-hoc re-sign
              // the private copy: the flag lives only in our own venv, and
              // third-party wheels (PyMuPDF) then load normally.
              argv: [basePython, '-m', 'venv', ...(needsRelocatableCopy(basePython) ? ['--copies'] : []), envDir],
              signal,
              timeoutMs: VENV_CREATE_TIMEOUT_MS,
              label: 'python -m venv',
              onLine: (line) => appendLog([`[venv] ${line}`]),
            });
            if (needsRelocatableCopy(basePython)) {
              const resigned = await resignAppBundleCopy(venvPythonPath(envDir), signal);
              if (resigned) appendLog([`[env] re-signed the private interpreter copy for third-party wheels: ${resigned}`]);
            }
            try {
              const stat = await fsp.stat(candidate);
              if (!stat.isFile()) throw new Error('venv interpreter was not created');
            } catch {
              throw new Error(`python -m venv did not produce ${candidate}`);
            }
            return candidate;
          });
        } else if (nextMode === 'system') {
          state.steps.push(step('system', { zh: '使用系统 Python（不创建独立环境）', en: 'Use the system Python (no private environment)' }, 'skipped'));
        }

        // Persist the chosen target BEFORE verification: the fresh environment
        // must be what the next probe resolves. A failed pip run then still
        // leaves the target remembered, so a retry only fills the remaining gap
        // instead of creating another environment.
        const persistMode = nextMode === 'system' ? 'system' : (normalizePath(dir) ? 'custom' : 'plugin');
        await saveSettings({
          mode: persistMode,
          envDir: persistMode === 'system' ? '' : envDir,
          mirrorId: mirror.id,
        }).catch((error) => appendLog([`[env] could not persist settings: ${error?.message ?? error}`]));
        cached = null;
        discoveryCache = null;

        const pipStep = step('pip', {
          zh: `安装缺失的 Python 包（${wantedRequirements.map((entry) => entry.package).join(', ')}）`,
          en: `Install missing Python packages (${wantedRequirements.map((entry) => entry.package).join(', ')})`,
        });
        state.steps.push(pipStep);
        await runStep(pipStep, async () => {
          const argv = [
            targetPython,
            '-m',
            'pip',
            'install',
            '--disable-pip-version-check',
            '--no-input',
            '--no-warn-script-location',
          ];
          if (nextMode === 'system') argv.push('--user');
          if (mirror.url) argv.push('-i', mirror.url);
          for (const requirement of wantedRequirements) argv.push(requirement.requirement);
          appendLog([`[env] ${argv.map((part) => (part.includes(' ') ? `"${part}"` : part)).join(' ')}`]);
          await run({
            argv,
            signal,
            timeoutMs: PIP_TIMEOUT_MS,
            label: 'pip install',
            onLine: (line) => appendLog([`[pip] ${line}`]),
          });
          state.installed = wantedRequirements.map((entry) => entry.package);
          return `installed ${state.installed.join(', ')}`;
        });

        const verifyStep = step('verify', { zh: '复查环境', en: 'Recheck the environment' });
        state.steps.push(verifyStep);
        await runStep(verifyStep, async () => {
          cached = null;
          discoveryCache = null;
          const report = await probe({ refresh: true });
          state.report = report;
          if (!report.ok) {
            const missing = report.items.filter((item) => item.level === 'blocking' && item.status !== 'ok').map((item) => item.id);
            throw new Error(`still missing after install: ${missing.join(', ') || 'unknown'}`);
          }
          return 'environment ready';
        });

        state.status = 'succeeded';
      } catch (error) {
        const aborted = Boolean(signal.aborted);
        state.status = aborted ? 'cancelled' : 'failed';
        state.error = String(error?.message ?? error).slice(0, 2000);
        appendLog([`[env] ${aborted ? 'cancelled' : 'failed'}: ${state.error}`]);
      } finally {
        state.finishedAt = nowIso();
        installAbort = null;
      }
    })();

    return installView();
  }

  async function startInstall(request = {}) {
    if (install && install.status === 'running') {
      throw new EnvError('an environment install is already running', { code: 'env-install-busy' });
    }
    return performInstall(request || {});
  }

  function installStatus(id) {
    const view = installView();
    if (!view) return null;
    if (id && view.id !== id) return null;
    return view;
  }

  function cancelInstall() {
    if (!install || install.status !== 'running' || !installAbort) {
      return installView();
    }
    appendLog(['[env] cancellation requested']);
    installAbort.abort(new Error('cancelled by user'));
    return installView();
  }

  async function summary() {
    const report = cachedReport();
    if (!report) return { protocol: ENV_PROTOCOL, status: 'unknown', ok: false };
    return {
      protocol: ENV_PROTOCOL,
      status: report.ok ? 'ready' : 'incomplete',
      ok: report.ok,
      checkedAt: report.checkedAt,
      python: report.python.path,
      pythonVersion: report.python.version,
      missing: report.blocking,
      degraded: report.degraded,
      needsInstall: report.needsInstall,
      installRunning: Boolean(install && install.status === 'running'),
    };
  }

  function diagnostics() {
    const report = cachedReport();
    return {
      settingsFile,
      probeScript,
      stateRoot,
      probeCachedAt: cached ? new Date(cached.at).toISOString() : null,
      lastReport: report,
      install: installView(),
    };
  }

  return {
    probe,
    refresh: () => probe({ refresh: true }),
    requirePython,
    requireChrome,
    resolveChromePath: async () => {
      const settings = await effectiveSettings();
      return resolveChromePath(settings);
    },
    settings: effectiveSettings,
    updateSettings: saveSettings,
    startInstall,
    installStatus,
    cancelInstall,
    summary,
    cachedReport,
    diagnostics,
    venvPythonPath: () => effectiveSettings().then((settings) => venvPythonPath(settings.envDir)),
    requirements: PYTHON_REQUIREMENTS,
    mirrors: PIP_MIRRORS,
  };
}
