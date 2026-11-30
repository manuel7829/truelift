// Finds transcripts of supported agents, groups each session with its subagent files, stores one summary per session.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseRaw, finalize } from './parse.js';
import { parseCodex } from './adapters/codex.js';
import { parseGemini } from './adapters/gemini.js';
import { saveSession, compact, findTranscripts, getSalt } from './store.js';

export function codexDir() {
  return process.env.TRUELIFT_CODEX_DIR || path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'));
}
export function geminiDir() {
  return process.env.TRUELIFT_GEMINI_DIR || path.join(os.homedir(), '.gemini', 'tmp');
}

function walk(root, maxDepth, accept) {
  const out = [];
  if (!root || !fs.existsSync(root)) return out;
  const go = (dir, depth) => {
    let ents = [];
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of ents) {
      const p = path.join(dir, ent.name);
      if (ent.isDirectory() && depth < maxDepth) go(p, depth + 1);
      else if (ent.isFile() && accept(p)) out.push(p);
    }
  };
  go(root, 0);
  return out;
}

export function sources({ claudeRoot, codexRoot = codexDir(), geminiRoot = geminiDir() } = {}) {
  const list = [
    ...findTranscripts(claudeRoot).map((f) => [f, parseRaw]),
    ...walk(path.join(codexRoot, 'sessions'), 4, (p) => /rollout-.*\.jsonl(\.zst)?$/.test(p)).map((f) => [f, parseCodex]),
    ...walk(path.join(codexRoot, 'archived_sessions'), 1, (p) => /rollout-.*\.jsonl(\.zst)?$/.test(p)).map((f) => [f, parseCodex]),
    ...walk(geminiRoot, 3, (p) => p.includes(`${path.sep}chats${path.sep}`) && /\.jsonl?(\.zst)?$/.test(p)).map((f) => [f, parseGemini]),
  ];
  // If a session exists both plain and compressed, read it once (the plain file is the live one).
  const plain = new Set(list.map(([f]) => f));
  return list.filter(([f]) => !(f.endsWith('.zst') && plain.has(f.slice(0, -4))));
}

export function scanAll(claudeRoot, opts = {}) {
  const salt = getSalt();
  const files = sources({ claudeRoot, ...opts });
  const groups = new Map();
  let failed = 0;
  for (const [f, parse] of files) {
    try {
      const r = parse(f, { salt });
      if (!r.sessionId) continue;
      const key = r.parentId || r.sessionId; // subagent files join their parent session
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(r);
    } catch { failed++; }
  }
  let ok = 0;
  const collected = [];
  for (const [key, raws] of groups) {
    const s = finalize(raws);
    if (s && !s.sessionId) s.sessionId = key;
    if (s && raws.every((x) => x.sidechainOnly)) s.sessionId = key; // parent file missing: keep the parent's id
    if (opts.collect) { if (s) collected.push(s); continue; }
    if (saveSession(s)) ok++;
  }
  if (opts.collect) return collected;
  return { files: files.length, ok, failed, total: compact() };
}

// For the Claude Code Stop hook: the main transcript plus any subagent transcripts of the same session.
// Layouts seen: <project>/<sid>/subagents/*.jsonl and <project>/agent-*.jsonl (same sessionId inside).
export function recordSession(transcriptPath) {
  const salt = getSalt();
  const main = parseRaw(transcriptPath, { salt });
  const raws = [main];
  const dir = path.dirname(transcriptPath);
  const candidates = [];
  if (main.sessionId) {
    const sub = path.join(dir, main.sessionId, 'subagents');
    if (fs.existsSync(sub)) for (const f of fs.readdirSync(sub)) if (f.endsWith('.jsonl')) candidates.push(path.join(sub, f));
  }
  // Older layout: agent-*.jsonl next to the transcript. Only parse files that mention this session id in their first 4 KB.
  for (const f of fs.readdirSync(dir)) {
    if (!/^agent-.*\.jsonl$/.test(f) || !main.sessionId) continue;
    try {
      const fd = fs.openSync(path.join(dir, f), 'r');
      const buf = Buffer.alloc(4096);
      const n = fs.readSync(fd, buf, 0, 4096, 0);
      fs.closeSync(fd);
      if (buf.subarray(0, n).toString('utf8').includes(main.sessionId)) candidates.push(path.join(dir, f));
    } catch { /* skip */ }
  }
  for (const f of candidates) {
    if (f === transcriptPath) continue;
    try {
      const r = parseRaw(f, { salt });
      if (r.sessionId && r.sessionId === main.sessionId) raws.push(r);
    } catch { /* skip */ }
  }
  // Append only; compaction happens in `scan`/`report`, never inside the hook (no rewrite races between sessions).
  return saveSession(finalize(raws));
}
