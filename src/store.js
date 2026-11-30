// Local-only storage. Nothing here talks to the network.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

export function dataDir() {
  // One location for the plugin hook and the npm CLI alike, so both see the same data.
  const d = process.env.TRUELIFT_DATA || path.join(os.homedir(), '.truelift');
  fs.mkdirSync(d, { recursive: true });
  return d;
}

const file = () => path.join(dataDir(), 'sessions.jsonl');

export function loadSessions() {
  const f = file();
  if (!fs.existsSync(f)) return [];
  const byId = new Map();
  for (const line of fs.readFileSync(f, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      const s = JSON.parse(line);
      if (s && s.sessionId) byId.set(s.sessionId, s); // later lines win
    } catch { /* skip broken line */ }
  }
  return [...byId.values()];
}

export function saveSession(s) {
  if (!s || !s.sessionId) return false;
  // Defense in depth: claim sentences exist only in `truelift sample` and are never written to disk.
  const clean = { ...s, claims: (s.claims || []).map(({ text, ...c }) => c) };
  fs.appendFileSync(file(), JSON.stringify(clean) + '\n');
  return true;
}

// Rewrites the file with one line per session (keeps it small after many re-scans).
// Atomic: write a temp file and rename, so a concurrent append is never half-overwritten.
export function compact() {
  const all = loadSessions();
  const tmp = `${file()}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, all.map((s) => JSON.stringify(s)).join('\n') + (all.length ? '\n' : ''));
  fs.renameSync(tmp, file());
  return all.length;
}

export function loadPrices() {
  const f = path.join(dataDir(), 'prices.json');
  if (!fs.existsSync(f)) return null;
  try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; }
}

export function claudeProjectsDir() {
  const base = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
  return path.join(base, 'projects');
}

export function findTranscripts(root = claudeProjectsDir()) {
  const out = [];
  if (!fs.existsSync(root)) return out;
  const walk = (dir, depth) => {
    let ents = [];
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; } // unreadable folder: skip it
    for (const ent of ents) {
      const p = path.join(dir, ent.name);
      if (ent.isDirectory() && depth < 3) walk(p, depth + 1);
      else if (ent.isFile() && ent.name.endsWith('.jsonl')) out.push(p);
    }
  };
  walk(root, 0);
  return out;
}

// Per-install random salt, so project hashes can't be reversed by hashing common paths.
export function getSalt() {
  const f = path.join(dataDir(), 'salt');
  if (fs.existsSync(f)) return fs.readFileSync(f, 'utf8').trim();
  const s = crypto.randomBytes(16).toString('hex');
  fs.writeFileSync(f, s);
  return s;
}
