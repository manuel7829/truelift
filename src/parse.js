// Parses Claude Code session transcripts (JSONL) into a compact, privacy-safe summary.
// Only counts and categories leave this module: no code, no prompts, no file paths.
import fs from 'node:fs';
import crypto from 'node:crypto';
import { detectClaims, detectClaimSentences, sampling } from './claims.js';
import { mergeText } from './adapters/common.js';
import { readText } from './readfile.js';

// Matched against the start of each command segment (split on && || ; |), never anywhere in the line,
// so `cat jest.config.js` or `pip install pytest` are not test runs.
const TEST_CMD = /^(turbo (run )?test[\w:-]*|nx (test|run-many\b.*-t test|affected\b.*-t test)|npm (run )?test|npm t|npm run (test|e2e)[\w:-]*|pnpm (run )?test[\w:-]*|yarn (run )?test[\w:-]*|bun (run )?test|(npx|pnpm|yarn|bunx)( --yes| -y)? (jest|vitest|mocha|playwright test|ava|tap)|pnpm (exec )?vitest|yarn (jest|vitest)|python3? manage\.py test|rails test|bin\/rails test|php artisan test|swift test|ctest|flutter test|mix test|jest|vitest( run)?|mocha|pytest|(python3?|python\.exe|py) -m (pytest|unittest)|uv run pytest|poetry run pytest|go test|cargo test|cargo nextest|dotnet test|mvn test|gradle test|\.\/gradlew test|rspec|bundle exec rspec|phpunit|vendor\/bin\/phpunit|make test|deno test|tox|nox|node --test)\b/;
const BUILD_CMD = /^(turbo (run )?build|nx (build|run-many\b.*-t build)|npm run build|pnpm (run )?build|yarn (run )?build|bun run build|tsc|npx tsc|cargo build|go build|make( (build|all))?$|gradle build|\.\/gradlew build|mvn (package|compile)|next build|vite build|dotnet build)\b/;
const COMMIT_CMD = /^git( -[cC] \S+)* commit\b/;
const PUSH_CMD = /^git( -[cC] \S+)* push\b/;
// Static checks (type check, lint, compile) count like a build: a real check of the code.
const CHECK_CMD = /^((python3?|py) -m (mypy|pyright|ruff check|flake8|pylint)|mypy|pyright|ruff check|flake8|npx (eslint|tsc)|eslint(?! .*--fix)|cargo (check|clippy)|go vet|deno check|(npm|pnpm|yarn|bun) (run )?(lint|typecheck|type-check|check|tsc)[\w:-]*|make (check|lint)|make -j\s*\d+)\b/;
// Syntax-only checks: shown in diagnostics, but they do not back a "done" (code that parses can still be broken).
const SYNTAX_CMD = /^((python3?|py) -m (py_compile|compileall)|node --check|php -l)\b/;
// Test output that means failure even when the exit code says otherwise.
// Failure in test output. With a known exit code 0, only unambiguous summary lines count (a log line "2 errors were logged" doesn't).
export const FAIL_OUT = /^(?![^\n]*(✓|✔|√|\bok\b|PASS\b))[^\n]*\b[1-9]\d* (tests? )?(failed|failing|failures?|errors?)\b|^\s*FAIL\s|^FAILED\s|^#\s*fail\s+[1-9]|\bTests? failed\b|^--- FAIL:|^not ok \d|^ERROR: test/m;
export const FAIL_SUMMARY = /^\s*Tests?:\s[^\n]*\b[1-9]\d* failed\b|^test result: FAILED|^=+ [^\n]*\b[1-9]\d* (failed|errors?)\b|^#\s*fail\s+[1-9]|^FAILED \(|^Tests? failed\b|^--- FAIL:/m;
export const outputFailed = (out, exitCode) => (exitCode === 0 ? FAIL_SUMMARY : FAIL_OUT).test(out || '');

// One rule for every agent and every kind: ok = true (passed), false (failed), null (result not visible).
export function kindVerdict(k, { err, out, exitCode, background }) {
  if (background) return null; // started in the background: the result is not in this call
  // A masked exit 0 says nothing about the test, so then any failure text counts.
  if (k.kind === 'test' && outputFailed(out, k.masked ? null : exitCode)) return false;
  if (err) return false;
  if (k.masked || exitCode === null) return null; // exit code hidden by what follows, or not logged
  return true;
}
const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
export const DOC_FILE_RE = /\.(md|mdx|txt|rst|adoc)$/i;
// Built-in Claude Code slash commands are not skills.
const BUILTIN_COMMANDS = new Set(['reload-plugins', 'marketplace', 'mcp', 'pr-comments', 'migrate-installer', 'mobile', 'remote-control', 'agents-sdk', 'add-dir', 'agents', 'bashes', 'bug', 'clear', 'compact', 'config', 'context', 'cost', 'doctor', 'effort', 'exit', 'export', 'fast', 'feedback', 'help', 'hooks', 'ide', 'init', 'install-github-app', 'login', 'logout', 'mcp', 'memory', 'model', 'output-style', 'permissions', 'plugin', 'plugins', 'privacy-settings', 'quit', 'release-notes', 'resume', 'rewind', 'sandbox', 'skills', 'status', 'statusline', 'tasks', 'terminal-setup', 'theme', 'todos', 'upgrade', 'usage', 'vim']);

