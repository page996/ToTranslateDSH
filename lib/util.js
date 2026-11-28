/**
 * Small, dependency-free helpers shared by the Paper PDF Translator host plugin.
 * All paths handled here are host paths; the plugin never accepts a path from
 * the browser without resolving it inside the configured workspace first.
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

export const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.pdf': 'application/pdf',
  '.md': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};

export function nowIso() {
  return new Date().toISOString();
}

export function sha1(text) {
  return crypto.createHash('sha1').update(String(text)).digest('hex');
}

export function randomId(prefix = 'job') {
  const stamp = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
  return `${prefix}-${stamp}-${crypto.randomBytes(3).toString('hex')}`;
}

export function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

export function splitIntoChunks(text, maxChars) {
  const chunks = [];
  let current = '';
  for (const line of String(text).split('\n')) {
    if (current.length + line.length + 1 > maxChars && current.length > 0) {
      chunks.push(current);
      current = '';
    }
    current += (current ? '\n' : '') + line;
  }
  if (current) chunks.push(current);
  return chunks;
}

/** Read a JSON file; returns `fallback` for a missing or malformed file. */
export async function readJson(file, fallback = undefined) {
  try {
    return JSON.parse(await fsp.readFile(file, 'utf8'));
  } catch {
    return fallback;
  }
}

export async function writeJson(file, value) {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  // Write in place: a temp-file rename can be refused by confined Windows file
  // policies, and job.json is tiny enough that atomic replacement is not worth
  // losing the checkpoint.
  await fsp.writeFile(file, JSON.stringify(value, null, 2), 'utf8');
}

export function ensureInside(root, candidate) {
  const resolvedRoot = path.resolve(root);
  const resolved = path.resolve(candidate);
  const relative = path.relative(resolvedRoot, resolved);
  if (relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))) return resolved;
  return undefined;
}

export function safeName(name, fallback = 'file') {
  const base = String(name || '').replace(/[\\/]/g, '_').replace(/[<>:"|?*\x00-\x1f]/g, '_').trim();
  const cleaned = base.replace(/^\.+/, '').slice(0, 120);
  return cleaned || fallback;
}

export function formatBytes(bytes) {
  const value = Number(bytes) || 0;
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / 1024 / 1024).toFixed(1)} MB`;
}

export function escapeHtml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Trim a possibly fenced model response down to the first JSON object/array. */
export function jsonFromModel(text) {
  const raw = String(text ?? '').trim();
  if (!raw) throw new Error('model returned an empty response');
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : raw;
  const start = candidate.search(/[[{]/);
  if (start === -1) throw new Error(`model response did not contain JSON: ${candidate.slice(0, 160)}`);
  const opener = candidate[start];
  const closer = opener === '[' ? ']' : '}';
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < candidate.length; index += 1) {
    const char = candidate[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === opener) depth += 1;
    else if (char === closer) {
      depth -= 1;
      if (depth === 0) {
        try {
          return JSON.parse(candidate.slice(start, index + 1));
        } catch (error) {
          throw new Error(`model returned invalid JSON: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }
  }
  throw new Error(`model returned truncated JSON: ${candidate.slice(start, start + 300)}`);
}

/** First fenced/plain markdown body, stripping a leading "translation:" style label. */
export function textFromModel(text) {
  let value = String(text ?? '').trim();
  const fenced = value.match(/^```(?:[a-z-]+)?\s*\n([\s\S]*?)\n```$/i);
  if (fenced) value = fenced[1].trim();
  value = value.replace(/^(?:translation|译文|译后|output)\s*[:：]\s*/i, '');
  return value.trim();
}

export function withTimeout(promise, timeoutMs, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${Math.round(timeoutMs / 1000)}s`)), timeoutMs);
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error('aborted'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason ?? new Error('aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export async function mapLimit(items, limit, operation) {
  const results = new Array(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) return;
      results[index] = await operation(items[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}

export function listFilesRecursive(root, options = {}) {
  const { maxDepth = 3, maxEntries = 300, filter = () => true } = options;
  const out = [];
  const walk = (dir, depth) => {
    if (out.length >= maxEntries || depth > maxDepth) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (out.length >= maxEntries) return;
      if (entry.name.startsWith('.') && entry.name !== '.dsh-paper-translator') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name === '.git') continue;
        walk(full, depth + 1);
      } else if (entry.isFile() && filter(full)) {
        try {
          const stat = fs.statSync(full);
          out.push({ path: full, name: entry.name, bytes: stat.size, mtime: stat.mtimeMs });
        } catch {
          /* raced with a delete */
        }
      }
    }
  };
  walk(root, 0);
  return out;
}
