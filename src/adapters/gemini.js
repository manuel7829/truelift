// Google Gemini CLI chat recordings: ~/.gemini/tmp/<projectHash>/chats/session-*.jsonl
// Format checked against google-gemini/gemini-cli source (Nov 2026): first line = metadata,
// then one message record per line, plus {"$set":{...}} and {"$rewindTo": id} update lines. Legacy: one .json object.
import fs from 'node:fs';
import path from 'node:path';
import { hash } from '../parse.js';
import { readText } from '../readfile.js';
import { newRaw, touchTime, addUsage, userPrompt, assistantText, editEvent, shellEdit, commandKinds, commandResult, finish, textDeep } from './common.js';

const EDIT_TOOLS = new Set(['replace', 'write_file', 'edit']);
const contentText = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.map((p) => (p && typeof p.text === 'string' ? p.text : '')).join('\n') : '');

function readRecords(file) {
  const raw = readText(file);
  let meta = {};
  let errors = 0;
  const order = [];
  const byId = new Map();
  const put = (m) => {
    const id = m.id ?? `__${order.length}`;
    if (!byId.has(id)) order.push(id);
    byId.set(id, m); // later writes of the same message replace earlier ones
  };
  if (file.replace(/\.zst$/, '').endsWith('.json')) {
    try {
      const j = JSON.parse(raw);
      meta = j || {};
      for (const m of (j && j.messages) || []) put(m);
    } catch { errors++; }
  } else {
    let first = true;
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      let o;
      try { o = JSON.parse(line); } catch { errors++; continue; }
      if (!o || typeof o !== 'object') { errors++; continue; }
      if (first && o.sessionId && !o.type) { meta = { ...o }; first = false; continue; }
      first = false;
      if (o.$set && typeof o.$set === 'object') { Object.assign(meta, o.$set); continue; }
      if (o.$rewindTo !== undefined) {
        // Conversation was rewound: drop the target message and everything after it.
        const i = order.indexOf(o.$rewindTo);
        if (i >= 0) for (const id of order.splice(i)) byId.delete(id);
        continue;
      }
      if (o.type) put(o);
    }
  }
  return { meta, messages: order.map((id) => byId.get(id)), errors };
}

export function parseGemini(file, { salt = '' } = {}) {
  const r = newRaw('gemini-cli');
  const { meta, messages, errors } = readRecords(file);
  r.parseErrors = errors;
  r.sessionId = meta.sessionId ? 'gemini:' + meta.sessionId : null;
  if (meta.projectHash) r.project = hash(meta.projectHash, salt);
  touchTime(r, meta.startTime); touchTime(r, meta.lastUpdated);
  // Subagent files live in chats/<parentSessionId>/<sessionId>.jsonl
  if (meta.kind === 'subagent' || path.basename(path.dirname(file)) !== 'chats') {
    r.sidechainOnly = true;
    const parentDir = path.basename(path.dirname(file));
    if (parentDir !== 'chats') r.parentId = 'gemini:' + parentDir;
  }
  for (const m of messages) {
    if (!m || typeof m !== 'object') continue;
    r.lines++;
    const ts = typeof m.timestamp === 'string' ? m.timestamp : null;
    touchTime(r, ts);
    if (m.type === 'user') {
      if (contentText(m.content).trim()) userPrompt(r);
    } else if (m.type === 'gemini') {
      const model = typeof m.model === 'string' ? m.model : 'unknown';
      const t = m.tokens;
      if (t && typeof t === 'object') {
        // promptTokenCount (input) includes cached tokens; thoughts are billed as output.
        const cached = t.cached || 0;
        addUsage(r, model, { input: Math.max(0, (t.input || 0) - cached), output: (t.output || 0) + (t.thoughts || 0), cacheRead: cached, cacheWrite: 0 });
      }
      for (const tc of Array.isArray(m.toolCalls) ? m.toolCalls : []) {
        if (!tc || typeof tc !== 'object') continue;
        r.toolCalls++;
        const name = String(tc.name || '');
        const args = tc.args && typeof tc.args === 'object' ? tc.args : {};
        if (tc.status === 'cancelled') continue;
        if (name === 'activate_skill' && (args.name || args.skill)) r.skills.add(String(args.name || args.skill));
        if (name.includes('__')) r.mcpServers.add(name.split('__')[0] || 'unknown');
        const tts = typeof tc.timestamp === 'string' ? tc.timestamp : ts;
        if (EDIT_TOOLS.has(name) && tc.status !== 'error') editEvent(r, [args.file_path], tts);
        if (name === 'run_shell_command' && typeof args.command === 'string') {
          shellEdit(r, String(args.command || ''), tts);
          const kinds = commandKinds(args.command);
          if (!kinds.length) continue;
          const out = textDeep(tc.result);
          const em = out.match(/Exit Code: (-?\d+)/);
          // Gemini only prints "Exit Code" for non-zero exits; a finished call without it exited 0.
          const finished = tc.status === 'success' || tc.status === 'error';
          const exitCode = em ? Number(em[1]) : finished ? 0 : null;
          commandResult(r, kinds, { exitCode, output: out, failed: tc.status === 'error', ts: tts });
        }
      }
      assistantText(r, contentText(m.content), model, ts);
    }
  }
  if (!r.endedAt) { // no timestamps: fall back to the file's modification time
    try { r.endedAt = r.startedAt = fs.statSync(file).mtime.toISOString(); } catch { /* keep null */ }
  }
  return finish(r);
}
