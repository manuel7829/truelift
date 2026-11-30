// Aggregates local session summaries into a weekly report (terminal text + self-contained HTML).
const MIN_N = 5; // below this, a comparison is shown as "too little data"

const VERDICTS = ['backed', 'unbacked', 'contradicted', 'unverified', 'stale'];

function tokensOf(s) {
  const t = s.tokens || {};
  return (t.input || 0) + (t.output || 0) + (t.cacheWrite || 0) + (t.cacheRead || 0);
}

function costOf(s, prices) {
  if (!prices) return null;
  let total = 0, known = true;
  for (const [model, u] of Object.entries(s.models || {})) {
    if (!((u.input || 0) + (u.output || 0) + (u.cacheRead || 0) + (u.cacheWrite || 0))) continue; // e.g. <synthetic>
    const key = Object.keys(prices).find((k) => model.includes(k));
    if (!key) { known = false; continue; }
    const p = prices[key]; // USD per million tokens
    total += ((u.input || 0) * (p.input || 0) + (u.output || 0) * (p.output || 0)
      + (u.cacheRead || 0) * (p.cacheRead || 0) + (u.cacheWrite || 0) * (p.cacheWrite || 0)) / 1e6;
  }
  return known ? total : null;
}

function claimStats(sessions, filter = () => true) {
  const c = { backed: 0, unbacked: 0, contradicted: 0, unverified: 0, stale: 0, no_edits: 0 };
  for (const s of sessions) for (const cl of s.claims || []) if (filter(cl)) c[cl.verdict] = (c[cl.verdict] || 0) + 1;
  const judged = VERDICTS.reduce((a, k) => a + c[k], 0);
  return { ...c, judged, backedRate: judged ? c.backed / judged : null };
}

function sessionStats(list) {
  const n = list.length;
  const tok = list.reduce((a, s) => a + tokensOf(s), 0);
  const claims = claimStats(list);
  const tests = list.reduce((a, s) => a + (s.testRuns || 0), 0);
  const fails = list.reduce((a, s) => a + (s.testFails || 0), 0);
  return { n, avgTokens: n ? tok / n : 0, backedRate: claims.backedRate, judged: claims.judged, testFailRate: tests ? fails / tests : null };
}

export function aggregate(all, { days = 7, now = Date.now(), prices = null } = {}) {
  const since = now - days * 864e5;
  const sessions = all.filter((s) => s.endedAt && Date.parse(s.endedAt) >= since && Date.parse(s.endedAt) <= now);
  const totals = {
    sessions: sessions.length,
    prompts: sessions.reduce((a, s) => a + (s.prompts || 0), 0),
    tokens: sessions.reduce((a, s) => a + tokensOf(s), 0),
    cacheRead: sessions.reduce((a, s) => a + ((s.tokens && s.tokens.cacheRead) || 0), 0),
    testRuns: sessions.reduce((a, s) => a + (s.testRuns || 0), 0),
    testFails: sessions.reduce((a, s) => a + (s.testFails || 0), 0),
    cost: null,
    avgTokens: 0, medianTokens: 0,
  };
  const per = sessions.map(tokensOf).sort((a, b) => a - b);
  if (per.length) {
    totals.avgTokens = per.reduce((a, b) => a + b, 0) / per.length;
    const mid = Math.floor(per.length / 2);
    totals.medianTokens = per.length % 2 ? per.at(mid) : (per.at(mid - 1) + per.at(mid)) / 2;
  }
  if (prices) {
    const costs = sessions.map((s) => costOf(s, prices));
    totals.cost = costs.every((c) => c !== null) ? costs.reduce((a, b) => a + b, 0) : null;
  }
  const claims = claimStats(sessions);

  const models = {};
  for (const s of sessions) for (const m of Object.keys(s.models || {})) models[m] = true;
  const byModel = Object.keys(models).map((m) => ({ model: m, ...claimStats(sessions, (c) => c.model === m) }))
    .filter((r) => r.judged > 0)
    .sort((a, b) => b.judged - a.judged);

  const compare = (field) => [...new Set(sessions.flatMap((s) => s[field] || []))].map((name) => {
    const a = sessionStats(sessions.filter((s) => (s[field] || []).includes(name)));
    const b = sessionStats(sessions.filter((s) => !(s[field] || []).includes(name)));
    return { name, skill: name, with: a, without: b, enough: a.n >= MIN_N && b.n >= MIN_N,
      tokenDelta: a.n && b.n && b.avgTokens ? a.avgTokens / b.avgTokens - 1 : null };
  }).sort((x, y) => y.with.n - x.with.n);
  const bySkill = compare('skills');
  const byMcp = compare('mcpServers');
  const mcp = Object.fromEntries(byMcp.map((m) => [m.name, m.with.n]));
  const topSessions = [...sessions].sort((a, b) => tokensOf(b) - tokensOf(a)).slice(0, 5)
    .map((s) => ({ date: (s.endedAt || '').slice(0, 10), project: s.project, tokens: tokensOf(s), prompts: s.prompts, skills: s.skills || [] }));

  const byAgent = {};
  for (const s of sessions) byAgent[s.agent || 'claude-code'] = (byAgent[s.agent || 'claude-code'] || 0) + 1;
  return { byAgent, days, generatedAt: new Date(now).toISOString(), totals, claims, byModel, bySkill, byMcp, mcp, topSessions, minN: MIN_N };
}

