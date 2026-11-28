/**
 * Per-document viewer state for the independent paper workbench window.
 *
 * The standalone window lives in a different browser context than the Harness
 * Electron page, so the Host (this module) is the only cross-engine place to
 * remember window geometry and reading preferences. The store is intentionally
 * small and last-writer-wins per key; it is a UI preference cache, never a
 * second source of truth for documents/jobs.
 *
 * Safety: atomic write (tmp + rename) with a `.bak` copy, serialized writes,
 * cached reads and a validated field whitelist. A corrupt file is reported and
 * kept as `.corrupt-<ts>` instead of being overwritten silently.
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { nowIso } from './util.js';

const KEY_RE = /^(doc|job):[A-Za-z0-9-]{1,80}$/;
// 500 keys × a small per-key payload (~150 B) fits comfortably; keep the whole
// store bound consistent with MAX_KEYS instead of failing writes at ~95 keys.
const MAX_BYTES = 512 * 1024;
const MAX_KEYS = 500;

function clampNumber(value, min, max, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, Math.round(number)));
}

function cleanState(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const state = {};
  if (raw.width !== undefined) state.width = clampNumber(raw.width, 400, 10000, 1500);
  if (raw.height !== undefined) state.height = clampNumber(raw.height, 400, 10000, 950);
  if (raw.left !== undefined) state.left = clampNumber(raw.left, -10000, 10000, 60);
  if (raw.top !== undefined) state.top = clampNumber(raw.top, -10000, 10000, 40);
  if (raw.compare !== undefined) state.compare = Boolean(raw.compare);
  if (raw.zoomSrc !== undefined) state.zoomSrc = clampNumber(raw.zoomSrc, 60, 240, 100);
  if (raw.zoomTgt !== undefined) state.zoomTgt = clampNumber(raw.zoomTgt, 60, 240, 100);
  if (raw.sidebarWidth !== undefined) state.sidebarWidth = clampNumber(raw.sidebarWidth, 240, 1200, 368);
  if (raw.view !== undefined) {
    const view = String(raw.view).trim();
    if (['reader', 'source', 'preview'].includes(view)) state.view = view;
  }
  if (!Object.keys(state).length) return null;
  state.updatedAt = nowIso();
  return state;
}

export function createViewerState({ stateRoot, log = () => {} }) {
  const file = path.join(stateRoot, 'viewer-state.json');
  const tmpFile = `${file}.tmp`;
  const backupFile = `${file}.bak`;
  let states = {};
  let loaded = false;
  let chain = Promise.resolve();

  async function load() {
    if (loaded) return states;
    try {
      const raw = await fsp.readFile(file, 'utf8');
      const data = JSON.parse(raw);
      if (data && typeof data === 'object' && data.states && typeof data.states === 'object') {
        for (const [key, value] of Object.entries(data.states)) {
          if (!KEY_RE.test(key)) continue;
          const clean = cleanState(value);
          if (clean) states[key] = clean;
        }
      }
      loaded = true;
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        loaded = true;
        return states;
      }
      // Keep the unreadable payload instead of silently overwriting it.
      const quarantine = `${file}.corrupt-${Date.now()}`;
      try {
        await fsp.rename(file, quarantine);
        log(`viewer-state: unreadable store quarantined to ${path.basename(quarantine)}`);
      } catch {
        log(`viewer-state: unreadable store (${error?.message ?? error})`);
      }
      states = {};
      loaded = true;
    }
    return states;
  }

  async function persist() {
    const payload = { version: 1, states };
    const body = JSON.stringify(payload);
    if (Buffer.byteLength(body, 'utf8') > MAX_BYTES) {
      const error = new Error('viewer-state store exceeds its size limit');
      error.status = 413;
      throw error;
    }
    await fsp.mkdir(path.dirname(file), { recursive: true });
    try {
      await fsp.copyFile(file, backupFile);
    } catch {
      /* first write */
    }
    await fsp.writeFile(tmpFile, body, 'utf8');
    await fsp.rename(tmpFile, file);
  }

  function enqueue(operation) {
    const next = chain.catch(() => {}).then(operation);
    chain = next.catch(() => {});
    return next;
  }

  return {
    async all() {
      await load();
      return { ...states };
    },
    async get(key) {
      const id = String(key ?? '');
      if (!KEY_RE.test(id)) {
        const error = new Error('invalid viewer-state key');
        error.status = 400;
        throw error;
      }
      await load();
      return states[id] ? { ...states[id] } : null;
    },
    async set(key, rawState) {
      const id = String(key ?? '');
      if (!KEY_RE.test(id)) {
        const error = new Error('invalid viewer-state key');
        error.status = 400;
        throw error;
      }
      const clean = cleanState(rawState);
      if (!clean) {
        const error = new Error('viewer-state payload is empty');
        error.status = 400;
        throw error;
      }
      return enqueue(async () => {
        await load();
        states[id] = { ...(states[id] || {}), ...clean };
        if (Object.keys(states).length > MAX_KEYS) {
          const sorted = Object.entries(states)
            .sort((a, b) => String(a[1].updatedAt || '').localeCompare(String(b[1].updatedAt || '')));
          for (const [oldKey] of sorted.slice(0, Object.keys(states).length - MAX_KEYS)) delete states[oldKey];
        }
        await persist();
        return { ...states[id] };
      });
    },
    async reload() {
      loaded = false;
      states = {};
      return load();
    },
    file,
    sizeLimit: MAX_BYTES,
  };
}

export { KEY_RE as VIEWER_STATE_KEY_RE };
