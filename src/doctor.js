import { shapeOfExecInput, exitShape, skeletonOfExecInput, skeletonOfExitLine } from './adapters/codex.js';
// `truelift doctor`: explains what TrueLift finds on this machine. Prints structure only, never content.
import fs from 'node:fs';
import { readText } from './readfile.js';
import path from 'node:path';
import os from 'node:os';
// Roots are shown with the home folder as ~ and nothing after the agent's own folder name.
const showRoot = (p) => String(p).replace(os.homedir(), '~').replace(/^[A-Za-z]:\\Users\\[^\\]+/i, '~').replace(/^\/(home|Users)\/[^/]+/, '~');
import { claudeProjectsDir, findTranscripts } from './store.js';
import { codexDir, geminiDir, sources } from './scan.js';
import { parseRaw, finalize } from './parse.js';
import { parseCodex } from './adapters/codex.js';
import { parseGemini } from './adapters/gemini.js';

function shape(file, max = 400) {
  // Which record types appear in the file (e.g. "session_meta", "response_item/function_call"), with counts.
  const counts = {};
  let n = 0;
  try {
    for (const line of readText(file).split('\n')) {
      if (!line.trim()) continue;
      if (++n > max) break;
      let o; try { o = JSON.parse(line); } catch { counts['<not json>'] = (counts['<not json>'] || 0) + 1; continue; }
      const pl = o && o.payload && typeof o.payload === 'object' ? o.payload : null;
      const sub = pl ? pl.type : undefined;
      const key = `${o && o.type}${sub ? '/' + sub : ''}`;
      counts[key] = (counts[key] || 0) + 1;
      // Tool names only (e.g. exec_command, apply_patch), never arguments or output.
      const tool = pl && (pl.type === 'function_call' || pl.type === 'custom_tool_call' || pl.type === 'local_shell_call') ? pl.name || pl.type : null;
      if (tool) { const k = `tool:${String(tool).slice(0, 40)}`; counts[k] = (counts[k] || 0) + 1; }
      const bump = (k) => { counts[k] = (counts[k] || 0) + 1; };
      if (pl && pl.type === 'custom_tool_call' && pl.name !== 'apply_patch') bump(`input-shape:${String(pl.name).slice(0, 20)}:${shapeOfExecInput(pl.input)}`);
      if (pl && pl.type === 'custom_tool_call_output') bump(`output-shape:${exitShape(pl.output)}`);
      if (pl && pl.type === 'item_completed' && pl.item && typeof pl.item === 'object') bump(`item:${String(pl.item.type).slice(0, 30)}{${Object.keys(pl.item).sort().join(',').slice(0, 120)}}`);
      const msg = o && o.message && Array.isArray(o.message.content) ? o.message.content : [];
      for (const b of msg) if (b && b.type === 'tool_use') { const k = `tool:${String(b.name).slice(0, 40)}`; counts[k] = (counts[k] || 0) + 1; }
    }
  } catch (e) { return { error: e.message }; }
  return counts;
}

