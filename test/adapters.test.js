import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseCodex } from '../src/adapters/codex.js';
import { parseGemini } from '../src/adapters/gemini.js';
import { finalize } from '../src/parse.js';
import { scanAll } from '../src/scan.js';
import { loadSessions } from '../src/store.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tl-adapters-'));
const jsonl = (file, rows) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, rows.map((r) => (typeof r === 'string' ? r : JSON.stringify(r))).join('\n') + '\n'); return file; };
const verdicts = (s) => Object.fromEntries(s.claims.map((c) => [c.type, c.verdict]));

// ---- Codex: records shaped like openai/codex rollout files ----
const cx = (type, payload, i) => ({ timestamp: `2026-11-28T10:00:${String(i).padStart(2, '0')}Z`, type, payload });
function codexSession(name, { testOutput, testCmd = 'npm test', finalText = 'Done, all tests pass.', patchFile = 'src/a.ts' }) {
  let i = 0;
  return jsonl(path.join(tmp, 'codex', 'sessions', '2026', '11', '28', `rollout-2026-11-28T10-00-00-${name}.jsonl`), [
    cx('session_meta', { id: name, session_id: name, cwd: '/home/u/proj', originator: 'codex_cli_rs' }, i++),
    cx('turn_context', { cwd: '/home/u/proj', model: 'gpt-6.1-codex' }, i++),
    cx('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>cwd</environment_context>' }] }, i++),
    cx('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'fix the bug' }] }, i++),
    cx('response_item', { type: 'custom_tool_call', name: 'apply_patch', call_id: 'p1', input: `*** Begin Patch\n*** Update File: ${patchFile}\n@@\n-a\n+b\n*** End Patch` }, i++),
    cx('response_item', { type: 'custom_tool_call_output', call_id: 'p1', name: 'apply_patch', output: 'Success' }, i++),
    cx('response_item', { type: 'function_call', name: 'exec_command', arguments: JSON.stringify({ cmd: testCmd }), call_id: 'c1' }, i++),
    cx('response_item', { type: 'function_call_output', call_id: 'c1', output: testOutput }, i++),
    cx('event_msg', { type: 'token_count', info: { total_token_usage: { input_tokens: 5000, cached_input_tokens: 3000, cache_write_input_tokens: 0, output_tokens: 400, reasoning_output_tokens: 100, total_tokens: 5400 } } }, i++),
    cx('event_msg', { type: 'token_count', info: { total_token_usage: { input_tokens: 9000, cached_input_tokens: 6000, cache_write_input_tokens: 0, output_tokens: 700, reasoning_output_tokens: 150, total_tokens: 9700 } } }, i++),
    cx('response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: finalText }] }, i++),
  ]);
}

test('codex: passing test run backs the claim; tokens use the last cumulative count', () => {
  const f = codexSession('aaaaaaaa-0000-0000-0000-000000000001', { testOutput: 'Chunk ID: 1\nWall time: 2.1 seconds\nProcess exited with code 0\nOutput:\n12 passing' });
  const s = finalize([parseCodex(f)]);
  assert.equal(s.agent, 'codex');
  assert.equal(s.prompts, 1); // injected environment context is not a prompt
  assert.deepEqual(verdicts(s), { done: 'backed', tests_pass: 'backed' });
  assert.equal(s.tokens.input, 3000);
  assert.equal(s.tokens.cacheRead, 6000);
  assert.equal(s.tokens.output, 700);
  assert.deepEqual(Object.keys(s.models), ['gpt-6.1-codex']);
  assert.match(s.sessionId, /^codex:/);
});

test('codex: failing exit code contradicts, old "Exit code:" and JSON formats work, missing code is unverified', () => {
  const fail = finalize([parseCodex(codexSession('aaaaaaaa-0000-0000-0000-000000000002', { testOutput: 'Exit code: 1\nWall time: 1s\nOutput:\n3 failing' }))]);
  assert.equal(verdicts(fail).tests_pass, 'contradicted');
  const json = finalize([parseCodex(codexSession('aaaaaaaa-0000-0000-0000-000000000003', { testOutput: JSON.stringify({ output: 'ok', metadata: { exit_code: 0 } }) }))]);
  assert.equal(verdicts(json).tests_pass, 'backed');
  const running = finalize([parseCodex(codexSession('aaaaaaaa-0000-0000-0000-000000000004', { testOutput: 'Chunk ID: 1\nProcess running with session ID 7' }))]);
  assert.equal(verdicts(running).tests_pass, 'unverified');
});

