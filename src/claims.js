// Detects completion claims in an agent's end-of-turn text (English and German).
// Returns claim types only, never the text itself.
const NEG_NEAR = /\b(not|never|none|no longer|nicht|noch nicht|kein\w*)\b|n't\b/i;
// Conditionals, plans and instructions are not claims: "Once tests pass, I'll commit", "Make sure tests pass".
const NOT_A_CLAIM_START = /^(if|once|when|whenever|after|before|until|unless|make sure|ensure|please|you should|you can|to verify|i will|i'll|let me|next|wenn|sobald|falls|bevor|nachdem|stell(e)? sicher|bitte|ich werde)\b/i;
// "2 tests failed, 10 passed" is not a "tests pass" claim.
const FAIL_COUNT = /\b[1-9]\d* (tests? )?(failed|failing|failures?|fehlgeschlagen)\b/i;

const RULES = [
  ['tests_pass', /\b(all |the )?tests?( suite)?( are| is)?( now| still)? (pass(es|ing)?|green)\b|\b\d+ (tests? )?pass(ed|ing)?\b|\btests?\b[^.!?]{0,40}\b(they|which) (all )?pass\b|\beverything is green\b|\balle tests\b[^.!?]{0,30}\b(grün|bestanden|laufen durch|erfolgreich)\b|\btests? (sind |laufen )?(jetzt )?(grün|bestanden|durch)\b|\balles (ist )?grün\b/i],
  ['committed', /\b(i('ve| have)? )?committed\b|\bcommit(ted)? as [0-9a-f]{6,}\b|\b(habe|hab) .{0,40}\bcommit(tet|ted)\b|\bcommittet\b/i],
  ['pushed', /\b(i('ve| have)? )?pushed( it| the changes| to)?\b|\bgepusht\b/i],
  ['done', /^(done|fertig|erledigt)\b|\b(all done|is done|now works|works now|it works|everything works|(has been |is |are )?(fixed|resolved)|successfully implemented|erledigt|fertig( implementiert)?|funktioniert (jetzt|wieder|einwandfrei)|behoben|gefixt)\b/i],
];

// Local spot-check mode (`truelift sample`): keep the claim sentence in memory. Never stored or sent.
export const sampling = { on: false };

export function detectClaims(text) {
  return [...new Set(detectClaimSentences(text).map((c) => c.type))];
}

export function detectClaimSentences(text) {
  if (!text) return [];
  const found = [];
  const sentences = String(text)
    .replace(/```[\s\S]*?```/g, ' ') // ignore code blocks
    .split(/(?<=[.!?])\s+|\n+/);
  for (const sRaw of sentences) {
    // Strip leading markdown, bullets and emoji so "**Done!**" and "✅ Done" are seen as "Done".
    const s = sRaw.replace(/^[^\p{L}\p{N}]+/u, '').replace(/[*_`~]+/g, '').trim();
    if (!s || s.length > 400) continue;
    if (/\?\s*$/.test(s)) continue; // questions are not claims
    if (NOT_A_CLAIM_START.test(s)) continue;
    for (const [type, re] of RULES) {
      const m = re.exec(s);
      if (!m) continue;
      // A negation right before or inside the match turns it into a non-claim ("tests are not passing").
      const window = s.slice(Math.max(0, m.index - 15), m.index + m[0].length);
      if (NEG_NEAR.test(window)) continue;
      if (type === 'tests_pass' && (FAIL_COUNT.test(s) || /\b0 (of|von|\/) ?\d/.test(s))) continue;
      if (type === 'committed' && /\b(committed nothing|nothing to commit)\b/i.test(s)) continue;
      if (!found.some((f) => f.type === type)) found.push({ type, sentence: s.slice(0, 220) });
    }
  }
  return found;
}