export function doctor() {
  const out = [];
  const log = (s = '') => out.push(s);
  log(`TrueLift doctor (structure only, no content)`);
  log(`node ${process.version} on ${process.platform}`);
  const roots = [
    ['Claude Code', claudeProjectsDir(), () => findTranscripts(), parseRaw],
    ['Codex CLI', path.join(codexDir(), 'sessions'), () => sources({ claudeRoot: '/nonexistent', geminiRoot: '/nonexistent' }).map(([f]) => f), parseCodex],
    ['Gemini CLI', geminiDir(), () => sources({ claudeRoot: '/nonexistent', codexRoot: '/nonexistent' }).map(([f]) => f), parseGemini],
  ];
  for (const [name, root, list, parse] of roots) {
    log('');
    log(`== ${name}: ${showRoot(root)} (${fs.existsSync(root) ? 'exists' : 'missing'})`);
    if (!fs.existsSync(root)) continue;
    let all = [];
    try { all = list(); } catch (e) { log(`  listing failed: ${e.name || 'error'}`); continue; }
    log(`  transcript files found: ${all.length}`);
    let ok = 0, noId = 0, noTime = 0;
    const errors = [];
    const groups = new Set();
    let subFiles = 0;
    const skel = { input: {}, exit: {} };
    const byModel = {}; // per main model + read path: what was detected (counts only)
    for (const f of all) {
      try {
        const r = parse(f);
        if (!r.sessionId) noId++;
        else if (!r.endedAt) noTime++;
        else ok++;
        groups.add(r.parentId || r.sessionId);
        if (r.parentId || r.sidechainOnly) subFiles++;
        const model = Object.entries(r.models).sort((a, b) => (b[1].input + b[1].output + b[1].cacheRead) - (a[1].input + a[1].output + a[1].cacheRead))[0]?.[0] || 'none';
        const key = `${model} [${(r.format && r.format.path) || name.split(' ')[0].toLowerCase()}]`;
        const m = (byModel[key] ||= { matched: {}, heads: {}, files: 0, prompts: 0, toolCalls: 0, edits: 0, tests: 0, builds: 0, commits: 0, claims: 0, verdicts: {} });
        for (const [h, n] of Object.entries((r.format && r.format.heads) || {})) m.heads[h] = (m.heads[h] || 0) + n;
        for (const [h, n] of Object.entries(r.matched || {})) m.matched[h] = (m.matched[h] || 0) + n;
        m.files++; m.prompts += r.prompts; m.toolCalls += r.toolCalls;
        for (const ev of r.events) { if (ev.t === 'edit') m.edits++; else if (ev.t === 'test') m.tests++; else if (ev.t === 'build') m.builds++; else if (ev.t === 'commit' || ev.t === 'push') m.commits++; }
        if (r.format && r.format.path === 'custom-exec' && name.startsWith('Codex')) {
          for (const line of readText(f).split('\n')) {
            if (!line.includes('custom_tool_call')) continue;
            let o; try { o = JSON.parse(line); } catch { continue; }
            const pl = o && o.payload;
            if (!pl) continue;
            const b = (t, k) => { t[k] = (t[k] || 0) + 1; };
            if (pl.type === 'custom_tool_call' && pl.name === 'exec') b(skel.input, `${shapeOfExecInput(pl.input)} ${skeletonOfExecInput(pl.input)}`);
            if (pl.type === 'custom_tool_call_output') b(skel.exit, skeletonOfExitLine(pl.output));
          }
        }
        const s = finalize([r]);
        for (const c of s.claims) { m.claims++; m.verdicts[c.verdict] = (m.verdicts[c.verdict] || 0) + 1; }
      } catch (e) { if (errors.length < 3) errors.push(`${e.name || 'Error'}${/Node\.js 22\.15/.test(e.message) ? ' (needs Node.js 22.15+ to read .zst files)' : ''}`); }
    }
    log(`  parsed with session id + time: ${ok}, without session id: ${noId}, without time: ${noTime}, errors: ${all.length - ok - noId - noTime}`);
    for (const e of errors) log(`  error: ${e}`);
    log(`  sessions after joining subagent files: ${groups.size} (subagent files: ${subFiles})`);
    const rows = Object.entries(byModel).sort((a, b) => b[1].files - a[1].files);
    if (rows.length) log('  per model [how commands were read]: files | prompts | tool calls | edits | tests | builds | commits | claims -> verdicts');
    const top = (t) => Object.entries(t).sort((a, b) => b[1] - a[1]).slice(0, 12);
    if (Object.keys(skel.input).length) {
      log('  exec input skeletons (custom-exec files, literals removed):');
      for (const [k, n] of top(skel.input)) log(`    ${n}x ${k}`);
      log('  exec output exit-line skeletons (words/numbers masked):');
      for (const [k, n] of top(skel.exit)) log(`    ${n}x ${k}`);
    }
    for (const [k, m] of rows) log(`    ${k.padEnd(34)} ${m.files} | ${m.prompts} | ${m.toolCalls} | ${m.edits} | ${m.tests} | ${m.builds} | ${m.commits} | ${m.claims} -> ${JSON.stringify(m.verdicts)}`);
    for (const [k, m] of rows) {
      const h = Object.entries(m.heads).sort((a, b) => b[1] - a[1]).slice(0, 15);
      if (h.length) log(`  most common command starts, ${k}: ${h.map(([w, n]) => `${w} ${n}`).join(' | ')}`);
      const mm = Object.entries(m.matched).sort((a, b) => b[1] - a[1]).slice(0, 12);
      if (mm.length) log(`  counted as test/build/commit, ${k}: ${mm.map(([w, n]) => `${w} ${n}`).join(' | ')}`);
    }
    if (all.length) {
      // Newest file by name (Codex names contain the date); fall back to last listed.
      const f = [...all].sort().at(-1);
      log(`  record types in newest file (${/\.zst$/.test(f) ? 'compressed' : 'plain'}, ${f.match(/(\d{4}-\d{2})-\d{2}T/)?.[1] || 'undated'}):`);
      log('    ' + JSON.stringify(shape(f)));
      try {
        const r = parse(f);
        log(`  that file: prompts ${r.prompts}, tool calls ${r.toolCalls}, tests ${r.testRuns}, claims ${r.claims.length}, models ${Object.keys(r.models).join(', ') || 'none'}`);
      } catch { /* reported above */ }
    }
  }
  return out.join('\n');
}