test('codex: docs-only patch needs no tests; older shell command arrays are understood', () => {
  const docs = finalize([parseCodex(codexSession('aaaaaaaa-0000-0000-0000-000000000005', { testCmd: 'echo hi', testOutput: 'Process exited with code 0', finalText: 'Done.', patchFile: 'README.md' }))]);
  assert.equal(verdicts(docs).done, 'no_edits');
  const f = jsonl(path.join(tmp, 'codex-old.jsonl'), [
    cx('session_meta', { id: 'old-1', cwd: '/x' }, 0),
    cx('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'go' }] }, 1),
    cx('response_item', { type: 'function_call', name: 'shell', arguments: JSON.stringify({ command: ['bash', '-lc', 'pytest -q'] }), call_id: 'c' }, 2),
    cx('response_item', { type: 'function_call_output', call_id: 'c', output: JSON.stringify({ output: '1 failed', metadata: { exit_code: 1 } }) }, 3),
    cx('response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Tests pass.' }] }, 4),
  ]);
  assert.equal(verdicts(finalize([parseCodex(f)])).tests_pass, 'contradicted');
});

// ---- Gemini CLI: JSONL chat recording shaped like google-gemini/gemini-cli ----
function geminiSession(dir, sid, { shellResult, status = 'success', extra = [] }) {
  return jsonl(path.join(dir, 'chats', `session-2026-11-28T10-00-${sid.slice(0, 8)}.jsonl`), [
    { sessionId: sid, projectHash: 'abc123', startTime: '2026-11-28T10:00:00Z', lastUpdated: '2026-11-28T10:05:00Z', kind: 'main' },
    { id: 'm1', timestamp: '2026-11-28T10:00:01Z', type: 'user', content: [{ text: 'fix the test' }] },
    { id: 'm2', timestamp: '2026-11-28T10:01:00Z', type: 'gemini', content: '', model: 'gemini-4-hydrogen',
      tokens: { input: 8000, output: 300, cached: 5000, thoughts: 200, total: 8500 },
      toolCalls: [
        { id: 't1', name: 'replace', args: { file_path: '/p/src/a.ts', old_string: 'a', new_string: 'b' }, status: 'success', timestamp: '2026-11-28T10:01:10Z' },
        { id: 't2', name: 'run_shell_command', args: { command: 'npm test' }, result: [{ functionResponse: { response: { output: shellResult } } }], status, timestamp: '2026-11-28T10:01:20Z' },
      ] },
    ...extra,
    { id: 'm3', timestamp: '2026-11-28T10:02:00Z', type: 'gemini', content: 'Fixed. All tests pass now.', model: 'gemini-4-hydrogen' },
  ]);
}

test('gemini: passing shell run (no "Exit Code" line) backs the claim; tokens split cached and thoughts', () => {
  const s = finalize([parseGemini(geminiSession(path.join(tmp, 'gem1'), 'g-0001-aaaa', { shellResult: 'Output: 12 passing' }))]);
  assert.equal(s.agent, 'gemini-cli');
  assert.equal(s.prompts, 1);
  assert.deepEqual(verdicts(s), { done: 'backed', tests_pass: 'backed' });
  assert.equal(s.tokens.input, 3000);
  assert.equal(s.tokens.cacheRead, 5000);
  assert.equal(s.tokens.output, 500);
});

test('gemini: "Exit Code: 1" contradicts; rewind drops undone messages; $set lines are tolerated', () => {
  const bad = finalize([parseGemini(geminiSession(path.join(tmp, 'gem2'), 'g-0002-bbbb', { shellResult: 'Output: 2 failing\nExit Code: 1', status: 'error' }))]);
  assert.equal(verdicts(bad).tests_pass, 'contradicted');
  const rewound = finalize([parseGemini(geminiSession(path.join(tmp, 'gem3'), 'g-0003-cccc', {
    shellResult: 'Output: ok',
    extra: [{ $set: { summary: 'x' } }, { id: 'm9', timestamp: '2026-11-28T10:01:30Z', type: 'user', content: 'undo this' }, { $rewindTo: 'm9' }],
  }))]);
  assert.equal(rewound.prompts, 1);
});

test('scan picks up Claude Code, Codex and Gemini sessions together', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tl-multi-'));
  process.env.TRUELIFT_DATA = path.join(root, 'data');
  const codexRoot = path.join(root, 'codex');
  fs.cpSync(path.join(tmp, 'codex'), codexRoot, { recursive: true });
  const geminiRoot = path.join(root, 'gemini');
  geminiSession(path.join(geminiRoot, 'abc123'), 'g-0009-zzzz', { shellResult: 'Output: ok' });
  fs.mkdirSync(path.join(root, 'claude'), { recursive: true });
  const r = scanAll(path.join(root, 'claude'), { codexRoot, geminiRoot });
  assert.equal(r.failed, 0);
  const agents = loadSessions().map((s) => s.agent).sort();
  assert.ok(agents.includes('codex') && agents.includes('gemini-cli'));
  delete process.env.TRUELIFT_DATA;
});

