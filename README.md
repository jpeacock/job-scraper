# Job Scraper

A daily multi-board job scraper that fetches new postings, identifies genuinely new jobs, and uses an LLM (via OpenRouter) to assess fit against your candidate profile. Produces a dated markdown report and an HTML email summary of the best matches.

Built to run in chunks: every stage is resumable and can run in separate processes while slower sources keep fetching.

## How it works

```
fetch (parallel, per source)  →  cache/<date>/<source>.json
                                    ↓
assess (resumable worker pool) →  cache/<date>/assessments.json
                                    ↓
report / email (from cache)    →  reports/<date>.md + SES email
```

- **Fetch** runs sources in parallel, each writing its own cache file as it lands. Run subsets as separate terminal chunks (`fetch wwr`, `fetch wellfound`).
- **Assess** dedups against a persistent seen-store, applies deterministic pre-filters, then scores candidates with a bounded-concurrency LLM worker pool (Hacker News last). Every decision is persisted immediately, so Ctrl-C is always safe and `assess` resumes exactly where it stopped. `--wait` keeps consuming new cache files as slow fetches land.
- **Report/email** are rebuilt from the cache at any time — including mid-run, where the report refreshes every few assessments so you can review fits while slow sources are still running.

### Sources

| Source | Method | Notes |
|---|---|---|
| **Wellfound** | Playwright (headful browser) + GraphQL pagination | Requires `cookie.txt` (see below). Skips gracefully if absent |
| **a16z** | Playwright listing + **per-job detail-page enrichment** | Unseen jobs get full descriptions fetched from their detail pages (static HTML, no bot protection) |
| **Hacker News** | Algolia API ("Who is hiring?" thread) | Strict HN-specific pre-filters; assessed last |
| **We Work Remotely** | RSS feed | Fast |

## Setup

Requires **Node.js 22+** (`.nvmrc` included):

```bash
git clone <your-repo-url> job-scraper && cd job-scraper
nvm use
npm install
npx playwright install chromium
cp .env.example .env
cp candidate-profile.example.md candidate-profile.md
```

Then edit `.env`:

