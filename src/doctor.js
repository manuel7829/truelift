import { shapeOfExecInput, exitShape } from './adapters/codex.js';
// `truelift doctor`: explains what TrueLift finds on this machine. Prints structure only, never content.
import fs from 'node:fs';
import { readText } from './readfile.js';
import path from 'node:path';
import { claudeProjectsDir, findTranscripts } from './store.js';
import { codexDir, geminiDir, sources } from './scan.js';
import { parseRaw } from './parse.js';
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
    log(`== ${name}: ${root} (${fs.existsSync(root) ? 'exists' : 'missing'})`);
    if (!fs.existsSync(root)) continue;
    let all = [];
    try { all = list(); } catch (e) { log(`  listing failed: ${e.message}`); continue; }
    log(`  transcript files found: ${all.length}`);
    let ok = 0, noId = 0, noTime = 0;
    const errors = [];
    for (const f of all) {
      try {
        const r = parse(f);
        if (!r.sessionId) noId++;
        else if (!r.endedAt) noTime++;
        else ok++;
      } catch (e) { if (errors.length < 3) errors.push(`${path.basename(f)}: ${e.message}`); }
    }
    log(`  parsed with session id + time: ${ok}, without session id: ${noId}, without time: ${noTime}, errors: ${all.length - ok - noId - noTime}`);
    for (const e of errors) log(`  error: ${e}`);
    if (all.length) {
      // Newest file by name (Codex names contain the date); fall back to last listed.
      const f = [...all].sort().at(-1);
      log(`  record types in newest file (${path.basename(f)}):`);
      log('    ' + JSON.stringify(shape(f)));
      try {
        const r = parse(f);
        log(`  that file: prompts ${r.prompts}, tool calls ${r.toolCalls}, tests ${r.testRuns}, claims ${r.claims.length}, models ${Object.keys(r.models).join(', ') || 'none'}`);
      } catch { /* reported above */ }
    }
  }
  return out.join('\n');
}