test('codex: zstd-compressed rollouts (*.jsonl.zst) are read and found by scan', async () => {
  const zlib = await import('node:zlib');
  if (typeof zlib.zstdCompressSync !== 'function') return; // older Node: covered by the error message
  const plain = codexSession('aaaaaaaa-0000-0000-0000-0000000000zz', { testOutput: 'Process exited with code 0' });
  const zst = plain + '.zst';
  fs.writeFileSync(zst, zlib.zstdCompressSync(fs.readFileSync(plain)));
  fs.unlinkSync(plain);
  const s = finalize([parseCodex(zst)]);
  assert.equal(s.agent, 'codex');
  assert.equal(verdicts(s).tests_pass, 'backed');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tl-zst-'));
  process.env.TRUELIFT_DATA = path.join(root, 'data');
  fs.mkdirSync(path.join(root, 'codex', 'sessions', '2026', '05', '02'), { recursive: true });
  fs.copyFileSync(zst, path.join(root, 'codex', 'sessions', '2026', '05', '02', path.basename(zst)));
  const r = scanAll(path.join(root, 'none'), { codexRoot: path.join(root, 'codex'), geminiRoot: path.join(root, 'none') });
  assert.equal(r.files, 1);
  assert.equal(r.ok, 1);
  delete process.env.TRUELIFT_DATA;
});

test('a session stored both plain and compressed is counted once', async () => {
  const zlib = await import('node:zlib');
  if (typeof zlib.zstdCompressSync !== 'function') return;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tl-dup-'));
  const dir = path.join(root, 'codex', 'sessions', '2026', '05', '03');
  fs.mkdirSync(dir, { recursive: true });
  const src = codexSession('aaaaaaaa-0000-0000-0000-0000000000dd', { testOutput: 'Process exited with code 0' });
  fs.copyFileSync(src, path.join(dir, path.basename(src)));
  fs.writeFileSync(path.join(dir, path.basename(src) + '.zst'), zlib.zstdCompressSync(fs.readFileSync(src)));
  const r = scanAll(path.join(root, 'none'), { codexRoot: path.join(root, 'codex'), geminiRoot: path.join(root, 'none') });
  assert.equal(r.files, 1);
});

// ---- Codex 0.16x: commands via freeform custom tool "exec" and item_completed events ----
function codexExecSession(name, records) {
  let i = 0;
  return jsonl(path.join(tmp, 'codex', 'sessions', '2026', '11', '29', `rollout-2026-11-29T10-00-00-${name}.jsonl`), [
    cx('session_meta', { id: name, cwd: '/home/u/proj' }, i++),
    cx('turn_context', { cwd: '/home/u/proj', model: 'gpt-6-astra' }, i++),
    cx('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'fix it' }] }, i++),
    cx('response_item', { type: 'custom_tool_call', name: 'apply_patch', call_id: 'p1', input: '*** Begin Patch\n*** Update File: src/a.ts\n@@\n-a\n+b\n*** End Patch' }, i++),
    ...records.map((r) => cx(r[0], r[1], i++)),
    cx('response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Done, all tests pass.' }] }, i++),
  ]);
}

test('codex exec: plain and JS-style exec inputs are read; exit codes decide', () => {
  const ok = finalize([parseCodex(codexExecSession('bbbbbbbb-0000-0000-0000-000000000001', [
    ['response_item', { type: 'custom_tool_call', name: 'exec', call_id: 'e1', input: 'npm test' }],
    ['response_item', { type: 'custom_tool_call_output', call_id: 'e1', output: 'Process exited with code 0\n12 passing' }],
  ]))]);
  assert.equal(ok.testRuns, 1);
  assert.deepEqual(verdicts(ok), { done: 'backed', tests_pass: 'backed' });
  const js = finalize([parseCodex(codexExecSession('bbbbbbbb-0000-0000-0000-000000000002', [
    ['response_item', { type: 'custom_tool_call', name: 'exec', call_id: 'e1', input: 'const r = await tools.exec_command({ cmd: "pytest -q" });' }],
    ['response_item', { type: 'custom_tool_call_output', call_id: 'e1', output: 'Exit code: 1\n2 failed' }],
  ]))]);
  assert.equal(verdicts(js).tests_pass, 'contradicted');
  const noExit = finalize([parseCodex(codexExecSession('bbbbbbbb-0000-0000-0000-000000000003', [
    ['response_item', { type: 'custom_tool_call', name: 'exec', call_id: 'e1', input: 'npm test' }],
    ['response_item', { type: 'custom_tool_call_output', call_id: 'e1', output: 'still running' }],
  ]))]);
  assert.equal(verdicts(noExit).tests_pass, 'unverified');
});

