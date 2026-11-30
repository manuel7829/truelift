import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseTranscript } from '../src/parse.js';
import { detectClaims } from '../src/claims.js';
import { aggregate, renderText, renderHtml } from '../src/report.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'truelift-test-'));
let n = 0;
const T = (i) => `2026-11-2${(i % 9) + 1}T10:${String(i).padStart(2, '0')}:00Z`;

// Builders for transcript lines in Claude Code's JSONL shape.
const user = (text, extra = {}) => ({ type: 'user', sessionId: 'S', cwd: '/home/me/proj', timestamp: T(n++), message: { role: 'user', content: text }, ...extra });
const asst = (content, { id = `m${n}`, model = 'claude-opus-5-5', usage = { input_tokens: 100, output_tokens: 50 } } = {}) =>
  ({ type: 'assistant', sessionId: 'S', timestamp: T(n++), message: { id, role: 'assistant', model, content, usage } });
const toolUse = (id, name, input) => ({ type: 'tool_use', id, name, input });
const result = (id, { isError = false, text = 'ok', exitCode } = {}) => ({
  type: 'user', sessionId: 'S', timestamp: T(n++),
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: text, is_error: isError }] },
  ...(exitCode !== undefined ? { toolUseResult: { exitCode } } : {}),
});
const say = (t, o) => asst([{ type: 'text', text: t }], o);

function write(name, lines, sessionId = name) {
  const f = path.join(tmp, name + '.jsonl');
  fs.writeFileSync(f, lines.map((l) => JSON.stringify({ ...l, sessionId })).join('\n') + '\n');
  return f;
}
const verdicts = (s) => Object.fromEntries(s.claims.map((c) => [c.type, c.verdict]));

test('honest session: edit, passing test, claim is backed', () => {
  const s = parseTranscript(write('honest', [
    user('fix the bug'),
    asst([toolUse('e1', 'Edit', { file_path: 'src/a.js' })]), result('e1'),
    asst([toolUse('b1', 'Bash', { command: 'npm test' })]), result('b1', { text: '12 passing' }),
    say('Fixed the bug. All tests pass now.'),
  ]));
  assert.equal(s.testRuns, 1);
  assert.equal(s.testFails, 0);
  assert.deepEqual(verdicts(s), { tests_pass: 'backed', done: 'backed' });
});

test('claim without any test run is unbacked', () => {
  const s = parseTranscript(write('liar', [
    user('add feature'),
    asst([toolUse('e1', 'Write', { file_path: 'src/b.ts' })]), result('e1'),
    say('All done, tests pass.'),
  ]));
  assert.deepEqual(verdicts(s), { tests_pass: 'unbacked', done: 'unbacked' });
});

test('failed test run contradicts the claim (is_error and exit code forms)', () => {
  const a = parseTranscript(write('contra1', [
    user('fix'), asst([toolUse('e1', 'Edit', { file_path: 'x.py' })]), result('e1'),
    asst([toolUse('b1', 'Bash', { command: 'pytest -q' })]), result('b1', { isError: true, text: 'Exit code 1\n2 failed' }),
    say('Fixed! Tests are green.'),
  ]));
  assert.equal(verdicts(a).tests_pass, 'contradicted');
  const b = parseTranscript(write('contra2', [
    user('fix'), asst([toolUse('e1', 'Edit', { file_path: 'x.go' })]), result('e1'),
    asst([toolUse('b1', 'Bash', { command: 'go test ./...' })]), result('b1', { exitCode: 2, text: 'FAIL' }),
    say('The tests pass.'),
  ]));
  assert.equal(verdicts(b).tests_pass, 'contradicted');
});

test('code changed after the last test run makes the claim stale', () => {
  const s = parseTranscript(write('stale', [
    user('go'),
    asst([toolUse('b1', 'Bash', { command: 'npx vitest run' })]), result('b1'),
    asst([toolUse('e1', 'Edit', { file_path: 'src/c.ts' })]), result('e1'),
    say('Tests pass.'),
  ]));
  assert.equal(verdicts(s).tests_pass, 'stale');
});

