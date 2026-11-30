// Shared building blocks for non-Claude agent adapters. Each adapter returns the same "raw" shape as parseRaw().
import { detectClaims, detectClaimSentences, sampling } from '../claims.js';
import { classifyCommand, shellEditTargets, kindVerdict, DOC_FILE_RE, emptyUsage } from '../parse.js';

export function newRaw(agent) {
  return {
    agent, sessionId: null, parentId: null, project: null, startedAt: null, endedAt: null,
    models: {}, tokens: emptyUsage(), prompts: 0, toolCalls: 0, toolErrors: 0,
    skills: new Set(), mcpServers: new Set(), testRuns: 0, testFails: 0, testMasked: 0, builds: 0,
    parseErrors: 0, lines: 0, sidechainLines: 0, sidechainOnly: false,
    events: [], claims: [], _seq: 0, _lastText: null,
  };
}

export function touchTime(r, ts) {
  if (typeof ts !== 'string') return;
  if (!r.startedAt || ts < r.startedAt) r.startedAt = ts;
  if (!r.endedAt || ts > r.endedAt) r.endedAt = ts;
}

export function addUsage(r, model, add) {
  if (!add.input && !add.output && !add.cacheRead && !add.cacheWrite) return;
  const m = (r.models[model || 'unknown'] ||= emptyUsage());
  for (const k of Object.keys(add)) { const v = Number(add[k]) || 0; r.tokens[k] += v; m[k] += v; }
}

export function userPrompt(r) {
  closeTurn(r);
  r.prompts++;
}

export function assistantText(r, text, model, ts) {
  if (typeof text !== 'string' || !text.trim()) return;
  const next = { types: detectClaims(text), texts: sampling.on ? Object.fromEntries(detectClaimSentences(text).map((c) => [c.type, c.sentence])) : null, model: model || 'unknown', ts: ts || null, seq: r._seq++, evAt: r.events.length };
  r._lastText = mergeText(r._lastText, next);
}

// Texts with no edit or command between them form one summary ("Done, tests pass." -> todo update -> "Let me know.").
export function mergeText(prev, next) {
  if (!prev || prev.evAt !== next.evAt) return next;
  return { ...next, types: [...new Set([...prev.types, ...next.types])], texts: next.texts ? { ...(prev.texts || {}), ...next.texts } : null };
}

export function closeTurn(r) {
  const t = r._lastText;
  if (t) for (const type of t.types) r.claims.push({ type, model: t.model, ts: t.ts, seq: t.seq, ...(t.texts ? { text: t.texts[type] } : {}) });
  r._lastText = null;
}

export function editEvent(r, filePaths, ts) {
  const paths = (filePaths || []).filter(Boolean);
  // Docs-only edits don't need tests to back a "done". Unknown paths count as code edits.
  if (paths.length && paths.every((p) => DOC_FILE_RE.test(p))) return;
  r.events.push({ t: 'edit', ts: ts || null, seq: r._seq++ });
}

export const commandKinds = (cmd) => classifyCommand(cmd);
// A shell command that writes code files (sed -i, >, tee, Set-Content) is a code edit.
export function shellEdit(r, cmd, ts) { const f = shellEditTargets(cmd); if (f.length) editEvent(r, f, ts); }

// Records the result of a shell command that ran tests/builds/commits.
// exitCode: number, or null when the output doesn't say (still running, truncated).
export function commandResult(r, kinds, { exitCode, output, failed, ts, seq }) {
  const err = failed === true || (typeof exitCode === 'number' && exitCode !== 0);
  if (err) r.toolErrors++;
  r.matched ||= {};
  for (const k of kinds) { const key = `${k.kind}:${k.head || '?'}`; r.matched[key] = (r.matched[key] || 0) + 1; }
  kinds = kinds.filter((k) => k.kind !== 'syntax');
  const code = typeof exitCode === 'number' ? exitCode : err ? 1 : null;
  kinds.forEach((k, i) => {
    const ok = kindVerdict(k, { err, out: output, exitCode: code });
    if (k.kind === 'test') {
      r.testRuns++;
      if (ok === false) r.testFails++;
      if (ok === null) r.testMasked++;
    }
    if (k.kind === 'build') r.builds++;
    // seq: position reserved when the command was seen (adapters that resolve results later).
    r.events.push({ t: k.kind, ok, ts: ts || null, seq: typeof seq === 'number' ? seq + i / 100 : r._seq++ });
  });
}

export function finish(r) {
  closeTurn(r);
  delete r._seq; delete r._lastText;
  return r;
}

// Collects all text from nested tool results (strings, {text}, {output}, arrays).
export function textDeep(v, depth = 0) {
  if (v == null || depth > 6) return '';
  if (typeof v === 'string') return v;
  if (Array.isArray(v)) return v.map((x) => textDeep(x, depth + 1)).join('\n');
  if (typeof v === 'object') return Object.values(v).map((x) => textDeep(x, depth + 1)).join('\n');
  return '';
}
