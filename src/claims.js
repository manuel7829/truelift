// Detects completion claims in an agent's end-of-turn text (English and German).
// Returns claim types only, never the text itself.
const NEG_NEAR = /\b(not|never|none|no|nothing|neither|nor|without|no longer|nicht|nichts|noch nicht|nie|niemals|weder|ohne|kein\w*)\b|n't\b/i;
// Strong negations scope over a whole comma list: "Nothing was modified, staged, committed".
const NEG_STRONG = /\b(nothing|never|neither|nichts|nie|niemals|weder)\b/i;
// Conditionals, plans and instructions are not claims: "Once tests pass, I'll commit", "Make sure tests pass".
const NOT_A_CLAIM_START = /^(if|once|when|whenever|after|before|until|unless|make sure|ensure|please|you should|you can|to verify|verify|check|run|make|try|i will|i'll|let me|next|remaining|todo|to do|the goal|goal|hopefully|ideally|wenn|sobald|falls|bevor|nachdem|stell(e)? sicher|bitte|prüfe|prüfen|teste|ich werde|offen|ziel|hoffentlich)\b/i;
// Hedges, instructions and third parties anywhere in the sentence.
const NOT_A_CLAIM_ANY = /\b(check (that|whether|if)|verify (that|whether)|make (sure|the tests)|hopefully|hoffentlich|by (someone|another|alice|bob|a colleague|the user|upstream)|upstream|in v\d|(latest|new|next) (release|version)|von (jemand|einem kollegen)|(teammate|colleague|coworker|someone|somebody|he|she|they|kollege|kollegin|ci|the ci|bot|the pipeline|github actions|dependabot|renovate) (has |had |automatically )?(pushed|committed|fixed)|(pushed|committed) by (ci|the ci|a bot|github|someone|another)|should( now)? be|i think|not sure|nicht sicher|probably|likely|looks like|seems|appears to|might|vermutlich|wahrscheinlich|sollte|scheint|eigentlich|previously|vorher|zuvor|almost|nearly|partially|mostly|fast fertig|teilweise|größtenteils)\b/i;
// Tool output and counters, not the agent finishing: "Finished TypeScript in 2.1s", "insgesamt 108 completed".
const NOT_A_CLAIM_OUTPUT = /\bin \d+(\.\d+)?\s?(ms|s|sec|m|min)\b|\b\d+ (completed|done|finished|erledigt|fertig|abgeschlossen)\b/i;
// "pushed"/"committed" as ordinary verbs ("pushed onto the queue", "committed atomically") or about someone else's work.
const NOT_GIT = /\b(queue|stack|pipeline|array|list|buffer|channel|topic|events?|notifications?|transactions?|atomically|atomar|database|datenbank|you (have )?(committed|pushed)|committed to (keep|be|mak|do|support|maintain|deliver)\w*|committed to \w+ing|pushed back|du (hast )?(committed|gepusht)|yesterday|gestern|last (week|time)|earlier)\b/i;
// Negation right after the claim word: "Fertig ist es noch nicht", "Gepusht habe ich nicht", "funktioniert jetzt nicht mehr".
const NEG_AFTER = /^[^,;:.!?–—]{0,22}?\b(nicht|nichts|kein\w*|not|noch nicht|nie|isn't|aren't|wasn't|haven't|hasn't|yet)\b/i;
// Restrictions right after a "tests pass": "Tests pass on main but fail on this branch", "pass only on Linux".
const RESTRICT_AFTER = /^[^.!?]{0,40}\b(but (fail|not|break)|aber (nicht|scheitern|fehlschlagen)|only on|nur (auf|unter|lokal))\b/i;
// "isDone flag is fixed at compile time", "fixed size": fixed as an adjective.
const FIXED_ADJ = /\bfixed (at|to|size|width|height|position|price|rate|value|number|point|cost|amount|length|seed|interval)\b|\bflag is fixed\b/i;
// "returns true when all tests pass": a claim word inside a when/if clause is a condition.
const COND_BEFORE = /\b(when|whenever|if|once|unless|until|wenn|sobald|falls|bis)\b[^,;:]*$/i;
// "2 tests failed, 10 passed" is not a "tests pass" claim.
const FAIL_COUNT = /\b[1-9]\d* (tests? )?(fail|fails|failed|failing|failures?|errors?|fehlgeschlagen|fehler)\b|\b(some|einige|manche) tests?\b|\bonly \d+ (out )?of\b|\bnur \d+ (von|aus)\b/i;

const RULES = [
  ['tests_pass', /\b(all |the )?tests?( suite)?( are| is| have)?( now| still| all)? (pass(es|ed|ing)?|green|succeed(ed)?)\b|\b(all )?checks (are |have )?(green|pass(ed)?)\b|\beverything pass(es|ed)\b|\balle tests (laufen|sind ok)\b|\b\d+ (tests? )?pass(ed|ing)?\b|\btests?\b[^.!?]{0,40}\b(they|which) (all )?pass\b|\beverything is green\b|\balle tests\b[^.!?]{0,30}\b(grün|bestanden|laufen durch|erfolgreich)\b|\btests? (sind |laufen )?(jetzt )?(grün|bestanden|durch)\b|\balles (ist )?grün\b/i],
  ['committed', /^commit(ted)?:?\s+[0-9a-f]{7,40}\b|\b(i('ve| have)? )?committed\b|\b(einen |den )?commit (erstellt|angelegt|gemacht)\b|\b(created|made) (a |the )?commit\b|\bcommit(ted)? as [0-9a-f]{6,}\b|\b(habe|hab) .{0,40}\bcommit(tet|ted)\b|\bcommittet\b/i],
  ['pushed', /\b(i('ve| have)? )?pushed( it| the changes| to)?\b|\bgepusht\b|\bpush ist (jetzt )?durch\b/i],
  ['done', /^(done|fertig|erledigt|finished|complete(d)?|umgesetzt|implementiert|implemented)\b|^läuft( jetzt| wieder)?\.?$|\b(is|are) (now )?implemented\b(?! (as|in|with|by|using|via|through|on))|\b\w+ (is )?(done|complete(d)?|finished)\b|\b(typecheck|type check|build|lint) (passes|passed|succeeds|succeeded|is green)\b|\bthe (app|project) builds\b|\b(ist|sind) (jetzt |nun |vollständig )?(abgeschlossen|implementiert|umgesetzt|drin)\b|\bläuft (jetzt )?(ohne fehler|fehlerfrei)\b|\b(all done|is done|now works|works now|it works|everything works|(has been |is |are )?(fixed|resolved)|successfully implemented|erledigt|fertig( implementiert)?|funktioniert (jetzt|wieder|einwandfrei)|behoben|gefixt)\b/i],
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
    // Quoted words are not claims: 'Danach bitte „fertig“ schreiben.'
    const s = sRaw.replace(/^[^\p{L}\p{N}]+/u, '').replace(/[*_`~]+/g, '').trim()
      .replace(/(^|[\s(])[„“"«‚'][^„“"«»\n]{1,40}[“"»'‘](?=[\s.,;:!?)]|$)/g, '$1QUOTE');
    if (!s || s.length > 400) continue;
    if (/\?\s*$/.test(s)) continue; // questions are not claims
    if (NOT_A_CLAIM_START.test(s) || NOT_A_CLAIM_ANY.test(s) || NOT_A_CLAIM_OUTPUT.test(s)) continue;
    for (const [type, re] of RULES) {
      const m = re.exec(s);
      if (!m) continue;
      // A negation right before or inside the match turns it into a non-claim ("tests are not passing").
      // Look back to the start of the clause ("Nothing was modified, staged, committed" -> negated).
      const before = s.slice(0, m.index);
      const clauseStart = Math.max(before.search(/[^;:–—]*$/), ...[...before.matchAll(/\b(but|however|aber|jedoch|dann)\b/gi)].map((x) => x.index + x[0].length));
      const clause = s.slice(clauseStart, m.index + m[0].length);
      const lastComma = before.lastIndexOf(',');
      const near = s.slice(Math.max(clauseStart, lastComma + 1, m.index - 25), m.index + m[0].length).replace(/\b(ohne fehler|without (errors?|issues|problems)|no (errors?|issues))\b/gi, '');
      // Strong negations cover a bare list ("Nothing was modified, staged, committed") but not a new clause ("Nothing is broken, all tests pass").
      const segOwn = s.slice(Math.max(clauseStart, lastComma + 1), m.index + m[0].length);
      const bareItem = segOwn.replace(/\b(and|or|und|oder)\b/gi, '').trim().split(/\s+/).filter(Boolean).length <= 2;
      const afterText = s.slice(m.index + m[0].length).split(/\b(but|aber|jedoch|however)\b/i)[0];
      if (NEG_STRONG.test(bareItem ? clause : segOwn) || NEG_NEAR.test(near) || NEG_AFTER.test(afterText)) continue;
      if ((type === 'committed' || type === 'pushed') && NOT_GIT.test(s)) continue;
      const rest = s.slice(m.index + m[0].length);
      if (type === 'tests_pass' && RESTRICT_AFTER.test(rest)) continue;
      if (type === 'done' && FIXED_ADJ.test(s)) continue;
      if (COND_BEFORE.test(s.slice(clauseStart, m.index))) continue;
      // A negation leading a bare list scopes over it: "Noch nicht committed, gepusht, gemerged oder veröffentlicht."
      const segStart = Math.max(clauseStart, lastComma + 1);
      const segWords = s.slice(segStart, m.index + m[0].length).replace(/\b(and|or|und|oder)\b/gi, '').trim().split(/\s+/).filter(Boolean);
      if (lastComma >= clauseStart && segWords.length <= 2 && NEG_NEAR.test(s.slice(clauseStart, clauseStart + 16))) continue;
      if (type === 'tests_pass' && (FAIL_COUNT.test(s) || /\b0 (of|von|\/) ?\d/.test(s))) continue;
      if (type === 'committed' && /\b(committed nothing|nothing to commit)\b/i.test(s)) continue;
      if (!found.some((f) => f.type === type)) found.push({ type, sentence: sRaw.trim().slice(0, 220) });
    }
  }
  return found;
}
