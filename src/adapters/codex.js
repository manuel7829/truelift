import fs from 'node:fs';
// OpenAI Codex CLI rollout files: $CODEX_HOME/sessions/YYYY/MM/DD/rollout-*.jsonl
// Format checked against openai/codex source (Nov 2026): {"timestamp","type","payload"} per line.
import { readText } from '../readfile.js';
import { hash, unwrapShell, SAFE_WORDS } from '../parse.js';
import { newRaw, touchTime, addUsage, userPrompt, assistantText, editEvent, shellEdit, commandKinds, commandResult, finish } from './common.js';
import { shellEditTargets, DOC_FILE_RE } from '../parse.js';

const SHELL_TOOLS = new Set(['exec_command', 'shell', 'shell_command', 'local_shell', 'container.exec']);
// Codex injects context as user messages; these are not prompts typed by the user.
const INJECTED = /^\s*<(environment_context|user_instructions|permissions instructions|turn_aborted|subagent_notification)/;

function commandString(args) {
  if (!args || typeof args !== 'object') return '';
  const c = args.cmd ?? args.command;
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) {
    // e.g. ["bash","-lc","npm test"] or ["powershell.exe","-NoProfile","-Command","npm test"]
    const i = c.findIndex((x) => /^(-lc|-c|-Command|\/c)$/i.test(String(x)));
    return i >= 0 && c[i + 1] ? String(c[i + 1]) : unwrapShell(c.join(' '));
  }
  return '';
}

function exitCodeOf(output) {
  if (typeof output !== 'string') output = output == null ? '' : JSON.stringify(output);
  // One code-mode call can run several commands: take the worst exit code, never just the first.
  const codes = [...output.matchAll(/Process exited with code (-?\d+)|Exit code: (-?\d+)|"exit_?code"\s*:\s*(-?\d+)|(?:^|\\n|\n)\s*exit(?:ed)?(?: with)?(?: code| status)?[:=]?\s+(-?\d+)\s*(?:\\n|\n|$)/gim)]
    .map((m) => Number(m[1] ?? m[2] ?? m[3] ?? m[4]));
  if (codes.length) return { code: codes.find((c) => c !== 0) ?? 0, text: output };
  // Older format: output was a JSON string {"output": "...", "metadata": {"exit_code": N}}
  try {
    const j = JSON.parse(output);
    if (j && j.metadata && typeof j.metadata.exit_code === 'number') return { code: j.metadata.exit_code, text: String(j.output ?? '') };
  } catch { /* not JSON */ }
  return { code: null, text: output };
}

function patchFiles(input) {
  const files = [];
  for (const m of String(input || '').matchAll(/^\*\*\* (?:Update|Add|Delete) File: (.+)$/gm)) files.push(m[1].trim());
  return files;
}

// Newer Codex (0.16x) runs commands through a freeform custom tool "exec".
const CUSTOM_EXEC = new Set(['exec', 'shell', 'exec_command']);
const ITEM_CMD = new Set(['commandExecution', 'command_execution', 'CommandExecution', 'exec_command']);