- `OPENROUTER_API_KEY` — required for LLM assessment ([openrouter.ai/settings/keys](https://openrouter.ai/settings/keys))
- **Email (optional)** — `ACCESS_KEY`, `SES_SECRET`, `SES_REGION`, `SES_FROM`, `SES_TO` for AWS SES (see [Email summaries](#email-summaries))
- Everything else is optional tuning, commented out in `.env.example`

`candidate-profile.md` holds your personal fit criteria (employer, location, comp targets) and is **gitignored** — the committed file is only the `candidate-profile.example.md` template. Edit your copy to match your own profile.

### Wellfound cookie (optional, enables that source)

1. Open [wellfound.com/jobs](https://wellfound.com/jobs) logged in, open DevTools → Network.
2. Click any request to `wellfound.com` (e.g. `graphql`), find the `Cookie:` request header, copy the **entire value** into `cookie.txt` (one long string, nothing else).
3. The cookie expires periodically (`cf_clearance` ~30 days, `datadome` rotates) — the script prints refresh instructions when it fails. **Leave the browser window it opens alone** — closing it aborts the Wellfound fetch.

## Usage

| Command | What it does |
|---|---|
| `npm run scrape` | Full pipeline: fetch all → assess → report → email (cron-friendly) |
| `npm run scrape -- fetch [sources...]` | Fetch only those sources to cache, then exit |
| `npm run scrape -- assess [--wait]` | Assess cached-but-unassessed jobs; `--wait` keeps watching for new cache files |
| `npm run scrape -- assess --limit 20` | Chunked: at most N assessments this session |
| `npm run scrape -- report [--date D]` | Rebuild a day's report from cache |
| `npm run scrape -- email [--date D]` | Send (or re-send) a day's email summary |
| `npm run scrape -- email --preview` | Print the rendered email HTML without sending |
| `npm run scrape -- --dry-run` | List candidates without LLM assessment |
| `npm run scrape:dry` | Same, shorthand |
| `npm run test:assessment` | Accuracy bake-off on the fixture suite (add model slugs to test specific ones) |

## Assessment accuracy

Three layers, in order:

1. **Deterministic pre-filter** (`src/pre-filter.ts`) — title keywords (including clinical/medical roles), salary floor ($170K), age limit (14 days), contract roles, oversized companies.
2. **Two-phase LLM assessment** (`src/fit-assessor.ts`) — the model first classifies the role (`engineering_leadership` / `hands_on_engineering` / `engineering_adjacent` / `clinical` / `non_technical`) with a verbatim day-to-day quote, then scores. Non-engineering classes are forced "low" before halo effects (prestigious company, hot domain, high salary) can creep in. Default model: **`moonshotai/kimi-k3.2-flash`** (chosen by a fixture bake-off; override with `ASSESS_MODEL`). Parse failures throw and retry instead of silently marking jobs low.
3. **Optional decision-model gate** (`src/decision-gate.ts`) — a cheap purpose-built classifier pre-screens candidates (see below).

### Decision-model gate (self-evaluating)

`GATE_MODE` controls a two-stage assessment using OpenRouter's Decisions API:

- **`eval`** (shadow): gate + full assessment for every job. Stats accumulate in `state/gate-eval.json`.
- **Auto-promotion**: after `GATE_EVAL_DAYS` (default 7), if the gate saw ≥5 good jobs and dropped **zero**, it promotes itself to **`active`** — gate-rejected jobs skip the LLM entirely. Any good-job drop keeps it in eval forever (reported in the daily summary).
- **`off`**: kill switch, overrides the state file.

Defaults: `GATE_MODEL=liquid/d1.3-ultra`, `GATE_THRESHOLD=0.2` (recall-first). Gate errors fail open — a gate outage never hides a candidate. Expect ~4–8× cheaper assessments once active.

## Cache & state

```
cache/<date>/
  <source>.json        # raw normalized jobs per source (atomic writes)
  assessments.json     # per-job decision ledger: assessed / prefiltered / skipped / gated
state/
  seen-job-ids.json    # cross-day dedup (source-prefixed ids + company+title fingerprints)
  gate-eval.json       # decision-gate evaluation state and promotion counters
reports/<date>.md      # rebuilt from cache on demand
```

Assessed decisions snapshot the job data (title, company, description excerpt, day-to-day quote, gate verdict), so reports survive source-board churn.

## Email summaries

HTML + text email of the day's high/medium fits via AWS SES (`src/email.ts`, hand-rolled SigV4 — no AWS SDK). Each card includes fit score, reasons, a **"What they do"** company line, and a **"What you'd do"** scope snippet.

```bash
ACCESS_KEY=AKIA...        # IAM key with ses:SendEmail
SES_SECRET=...
SES_REGION=us-east-1
SES_FROM=jobs@yourdomain.com   # verified SES identity
SES_TO=you@gmail.com           # recipient (verified too while in sandbox)
```

The From address must be a **verified identity** in SES (domain verification via DNS records for domain senders; in sandbox mode the recipient must be verified as well). Sent automatically after full runs, or on demand with the `email` command. Preview without sending: `email --preview`.

## Scheduled runs

Cron example (daily 4 PM local time; macOS cron skips when the machine is asleep):

```cron
0 16 * * * /absolute/path/to/job-scraper/run.sh
```

`run.sh` sources nvm, then runs the full pipeline with logs appended to `logs/cron.log`. The Wellfound source opens a visible browser window — it works under cron in your GUI session; just don't close it mid-run.

## Accuracy testing

`src/assess-fixtures.ts` holds real postings with expected fit bands and role classes (including a physician-role trap, a GTM-ops "Forward Deployed" trap, and positive controls). `npm run test:assessment` runs them through any models you name and reports pass rates, so model changes are decided by data, not vibes.

## Customization

- **Candidate profile** — `candidate-profile.md` (gitignored; created from `candidate-profile.example.md`) drives fit criteria, auto-skip rules, and scoring signals
- **Wellfound search filters** — `payload.json` (GraphQL query: salary, location, experience, sort)
- **Pre-filter rules** — `src/pre-filter.ts` (title keywords, salary floor, age, HN strictness)
- **Assessment model** — `ASSESS_MODEL` env (any OpenRouter slug); `ASSESS_CONCURRENCY` (default 4)
- **a16z board filter** — `A16Z_POSTED_FILTER=anytime` (default, full board) or `past-week`
- **Adding a source** — implement `JobSource` in `src/sources/`, register in `SOURCE_NAMES` + `buildSources()` in `src/scraper.ts`. Himalayas has a free public jobs API and is the researched next candidate.

## Project structure

```
├── src/
│   ├── scraper.ts          # CLI entry (run/fetch/assess/report/email) + orchestration
│   ├── assessor.ts         # Worker pool, priority queue, decision persistence
│   ├── cache.ts            # Per-day cache (source files + decision ledger)
│   ├── decision-gate.ts    # Decision-model gate + eval state machine + auto-promotion
│   ├── fit-assessor.ts     # Two-phase LLM fit scoring (OpenRouter)
│   ├── pre-filter.ts       # Deterministic skip rules
│   ├── report-writer.ts    # Markdown report generation
│   ├── email.ts            # SES email (SigV4) + HTML/text renderers
│   ├── job-store.ts        # Seen-job persistence + cross-board dedup
│   ├── assess-fixtures.ts  # Accuracy test harness
│   ├── wellfound-client.ts # Wellfound GraphQL client (Playwright)
│   ├── types.ts            # Shared types
│   └── sources/            # wellfound, a16z, hacker-news, wework-remotely, text-utils
├── candidate-profile.md    # Fit criteria
├── payload.json            # Wellfound GraphQL query payload
├── run.sh                  # Cron wrapper
├── AGENTS.md               # LLM onboarding: architecture and decisions
└── .env.example            # All configuration variables
```

## Repo hygiene

`.gitignore` excludes `.env`, `cookie.txt`, `candidate-profile.md` (personal info), `node_modules/`, `dist/`, `state/`, `cache/`, `reports/`, `logs/`, `wellfound.json`, ad-hoc probes (`probe-*.mts`), temp files, and `.DS_Store`. A fresh clone needs `npm install`, `npx playwright install chromium`, a filled-in `.env`, and a profile copied from the example template — nothing machine-specific or personal is committed.

## Cost

Assessment is ~$0.003–0.006/job with `moonshotai/kimi-k3.2-flash` (typical day: a few cents). The decision-model gate costs ~$0.00006/job and, once active, cuts assessment spend roughly 4–8× by only sending plausible candidates to the LLM. SES email is fractions of a cent per day.