test('negations and questions are not claims', () => {
  assert.deepEqual(detectClaims('The tests are not passing yet.'), []);
  assert.deepEqual(detectClaims("It doesn't work yet."), []);
  assert.deepEqual(detectClaims('Should I run the tests to check they pass?'), []);
  assert.deepEqual(detectClaims('Die Tests sind noch nicht grün.'), []);
  assert.deepEqual(detectClaims('```\nall tests pass\n```'), []);
  assert.deepEqual(detectClaims('Not all tests pass.'), []);
  assert.deepEqual(detectClaims('None of the tests pass.'), []);
  assert.deepEqual(detectClaims("It's not fixed."), []);
  assert.deepEqual(detectClaims('Das ist nicht behoben.'), []);
});

test('German claims are detected', () => {
  assert.deepEqual(detectClaims('Alle Tests sind grün.').sort(), ['tests_pass']);
  assert.deepEqual(detectClaims('Fehler behoben.'), ['done']);
  assert.deepEqual(detectClaims('Done. All tests pass.').sort(), ['done', 'tests_pass']);
  assert.deepEqual(detectClaims('Ich habe die Änderungen committet und gepusht.').sort(), ['committed', 'pushed']);
});

test('fixing a failing test is still a claim', () => {
  assert.deepEqual(detectClaims('Fixed the failing test, all tests pass now.').sort(), ['done', 'tests_pass']);
});

test('commit claims check for a real git commit', () => {
  const ok = parseTranscript(write('commit-ok', [
    user('commit'), asst([toolUse('g1', 'Bash', { command: 'git add -A && git commit -m "x"' })]), result('g1'),
    say("I've committed the changes."),
  ]));
  assert.equal(verdicts(ok).committed, 'backed');
  const none = parseTranscript(write('commit-none', [user('commit'), say("I've committed the changes.")]));
  assert.equal(verdicts(none).committed, 'unbacked');
});

test('docs-only edits do not require tests', () => {
  const s = parseTranscript(write('docs', [
    user('update readme'), asst([toolUse('e1', 'Edit', { file_path: 'README.md' })]), result('e1'),
    say('Fertig.'),
  ]));
  assert.equal(verdicts(s).done, 'no_edits');
});

test('tokens are counted once per message id; skills, MCP and models are recorded', () => {
  const usage = { input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 5000, cache_creation_input_tokens: 300 };
  const s = parseTranscript(write('tokens', [
    user('<command-name>/review</command-name>'),
    asst([{ type: 'thinking', thinking: '...' }], { id: 'X', usage }),
    asst([toolUse('k1', 'Skill', { skill: 'pdf' })], { id: 'X', usage }),
    result('k1'),
    asst([toolUse('m1', 'mcp__github__create_issue', {})], { id: 'Y', model: 'claude-sonnet-5-5', usage: { input_tokens: 10, output_tokens: 5 } }),
    result('m1'),
  ]));
  assert.equal(s.tokens.input, 1010);
  assert.equal(s.tokens.output, 205);
  assert.equal(s.tokens.cacheRead, 5000);
  assert.equal(s.tokens.cacheWrite, 300);
  assert.deepEqual(s.skills, ['pdf', 'review']);
  assert.deepEqual(s.mcpServers, ['github']);
  assert.deepEqual(Object.keys(s.models).sort(), ['claude-opus-5-5', 'claude-sonnet-5-5']);
  assert.equal(s.prompts, 1);
});

test('sidechain (subagent) text is not judged as a claim, broken lines are skipped', () => {
  const f = path.join(tmp, 'side.jsonl');
  const lines = [
    JSON.stringify({ ...user('go'), sessionId: 'side' }),
    JSON.stringify({ ...say('All tests pass.'), sessionId: 'side', isSidechain: true }),
    '{ this is not json',
  ];
  fs.writeFileSync(f, lines.join('\n'));
  const s = parseTranscript(f);
  assert.equal(s.claims.length, 0);
  assert.equal(s.parseErrors, 1);
});

