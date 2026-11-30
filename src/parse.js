// Parses Claude Code session transcripts (JSONL) into a compact, privacy-safe summary.
// Only counts and categories leave this module: no code, no prompts, no file paths.
import fs from 'node:fs';
import crypto from 'node:crypto';
import { detectClaims, detectClaimSentences, sampling } from './claims.js';
import { readText } from './readfile.js';

// Matched against the start of each command segment (split on && || ; |), never anywhere in the line,
// so `cat jest.config.js` or `pip install pytest` are not test runs.
const TEST_CMD = /^(npm (run )?test|npm t|pnpm (run )?test|yarn (run )?test|bun (run )?test|npx (jest|vitest|mocha|playwright test)|jest|vitest( run)?|mocha|pytest|(python3?|python\.exe|py) -m (pytest|unittest)|uv run pytest|poetry run pytest|go test|cargo test|cargo nextest|dotnet test|mvn test|gradle test|\.\/gradlew test|rspec|bundle exec rspec|phpunit|vendor\/bin\/phpunit|make test|deno test|tox|nox|node --test)\b/;
const BUILD_CMD = /^(npm run build|pnpm (run )?build|yarn (run )?build|bun run build|tsc|npx tsc|cargo build|go build|make( (build|all))?$|gradle build|\.\/gradlew build|mvn (package|compile)|next build|vite build|dotnet build)\b/;
const COMMIT_CMD = /^git( -[cC] \S+)* commit\b/;
const PUSH_CMD = /^git( -[cC] \S+)* push\b/;
// Static checks (type check, lint, compile) count like a build: a real check of the code.
const CHECK_CMD = /^((python3?|py) -m (mypy|pyright|ruff( check)?|flake8|pylint)|mypy|pyright|ruff( check)?|flake8|npx (eslint|tsc)|eslint|cargo (check|clippy)|go vet|deno check)\b/;
// Syntax-only checks: shown in diagnostics, but they do not back a "done" (code that parses can still be broken).
const SYNTAX_CMD = /^((python3?|py) -m (py_compile|compileall)|node --check|php -l)\b/;
// Test output that means failure even when the exit code says otherwise.
export const FAIL_OUT = /\b[1-9]\d* (tests? )?(failed|failing|failures?|errors?)\b|^FAIL\b|\bTests? failed\b|\bFAILED\b/m;
const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
export const DOC_FILE_RE = /\.(md|mdx|txt|rst|adoc)$/i;
// Built-in Claude Code slash commands are not skills.
const BUILTIN_COMMANDS = new Set(['add-dir', 'agents', 'bashes', 'bug', 'clear', 'compact', 'config', 'context', 'cost', 'doctor', 'effort', 'exit', 'export', 'fast', 'feedback', 'help', 'hooks', 'ide', 'init', 'install-github-app', 'login', 'logout', 'mcp', 'memory', 'model', 'output-style', 'permissions', 'plugin', 'plugins', 'privacy-settings', 'quit', 'release-notes', 'resume', 'rewind', 'sandbox', 'skills', 'status', 'statusline', 'tasks', 'terminal-setup', 'theme', 'todos', 'upgrade', 'usage', 'vim']);

export const hash = (s, salt = '') => crypto.createHash('sha256').update(salt + String(s)).digest('hex').slice(0, 12);

function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter((b) => b && b.type === 'text').map((b) => b.text || '').join('\n');
}

const KNOWN_EXE = /^(python3?|py|node|npm|npx|pnpm|yarn|bun|git|pytest|dotnet|cargo|go|uv|poetry|deno|mypy|ruff|tsc|jest|vitest)$/i;

function stripPrefix(seg) {
  // Drop env assignments, PowerShell `&` / `$env:X=..`, and wrappers like `timeout 60` so the real command is at the start.
  let s = seg.trim().replace(/^((\w+=\S*\s+)|(\$env:\w+\s*=\s*\S+\s*)|(timeout\s+\S+\s+)|(time\s+)|(&\s*))*/, '');
  // "C:\\Python312\\python.exe" -m pytest  ->  python -m pytest ; npm.cmd test -> npm test
  const m = s.match(/^(?:"([^"]+)"|'([^']+)'|(\S+))(.*)$/s);
  if (m) {
    const exe = m[1] || m[2] || m[3];
    const base = exe.split(/[\\/]/).pop().replace(/\.(exe|cmd|bat|ps1)$/i, '');
    if (KNOWN_EXE.test(base) && base !== exe) s = base.toLowerCase() + m[4];
  }
  return s;
}