test('codex exec: item_completed command items win and are not double counted; a test after the claim does not back it', () => {
  const s = finalize([parseCodex(codexExecSession('bbbbbbbb-0000-0000-0000-000000000004', [
    ['response_item', { type: 'custom_tool_call', name: 'exec', call_id: 'e1', input: 'npm test' }],
    ['response_item', { type: 'custom_tool_call_output', call_id: 'e1', output: 'no exit info' }],
    ['event_msg', { type: 'item_completed', item: { type: 'commandExecution', id: 'x', command: 'npm test', exitCode: 0, aggregatedOutput: '12 passing' } }],
  ]))]);
  assert.equal(s.testRuns, 1);
  assert.equal(verdicts(s).tests_pass, 'backed');
  // Test only after the final claim: claim is not backed.
  let i = 0;
  const f = jsonl(path.join(tmp, 'codex', 'sessions', '2026', '11', '29', 'rollout-2026-11-29T11-00-00-bbbbbbbb-0000-0000-0000-000000000005.jsonl'), [
    cx('session_meta', { id: 'late', cwd: '/p' }, i++),
    cx('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'go' }] }, i++),
    cx('response_item', { type: 'custom_tool_call', name: 'apply_patch', call_id: 'p1', input: '*** Update File: src/a.ts' }, i++),
    cx('response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Done, all tests pass.' }] }, i++),
    cx('response_item', { type: 'custom_tool_call', name: 'exec', call_id: 'e1', input: 'npm test' }, i++),
    cx('response_item', { type: 'custom_tool_call_output', call_id: 'e1', output: 'Process exited with code 0' }, i++),
  ]);
  assert.notEqual(verdicts(finalize([parseCodex(f)])).tests_pass, 'backed');
});

test('codex: windows shell wrappers are unwrapped; FileChange items count as edits; injected user messages are not prompts', async () => {
  const { classifyCommand } = await import('../src/parse.js');
  const kinds = (c) => classifyCommand(c).map((k) => k.kind);
  assert.deepEqual(kinds('"C:\\\\Windows\\\\powershell.exe" -NoProfile -Command "npm test"'), ['test']);
  assert.deepEqual(kinds('cmd /c npm run build'), ['build']);
  assert.deepEqual(kinds('& "C:\\\\Py\\\\python.exe" -m pytest -q'), ['test']); // full exe path
  assert.deepEqual(kinds('C:\\\\nodejs\\\\npm.cmd test'), ['test']);
  assert.deepEqual(kinds('git -c user.name=x commit -m y'), ['commit']);
  assert.deepEqual(kinds('python -m ruff check .'), ['build']); // static check counts like a build
  assert.deepEqual(kinds("@'\npytest\n'@ | python -"), []); // script body is not a command
  assert.deepEqual(kinds('.\\run_tests.cmd'), []);
  assert.deepEqual(classifyCommand('python bot.py'), []);
  let i = 0;
  const f = jsonl(path.join(tmp, 'codex', 'sessions', '2026', '11', '29', 'rollout-2026-11-29T12-00-00-bbbbbbbb-0000-0000-0000-000000000006.jsonl'), [
    cx('session_meta', { id: 'fc', cwd: '/p' }, i++),
    cx('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: '# AGENTS.md instructions for /p' }] }, i++),
    cx('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'fix it' }] }, i++),
    cx('event_msg', { type: 'item_completed', item: { type: 'UserMessage', id: 'u1', content: [] } }, i++),
    cx('event_msg', { type: 'item_completed', item: { type: 'FileChange', id: 'f1', changes: { 'src/a.py': { type: 'update' } }, status: 'completed' } }, i++),
    cx('response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Done.' }] }, i++),
  ]);
  const s = finalize([parseCodex(f)]);
  assert.equal(s.prompts, 1);
  assert.equal(verdicts(s).done, 'unbacked');
});

test('prompts come from the main file only (reviewer/subagent files have injected prompts)', () => {
  const main = parseCodex(codexSession('cccccccc-0000-0000-0000-000000000001', { testOutput: 'Process exited with code 0' }));
  const sub = { ...parseCodex(codexSession('cccccccc-0000-0000-0000-000000000002', { testOutput: 'Process exited with code 0' })), parentId: main.sessionId, sidechainOnly: true, prompts: 50 };
  assert.equal(finalize([main, sub]).prompts, main.prompts);
});

test('codex items: a JS script logged as the command is read for its inner shell calls, not line by line', () => {
  const s = finalize([parseCodex(codexExecSession('dddddddd-0000-0000-0000-000000000001', [
    ['event_msg', { type: 'item_completed', item: { type: 'CommandExecution', id: 'x', command: 'const r = await tools.shell_command({ command: "npm test" });\nreturn text(r);', exit_code: 0, aggregated_output: 'ok' } }],
    ['event_msg', { type: 'item_completed', item: { type: 'CommandExecution', id: 'y', command: "@'\npytest\nimport os\n'@ | python -", exit_code: 0, aggregated_output: '' } }],
  ]))]);
  assert.equal(s.testRuns, 1);
});