const pct = (x) => (x === null || x === undefined ? 'n/a' : `${Math.round(x * 100)}%`);
const num = (x) => Math.round(x).toLocaleString('en-US');
const sign = (x) => (x === null ? 'n/a' : `${x >= 0 ? '+' : ''}${Math.round(x * 100)}%`);

export function renderText(r) {
  const L = [];
  L.push(`TrueLift report: last ${r.days} days (local data only, nothing was sent anywhere)`);
  L.push('');
  L.push(`Sessions ${r.totals.sessions} | prompts ${r.totals.prompts} | tokens ${num(r.totals.tokens)} (cache reads ${num(r.totals.cacheRead)})` +
    (r.totals.cost !== null ? ` | est. cost $${r.totals.cost.toFixed(2)}` : ''));
  const ag = Object.entries(r.byAgent || {});
  if (ag.length) L.push('Agents: ' + ag.map(([k, v]) => `${k} (${v})`).join(', '));
  L.push(`Tokens per session: average ${num(r.totals.avgTokens)}, median ${num(r.totals.medianTokens)}`);
  L.push(`Test runs ${r.totals.testRuns}, failed ${r.totals.testFails}`);
  L.push('');
  const c = r.claims;
  L.push(`"Done" claims checked: ${c.judged}`);
  if (c.judged) {
    L.push(`  backed by evidence      ${c.backed}  (${pct(c.backedRate)})`);
    L.push(`  no evidence in session  ${c.unbacked}`);
    L.push(`  contradicted (failed)   ${c.contradicted}`);
    L.push(`  unverified (result not visible: pipe, || or no exit code) ${c.unverified}`);
    L.push(`  stale (code changed after the last check) ${c.stale}`);
    if (c.no_edits) L.push(`  not counted: "done" with no code edits ${c.no_edits}`);
  }
  if (r.byModel.length) {
    L.push('');
    L.push('By model: share of claims backed by evidence');
    for (const m of r.byModel) L.push(`  ${m.model.padEnd(28)} ${pct(m.backedRate).padStart(5)}  (n=${m.judged})`);
  }
  if (r.bySkill.length) {
    L.push('');
    L.push(`Skills: sessions with vs. without (correlation only; needs n>=${r.minN} on both sides)`);
    for (const s of r.bySkill) {
      const head = `  ${s.skill.slice(0, 28).padEnd(28)} used in ${String(s.with.n).padStart(3)} sessions`;
      L.push(s.enough
        ? `${head} | tokens ${sign(s.tokenDelta)} | backed ${pct(s.with.backedRate)} vs ${pct(s.without.backedRate)}`
        : `${head} | too little data`);
    }
  }
  if (r.byMcp.length) {
    L.push('');
    L.push(`MCP servers: sessions with vs. without (correlation only; needs n>=${r.minN} on both sides)`);
    for (const s of r.byMcp) {
      const head = `  ${s.name.slice(0, 28).padEnd(28)} used in ${String(s.with.n).padStart(3)} sessions`;
      L.push(s.enough ? `${head} | tokens ${sign(s.tokenDelta)} | backed ${pct(s.with.backedRate)} vs ${pct(s.without.backedRate)}` : `${head} | too little data`);
    }
  }
  L.push('');
  L.push('Note: "backed" means the session record holds a matching test, build, commit or push after the last code edit.');
  L.push('It does not prove the code is correct. Skill numbers are correlations, not causal effects.');
  return L.join('\n');
}

export { renderHtml } from './html.js';