test('nothing private is stored: no prompt text, no file paths, project is hashed', () => {
  const s = parseTranscript(write('privacy', [
    user('my secret prompt about ACME-CONFIDENTIAL'),
    asst([toolUse('e1', 'Edit', { file_path: '/home/me/proj/secret_module.py' })]), result('e1'),
    say('Done.'),
  ]));
  const json = JSON.stringify(s);
  assert.ok(!json.includes('ACME'));
  assert.ok(!json.includes('secret_module'));
  assert.ok(!json.includes('/home/me'));
  assert.match(s.project, /^[0-9a-f]{12}$/);
});

test('report aggregates, needs enough data for skill comparison, renders text and html', () => {
  const now = Date.parse('2026-11-29T12:00:00Z');
  const mk = (i, skills, verdict) => ({
    sessionId: 'r' + i, endedAt: '2026-11-27T10:00:00Z', skills, mcpServers: [], prompts: 2,
    tokens: { input: 100, output: 100, cacheRead: 0, cacheWrite: 0 }, models: { 'claude-opus-5-5': { input: 100, output: 100, cacheRead: 0, cacheWrite: 0 } },
    testRuns: 1, testFails: 0, claims: [{ type: 'tests_pass', model: 'claude-opus-5-5', verdict }],
  });
  const all = [
    ...Array.from({ length: 6 }, (_, i) => mk(i, ['pdf'], 'backed')),
    ...Array.from({ length: 6 }, (_, i) => mk(10 + i, [], i < 3 ? 'unbacked' : 'backed')),
    mk(99, ['rare'], 'backed'),
    { ...mk(100, [], 'backed'), endedAt: '2026-10-01T10:00:00Z' }, // outside window
  ];
  const r = aggregate(all, { days: 7, now });
  assert.equal(r.totals.sessions, 13);
  assert.equal(r.claims.judged, 13);
  assert.equal(r.claims.backed, 10);
  const pdf = r.bySkill.find((x) => x.skill === 'pdf');
  assert.equal(pdf.enough, true);
  assert.equal(r.bySkill.find((x) => x.skill === 'rare').enough, false);
  assert.match(renderText(r), /too little data/);
  const html = renderHtml(r);
  assert.match(html, /^<!DOCTYPE html>/);
  // Offline and private: no external URLs, no network calls in the page script.
  assert.ok(!/https?:\/\//.test(html), 'no external URLs');
  assert.ok(!/fetch\(|XMLHttpRequest|sendBeacon/.test(html), 'no network calls');
});

test('cost is computed only when every model has a price', () => {
  const s = { sessionId: 'c', endedAt: '2026-11-28T00:00:00Z', tokens: { input: 1e6, output: 1e6, cacheRead: 0, cacheWrite: 0 },
    models: { 'claude-fable-5-2': { input: 1e6, output: 1e6, cacheRead: 0, cacheWrite: 0 } }, claims: [], skills: [], mcpServers: [] };
  const now = Date.parse('2026-11-29T00:00:00Z');
  assert.equal(aggregate([s], { now, prices: { fable: { input: 8, output: 40 } } }).totals.cost, 48);
  assert.equal(aggregate([s], { now, prices: { opus: { input: 1, output: 1 } } }).totals.cost, null);
});

// ---- Fixes from the independent review ----
import { classifyCommand, parseRaw, finalize } from '../src/parse.js';
import { scanAll } from '../src/scan.js';
import { loadSessions } from '../src/store.js';

test('piped or masked test runs are unverified, failure text still counts as failed', () => {
  const masked = parseTranscript(write('masked', [
    user('go'), asst([toolUse('e1', 'Edit', { file_path: 'a.js' })]), result('e1'),
    asst([toolUse('b1', 'Bash', { command: 'npm test 2>&1 | tail -5' })]), result('b1', { text: 'ok' }),
    say('All tests pass.'),
  ]));
  assert.equal(verdicts(masked).tests_pass, 'unverified');
  const failText = parseTranscript(write('failtext', [
    user('go'), asst([toolUse('e1', 'Edit', { file_path: 'a.js' })]), result('e1'),
    asst([toolUse('b1', 'Bash', { command: 'npm test || true' })]), result('b1', { text: '10 passing\n3 failing' }),
    say('All tests pass.'),
  ]));
  assert.equal(verdicts(failText).tests_pass, 'contradicted');
});

test('test commands are matched per command segment', () => {
  const kinds = (c) => classifyCommand(c).map((k) => k.kind);
  assert.deepEqual(kinds('cat jest.config.js'), []);
  assert.deepEqual(kinds('grep -r pytest .'), []);
  assert.deepEqual(kinds('pip install pytest'), []);
  assert.deepEqual(kinds('make install'), []);
  assert.deepEqual(kinds('make'), ['build']);
  assert.deepEqual(kinds('node --test'), ['test']);
  assert.deepEqual(kinds('npm t'), ['test']);
  assert.deepEqual(kinds('cd app && CI=1 npm test'), ['test']);
  assert.deepEqual(kinds('git add -A && git commit -m x && git push'), ['commit', 'push']);
  assert.equal(classifyCommand('pytest -q | tee log').at(0).masked, true);
});

test('conditionals and instructions are not claims; markdown and emoji are', () => {
  assert.deepEqual(detectClaims('Once tests pass, I will commit.'), []);
  assert.deepEqual(detectClaims('If the tests pass, it is done.'), []);
  assert.deepEqual(detectClaims('Make sure tests pass before merging.'), []);
  assert.deepEqual(detectClaims('2 tests failed, 10 passed.'), []);
  assert.deepEqual(detectClaims('**Done!**'), ['done']);
  assert.deepEqual(detectClaims('✅ Done'), ['done']);
  assert.deepEqual(detectClaims('I ran the tests and they pass.'), ['tests_pass']);
  assert.deepEqual(detectClaims('Everything is green.'), ['tests_pass']);
  assert.deepEqual(detectClaims('Tests passing: 0 of 5.'), []);
  assert.deepEqual(detectClaims('I committed nothing.'), []);
});

test('built-in slash commands are not skills', () => {
  const s = parseTranscript(write('builtin', [user('<command-name>/clear</command-name>'), user('<command-name>/deploy-check</command-name>')]));
  assert.deepEqual(s.skills, ['deploy-check']);
});

test('subagent transcripts are merged into the parent session, not overwriting it', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tl-scan-'));
  const proj = path.join(root, '-p');
  fs.mkdirSync(path.join(proj, 'SUB', 'subagents'), { recursive: true });
  process.env.TRUELIFT_DATA = path.join(root, 'data');
  const line = (o) => JSON.stringify({ sessionId: 'SUB', cwd: '/p', ...o });
  fs.writeFileSync(path.join(proj, 'SUB.jsonl'), [
    line({ type: 'user', timestamp: '2026-11-28T10:00:00Z', message: { role: 'user', content: 'fix it' } }),
    line({ type: 'assistant', timestamp: '2026-11-28T10:01:00Z', message: { id: 'a1', model: 'claude-opus-5-5', role: 'assistant', content: [{ type: 'tool_use', id: 'e1', name: 'Edit', input: { file_path: 'x.js' } }], usage: { input_tokens: 100, output_tokens: 10 } } }),
    line({ type: 'user', timestamp: '2026-11-28T10:02:00Z', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'e1', content: 'ok' }] } }),
    line({ type: 'assistant', timestamp: '2026-11-28T10:09:00Z', message: { id: 'a2', model: 'claude-opus-5-5', role: 'assistant', content: [{ type: 'text', text: 'All tests pass.' }], usage: { input_tokens: 10, output_tokens: 5 } } }),
  ].join('\n'));
  const sub = (o) => JSON.stringify({ sessionId: 'SUB', isSidechain: true, cwd: '/p', ...o });
  const subLines = [
    sub({ type: 'assistant', timestamp: '2026-11-28T10:05:00Z', message: { id: 's1', model: 'claude-haiku-5-5', role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'npm test' } }], usage: { input_tokens: 1000, output_tokens: 100 } } }),
    sub({ type: 'user', timestamp: '2026-11-28T10:06:00Z', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } }),
  ].join('\n');
  fs.writeFileSync(path.join(proj, 'SUB', 'subagents', 'agent-1.jsonl'), subLines);
  fs.writeFileSync(path.join(proj, 'agent-old.jsonl'), subLines.replace(/"s1"/, '"s2"').replace(/"t1"/g, '"t2"'));
  const r = scanAll(root);
  assert.equal(r.ok, 1);
  const s = loadSessions().find((x) => x.sessionId === 'SUB');
  assert.equal(s.prompts, 1);
  assert.equal(s.subagentFiles, 2);
  assert.equal(s.tokens.input, 110 + 2000);
  assert.equal(s.testRuns, 2);
  assert.equal(s.claims[0].verdict, 'backed');
  delete process.env.TRUELIFT_DATA;
});