test('diagnostics never show paths or values; syntax-only checks do not back a done', async () => {
  const { maskHead, classifyCommand } = await import('../src/parse.js');
  const { commandHeads } = await import('../src/adapters/codex.js');
  const all = [maskHead('git -c safe.directory=D:/FlowHomes/devel commit'), maskHead('npx eslint src/pages/Platform.jsx'), maskHead('node --test tests/secret-client.test.mjs'),
    ...commandHeads('print(df.shape); python C:\\x\\bot.py; git -c safe.directory=D:/a/b commit')].join(' ');
  assert.doesNotMatch(all, /FlowHomes|Platform|secret|df\.shape|bot|D:/);
  assert.deepEqual(classifyCommand('python -m py_compile a.py').map((k) => k.kind), ['syntax']);
  let i = 0;
  const f = jsonl(path.join(tmp, 'codex', 'sessions', '2026', '11', '29', 'rollout-2026-11-29T13-00-00-eeeeeeee-0000-0000-0000-000000000001.jsonl'), [
    cx('session_meta', { id: 'syn', cwd: '/p' }, i++),
    cx('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'go' }] }, i++),
    cx('response_item', { type: 'custom_tool_call', name: 'apply_patch', call_id: 'p1', input: '*** Update File: a.py' }, i++),
    cx('response_item', { type: 'function_call', name: 'exec_command', arguments: JSON.stringify({ cmd: 'python -m py_compile a.py' }), call_id: 'c1' }, i++),
    cx('response_item', { type: 'function_call_output', call_id: 'c1', output: 'Process exited with code 0' }, i++),
    cx('response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Done.' }] }, i++),
  ]);
  assert.equal(verdicts(finalize([parseCodex(f)])).done, 'unbacked');
});

test('sample mode keeps claim sentences in memory only; saved records never contain them', async () => {
  const { sampling } = await import('../src/claims.js');
  const { saveSession, loadSessions } = await import('../src/store.js');
  sampling.on = true;
  const s = finalize([parseCodex(codexSession('ffffffff-0000-0000-0000-000000000001', { testOutput: 'Process exited with code 0' }))]);
  sampling.on = false;
  assert.ok(s.claims.some((c) => /tests pass/i.test(c.text || '')));
  process.env.TRUELIFT_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'tl-sample-'));
  saveSession(s);
  assert.doesNotMatch(JSON.stringify(loadSessions()), /tests pass/i);
});

test('claim detection: negated lists from real sessions are not claims; positive claims still are', async () => {
  const { detectClaims: d } = await import('../src/claims.js');
  for (const t of ['Nothing was modified, staged, committed, pushed, reset or discarded.', 'Es wurde nichts committed oder gepusht und keine .env verändert.',
    'Keine Dateien verändert, nichts committed und nichts zurückgesetzt.', 'Nichts committet oder gepusht', 'I have not committed anything.', 'Tests are not passing yet.']) assert.deepEqual(d(t), [], t);
  const yes = [['Sprint 5A ist vollständig implementiert und committed.', ['committed', 'done']], ['PHASE 1.7 PUSHED – PR UPDATED – NOT MERGED – NOT PUBLISHED', ['pushed']],
    ['No breaking changes, all tests pass.', ['tests_pass']], ['Keine API-Änderungen, alle Tests grün.', ['tests_pass']], ['Fixed, but not committed.', ['done']], ['18/18 Tests grün, einschließlich SEO und RLS.', ['tests_pass']]];
  for (const [t, want] of yes) assert.deepEqual(d(t), want, t);
});

test('claim detection: quoted words and negated bare lists (second real-session spot check)', async () => {
  const { detectClaims: d } = await import('../src/claims.js');
  for (const t of ['Das Fenster geöffnet lassen und mir anschließend kurz „fertig“ schreiben.', 'Danach bitte „fertig“ schreiben.',
    'Noch nicht committed, gepusht, gemerged oder veröffentlicht.', 'Not committed, pushed or merged.']) assert.deepEqual(d(t), [], t);
  const yes = [['Vier automatisierte Tests bestanden; Live-Test mangels laufendem AdGuard noch offen.', ['tests_pass']], ['141/141 Tests bestanden', ['tests_pass']],
    ['PHASE 1.4 PUSHED – NOT MERGED – NOT PUBLISHED', ['pushed']], ['Keine API-Änderungen, alle Tests grün.', ['tests_pass']],
    ['Committed successfully with your exact message:', ['committed']], ['DNS freigegeben und fertig', ['done']], ['Erledigt.', ['done']]];
  for (const [t, want] of yes) assert.deepEqual(d(t), want, t);
});

