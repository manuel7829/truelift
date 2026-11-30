// Self-contained HTML report in the TrueLift "receipt" style, plus a share card the user can download as PNG.
// Works offline: fonts are embedded, no external requests, no network code.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const FONT_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'assets', 'fonts');
const FONTS = [
  ['Archivo Black', 400, 'archivo-black-latin-400.woff2'],
  ['DM Sans', 400, 'dm-sans-latin-400.woff2'],
  ['DM Sans', 700, 'dm-sans-latin-700.woff2'],
  ['Anonymous Pro', 400, 'anonymous-pro-latin-400.woff2'],
  ['Anonymous Pro', 700, 'anonymous-pro-latin-700.woff2'],
];

let fontCss = null;
export function embeddedFontCss() {
  if (fontCss !== null) return fontCss;
  fontCss = FONTS.map(([family, weight, file]) => {
    try {
      const b64 = fs.readFileSync(path.join(FONT_DIR, file)).toString('base64');
      return `@font-face{font-family:"${family}";font-weight:${weight};src:url(data:font/woff2;base64,${b64}) format("woff2")}`;
    } catch { return ''; } // missing font: fall back to system fonts
  }).join('\n');
  return fontCss;
}

const esc = (s) => String(s).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
const pct = (x) => (x === null || x === undefined ? 'n/a' : `${Math.round(x * 100)}%`);
const num = (x) => Math.round(x || 0).toLocaleString('en-US');
const sign = (x) => (x === null || x === undefined ? 'n/a' : `${x >= 0 ? '+' : ''}${Math.round(x * 100)}%`);
const MIN_CLAIMS_FOR_HEADLINE = 10;

// The stamp says how the period looks overall; it only judges when there are enough claims.
export function stampFor(c) {
  if (!c.judged || c.judged < MIN_CLAIMS_FOR_HEADLINE) return { text: 'TOO FEW CLAIMS', cls: 'muted' };
  if (c.backedRate >= 0.8) return { text: 'MOSTLY BACKED', cls: 'good' };
  if (c.backedRate >= 0.5) return { text: 'CHECK YOUR AGENT', cls: 'warn' };
  return { text: 'MOSTLY UNBACKED', cls: 'bad' };
}