export const hash = (s, salt = '') => crypto.createHash('sha256').update(salt + String(s)).digest('hex').slice(0, 12);

function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter((b) => b && b.type === 'text').map((b) => b.text || '').join('\n');
}

const KNOWN_EXE = /^(python3?|py|node|npm|npx|pnpm|yarn|bun|git|pytest|dotnet|cargo|go|uv|poetry|deno|mypy|ruff|tsc|jest|vitest)$/i;

function stripPrefix(seg) {
  // Drop env assignments, PowerShell `&` / `$env:X=..`, and wrappers like `timeout 60` so the real command is at the start.
  let s = seg.trim().replace(/^((\(\s*)|(if\s+!?\s*)|(then\s+)|(else\s+)|(do\s+)|(\w+=\S*\s+)|(\$env:\w+\s*=\s*\S+\s*)|(timeout\s+\S+\s+)|(time\s+)|(&\s*)|(sudo\s+(-\S+\s+)*)|(env\s+(-\S+\s+)*)|(xvfb-run\s+(-\S+\s+)*)|(nice\s+(-n\s*\S+\s+)?)|(nohup\s+))*/, '');
  // "C:\\Python312\\python.exe" -m pytest  ->  python -m pytest ; npm.cmd test -> npm test
  const m = s.match(/^(?:"([^"]+)"|'([^']+)'|(\S+))(.*)$/s);
  if (m) {
    const exe = m[1] || m[2] || m[3];
    const base = exe.split(/[\\/]/).pop().replace(/\.(exe|cmd|bat|ps1)$/i, '');
    if (KNOWN_EXE.test(base) && base !== exe) s = base.toLowerCase() + m[4];
  }
  s = s.replace(/\s*\)\s*$/, '')
    // Monorepo forms: `pnpm --filter api test`, `npm -w web test`, `yarn workspace api test` -> `pnpm test`
    .replace(/^(npm|pnpm|yarn|bun)\s+((--filter|-F|--prefix|-w|--workspace|-C|--dir)(=\S+|\s+\S+)\s+|(-r|--recursive)\s+)+/, '$1 ')
    .replace(/^yarn workspace \S+\s+/, 'yarn ')
    // Runner wrappers: `uv run mypy`, `poetry run mypy`, `npm exec vitest` -> `mypy`, `vitest`
    .replace(/^(uv run|poetry run|pipenv run|npm exec|pnpm exec|hatch run)\s+(--\s+)?/, '');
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
// Words that may appear in diagnostics: tool names and common subcommands. Everything else becomes '*'.
export const SAFE_WORDS = new Set(['npm', 'npx', 'pnpm', 'yarn', 'bun', 'bunx', 'node', 'deno', 'python', 'python3', 'py', 'pip', 'uv', 'poetry', 'pytest', 'unittest',
  'jest', 'vitest', 'mocha', 'playwright', 'tsc', 'eslint', 'mypy', 'ruff', 'pyright', 'flake8', 'pylint', 'git', 'go', 'cargo', 'dotnet', 'mvn', 'gradle', 'make',
  'rails', 'php', 'artisan', 'swift', 'ctest', 'flutter', 'mix', 'tox', 'nox', 'rspec', 'phpunit', 'test', 'tests', 'run', 'build', 'check', 'clippy', 'vet', 'commit',
  'push', 'add', 'status', 'diff', 'log', 'show', 'exec', 'e2e', 'lint', 'typecheck', 'manage.py', 'py_compile', 'compileall', 'install', 'ci', 'origin', 'nextest',
  '-m', '-c', '-C', '--test', '-q', '-x', '-v', '--watch=false', '--', '-a', '-am', '--amend', '-u', '--force-with-lease', 'get-content', 'set-content', 'select-object',
  'rg', 'grep', 'cat', 'ls', 'cd', 'echo', 'write-output', 'where-object', 'get-childitem', 'select-string', 'set-location', 'out-file', 'add-content', 'sed', 'tee']);
export function maskHead(seg) {
  return seg.split(/\s+/).slice(0, 3).map((w) => (SAFE_WORDS.has(w.toLowerCase()) || /^test:(unit|e2e|web|api|ui|ci|all|watch|integration|int|smoke|server|client|backend|frontend)$/.test(w) ? w : '*')).join(' ').slice(0, 40);
}

// Files written by a shell command (sed -i, redirects, tee, Set-Content/Out-File/Add-Content). Code files only,
// so `npm test > log.txt` is not an edit. Returns file paths (used for counting, never stored).
const CODE_EXT = /\.(js|mjs|cjs|jsx|ts|tsx|py|rb|go|rs|java|kt|cs|cpp|cc|c|h|hpp|php|swift|vue|svelte|css|scss|html|sql|sh|ps1|json|ya?ml|toml)$/i;
const REDIRECT_EXT = /\.(js|mjs|cjs|jsx|ts|tsx|py|rb|go|rs|java|kt|cs|cpp|cc|c|h|hpp|php|swift|vue|svelte|css|scss|html|sql|sh|ps1|toml)$/i;
export function shellEditTargets(cmd) {
  const raw = unwrapShell(cmd);
  const c = dropScriptBodies(raw);
  const out = [];
  // Script bodies (heredoc, here-string) that write files: `python3 - <<'PY' ... open('a.py','w')`.
  if (/(<<-?\s*['"]?\w+|@['"])[\s\S]*(open\([^)]*['"][wa]\+?['"]|write_text\(|writeFileSync|Set-Content|Out-File)/.test(raw)) out.push('(unknown)');
  const unq = (f) => String(f || '').replace(/^["']|["']$/g, '');
  const add = (f, re = CODE_EXT) => { f = unq(f); if (re.test(f)) out.push(f); };
  // Redirects: not to data/log files (`npm test > results.json` is not a code edit).
  for (const m of c.matchAll(/(?:^|[^\d&2])>>?\s*("[^"]+"|'[^']+'|[^\s;|&]+)/g)) add(m[1], REDIRECT_EXT);
  for (const m of c.matchAll(/\btee\s+(?:-a\s+)?("[^"]+"|'[^']+'|[^\s;|&]+)/g)) add(m[1]);
  for (const m of c.matchAll(/\b(?:Set-Content|Add-Content|Out-File)\b[^;|]*?(?:-(?:Path|LiteralPath|FilePath)\s+)?("[^"]+"|'[^']+'|[^\s;|&-][^\s;|&]*)/gi)) add(m[1]);
  for (const seg of c.split(/&&|\|\||;|\||\n/)) {
    const t = seg.trim();
    // In-place editors, copies and formatters: the last code-file argument is the changed file.
    if (/^(sed\b.*\s(-\w*i\w*|--in-place)\b|perl\b.*\s-\w*i|cp\s|mv\s|copy-item\s|move-item\s|prettier\b.*--write|(npx\s+)?eslint\b.*--fix|(npm|pnpm|yarn)\s+(run\s+)?lint\b.*--fix|black\s|ruff\s+format|ruff\b.*--fix|gofmt\s+-w|rustfmt\s|isort\s)/i.test(t)) {
      const files = [...t.matchAll(/("[^"]+"|'[^']+'|[^\s;|&]+)/g)].map((m) => unq(m[1])).filter((f) => CODE_EXT.test(f));
      if (files.length) out.push(files.at(-1));
      else if (!/^(sed|perl|cp|mv|copy-item|move-item)\b/i.test(t)) out.push('(unknown)'); // formatter on a folder
    } else if (/^(git\s+(apply|am|checkout\s+.*--\s|restore\s|stash\s+(pop|apply)|cherry-pick|revert|merge|rebase)|patch\s|node\s+-e\b.*writeFile|python3?\s+-c\b.*(write|open\([^)]*['"]w))/i.test(t)) {
      out.push('(unknown)'); // patches, checkouts and inline writers change files we can't name
    }
  }
  return out;
}

// Splits a shell command into segments and classifies them.
// masked = the test's exit code is hidden: anything after it except `&&` decides the command's exit code.
export function classifyCommand(cmd) {
  // Quoted text (commit messages, test filters) can't contain separators or flags that matter here.
  const tokens = dropScriptBodies(unwrapShell(cmd)).replace(/(?<!(?:^|[&;|(\n])\s*)("(?:[^"\\\n]|\\.)*"|'[^'\n]*')/g, '"Q"').split(/(\|\||&&|;|\||\n|(?<![>&<\d])&(?![&>]))/);
  const out = [];
  for (let i = 0; i < tokens.length; i += 2) {
    const seg = stripPrefix(tokens[i] || '');
    const next = tokens[i + 1];
    let kind = null;
    const own = (' ' + seg).split(/\s--(?:\s|$)/)[0]; // flags after `--` belong to the runner's filter, e.g. -t 'handles --help'
    const dry = /\s(--version|-V|--help|-h|--dry-run)\b/.test(own) || /\s(--collect-only|--co|--listTests|--list-tests|--list)\b/.test(' ' + seg) || (PUSH_CMD.test(seg) && /\s-n\b/.test(own));
    if (dry) kind = null; // a version check, help, listing or dry run is not evidence
    else if (TEST_CMD.test(seg)) kind = 'test';
    else if (BUILD_CMD.test(seg) || (CHECK_CMD.test(seg) && !/\s--(fix|write)\b/.test(seg))) kind = 'build'; // --fix rewrites code: an edit, not a check
    else if (SYNTAX_CMD.test(seg)) kind = 'syntax';
    else if (COMMIT_CMD.test(seg)) kind = 'commit';
    else if (PUSH_CMD.test(seg)) kind = 'push';
    // The exit code is the last command's: a test followed by `;`, a newline, a pipe or `||` is hidden. Only `&&` keeps it.
    const rest = tokens.slice(i + 2).join('').trim();
    // `|| exit 1` and `; exit $?` keep the command's real exit code.
    const keeps = (next === '||' && /^exit\s+[1-9]\d*\b/.test(rest)) || ((next === ';' || next === '\n') && /^exit\s+(\$\?|\$LASTEXITCODE)\s*$/.test(rest));
    if (kind) out.push({ kind, masked: next === '&' || (Boolean(next && next !== '&&' && rest) && !keeps), head: maskHead(seg) });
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
  const pending = new Map(); // tool_use id -> { kinds, background }
  const editByTool = new Map(); // tool_use id -> edit event (undone if the edit failed)
  let seq = 0;
  let lastText = null; // {types, model, ts, seq}
  const closeTurn = () => {
    if (lastText) for (const type of lastText.types) r.claims.push({ type, model: lastText.model, ts: lastText.ts, seq: lastText.seq, ...(lastText.texts ? { text: lastText.texts[type] } : {}) });
    lastText = null;
  };
  const addUsage = (model, u) => {
    const n = (v) => Number(v) || 0;
    const add = { input: n(u.input_tokens), output: n(u.output_tokens), cacheRead: n(u.cache_read_input_tokens), cacheWrite: n(u.cache_creation_input_tokens) };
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
          if (EDIT_TOOLS.has(name) && !DOC_FILE_RE.test(fp)) { const ev = { t: 'edit', ts, seq: seq++ }; r.events.push(ev); editByTool.set(b.id, ev); }
          if ((name === 'Bash' || name === 'PowerShell') && typeof input.command === 'string') {
            const ed = shellEditTargets(input.command).filter((f) => !DOC_FILE_RE.test(f));
            if (ed.length) r.events.push({ t: 'edit', ts, seq: seq++ });
            const kinds = classifyCommand(input.command);
            if (kinds.length) pending.set(b.id, { kinds, background: input.run_in_background === true });
          }
        } else if (b.type === 'text' && !side && model !== '<synthetic>' && typeof b.text === 'string' && b.text.trim()) {
          lastText = mergeText(lastText, { types: detectClaims(b.text), texts: sampling.on ? Object.fromEntries(detectClaimSentences(b.text).map((c) => [c.type, c.sentence])) : null, model, ts, seq: seq++, evAt: r.events.length });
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
          if (err && editByTool.has(b.tool_use_id)) editByTool.get(b.tool_use_id).t = 'edit_failed'; // a failed Edit changed nothing
          const pend = pending.get(b.tool_use_id);
          if (!pend) continue;
          pending.delete(b.tool_use_id);
          const { kinds, background } = pend;
          const out = typeof b.content === 'string' ? b.content : textOf(b.content);
          for (const k of kinds) {
            const ok = kindVerdict(k, { err, out, exitCode: err ? 1 : 0, background });
            if (k.kind === 'syntax') continue;
            if (k.kind === 'test') {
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
          // Built-in commands (/plugin, /reload-plugins) and their printed output are not prompts.
          const builtin = m && BUILTIN_COMMANDS.has(m[1].split(':')[0]);
          if (!builtin && !/^\s*<(local-command-stdout|local-command-stderr|local-command-caveat)>/.test(t)) r.prompts++;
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
    // Same rule as the others: the commit/push must come after the last code edit.
    const k = type === 'committed' ? 'commit' : 'push';
    const r = last([k], after);
    if (!r) return last([k], ev) ? 'stale' : 'unbacked';
    return verdictOf(r);
  }
  // A failing test after the last edit is not cancelled by a passing lint or build.
  const lastTest = last(['test'], after);
  if (lastTest && lastTest.ok === false) return 'contradicted';
  const r = last(['test', 'build'], after);
  if (!r) return lastEdit === -1 ? 'no_edits' : 'unbacked';
  return verdictOf(r);
}