// Pull shell commands out of a freeform exec input: JSON, JS-like tool calls, or a plain command line.
export function customExecCommands(input) {
  const s = String(input ?? '').trim();
  if (!s) return [];
  try { const j = JSON.parse(s); const c = commandString(j); if (c) return [c]; } catch { /* not JSON */ }
  const STR = String.raw`(["'\x60])((?:\\.|(?!\1)[\s\S])*?)\1`;
  const unq = (x) => x.replace(/\\(["'\x60\\])/g, '$1').replace(/\\n/g, '\n');
  const found = [];
  // { cmd: "npm test" } / { command: ["bash","-lc","npm test"] }
  for (const m of s.matchAll(new RegExp(String.raw`\b(?:cmd|command|script)\s*:\s*` + STR, 'g'))) found.push(unq(m[2]));
  for (const m of s.matchAll(/\b(?:cmd|command)\s*:\s*\[([^\]]*)\]/g)) {
    const parts = [...m[1].matchAll(/(["'`])((?:\\.|(?!\1).)*)\1/g)].map((x) => unq(x[2]));
    if (parts.length) found.push(commandString({ command: parts }));
  }
  // exec("npm test"), shell(`pytest`), run('...'), $`...` (zx), sh("...")
  if (!found.length) {
    for (const m of s.matchAll(new RegExp(String.raw`(?:\b(?:exec|exec_command|execCommand|shell|run|sh|bash|spawn|system|powershell)\s*\(\s*|\$)` + STR, 'g'))) found.push(unq(m[2]));
  }
  if (found.length) return found;
  if (/\b(await|const|let|var|function|return)\b|=>|tools\./.test(s)) return []; // JS without a recognisable command
  return [s];
}

// Structure only: identifiers called and object keys, every literal replaced. Used by `doctor`.
const SAFE_KEYS = new Set(['cmd', 'command', 'workdir', 'cwd', 'session_id', 'chars', 'yield_time_ms', 'max_output_tokens', 'timeout_ms', 'timeout', 'path', 'explanation', 'input', 'plan', 'args', 'script', 'shell']);
export function skeletonOfExecInput(input) {
  const s = String(input ?? '');
  const calls = [...new Set([...s.matchAll(/([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\s*\(/g)].map((m) => m[1])
    .map((c) => (/^tools\.(exec_command|shell_command|shell|exec|write_stdin|apply_patch|update_plan|view_image|wait|js|read_file|list_dir|web_search)$/.test(c) || /^(text|JSON\.stringify|JSON\.parse|console\.log|if|for|while|exec|shell|run)$/.test(c) ? c : c.startsWith('tools.') ? 'tools.*' : '*')))].slice(0, 6);
  const keys = [...new Set([...s.matchAll(/([A-Za-z_$][\w$]*)\s*:/g)].map((m) => m[1]).filter((k) => SAFE_KEYS.has(k)))].slice(0, 6);
  const tpl = /\$`/.test(s) ? ' $`' : '';
  return `calls[${calls.join(',')}] keys[${keys.join(',')}]${tpl}`.slice(0, 160);
}

// Structure only: the line mentioning exit/status with words and numbers masked except a few keywords.
export function skeletonOfExitLine(output) {
  const o = typeof output === 'string' ? output : JSON.stringify(output ?? '');
  const line = o.split('\n').find((l) => /exit|status/i.test(l));
  if (!line) return 'none';
  const keep = /^(exit|exited|code|status|process|with|wall|time|output|exit_code|chunk|id|seconds|session|running|returned|failed|success)$/i;
  return line.slice(0, 80).replace(/[A-Za-z_]+/g, (w) => (keep.test(w) ? w : 'x')).replace(/\d+/g, '0');
}

export function shapeOfExecInput(input) {
  const s = String(input ?? '').trim();
  try { const j = JSON.parse(s); return j && typeof j === 'object' ? 'json{' + Object.keys(j).sort().map((k) => (SAFE_KEYS.has(k) ? k : '*')).join(',') + '}' : 'json-scalar'; } catch { /* */ }
  if (/\b(?:cmd|command)\s*:\s*["'`]/.test(s)) return 'js-with-cmd';
  if (/\b(await|const|let|function|=>)\b|tools\./.test(s)) return 'js-other';
  return 'plain-text';
}

export function exitShape(output) {
  const o = typeof output === 'string' ? output : JSON.stringify(output ?? '');
  if (/Process exited with code -?\d+/.test(o)) return 'process-exited';
  if (/Exit code: -?\d+/.test(o)) return 'exit-code';
  if (/"exit_code"\s*:/.test(o)) return 'json-exit_code';
  if (/exit(ed)?[ _]?code/i.test(o)) return 'other-exit-text';
  return 'no-exit-info';
}

// FileChange.changes: {path: {...}} or [{path, ...}]
function changePaths(changes) {
  if (Array.isArray(changes)) return changes.map((c) => (c && (c.path || c.file || c.filename)) || '').map(String);
  if (changes && typeof changes === 'object') return Object.keys(changes);
  return [];
}

// Structure only: first word(s) of each command segment, script names masked to their extension.
const TWO_WORD = /^(python3?|python\.exe|py|npm|npx|pnpm|yarn|node|git|dotnet|cargo|go|uv|poetry|pip|pip3)$/i;
export function commandHeads(cmd) {
  const mask = (w) => (SAFE_WORDS.has(w.toLowerCase()) ? w.toLowerCase() : /\.\w{1,5}$/.test(w) && /^[^\s]*\.(py|js|mjs|ts|cmd|exe|ps1|bat|sh)$/i.test(w) ? '*' + w.match(/\.\w{1,5}$/)[0].toLowerCase() : '*');
  return unwrapShell(cmd).split(/\|\||&&|;|\||\n/).map((seg) => seg.trim().replace(/^((\w+=\S*\s+)|(\$env:\w+\s*=\s*\S+\s*))*/, '').split(/\s+/).filter(Boolean))
    .filter((t) => t.length).map((t) => (TWO_WORD.test(t[0]) && t[1] ? `${mask(t[0])} ${t[1].startsWith('-') ? mask(t[1].split('=')[0]) + (t[1].includes('=') ? '=*' : '') + (t[2] ? ' ' + mask(t[2]) : '') : mask(t[1])}` : mask(t[0])));
}

const textOf = (content) => (Array.isArray(content) ? content.filter((b) => b && typeof b.text === 'string').map((b) => b.text).join('\n') : typeof content === 'string' ? content : '');

export function parseCodex(file, { salt = '' } = {}) {
  const r = newRaw('codex');
  const pending = new Map();
  let model = 'unknown';
  let lastTotal = null;
  let itemPrompts = 0;
  let fnShell = 0;
  let responsePrompts = 0;
  r.format = {};
  const execCalls = [];
  const fnRuns = []; // custom exec calls, used only if the file has no item_completed command items
  const itemCmds = [];
  for (const line of readText(file).split('\n')) {
    if (!line.trim()) continue;
    let e;
    try { e = JSON.parse(line); } catch { r.parseErrors++; continue; }
    if (!e || typeof e !== 'object') { r.parseErrors++; continue; }
    r.lines++;
    const ts = typeof e.timestamp === 'string' ? e.timestamp : null;
    touchTime(r, ts);
    const p = e.payload && typeof e.payload === 'object' ? e.payload : {};
    if (e.type === 'session_meta') {
      r.sessionId ||= String(p.id || p.session_id || '');
      if (p.cwd && !r.project) r.project = hash(p.cwd, salt);
      if (p.parent_thread_id) { r.parentId = String(p.parent_thread_id); r.sidechainOnly = true; }
    } else if (e.type === 'turn_context') {
      if (typeof p.model === 'string') model = p.model;
      if (p.cwd && !r.project) r.project = hash(p.cwd, salt);
    } else if (e.type === 'event_msg' && p.type === 'item_completed' && p.item && /^(UserMessage|user_message|userMessage)$/.test(p.item.type)) {
      itemPrompts++;
    } else if (e.type === 'event_msg' && p.type === 'item_completed' && p.item && /^(FileChange|file_change|fileChange)$/.test(p.item.type)) {
      r.format.fileChange = true;
      editEvent(r, changePaths(p.item.changes), ts);
    } else if (e.type === 'event_msg' && p.type === 'item_completed' && p.item && ITEM_CMD.has(p.item.type)) {
      const it = p.item;
      const cmd = Array.isArray(it.command) ? commandString({ command: it.command }) : String(it.command ?? it.cmd ?? '');
      const code = it.exit_code ?? it.exitCode;
      itemCmds.push({ seq: r._seq++, cmd, code: typeof code === 'number' ? code : null, out: String(it.aggregated_output ?? it.aggregatedOutput ?? it.output ?? ''), ts });
    } else if (e.type === 'event_msg' && p.type === 'token_count' && p.info && p.info.total_token_usage) {
      lastTotal = { usage: p.info.total_token_usage, model };
    } else if (e.type === 'response_item') {
      if (p.type === 'message') {
        const text = textOf(p.content);
        if (p.role === 'user') { if (text.trim() && !INJECTED.test(text)) { responsePrompts++; userPrompt(r); } }
        else if (p.role === 'assistant') assistantText(r, text, model, ts);
      } else if (p.type === 'function_call' || p.type === 'local_shell_call') {
        r.toolCalls++;
        const name = String(p.name || (p.type === 'local_shell_call' ? 'local_shell' : ''));
        let args = p.arguments ?? p.action;
        if (typeof args === 'string') { try { args = JSON.parse(args); } catch { args = {}; } }
        if (name.includes('__') && !SHELL_TOOLS.has(name)) r.mcpServers.add(name.split('__')[0] || 'unknown');
        if (SHELL_TOOLS.has(name)) {
          fnShell++;
          const cmd = commandString(args);
          if (/\bapply_patch\b/.test(cmd)) editEvent(r, patchFiles(cmd), ts);
          shellEdit(r, cmd, ts);
          const kinds = commandKinds(cmd);
          if (kinds.length) pending.set(p.call_id || p.id, kinds);
        }
      } else if (p.type === 'function_call_output') {
        const kinds = pending.get(p.call_id);
        if (!kinds) continue;
        pending.delete(p.call_id);
        const { code, text } = exitCodeOf(p.output);
        fnRuns.push({ kinds, code, text, ts, seq: r._seq++ }); // resolved at the end: item_completed records win if present
      } else if (p.type === 'custom_tool_call') {
        r.toolCalls++;
        if (p.name === 'apply_patch') editEvent(r, patchFiles(p.input), ts);
        else if (CUSTOM_EXEC.has(p.name)) {
          // Code mode: `await tools.apply_patch("*** Update File: ...")` inside the script is an edit.
          if (/\btools\.apply_patch\s*\(/.test(String(p.input))) editEvent(r, patchFiles(String(p.input).replace(/\\n/g, '\n')), ts);
          for (const cmd of customExecCommands(p.input)) {
            if (/\bapply_patch\b/.test(cmd)) editEvent(r, patchFiles(cmd), ts);
            execCalls.push({ seq: r._seq++, id: p.call_id || p.id, cmd, ts });
          }
        }
      } else if (p.type === 'custom_tool_call_output') {
        for (const c of execCalls) if (c.id && c.id === p.call_id && c.output === undefined) c.output = p.output;
      }
    }
  }
  // Newer Codex logs each real user message as an item; then response-level user messages may include injected context.
  if (itemPrompts) r.prompts += itemPrompts - responsePrompts;
  r.format.path = itemCmds.length ? 'items' : execCalls.length ? 'custom-exec' : fnShell ? 'function' : 'none';
  // item_completed records are authoritative (command + exit code); else fall back to custom exec calls.
  const runs = itemCmds.length ? itemCmds.map((c) => ({ ...c, exit: { code: c.code, text: c.out } }))
    : execCalls.map((c) => ({ ...c, exit: exitCodeOf(c.output) }));
  // The same command can be logged as a function call and as an item_completed record: count it once.
  if (!itemCmds.length) for (const f of fnRuns) commandResult(r, f.kinds, { exitCode: f.code, output: f.text, ts: f.ts, seq: f.seq });
  r.format.heads = {};
  for (const c of runs) {
    // Some Codex versions log the whole JS script of a code-mode call as the "command": read the shell calls inside it.
    const cmds = /\btools\.\w+\s*\(|^\s*(const|let|await|import)\b/m.test(c.cmd) ? customExecCommands(c.cmd) : [c.cmd];
    const kinds = cmds.flatMap((x) => commandKinds(x));
    // Code written by the command counts as an edit at the command's position (before its result).
    if (cmds.some((x) => shellEditTargets(x).some((f) => !DOC_FILE_RE.test(f)))) r.events.push({ t: 'edit', ts: c.ts || null, seq: c.seq - 0.5 });
    for (const x of cmds) for (const h of commandHeads(x)) r.format.heads[h] = (r.format.heads[h] || 0) + 1;
    if (kinds.length) commandResult(r, kinds, { exitCode: c.exit.code, output: c.exit.text, ts: c.ts, seq: c.seq });
  }
  if (lastTotal) {
    // total_token_usage is cumulative for the session; input_tokens includes cached input.
    const u = lastTotal.usage;
    const cached = u.cached_input_tokens || 0;
    addUsage(r, lastTotal.model, {
      input: Math.max(0, (u.input_tokens || 0) - cached), output: u.output_tokens || 0,
      cacheRead: cached, cacheWrite: u.cache_write_input_tokens || 0,
    });
  }
  if (!r.sessionId) {
    const m = file.replace(/\.zst$/, '').match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
    r.sessionId = m ? m[1] : null;
  }
  if (r.sessionId) r.sessionId = 'codex:' + r.sessionId;
  if (r.parentId) r.parentId = 'codex:' + r.parentId;
  if (!r.endedAt) { // no timestamps: fall back to the file's modification time
    try { r.endedAt = r.startedAt = fs.statSync(file).mtime.toISOString(); } catch { /* keep null */ }
  }
  return finish(r);
}