// Share card: only aggregate numbers, never project names, skills or models.
export function shareCardSvg(r) {
  const c = r.claims;
  const enough = c.judged >= MIN_CLAIMS_FOR_HEADLINE;
  const big = enough ? pct(c.backedRate) : `${c.judged}`;
  const line1 = enough ? 'of my coding agents’ “done” claims' : `“done” ${c.judged === 1 ? 'claim' : 'claims'} checked so far.`;
  const line2 = enough ? 'were backed by a real check.' : 'Not enough for a verdict yet.';
  const rows = [
    ['backed', c.backed, '#22663F'],
    ['no evidence', c.unbacked, '#B4232C'],
    ['contradicted', c.contradicted, '#B4232C'],
    ['unverified', c.unverified || 0, '#8A5A00'],
    ['stale', c.stale, '#5B4F99'],
  ];
  const rowSvg = rows.map(([label, n, color], i) => {
    const y = 238 + i * 44;
    return `<text x="782" y="${y}" font-family="Anonymous Pro" font-size="25" fill="#1F2328">${label}</text>` +
      `<text x="1102" y="${y}" font-family="Anonymous Pro" font-weight="700" font-size="25" fill="${color}" text-anchor="end">${n}</text>`;
  }).join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630">
<defs><style>${embeddedFontCss()}</style></defs>
<rect width="1200" height="630" fill="#DCDDD8"/>
<text x="72" y="104" font-family="Archivo Black" font-size="30" fill="#1F2328">TrueLift</text>
<text x="72" y="${enough ? 330 : 320}" font-family="Archivo Black" font-size="${enough ? 190 : 150}" fill="#1F2328" letter-spacing="-6">${esc(big)}</text>
<text x="76" y="398" font-family="DM Sans" font-weight="700" font-size="36" fill="#1F2328">${esc(line1)}</text>
<text x="76" y="446" font-family="DM Sans" font-weight="700" font-size="36" fill="#1F2328">${esc(line2)}</text>
<text x="76" y="540" font-family="DM Sans" font-size="24" fill="#585C64">Last ${r.days} days · ${c.judged} ${c.judged === 1 ? 'claim' : 'claims'} checked locally, no code shared</text>
<text x="1128" y="590" font-family="DM Sans" font-weight="700" font-size="24" fill="#1F2328" text-anchor="end">truelift.dev</text>
<g transform="rotate(1.5 940 330)">
<rect x="752" y="130" width="380" height="380" fill="#FBFBF7"/>
<text x="942" y="182" font-family="Anonymous Pro" font-weight="700" font-size="24" fill="#1F2328" text-anchor="middle">AGENT RECEIPT</text>
<line x1="782" y1="200" x2="1102" y2="200" stroke="#9a9ca0" stroke-width="2" stroke-dasharray="6 6"/>
${rowSvg}
<line x1="782" y1="452" x2="1102" y2="452" stroke="#9a9ca0" stroke-width="2" stroke-dasharray="6 6"/>
<text x="782" y="488" font-family="Anonymous Pro" font-weight="700" font-size="25" fill="#1F2328">total</text>
<text x="1102" y="488" font-family="Anonymous Pro" font-weight="700" font-size="25" fill="#1F2328" text-anchor="end">${c.judged}</text>
</g>
</svg>`;
}

export function renderHtml(r) {
  const c = r.claims;
  const stamp = stampFor(c);
  const verdictRows = [
    ['backed', c.backed, 'good', 'a matching check ran after the last change and passed'],
    ['no evidence', c.unbacked, 'bad', 'nothing matching ran'],
    ['contradicted', c.contradicted, 'bad', 'it ran and failed'],
    ['unverified', c.unverified || 0, 'warn', 'result not visible (pipe, || or no exit code)'],
    ['stale', c.stale, 'stale', 'code changed after the last check'],
  ].map(([k, n, cls, hint]) => `<div class="line"><span class="${cls}">${k}</span><span class="dots"></span><b>${n}</b></div><div class="hint">${hint}</div>`).join('');

  const models = r.byModel.map((m) => `<div class="line"><span>${esc(m.model)}</span><span class="dots"></span><b>${pct(m.backedRate)}</b></div><div class="hint">${m.judged} ${m.judged === 1 ? 'claim' : 'claims'}</div>`).join('');
  const cmp = (list) => list.map((s) => `<div class="line"><span>${esc(s.name)}</span><span class="dots"></span><b>${s.with.n}×</b></div><div class="hint">${s.enough
    ? `tokens ${sign(s.tokenDelta)} vs. without · backed ${pct(s.with.backedRate)} vs. ${pct(s.without.backedRate)}`
    : `too little data for a comparison (needs ${r.minN}+ sessions with and without)`}</div>`).join('');
  const skills = cmp(r.bySkill);
  const mcps = cmp(r.byMcp || []);
  const top = r.topSessions.map((s) => `<div class="line"><span>${esc(s.date)} · ${esc(s.project || 'project')}</span><span class="dots"></span><b>${num(s.tokens)}</b></div>`).join('');
  const cost = r.totals.cost !== null && r.totals.cost !== undefined ? `$${r.totals.cost.toFixed(2)}` : 'n/a';
  const svg = shareCardSvg(r);

  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>TrueLift receipt · last ${r.days} days</title>
<style>
${embeddedFontCss()}
:root{--counter:#DCDDD8;--paper:#FBFBF7;--ink:#1F2328;--mute:#585C64;--line:#C4C6C1;--stamp:#B4232C;--ok:#22663F;--warn:#8A5A00;--stale:#5B4F99}
*{box-sizing:border-box}body{margin:0;background:var(--counter);color:var(--ink);font:16px/1.55 "DM Sans",system-ui,sans-serif}
main{max-width:1080px;margin:0 auto;padding:40px 24px 72px;display:grid;grid-template-columns:minmax(0,560px) minmax(0,1fr);gap:48px;align-items:start}
.brand{font:400 22px "Archivo Black",sans-serif;grid-column:1/-1}
.receipt{background:var(--paper);font:15.5px/1.6 "Anonymous Pro",ui-monospace,monospace;padding:34px 30px 48px;position:relative;box-shadow:0 30px 60px -30px rgba(30,35,40,.45);
 -webkit-mask:radial-gradient(circle 7px at 50% 100%,transparent 98%,#000) 0 0/16px 100% repeat-x;mask:radial-gradient(circle 7px at 50% 100%,transparent 98%,#000) 0 0/16px 100% repeat-x}
.center{text-align:center}.head{font-weight:700;font-size:17px}.sub{color:var(--mute);margin-bottom:6px}
.big{font:400 76px/1 "Archivo Black",sans-serif;letter-spacing:-.03em;margin:22px 0 4px}
.bigsub{font:500 16px "DM Sans";color:var(--mute);margin-bottom:8px}
.cut{border-top:1.5px dashed #9a9ca0;margin:18px 0}
h2{font:700 15.5px "Anonymous Pro";margin:0 0 8px;text-transform:none}
.line{display:flex;align-items:baseline;gap:8px}.line span:first-child{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:70%}
.dots{flex:1;border-bottom:1.5px dotted #b5b7b2;transform:translateY(-4px)}
.line b{font-weight:700;white-space:nowrap}
.hint{color:var(--mute);font:13.5px/1.4 "DM Sans";margin:0 0 8px}
.good{color:var(--ok)}.bad{color:var(--stamp)}.warn{color:var(--warn)}.stale{color:var(--stale)}.muted{color:#6b6f76}
.stampwrap{text-align:center;margin:14px 0 4px}.stamp{display:inline-block;border:3px solid currentColor;font:400 17px "Archivo Black";padding:5px 12px;transform:rotate(-4deg);border-radius:4px;opacity:.9}
aside h3{font:400 24px/1.15 "Archivo Black";margin:0 0 10px}
aside p{color:var(--mute);margin:0 0 16px}
.card{width:100%;height:auto;display:block;box-shadow:0 20px 40px -24px rgba(30,35,40,.5);margin-bottom:16px}
button{font:700 16px "DM Sans";padding:12px 18px;border:0;border-radius:6px;background:var(--stamp);color:#fff;cursor:pointer}
button:focus-visible{outline:3px solid var(--ink);outline-offset:3px}
.note{font-size:14px;color:var(--mute);margin-top:28px}
@media (max-width:860px){main{grid-template-columns:1fr}}
@media (max-width:480px){.receipt{padding:26px 18px 40px}.big{font-size:60px}.stamp{font-size:14px}}
</style></head><body><main>
<div class="brand">TrueLift</div>
<section class="receipt" aria-label="Agent receipt">
  <div class="center head">AGENT RECEIPT</div>
  <div class="center sub">last ${r.days} days · ${esc(r.generatedAt.slice(0, 10))}</div>
  <div class="center big">${c.judged ? pct(c.backedRate) : '–'}</div>
  <div class="center bigsub">of ${c.judged} “done” ${c.judged === 1 ? 'claim was' : 'claims were'} backed by a real check</div>
  <div class="stampwrap"><span class="stamp ${stamp.cls}">${stamp.text}</span></div>
  <div class="cut"></div>
  <h2>Claims</h2>${verdictRows}
  ${models ? `<div class="cut"></div><h2>By model: claims backed</h2>${models}` : ''}
  ${skills ? `<div class="cut"></div><h2>Skills used</h2>${skills}` : ''}
  ${mcps ? `<div class="cut"></div><h2>MCP servers used</h2>${mcps}` : ''}
  <div class="cut"></div><h2>Totals</h2>
  <div class="line"><span>sessions</span><span class="dots"></span><b>${r.totals.sessions}</b></div>
  ${Object.entries(r.byAgent || {}).map(([k, v]) => `<div class="hint">${esc(k)}: ${v}</div>`).join('')}
  <div class="line"><span>tests run / failed</span><span class="dots"></span><b>${r.totals.testRuns} / ${r.totals.testFails}</b></div>
  <div class="line"><span>tokens</span><span class="dots"></span><b>${num(r.totals.tokens)}</b></div>
  <div class="line"><span>tokens per session (median)</span><span class="dots"></span><b>${num(r.totals.medianTokens)}</b></div>
  <div class="line"><span>est. cost</span><span class="dots"></span><b>${cost}</b></div>
  ${r.totals.cost === null || r.totals.cost === undefined ? '<div class="hint">add your prices in ~/.truelift/prices.json to see cost</div>' : ''}
  ${top ? `<div class="cut"></div><h2>Most tokens (project shown as hash)</h2>${top}` : ''}
  <div class="cut"></div>
  <div class="center sub">checked locally · nothing was sent anywhere</div>
</section>
<aside>
  <h3>Share your receipt</h3>
  <p>The image only shows your claim counts. No code, project names, skills or models.</p>
  <img class="card" id="card" alt="Share image: ${esc(c.judged ? pct(c.backedRate) : '0')} of ${c.judged} done claims backed" src="data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}">
  <button id="dl" type="button">Download image (PNG)</button>
  <p class="note">“Backed” means the session record holds a matching, successful test, build, commit or push after the last code edit. It does not prove the code is correct. Claim detection is pattern-based. Skill and MCP numbers are correlations, not effects.</p>
</aside>
</main>
<script>
document.getElementById('dl').addEventListener('click', function () {
  var img = document.getElementById('card');
  var canvas = document.createElement('canvas');
  canvas.width = 1200; canvas.height = 630;
  var draw = function () {
    canvas.getContext('2d').drawImage(img, 0, 0, 1200, 630);
    canvas.toBlob(function (blob) {
      var a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'truelift-receipt.png';
      document.body.appendChild(a); a.click(); a.remove();
    }, 'image/png');
  };
  if (img.complete) draw(); else img.onload = draw;
});
</script>
</body></html>`;
}