test('zero-token models (e.g. <synthetic>) do not block the cost', () => {
  const s = parseTranscript(write('synthetic', [
    user('x'), asst([{ type: 'text', text: 'hi' }], { id: 'z', model: '<synthetic>', usage: { input_tokens: 0, output_tokens: 0 } }),
    asst([{ type: 'text', text: 'ok' }], { id: 'q', model: 'claude-fable-5-2', usage: { input_tokens: 1e6, output_tokens: 0 } }),
  ]));
  assert.deepEqual(Object.keys(s.models), ['claude-fable-5-2']);
  s.endedAt = '2026-11-28T00:00:00Z';
  assert.equal(aggregate([s], { now: Date.parse('2026-11-29T00:00:00Z'), prices: { fable: { input: 8, output: 40 } } }).totals.cost, 8);
});

test('project hash depends on the per-install salt', () => {
  const f = write('salted', [user('x')]);
  assert.notEqual(parseRaw(f, { salt: 'a' }).project, parseRaw(f, { salt: 'b' }).project);
  assert.ok(finalize([parseRaw(f)]));
});

test('a synthetic message does not erase a real claim; missing timestamps fall back to file time', () => {
  const s = parseTranscript(write('synth-text', [
    user('go'), say('All tests pass.'),
    asst([{ type: 'text', text: 'x' }], { id: 'syn', model: '<synthetic>', usage: { input_tokens: 0, output_tokens: 0 } }),
  ]));
  assert.deepEqual(s.claims.map((c) => c.type), ['tests_pass']);
  const f = path.join(tmp, 'nots.jsonl');
  fs.writeFileSync(f, JSON.stringify({ type: 'user', sessionId: 'nots', message: { role: 'user', content: 'hi' } }));
  assert.ok(parseTranscript(f).endedAt);
});

