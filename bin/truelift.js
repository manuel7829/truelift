#!/usr/bin/env node
// TrueLift CLI: measures what your coding agent actually did, locally.
import fs from 'node:fs';
import path from 'node:path';
import { scanAll, recordSession } from '../src/scan.js';
import { loadSessions, loadPrices, dataDir, claudeProjectsDir, compact } from '../src/store.js';
import { aggregate, renderText, renderHtml } from '../src/report.js';
import { doctor } from '../src/doctor.js';

const args = process.argv.slice(2);
const cmd = args[0] || 'help';
const opt = (name, def) => {
  const i = args.indexOf(`--${name}`);
  if (i === -1) return def;
  const v = args[i + 1];
  return v === undefined || v.startsWith('--') ? true : v;
};

function readStdin() {
  try { return fs.readFileSync(0, 'utf8'); } catch { return ''; }
}

const scan = (root) => {
  try { return scanAll(root); } catch (e) {
    console.error(`TrueLift could not write to its data folder ${dataDir()} (${e.code || e.message}). Set TRUELIFT_DATA to a writable folder.`);
    process.exit(1);
  }
};

function report() {
  const days = Number(opt('days', 7)) || 7;
  try { compact(); } catch { /* read-only data folder: report from what is there */ }
  const r = aggregate(loadSessions(), { days, prices: loadPrices() });
  if (opt('json', false)) { process.stdout.write(JSON.stringify(r, null, 2) + '\n'); return; }
  const html = opt('html', false);
  if (html) {
    const out = html === true ? path.join(dataDir(), 'report.html') : String(html);
    try { fs.writeFileSync(out, renderHtml(r)); console.log(`HTML report written to ${out}`); }
    catch (e) { console.error(`Could not write the HTML report to ${out} (${e.code || e.message}). Try --html <other file>.`); }
  }
  console.log(renderText(r));
}

switch (cmd) {
  case 'hook-stop': {
    // Called by Claude Code's Stop hook. Must never block or print to the agent.
    try {
      const input = JSON.parse(readStdin() || '{}');
      if (input && input.transcript_path && fs.statSync(input.transcript_path, { throwIfNoEntry: false })?.isFile()) recordSession(input.transcript_path);
    } catch { /* never break the user's session */ }
    process.exit(0);
  }
  case 'scan': {
    const root = opt('root', claudeProjectsDir());
    const r = scan(root === true ? claudeProjectsDir() : root);
    console.log(`Scanned ${r.files} transcript files in ${root === true ? claudeProjectsDir() : root}: ${r.ok} sessions recorded, ${r.failed} files unreadable. ${r.total} sessions stored in ${dataDir()}.`);
    break;
  }
  case 'report':
    if (opt('scan', false)) scan(claudeProjectsDir());
    report();
    break;
  case 'sample': {
    // Local spot check: shows random claim sentences with their verdict. Printed only, never stored or sent.
    const { sampling } = await import('../src/claims.js');
    sampling.on = true;
    const n = Number(opt('n', 20)) || 20;
    const days = Number(opt('days', 365)) || 365;
    const since = new Date(Date.now() - days * 864e5).toISOString();
    const want = opt('verdict', null);
    const all = scanAll(claudeProjectsDir(), { collect: true }).filter((s) => !s.endedAt || s.endedAt >= since)
      .flatMap((s) => s.claims.map((c) => ({ ...c, agent: s.agent }))).filter((c) => c.text && (!want || want === true || c.verdict === want));
    for (let i = all.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [all[i], all[j]] = [all[j], all[i]]; }
    console.log(`TrueLift sample: ${Math.min(n, all.length)} of ${all.length} claims (shown here only, not stored, not sent)\n`);
    for (const c of all.slice(0, n)) console.log(`[${c.verdict}] ${c.type} | ${c.agent} ${c.model}\n  "${c.text}"\n`);
    console.log('Check: is each line really the agent saying it finished / tests pass / committed? Note the ones that are not.');
    break;
  }
  case 'doctor':
    console.log(doctor());
    break;
  case 'privacy': {
    const all = loadSessions();
    console.log('TrueLift stores only counts and categories, in ' + dataDir());
    console.log('No code, prompts, file names or paths. Projects are stored as a salted 12-character hash.');
    console.log('Nothing is sent anywhere in this version.\n');
    if (all.length) console.log('One stored record, exactly as saved:\n' + JSON.stringify(all.at(-1), null, 2));
    break;
  }
  default:
    console.log(`truelift: what did your coding agent actually do?

  truelift scan                 read existing sessions: Claude Code, Codex CLI, Gemini CLI
  truelift sample [--n 20]      spot-check: random claim sentences + verdict (local only)
       --verdict unbacked       only one verdict (backed, unbacked, contradicted, unverified, stale, no_edits)
  truelift report [--days 7]    weekly report in the terminal
       --html [file]            also write a self-contained HTML report
       --json                   raw numbers
       --scan                   scan before reporting
  truelift privacy              show exactly what is stored
  truelift doctor               show which session files are found and why some might be skipped
  truelift hook-stop            used by the Claude Code Stop hook

Data: ${dataDir()} (override with TRUELIFT_DATA). Optional prices.json there:
  {"opus": {"input": 15, "output": 75, "cacheRead": 1.5, "cacheWrite": 18.75}}  (USD per million tokens, your own numbers)`);
}