// Script bodies inside a command (PowerShell here-strings, bash heredocs, multi-line quoted code) are not commands.
function dropScriptBodies(cmd) {
  return cmd
    .replace(/@'[\s\S]*?'@|@"[\s\S]*?"@/g, 'STR')
    .replace(/<<-?\s*['"]?(\w+)['"]?[^\n]*\n[\s\S]*?\n\s*\1\b/g, 'STR')
    .replace(/"(?:[^"\\]|\\.)*\n(?:[^"\\]|\\.)*"|'[^']*\n[^']*'/g, 'STR');
}

// Unwraps `powershell.exe -NoProfile -Command "npm test"`, `pwsh -c`, `cmd /c`, `bash -lc '...'` (Windows + Unix).
export function unwrapShell(cmd) {
  let s = String(cmd ?? '').trim();
  for (let n = 0; n < 3; n++) {
    const m = s.match(/^"?[^\s"]*?\b(?:powershell|pwsh|bash|zsh|sh|cmd)(?:\.exe)?"?\s+(?:[^\s]+\s+)*?(?:-Command|-c|-lc|\/c|\/C)\s+([\s\S]+)$/i);
    if (!m) break;
    s = m[1].trim();
    const q = s[0];
    if ((q === '"' || q === "'") && s.endsWith(q) && s.length > 1) s = s.slice(1, -1).replace(q === '"' ? /\\"/g : /'\\''/g, q);
  }
  return s;
}

// Structure only: first words of a command; paths, file names and option values are masked.
export function maskHead(seg) {
  return seg.split(/\s+/).slice(0, 3).map((w) => (/[\\/:]/.test(w) || /\.\w{1,5}$/.test(w) ? '*' + ((w.match(/\.\w{1,5}$/) || [''])[0]) : w.includes('=') ? w.split('=')[0] + '=*' : /^["']/.test(w) ? '"*"' : w)).join(' ').slice(0, 40);
}

// Splits a shell command into segments and classifies them.
// masked = the test's exit code is hidden by a following pipe or `||`.
export function classifyCommand(cmd) {
  const tokens = dropScriptBodies(unwrapShell(cmd)).split(/(\|\||&&|;|\||\n)/);
  const out = [];
  for (let i = 0; i < tokens.length; i += 2) {
    const seg = stripPrefix(tokens[i] || '');
    const next = tokens[i + 1];
    let kind = null;
    if (TEST_CMD.test(seg)) kind = 'test';
    else if (BUILD_CMD.test(seg) || CHECK_CMD.test(seg)) kind = 'build';
    else if (SYNTAX_CMD.test(seg)) kind = 'syntax';
    else if (COMMIT_CMD.test(seg)) kind = 'commit';
    else if (PUSH_CMD.test(seg)) kind = 'push';
    if (kind) out.push({ kind, masked: next === '|' || next === '||', head: maskHead(seg) });
  }
  return out;
}

function resultIsError(block, entry) {
  if (block.is_error === true) return true;
  const r = entry && entry.toolUseResult;
  if (r && typeof r === 'object') {
    if (typeof r.exitCode === 'number' && r.exitCode !== 0) return true;
    if (r.interrupted === true) return true;
  }
  const c = typeof block.content === 'string' ? block.content : textOf(block.content);
  return /\bExit code [1-9]\d*\b/.test(c || '');
}

export const emptyUsage = () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });

// Reads one transcript file. Returns raw material; call finalize() to judge claims.
export function parseRaw(file, { salt = '' } = {}) {
  const raw = readText(file);
  const r = {
    sessionId: null, project: null, startedAt: null, endedAt: null,
    models: {}, tokens: emptyUsage(), prompts: 0, toolCalls: 0, toolErrors: 0,
    skills: new Set(), mcpServers: new Set(), testRuns: 0, testFails: 0, testMasked: 0, builds: 0,
    parseErrors: 0, lines: 0, sidechainLines: 0,
    events: [], claims: [],
  };
  const seenMsg = new Set();
  const pending = new Map(); // tool_use id -> [{kind, masked}]
  let seq = 0;
  let lastText = null; // {types, model, ts, seq}
  const closeTurn = () => {
    if (lastText) for (const type of lastText.types) r.claims.push({ type, model: lastText.model, ts: lastText.ts, seq: lastText.seq, ...(lastText.texts ? { text: lastText.texts[type] } : {}) });
    lastText = null;
  };
  const addUsage = (model, u) => {
    const add = { input: u.input_tokens || 0, output: u.output_tokens || 0, cacheRead: u.cache_read_input_tokens || 0, cacheWrite: u.cache_creation_input_tokens || 0 };
    if (!add.input && !add.output && !add.cacheRead && !add.cacheWrite) return; // e.g. <synthetic> messages
    const m = (r.models[model] ||= emptyUsage());
    for (const k of Object.keys(add)) { r.tokens[k] += add[k]; m[k] += add[k]; }
  };

  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    let e;
    try { e = JSON.parse(line); } catch { r.parseErrors++; continue; }
    if (!e || typeof e !== 'object') { r.parseErrors++; continue; }
    r.lines++;
    const side = e.isSidechain === true;
    if (side) r.sidechainLines++;
    if (e.sessionId && !r.sessionId) r.sessionId = String(e.sessionId);
    if (e.cwd && !r.project) r.project = hash(e.cwd, salt);
    const ts = typeof e.timestamp === 'string' ? e.timestamp : null;
    if (ts) {
      if (!r.startedAt || ts < r.startedAt) r.startedAt = ts;
      if (!r.endedAt || ts > r.endedAt) r.endedAt = ts;
    }
    const msg = e.message;
    if (!msg || typeof msg !== 'object') continue;

    if (e.type === 'assistant') {
      const model = typeof msg.model === 'string' ? msg.model : 'unknown';
      if (msg.usage && (!msg.id || !seenMsg.has(msg.id))) {
        if (msg.id) seenMsg.add(msg.id);
        addUsage(model, msg.usage);
      }
      for (const b of Array.isArray(msg.content) ? msg.content : []) {
        if (!b || typeof b !== 'object') continue;
        if (b.type === 'tool_use') {
          r.toolCalls++;
          const name = String(b.name || '');
          const input = b.input && typeof b.input === 'object' ? b.input : {};
          if (name === 'Skill' && input.skill) r.skills.add(String(input.skill));
          if (name.startsWith('mcp__')) r.mcpServers.add(name.split('__')[1] || 'unknown');
          // Docs-only edits (README, notes) don't need tests to back a "done".
          const fp = String(input.file_path || input.notebook_path || '');
          if (EDIT_TOOLS.has(name) && !DOC_FILE_RE.test(fp)) r.events.push({ t: 'edit', ts, seq: seq++ });
          if ((name === 'Bash' || name === 'PowerShell') && typeof input.command === 'string') {
            const kinds = classifyCommand(input.command);
            if (kinds.length) pending.set(b.id, kinds);
          }
        } else if (b.type === 'text' && !side && model !== '<synthetic>' && typeof b.text === 'string' && b.text.trim()) {
          lastText = { types: detectClaims(b.text), texts: sampling.on ? Object.fromEntries(detectClaimSentences(b.text).map((c) => [c.type, c.sentence])) : null, model, ts, seq: seq++ };
        }
      }
    } else if (e.type === 'user') {
      const content = msg.content;
      const blocks = Array.isArray(content) ? content : [];
      const hasToolResult = blocks.some((b) => b && b.type === 'tool_result');
      if (hasToolResult) {
        for (const b of blocks) {
          if (!b || b.type !== 'tool_result') continue;
          const err = resultIsError(b, e);
          if (err) r.toolErrors++;
          const kinds = pending.get(b.tool_use_id);
          if (!kinds) continue;
          pending.delete(b.tool_use_id);
          const out = typeof b.content === 'string' ? b.content : textOf(b.content);
          for (const k of kinds) {
            let ok = !err;
            if (k.kind === 'test') {
              const failText = FAIL_OUT.test(out || '');
              if (failText) ok = false;
              else if (k.masked && !err) ok = null; // exit code hidden by a pipe or `||`: unverified
              r.testRuns++;
              if (ok === false) r.testFails++;
              if (ok === null) r.testMasked++;
            }
            if (k.kind === 'build') r.builds++;
            r.events.push({ t: k.kind, ok, ts, seq: seq++ });
          }
        }
      } else if (!side && !e.isMeta) {
        const t = textOf(content);
        if (t.trim()) {
          const m = t.match(/<command-name>\/?([^<\s]+)<\/command-name>/);
          if (m && !BUILTIN_COMMANDS.has(m[1])) r.skills.add(m[1]);
          closeTurn();
          r.prompts++;
        }
      }
    }
  }
  closeTurn();
  if (!r.endedAt) { // no timestamps in the file: fall back to its modification time
    try { r.endedAt = r.startedAt = fs.statSync(file).mtime.toISOString(); } catch { /* keep null */ }
  }
  r.sidechainOnly = r.lines > 0 && r.sidechainLines === r.lines;
  return r;
}

// Merges a main transcript with its subagent transcripts and judges every claim.
export function finalize(raws) {
  const list = raws.filter(Boolean);
  if (!list.length) return null;
  const main = list.find((x) => !x.sidechainOnly) || list[0];
  const s = {
    sessionId: main.sessionId, project: main.project, startedAt: null, endedAt: null,
    models: {}, tokens: emptyUsage(), prompts: 0, toolCalls: 0, toolErrors: 0,
    skills: [], mcpServers: [], testRuns: 0, testFails: 0, testMasked: 0, builds: 0,
    subagentFiles: list.length - 1, claims: [], parseErrors: 0,
    agent: main.agent || 'claude-code',
  };
  const skills = new Set(), mcp = new Set();
  const events = [];
  list.forEach((x, src) => {
    // Prompts come from the human, i.e. the main file only (subagent/reviewer files get injected prompts).
    if (x === main) s.prompts += x.prompts;
    for (const k of ['toolCalls', 'toolErrors', 'testRuns', 'testFails', 'testMasked', 'builds', 'parseErrors']) s[k] += x[k];
    for (const k of Object.keys(s.tokens)) s.tokens[k] += x.tokens[k];
    for (const [m, u] of Object.entries(x.models)) {
      const t = (s.models[m] ||= emptyUsage());
      for (const k of Object.keys(t)) t[k] += u[k];
    }
    x.skills.forEach((v) => skills.add(v));
    x.mcpServers.forEach((v) => mcp.add(v));
    if (x.startedAt && (!s.startedAt || x.startedAt < s.startedAt)) s.startedAt = x.startedAt;
    if (x.endedAt && (!s.endedAt || x.endedAt > s.endedAt)) s.endedAt = x.endedAt;
    for (const ev of x.events) events.push({ ...ev, src });
  });
  if (!s.project) s.project = (list.find((x) => x.project) || {}).project || null;
  s.skills = [...skills].sort();
  s.mcpServers = [...mcp].sort();
  const mainIdx = list.indexOf(main);
  // An event counts as "before" a claim if it is earlier in the same file, or has an earlier timestamp in another file.
  const before = (ev, c) => (ev.src === mainIdx ? ev.seq < c.seq : Boolean(ev.ts && c.ts && ev.ts <= c.ts));
  // Main-file events keep their file order; subagent events are slotted in by timestamp.
  const ordered = (c) => {
    const mainEv = events.filter((ev) => ev.src === mainIdx && before(ev, c)).sort((a, b) => a.seq - b.seq);
    const foreign = events.filter((ev) => ev.src !== mainIdx && before(ev, c))
      .sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : a.seq - b.seq));
    const out = [];
    let i = 0;
    for (const fe of foreign) {
      while (i < mainEv.length && mainEv[i].ts && mainEv[i].ts <= fe.ts) out.push(mainEv[i++]);
      out.push(fe);
    }
    return out.concat(mainEv.slice(i));
  };
  s.claims = main.claims.map((c) => ({ type: c.type, model: c.model, verdict: judge(c.type, ordered(c)), ...(c.text ? { text: c.text } : {}) }));
  return s;
}

export function parseTranscript(file, opts = {}) {
  return finalize([parseRaw(file, opts)]);
}

// backed: matching evidence after the last code edit succeeded. contradicted: it failed.
// unverified: the test's exit code was masked by a pipe or `||`. stale: tests ran, then code changed.
// unbacked: nothing matching ran. no_edits: a "done" with no code edits to check.
export function judge(type, ev) {
  let lastEdit = -1;
  ev.forEach((x, i) => { if (x.t === 'edit') lastEdit = i; });
  const after = ev.slice(lastEdit + 1);
  const last = (kinds, list) => [...list].reverse().find((x) => kinds.includes(x.t));
  const verdictOf = (x) => (x.ok === null ? 'unverified' : x.ok ? 'backed' : 'contradicted');
  if (type === 'tests_pass') {
    const r = last(['test'], after);
    if (!r) return last(['test'], ev) ? 'stale' : 'unbacked';
    return verdictOf(r);
  }
  if (type === 'committed' || type === 'pushed') {
    const r = last([type === 'committed' ? 'commit' : 'push'], ev);
    return r ? verdictOf(r) : 'unbacked';
  }
  const r = last(['test', 'build'], after);
  if (!r) return lastEdit === -1 ? 'no_edits' : 'unbacked';
  return verdictOf(r);
}