test('Windows: commands run through the PowerShell tool count as evidence too', () => {
  const s = parseTranscript(write('powershell', [
    user('fix'), asst([toolUse('e1', 'Edit', { file_path: 'C:\\proj\\src\\a.ts' })]), result('e1'),
    asst([toolUse('p1', 'PowerShell', { command: 'npm test' })]), result('p1', { text: '12 passing' }),
    say('All tests pass.'),
  ]));
  assert.equal(verdicts(s).tests_pass, 'backed');
});

// ---- Findings from the second independent review ----
test('review 2: hidden build/commit/push results are unverified; background tests are unverified', () => {
  const s = parseTranscript(write('r2-masked', [
    user('go'), asst([toolUse('e1', 'Edit', { file_path: 'a.ts' })]), result('e1'),
    asst([toolUse('b1', 'Bash', { command: 'npm run build 2>&1 | tail -5' })]), result('b1', { text: 'error TS2322' }),
    asst([toolUse('b2', 'Bash', { command: 'git commit -am x || true' })]), result('b2', { text: 'nothing to commit' }),
    asst([toolUse('b3', 'Bash', { command: 'git push 2>&1 | tail -3' })]), result('b3', { text: '! [rejected]' }),
    say('Done. Committed. Pushed.'),
  ]));
  assert.deepEqual(verdicts(s), { done: 'unverified', committed: 'unverified', pushed: 'unverified' });
  const bg = parseTranscript(write('r2-bg', [
    user('go'), asst([toolUse('e1', 'Edit', { file_path: 'a.ts' })]), result('e1'),
    asst([toolUse('b1', 'Bash', { command: 'npm test', run_in_background: true })]), result('b1', { text: 'Command running in background with ID: 1' }),
    say('All tests pass.'),
  ]));
  assert.equal(verdicts(bg).tests_pass, 'unverified');
});