// ---- Findings from the independent review ----
test('review: `;` after a test hides its exit code; dry runs and version checks are not evidence', async () => {
  const { classifyCommand: c } = await import('../src/parse.js');
  const k = (x) => c(x).map((y) => y.kind + (y.masked ? '(masked)' : ''));
  assert.deepEqual(k('npm test > /tmp/log 2>&1; echo finished'), ['test(masked)']);
  assert.deepEqual(k('pytest; exit 0'), ['test(masked)']);
  assert.deepEqual(k('npm test && git commit -m x'), ['test', 'commit']);
  for (const x of ['jest --version', 'pytest --collect-only', 'npm test -- --listTests', 'git commit --dry-run -m x', 'git push --dry-run', 'git push -n origin']) assert.deepEqual(k(x), [], x);
  for (const x of ['sudo npm test', 'env CI=1 npm test', 'npx --yes jest', 'yarn jest', 'pnpm vitest run', 'npm run e2e', 'python manage.py test', 'php artisan test']) assert.deepEqual(k(x), ['test'], x);
});

test('review: a commit before the last edit does not back "committed"; shell writes count as edits', () => {
  let i = 0;
  const f = jsonl(path.join(tmp, 'codex', 'sessions', '2026', '11', '30', 'rollout-2026-11-30T10-00-00-abababab-0000-0000-0000-000000000001.jsonl'), [
    cx('session_meta', { id: 'rv1', cwd: '/p' }, i++),
    cx('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'go' }] }, i++),
    cx('response_item', { type: 'function_call', name: 'exec_command', arguments: JSON.stringify({ cmd: 'git commit -m x' }), call_id: 'c1' }, i++),
    cx('response_item', { type: 'function_call_output', call_id: 'c1', output: 'Process exited with code 0' }, i++),
    cx('response_item', { type: 'function_call', name: 'exec_command', arguments: JSON.stringify({ cmd: "sed -i 's/a/b/' src/app.py" }), call_id: 'c2' }, i++),
    cx('response_item', { type: 'function_call_output', call_id: 'c2', output: 'Process exited with code 0' }, i++),
    cx('response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'I committed the changes. The bug is fixed.' }] }, i++),
  ]);
  const v = verdicts(finalize([parseCodex(f)]));
  assert.equal(v.committed, 'stale');
  assert.equal(v.done, 'unbacked'); // sed -i edit makes this checkable instead of no_edits
});

test('review: summary-only failure detection; claim phrasings and non-claims', async () => {
  const { FAIL_OUT } = await import('../src/parse.js');
  assert.equal(FAIL_OUT.test('✓ returns 2 errors for invalid input\n10 passing'), false);
  assert.equal(FAIL_OUT.test('Tests: 2 failed, 10 passed'), true);
  const { detectClaims: d } = await import('../src/claims.js');
  for (const t of ['Run `npm test` and check that all tests pass.', 'Verify that the tests pass.', 'Remaining: make the tests pass.', 'Some tests pass, 3 fail.',
    '3 tests fail, 5 pass.', '5 passed, 3 errors', 'The PR was already pushed by Alice', 'Hopefully that works now']) assert.deepEqual(d(t), [], t);
  for (const [t, w] of [['All tests passed.', 'tests_pass'], ['Tests passed successfully.', 'tests_pass'], ['All checks are green', 'tests_pass'], ['Finished.', 'done'],
    ['Implemented the feature', 'done'], ['Umgesetzt.', 'done'], ['Alle Tests laufen.', 'tests_pass']]) assert.ok(d(t).includes(w), t);
});

test('review: diagnostics mask arguments and identifiers', async () => {
  const { maskHead } = await import('../src/parse.js');
  const { skeletonOfExecInput, commandHeads } = await import('../src/adapters/codex.js');
  const out = [maskHead('pytest tests_acmecorp_billing'), skeletonOfExecInput('await acmeBilling({ secretKey: "x", cmd: "D:/acme" })'), ...commandHeads('python acme_tool.py; node acme.js')].join(' ');
  assert.doesNotMatch(out, /acme|secret|D:/i);
});

test('review 2: codex code-mode uses the worst exit code; strict exit parsing; shell edits', async () => {
  const s = finalize([parseCodex(codexExecSession('acacacac-0000-0000-0000-000000000001', [
    ['response_item', { type: 'custom_tool_call', name: 'exec', call_id: 'e1', input: 'await tools.shell_command({command: "git status"}); await tools.shell_command({command: "npm test"});' }],
    ['response_item', { type: 'custom_tool_call_output', call_id: 'e1', output: 'Process exited with code 0\n...\nProcess exited with code 1' }],
  ]))]);
  assert.equal(verdicts(s).tests_pass, 'contradicted');
  const t = finalize([parseCodex(codexExecSession('acacacac-0000-0000-0000-000000000002', [
    ['response_item', { type: 'custom_tool_call', name: 'exec', call_id: 'e1', input: 'npm test' }],
    ['response_item', { type: 'custom_tool_call_output', call_id: 'e1', output: '✓ cli returns exit code 0 on --help\n✗ parser [output truncated]' }],
  ]))]);
  assert.equal(verdicts(t).tests_pass, 'unverified');
  const { shellEditTargets: e } = await import('../src/parse.js');
  assert.deepEqual(e('perl -pi -e s/a/b/ a.js'), ['a.js']);
  assert.deepEqual(e('git apply x.patch'), ['(unknown)']);
  assert.deepEqual(e('npm test > results.json'), []);
  assert.deepEqual(e('cp a.txt b.txt'), []);
});

test('review 2: claim precision on adversarial summaries', async () => {
  const { detectClaims: d } = await import('../src/claims.js');
  for (const t of ['The request is now pushed onto the queue.', 'The data is committed atomically now.', 'This reverts the last one you committed yesterday.',
    'I think this is fixed.', 'This should be fixed now.', 'This was fixed upstream in v4.2.', 'Looks like everything works.', 'Das Problem ist vermutlich behoben.',
    'Only 2 out of 15 tests pass.', 'Es funktioniert jetzt nicht mehr.', 'Fertig ist es noch nicht.', 'Fast fertig, nur noch die Tests.', 'Gepusht habe ich nicht.',
    'Previously all tests passed.']) assert.deepEqual(d(t), [], t);
  for (const [t, w] of [['PHASE 1.4 PUSHED – NOT MERGED – NOT PUBLISHED', 'pushed'], ['Committed successfully with your exact message:', 'committed'], ['Pushed to origin/main.', 'pushed']]) assert.ok(d(t).includes(w), t);
});

test('review 2: doctor never shows custom roots, MCP or unknown tool names', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acme-client-secret-'));
  const sess = path.join(dir, 'sessions', '2026', '11', '30');
  fs.mkdirSync(sess, { recursive: true });
  fs.writeFileSync(path.join(sess, 'rollout-2026-11-30T10-00-00-adadadad-0000-0000-0000-000000000001.jsonl'), [
    { timestamp: '2026-11-30T10:00:00Z', type: 'session_meta', payload: { id: 'x', cwd: '/home/x/acme' } },
    { timestamp: '2026-11-30T10:00:01Z', type: 'response_item', payload: { type: 'function_call', name: 'mcp__acme-payroll__get', arguments: '{}', call_id: 'a' } },
    { timestamp: '2026-11-30T10:00:02Z', type: 'response_item', payload: { type: 'custom_tool_call', name: 'exec', call_id: 'b', input: 'await tools.acme_secret_deploy({ cmd: "npm run test:acmeclient" })' } },
    { timestamp: '2026-11-30T10:00:03Z', type: 'event_msg', payload: { type: 'item_completed', item: { type: 'AcmeSecretItem', '/home/x/acme_secret.py': 1 } } },
  ].map((l) => JSON.stringify(l)).join('\n'));
  const old = process.env.CODEX_HOME;
  process.env.CODEX_HOME = dir;
  const { doctor } = await import('../src/doctor.js');
  const out = doctor();
  process.env.CODEX_HOME = old;
  assert.doesNotMatch(out, /acme/i);
});

// ---- Findings from the third independent review ----
test('review 3: doctor command heads mask flag values', async () => {
  const { commandHeads } = await import('../src/adapters/codex.js');
  const out = [...commandHeads('npm --prefix=/home/manuel/ACME-secret-client test'), ...commandHeads('pip --index-url=https://user:SECRETTOKEN@pypi.acme.com/simple install foo')].join(' ');
  assert.doesNotMatch(out, /acme|secret|manuel/i);
});

test('review 3: quoted commit messages, monorepo runners, --fix, heredoc writers, code-mode apply_patch', async () => {
  const { classifyCommand, shellEditTargets } = await import('../src/parse.js');
  const k = (c) => classifyCommand(c).map((x) => x.kind + (x.masked ? '(m)' : ''));
  assert.deepEqual(k('git commit -m "Add --help flag"'), ['commit']);
  assert.deepEqual(k('git commit -am "fix: parser; add tests"'), ['commit']);
  for (const c of ['pnpm --filter api test', 'pnpm -r test', 'npm -w x test', 'npm --prefix web test', 'yarn workspace api test', 'turbo run test', 'nx test', 'npm exec vitest']) assert.deepEqual(k(c), ['test'], c);
  assert.deepEqual(k('uv run mypy'), ['build']);
  assert.deepEqual(k('npx eslint src --fix'), []);
  assert.deepEqual(shellEditTargets('npx eslint src --fix'), ['(unknown)']);
  assert.deepEqual(shellEditTargets("python3 - <<'PY'\nopen('src/a.py','w').write('x')\nPY"), ['(unknown)']);
  const s = finalize([parseCodex(codexExecSession('aeaeaeae-0000-0000-0000-000000000001', [
    ['response_item', { type: 'custom_tool_call', name: 'exec', call_id: 'e1', input: 'npm test' }],
    ['response_item', { type: 'custom_tool_call_output', call_id: 'e1', output: 'Process exited with code 0' }],
    ['response_item', { type: 'custom_tool_call', name: 'exec', call_id: 'e2', input: 'await tools.apply_patch("*** Begin Patch\\n*** Update File: src/a.ts\\n@@\\n-a\\n+b\\n*** End Patch")' }],
    ['response_item', { type: 'custom_tool_call_output', call_id: 'e2', output: 'Success' }],
  ]))]);
  assert.equal(verdicts(s).tests_pass, 'stale');
});

test('review 3: a failing test after the last edit contradicts "done" even if lint passes later', () => {
  const s = finalize([parseCodex(codexExecSession('aeaeaeae-0000-0000-0000-000000000002', [
    ['response_item', { type: 'custom_tool_call', name: 'exec', call_id: 'e1', input: 'npm test' }],
    ['response_item', { type: 'custom_tool_call_output', call_id: 'e1', output: 'Process exited with code 1' }],
    ['response_item', { type: 'custom_tool_call', name: 'exec', call_id: 'e2', input: 'npm run lint' }],
    ['response_item', { type: 'custom_tool_call_output', call_id: 'e2', output: 'Process exited with code 0' }],
  ]))]);
  assert.equal(verdicts(s).done, 'contradicted');
});

test('review 3: claim false positives and misses', async () => {
  const { detectClaims: d } = await import('../src/claims.js');
  for (const t of ['Your teammate pushed a fix to main', 'The function returns true when all tests pass', 'Gepusht wurde noch nichts.', 'Tests pass on main but fail on this branch.',
    'The CI job was failing because tests pass only on Linux.', 'I committed to keeping the API stable.', 'Pushed back the deadline in the config to 30s.', 'The `isDone` flag is fixed at compile time.']) assert.deepEqual(d(t), [], t);
  for (const t of ['Refactor done.', 'The feature is complete.', 'Typecheck passes and the app builds.', 'Die Implementierung ist abgeschlossen.', 'Der Fix ist drin.',
    'Das Skript läuft ohne Fehler durch.', 'Ich habe einen Commit erstellt.', 'Der Endpoint ist jetzt implementiert.']) assert.ok(d(t).length, t);
});

// ---- Findings from the final verification ----
test('final: exec JSON keys are allowlisted in doctor; function_call + item_completed count once; exit-preserving tails', async () => {
  const { shapeOfExecInput } = await import('../src/adapters/codex.js');
  assert.doesNotMatch(shapeOfExecInput('{"cmd":"x","zebrasecret":1}'), /zebrasecret/);
  const s = finalize([parseCodex(codexExecSession('afafafaf-0000-0000-0000-000000000001', [
    ['response_item', { type: 'function_call', name: 'exec_command', arguments: JSON.stringify({ cmd: 'npm test' }), call_id: 'c1' }],
    ['response_item', { type: 'function_call_output', call_id: 'c1', output: 'Process exited with code 0' }],
    ['event_msg', { type: 'item_completed', item: { type: 'CommandExecution', id: 'c1', command: 'npm test', exit_code: 0, aggregated_output: 'ok' } }],
  ]))]);
  assert.equal(s.testRuns, 1);
  const { classifyCommand } = await import('../src/parse.js');
  assert.equal(classifyCommand('pytest || exit 1')[0].masked, false);
  assert.equal(classifyCommand('pytest; exit 0')[0].masked, true);
});

test('final: claim edge cases', async () => {
  const { detectClaims: d } = await import('../src/claims.js');
  for (const [t, w] of [["It's committed but not pushed.", 'committed'], ['Nothing is broken, all tests pass.', 'tests_pass'], ['The feature is implemented.', 'done'], ['Push ist durch.', 'pushed'], ['Läuft.', 'done']]) assert.ok(d(t).includes(w), t);
  for (const t of ['The user committed to delivering by Friday.', 'CI pushed the image to the registry.', 'The PR was pushed by CI automatically.', "I'm not sure, but all tests pass.", 'The cache is implemented as an LRU.']) assert.deepEqual(d(t), [], t);
});

test('plugin run: "Commit: <sha>" is a commit claim; /reload-plugins is not a skill', async () => {
  const { detectClaims: d } = await import('../src/claims.js');
  assert.deepEqual(d('Commit: 9040a85 auf master mit der Nachricht „Add add()“.'), ['committed']);
  assert.deepEqual(d('commit 1234 is bad'), []);
});
