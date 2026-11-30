# TrueLift

**Your coding agent says "done, all tests pass". Did it actually run them?**

![My own result: 38% of 592 "done" claims were backed](docs/share-card.png)

*The author's own 105 sessions (100 Codex, 5 Claude Code), last 365 days. "No evidence" doesn't mean wrong: it means nothing in the session log backs the claim. Run it on yours and compare.*

TrueLift reads your coding agent's session logs on your own machine (Claude Code, OpenAI Codex CLI, Google Gemini CLI) and gives you a weekly report:

- how many of the agent's "done" / "tests pass" / "committed" claims were **backed by evidence** in the session, had **no evidence**, or were **contradicted** by a failing run
- which **skills** and **MCP servers** you actually use, and how sessions with a skill compare to sessions without it
- **tokens per session** and your most expensive sessions (cost too, if you add your prices)

100% local. No account, no network calls, no code or prompts stored.

![TrueLift report (demo data)](docs/report-demo.png)
*Screenshot from synthetic demo sessions (marked DEMO), not real measurements.*

## Install

As a Claude Code plugin (records every session automatically via a Stop hook). In Claude Code, run:

```
/plugin marketplace add manuel7829/truelift
/plugin install truelift@truelift
```

Then ask Claude for "the TrueLift report", or run the CLI directly.

As a CLI straight from GitHub (reads the sessions you already have, no hook needed):

```bash
npx github:manuel7829/truelift report --scan --html
```

Requires Node.js 18+ (Node.js 22.15+ to read compressed Codex sessions, `.jsonl.zst`). No dependencies.

## Supported agents

| Agent | How it's read |
| --- | --- |
| Claude Code | Automatically after each session (plugin Stop hook), or `truelift scan` |
| OpenAI Codex CLI | `truelift scan` reads `~/.codex/sessions` (or `$CODEX_HOME`) |
| Google Gemini CLI | `truelift scan` reads `~/.gemini/tmp/*/chats` |

Codex and Gemini support is new and was built against each tool's source code (November 2026). If a report looks off for these, please open an issue.

## Commands

| Command | What it does |
| --- | --- |
| `truelift scan` | Reads existing sessions of all supported agents |
| `truelift report [--days 7] [--html [file]] [--json] [--scan]` | Terminal report, optional self-contained HTML |
| `truelift privacy` | Shows exactly what is stored |
| `truelift sample [--n 20] [--verdict unbacked]` | Spot check: random claim sentences with their verdict, printed on your screen only (never stored or sent) |
| `truelift doctor` | Diagnostics: which session files were found and how they were read. Structure only, no content, paths shown as `~` |

## How a claim is judged

TrueLift finds claims in the agent's last message of each turn (English and German), then looks at what the session record shows:

| Verdict | Meaning |
| --- | --- |
| backed | A matching test run (or build / type check / lint, for "done"/"fixed"), commit or push happened after the last code edit and succeeded |
| no evidence | Nothing matching ran |
| contradicted | The matching run failed (exit code or a failure summary in the output) |
| unverified | The result is not visible: the exit code was hidden (`npm test \| tail`, `pytest; echo done`, `npm run build \|\| true`), the run went to the background, or the agent's log has no exit code, and the output shows no failure |
| stale | A matching check, commit or push ran, but code was edited afterwards |
| no edits | A "done" with no code edit before it in the session. Shown separately, not counted in the percentage |

What counts as a check: test runners (npm/pnpm/yarn test incl. workspace forms, turbo, nx, pytest, jest, vitest, go test, cargo test, node --test, ...), builds, type checks and linters (tsc, mypy, ruff check, eslint, npm run lint/typecheck). A failing test after the last edit makes a "done" contradicted, even if a lint passes later. Linters with `--fix` and formatters count as edits, not checks. Syntax-only checks (`python -m py_compile`), `--version`, `--collect-only` and `--dry-run` do not count. Code edits include file edit tools and shell writes to code files (`sed -i`, `>`, `tee`, `Set-Content`).

Docs-only edits (`.md`, `.txt`, ...) don't require tests. Questions, negations ("tests are not passing yet", "nothing committed or pushed"), quoted words, instructions ("verify that the tests pass") and conditionals ("once tests pass, I'll commit") are not claims. Run `truelift sample` to check the detection on your own sessions. Work done by subagents counts toward the parent session.

**Limits, honestly:** "backed" means a check ran and passed, not that the code is correct. Claim detection is pattern-based and will miss some phrasings. The skill comparison is a correlation: sessions that use a skill may simply be different tasks. Measuring real effects needs a random holdout, which is the next step (field mode).

## Privacy

Stored in `~/.truelift/sessions.jsonl` (override with `TRUELIFT_DATA`): session IDs, start and end times, counts, model names, skill and MCP server names (as you named them in your config, so they can contain a client or project name), claim types and verdicts. The share image never includes them. Project folders are stored as a 12-character hash, salted per install. No prompts, no code, no file names, no paths. This version sends nothing anywhere. Run `truelift privacy` to see a record.

## Costs

Create `~/.truelift/prices.json` with your own prices in USD per million tokens. Keys are matched as substrings of the model name:

```json
{ "opus": { "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0 } }
```

If any model in a session has no price, the cost is shown as n/a instead of guessing.

## Roadmap

1. Field mode: opt-in random holdout of a skill in a small share of sessions, to measure real effects instead of correlations
2. Opt-in sharing of anonymous counts and a public ranking of which skills and models hold up in real projects
3. More agents (Cursor, Aider) and more languages for claim detection

## License

MIT