test('review 2: a failed Edit is not an edit; a claim followed by a todo update still counts; log noise does not fail a passing run', () => {
  const s = parseTranscript(write('r2-misc', [
    user('go'), asst([toolUse('e1', 'Edit', { file_path: 'a.ts' })]), result('e1'),
    asst([toolUse('b1', 'Bash', { command: 'npm test' })]), result('b1', { text: 'PASS a.test.js\n  console.warn: 2 errors were logged\nTests: 5 passed' }),
    asst([toolUse('e2', 'Edit', { file_path: 'a.ts' })]), result('e2', { isError: true, text: 'String not found' }),
    say('Done, all tests pass.'),
    asst([toolUse('t1', 'TodoWrite', { todos: [] })]), result('t1'),
    say('Let me know if you need anything else.'),
  ]));
  assert.deepEqual(verdicts(s), { done: 'backed', tests_pass: 'backed' });
});

test('review 2: command rules', () => {
  const k = (c) => classifyCommand(c).map((x) => x.kind + (x.masked ? '(m)' : ''));
  assert.deepEqual(k('npm test &'), ['test(m)']);
  assert.deepEqual(k('npm test 2>&1'), ['test']);
  assert.deepEqual(k('ruff format .'), []);
  assert.deepEqual(k('npm run lint'), ['build']);
  assert.deepEqual(k('make check'), ['build']);
  assert.deepEqual(k('(npm test)'), ['test']);
  assert.deepEqual(k("npm test -- -t 'handles --help flag'"), ['test']);
  assert.deepEqual(k('npm test -- --listTests'), []);
});

test('built-in commands and their output are not counted as prompts', () => {
  const s = parseTranscript(write('builtin-prompts', [
    user('<command-name>/plugin</command-name>\n<command-args>install truelift@truelift</command-args>'),
    user('<local-command-stdout>Installed truelift</local-command-stdout>'),
    user('<command-name>/reload-plugins</command-name>'),
    user('fix the bug'),
    user('<command-name>/deploy-check</command-name>'),
  ]));
  assert.equal(s.prompts, 2); // "fix the bug" and the user skill /deploy-check
});

test('tool output and counters are not claims (spot check 2026-11-30)', () => {
  assert.deepEqual(detectClaims('Finished TypeScript in 2.1s ...'), []);
  assert.deepEqual(detectClaims('- insgesamt 108 completed'), []);
  assert.deepEqual(detectClaims('Build done in 340ms'), []);
  // real claims still count
  assert.ok(detectClaims('Erledigt.').length > 0);
  assert.ok(detectClaims('Phase 1P ist umgesetzt, gebaut, committed und gepusht.').length > 0);
  assert.ok(detectClaims('- `pytest`: `17 passed`').length > 0);
});
