import "dotenv/config";
import { resolve } from "node:path";
import { loadStore } from "./job-store.js";
import {
  saveSourceJobs,
  markSourceFailed,
  listSourceFiles,
  loadDecisions,
} from "./cache.js";
import {
  AssessmentSession,
  jobKeyOf,
  type ScanInfo,
  type SessionEvents,
  type SessionSummary,
} from "./assessor.js";
import { writeReport, type ReportData } from "./report-writer.js";
import { sendReportEmail, renderReportEmail, isEmailConfigured, missingEmailVars } from "./email.js";
import { initGateState, gateReportLine, maybePromote, saveGateState } from "./decision-gate.js";
import { createWellfoundSource } from "./sources/wellfound.js";
import { createHackerNewsSource } from "./sources/hacker-news.js";
import { createWwrSource } from "./sources/wework-remotely.js";
import { createA16zSource } from "./sources/a16z.js";
import type { AssessedJob, JobSource, NormalizedJob } from "./types.js";

const REPORT_REFRESH_EVERY = 5;
const DEFAULT_CONCURRENCY = 4;
const MAX_CONCURRENCY = 10;

const SOURCE_NAMES = ["wellfound", "hackernews", "wwr", "a16z"] as const;
type SourceName = (typeof SOURCE_NAMES)[number];

type Command = "run" | "fetch" | "assess" | "report" | "email";

interface CliOptions {
  command: Command;
  dryRun: boolean;
  sources: SourceName[] | null;
  wait: boolean;
  date: string;
  limit: number | null;
  preview: boolean;
}

function todayDateString(): string {
  return new Date().toISOString().slice(0, 10);
}

function getConcurrency(): number {
  const raw = parseInt(process.env.ASSESS_CONCURRENCY ?? "", 10);
  if (!Number.isFinite(raw) || raw < 1) return DEFAULT_CONCURRENCY;
  return Math.min(raw, MAX_CONCURRENCY);
}

function printUsage(): void {
  console.log(`Usage: npm run scrape -- [command] [sources...] [options]

Commands:
  run       (default) Fetch all sources in parallel, assess as they land, write report
  fetch     Fetch the given sources (or all) into the local cache, then exit
  assess    Assess cached-but-unassessed jobs for a date (resumable)
  report    Rebuild the report for a date from the local cache
  email     Send the day's report summary via email (AWS SES)

Sources (positional after "fetch"/"run", or via --sources; space or comma separated):
  ${SOURCE_NAMES.join(", ")}

Options:
  --dry-run           List candidate jobs without LLM assessment
  --sources a,b,c     Limit fetching to specific sources
  --date YYYY-MM-DD   Cache date for assess/report (default: today)
  --limit N           Assess at most N jobs this session, then stop
  --wait              (assess) Keep watching the cache for new source files

Examples:
  npm run scrape                              # full pipeline (cron-friendly)
  npm run scrape -- fetch wwr a16z            # chunked fetch in one terminal
  npm run scrape -- fetch wellfound           # slow source in its own terminal
  npm run scrape -- assess --wait             # assesses as cache files land
  npm run scrape -- assess --limit 20         # chunked assessment
  npm run scrape -- report --date 2026-11-17  # rebuild a past report

Environment:
  ASSESS_CONCURRENCY  Parallel LLM assessments (default ${DEFAULT_CONCURRENCY}, max ${MAX_CONCURRENCY})`);
}

function usageError(message: string): never {
  console.error(`Error: ${message}\n`);
  printUsage();
  process.exit(1);
}

function parseArgs(argv: string[]): CliOptions {
  const opts: CliOptions = {
    command: "run",
    dryRun: false,
    sources: null,
    wait: false,
    date: todayDateString(),
    limit: null,
    preview: false,
  };

  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--dry-run") {
      opts.dryRun = true;
    } else if (arg === "--wait") {
      opts.wait = true;
    } else if (arg === "--preview") {
      opts.preview = true;
    } else if (arg === "--sources" || arg === "--source") {
      const values: string[] = [];
      while (i + 1 < argv.length && !argv[i + 1].startsWith("-")) {
        values.push(argv[++i]);
      }
      if (values.length === 0) {
        usageError("--sources requires at least one source name");
      }
      opts.sources = values
        .flatMap((v) => v.split(","))
        .map((s) => s.trim())
        .filter(Boolean) as SourceName[];
    } else if (arg === "--date") {
      const value = argv[++i];
      if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
        usageError("--date requires a date in YYYY-MM-DD format");
      }
      opts.date = value;
    } else if (arg === "--limit") {
      const parsed = parseInt(argv[++i] ?? "", 10);
      if (!Number.isFinite(parsed) || parsed < 1) {
        usageError("--limit requires a positive number");
      }
      opts.limit = parsed;
    } else if (arg === "--help" || arg === "-h") {
      printUsage();
      process.exit(0);
    } else {
      positional.push(arg);
    }
  }

  if (positional.length > 0) {
    const first = positional[0];
    if (
      first === "run" ||
      first === "fetch" ||
      first === "assess" ||
      first === "report" ||
      first === "email"
    ) {
      opts.command = first;
      const rest = positional.slice(1);
      if (rest.length > 0) {
        if (opts.command === "fetch" || opts.command === "run") {
          opts.sources = rest as SourceName[];
        } else {
          usageError(`unexpected argument "${rest[0]}" for command "${opts.command}"`);
        }
      }
    } else if (SOURCE_NAMES.includes(first as SourceName)) {
      opts.sources = positional as SourceName[];
    } else {
      usageError(`unknown command or source "${first}"`);
    }
  }

  if (opts.sources) {
    const invalid = opts.sources.filter((s) => !SOURCE_NAMES.includes(s));
    if (invalid.length > 0) {
      usageError(
        `unknown source(s): ${invalid.join(", ")} — valid sources: ${SOURCE_NAMES.join(", ")}`
      );
    }
  }

  return opts;
}

async function buildSources(selected: SourceName[] | null): Promise<JobSource[]> {
  const wanted = selected ? [...new Set(selected)] : [...SOURCE_NAMES];
  const sources: JobSource[] = [];

  if (wanted.includes("wellfound")) {
    const wellfound = await createWellfoundSource();
    if (wellfound) sources.push(wellfound);
  }
  if (wanted.includes("hackernews")) sources.push(createHackerNewsSource());
  if (wanted.includes("wwr")) sources.push(createWwrSource());
  if (wanted.includes("a16z")) sources.push(createA16zSource());

  return sources;
}

async function runFetch(
  source: JobSource,
  date: string
): Promise<{ name: string; fetched: number; failed: boolean }> {
  console.log(`\nFetching from ${source.name}...`);
  try {
    const jobs = await source.fetchJobs();
    await saveSourceJobs(date, source.name, jobs);
    console.log(`  ${source.name}: ${jobs.length} listings cached → cache/${date}/${source.name}.json`);
    return { name: source.name, fetched: jobs.length, failed: false };
  } catch (err) {
    const message = (err as Error).message;
    console.error(`  ERROR: ${source.name} fetch failed — ${message}`);
    try {
      await markSourceFailed(date, source.name, message);
    } catch (cacheErr) {
      console.error(`  WARNING: could not record failure in cache — ${(cacheErr as Error).message}`);
    }
    return { name: source.name, fetched: 0, failed: true };
  }
}

async function buildReportData(date: string, progressNote?: string): Promise<ReportData> {
  const files = await listSourceFiles(date);
  const decisions = await loadDecisions(date);
  await initGateState();

  const jobByKey = new Map<string, NormalizedJob>();
  for (const file of files) {
    for (const job of file.jobs) jobByKey.set(jobKeyOf(job), job);
  }

  const assessed: AssessedJob[] = [];
  let skippedSeen = 0;
  let skippedReposted = 0;
  let skippedDuplicates = 0;
  let gatedOut = 0;
  const prefilteredReasons: string[] = [];

  for (const [key, decision] of Object.entries(decisions)) {
    if (decision.kind === "assessed") {
      // Prefer the snapshot taken at assessment time; the cache join is only
      // a fallback for older decisions (boards churn between fetches).
      const job = decision.job ?? jobByKey.get(key);
      if (!job) {
        console.warn(`  WARNING: assessed job ${key} missing from cache files — excluded from report`);
        continue;
      }
      assessed.push({
        job:
          job.source === "wellfound" && job.slug
            ? {
                ...job,
                url: `https://wellfound.com/jobs?from=email&job_listing_slug=${job.id}-${job.slug}`,
              }
            : { ...job, url: job.url && /^https?:\/\//i.test(job.url) ? job.url : null },
        assessment: {
          fit: decision.fit,
          score: decision.score,
          reasons: decision.reasons,
          redFlags: decision.redFlags,
          roleClass: decision.roleClass as AssessedJob["assessment"]["roleClass"],
          dayToDayQuote: decision.dayToDayQuote,
        },
      });
    } else if (decision.kind === "prefiltered") {
      prefilteredReasons.push(decision.reason);
    } else if (decision.kind === "gated") {
      gatedOut++;
    } else if (decision.reason === "already seen") {
      skippedSeen++;
    } else if (decision.reason === "reposted") {
      skippedReposted++;
    } else {
      skippedDuplicates++;
    }
  }

  return {
    date,
    sourceSummaries: files.map((f) => ({
      name: f.source,
      fetched: f.failed ? 0 : f.jobs.length,
      failed: f.failed,
    })),
    assessed,
    skippedSeen,
    skippedReposted,
    skippedDuplicates,
    prefilteredReasons,
    gatedOut,
    gateLine: gateReportLine() ?? undefined,
    progressNote,
  };
}

let reportWriteChain: Promise<unknown> = Promise.resolve();

/** Serialize all report writes so an in-flight refresh can't race the final report. */
function enqueueReportWrite<T>(write: () => Promise<T>): Promise<T> {
  const result = reportWriteChain.then(write);
  reportWriteChain = result.catch(() => {});
  return result;
}

async function refreshReport(
  date: string,
  completed: number,
  pending: number,
  fetching?: Set<string>
): Promise<void> {
  const stillFetching =
    fetching && fetching.size > 0 ? `, still fetching: ${[...fetching].join(", ")}` : "";
  const note =
    `Run in progress — ${completed} assessed, ${pending} pending${stillFetching} ` +
    `(updated ${new Date().toLocaleTimeString("en-US")})`;
  void enqueueReportWrite(async () => {
    try {
      const data = await buildReportData(date, note);
      const path = await writeReport(data);
      console.log(`  Report refreshed: ${path}`);
    } catch (err) {
      console.warn(`  WARNING: report refresh failed — ${(err as Error).message}`);
    }
  });
}

function makeEvents(date: string, fetching?: Set<string>): SessionEvents {
  let sinceRefresh = 0;
  return {
    onScan: (info: ScanInfo) => {
      if (info.failed) {
        console.log(`  Cache: ${info.source} recorded as failed`);
      } else {
        console.log(
          `  Cache: ${info.source} → ${info.candidates} new candidate(s), ` +
            `${info.prefiltered} pre-filtered, ${info.skipped} skipped`
        );
      }
    },
    onGate: (job, verdict, mode) => {
      const p = verdict.error ? `ERR: ${verdict.error.slice(0, 60)}` : verdict.p.toFixed(2);
      const cls = verdict.roleClass ? ` (${verdict.roleClass})` : "";
      const outcome = mode === "active" && !verdict.pass && !verdict.error ? " → gated out" : "";
      console.log(`    gate P=${p}${cls}${outcome}`);
    },
    onAssessed: (job, assessment, completed, pending) => {
      console.log(
        `  (${completed}) [${job.source}] ${job.title} at ${job.companyName} → ` +
          `${assessment.fit} (${assessment.score}/100)`
      );
      sinceRefresh++;
      if (sinceRefresh >= REPORT_REFRESH_EVERY) {
        sinceRefresh = 0;
        void refreshReport(date, completed, pending, fetching);
      }
    },
    onAssessmentError: (job, message) => {
      console.error(
        `  ERROR assessing [${job.source}] ${job.title} at ${job.companyName} — ${message}`
      );
    },
  };
}

function registerSigint(session: AssessmentSession): void {
  let received = 0;
  process.on("SIGINT", () => {
    received++;
    if (received === 1) {
      console.log(
        "\nCtrl-C received — finishing in-flight assessments, then stopping (press again to force quit)..."
      );
      session.requestStop();
    } else {
      process.exit(130);
    }
  });
}

function printSessionSummary(summary: SessionSummary): void {
  console.log(`\n=== Assessment summary ===`);
  console.log(`  Assessed this session: ${summary.completed}`);
  console.log(
    `  Results today: ${summary.counts.high} high, ${summary.counts.medium} medium, ${summary.counts.low} low`
  );
  if (summary.pending > 0) {
    console.log(
      `  Pending (not yet assessed): ${summary.pending} — run "npm run scrape -- assess" to continue`
    );
  }
  for (const failed of summary.failedJobs) {
    console.log(
      `  FAILED: [${failed.source}] ${failed.title} at ${failed.company} — ${failed.message}`
    );
  }
  if (summary.failedJobs.length > 0) {
    console.log("  Failed jobs stay pending and are retried by a later assess run.");
  }
  if (summary.gateNote) {
    console.log(`  ${summary.gateNote}`);
  }
}

async function finishSession(
  date: string,
  session: AssessmentSession,
  summary?: SessionSummary
): Promise<ReportData> {
  await session.flush();
  const data = await buildReportData(date);
  const reportPath = await enqueueReportWrite(() => writeReport(data));

  // Also check promotion on quiet days with nothing to assess — the assessor
  // only runs this check when it processes jobs.
  const promotion = maybePromote();
  if (promotion.promoted) {
    await saveGateState();
    console.log(`\nGate PROMOTED: ${promotion.reason}`);
  }

  if (summary) printSessionSummary(summary);
  console.log(`\n=== Done ===`);
  console.log(`Report: ${reportPath}`);
  return data;
}

async function maybeSendEmail(data: ReportData): Promise<void> {
  if (!isEmailConfigured()) {
    console.log("Email summary skipped — SES not configured (see README).");
    return;
  }
  console.log("Sending email summary...");
  try {
    await sendReportEmail(data);
    console.log(`Email summary sent to ${process.env.SES_TO}.`);
  } catch (err) {
    console.warn(`WARNING: email summary failed — ${(err as Error).message}`);
  }
}

async function cmdEmail(opts: CliOptions): Promise<void> {
  const data = await buildReportData(opts.date);
  if (data.sourceSummaries.length === 0) {
    console.error(`\nNo cached data for ${opts.date}. Run a fetch first.`);
    process.exit(1);
  }

  if (opts.preview) {
    const rendered = renderReportEmail(data);
    console.log(`\nSubject: ${rendered.subject}\n`);
    console.log(rendered.html);
    return;
  }

  const missing = missingEmailVars();
  if (missing.length > 0) {
    console.error(
      `\nEmail is not configured. Missing env var(s): ${missing.join(", ")}.\n` +
        `Add them to .env — see README "Email summaries" for details.`
    );
    process.exit(1);
  }

  await sendReportEmail(data);
  console.log(`Email summary for ${opts.date} sent to ${process.env.SES_TO}.`);
}

async function printDryRunSummary(session: AssessmentSession, date: string): Promise<void> {
  const files = await listSourceFiles(date);
  if (files.length === 0 || files.every((f) => f.failed)) {
    console.error("\nERROR: all sources failed or returned no jobs.");
    process.exit(1);
  }

  const counts = session.getDecisionCounts();
  const total = files.reduce((sum, f) => sum + (f.failed ? 0 : f.jobs.length), 0);

  console.log(
    `\n  ${total} total → ${counts.candidates} new candidates, ` +
      `${counts.seen} already seen, ${counts.reposted} reposted, ${counts.duplicates} cross-board duplicates`
  );

  const prefilteredTotal = [...counts.prefiltered.values()].reduce((a, b) => a + b, 0);
  console.log(`  Pre-filtered: ${prefilteredTotal} jobs removed, ${counts.candidates} remain`);
  for (const [reason, count] of [...counts.prefiltered.entries()].sort((a, b) => b[1] - a[1])) {
    console.log(`    - ${reason}: ${count}`);
  }

  if (counts.candidates === 0) {
    console.log("\nNo new jobs to assess. Done.");
    return;
  }

  console.log(`\nDRY RUN — jobs that would be assessed:\n`);
  for (const job of session.getPendingJobs()) {
    console.log(`  • [${job.source}] ${job.title} at ${job.companyName}`);
  }
  console.log(
    `\n${counts.candidates} jobs would be assessed (${prefilteredTotal} pre-filtered out).`
  );
}

async function cmdFetch(opts: CliOptions): Promise<void> {
  await loadStore();
  const sources = await buildSources(opts.sources);
  if (sources.length === 0) {
    console.error("\nERROR: no sources to fetch (is cookie.txt missing for Wellfound?).");
    process.exit(1);
  }

  console.log(`\nFetching ${sources.length} source(s) in parallel...`);
  const results = await Promise.all(sources.map((source) => runFetch(source, opts.date)));

  console.log(`\nFetch summary:`);
  for (const r of results) {
    console.log(
      `  - ${r.name}: ${r.failed ? "FAILED (fetch error)" : `${r.fetched} fetched → cache/${opts.date}/${r.name}.json`}`
    );
  }
  if (results.every((r) => r.failed)) process.exit(1);
}

async function cmdAssess(opts: CliOptions): Promise<void> {
  await loadStore();
  const concurrency = getConcurrency();
  const session = new AssessmentSession({
    date: opts.date,
    concurrency,
    limit: opts.limit,
    events: makeEvents(opts.date),
  });

  await session.scan();

  const files = await listSourceFiles(opts.date);
  if (files.length === 0 && !opts.wait) {
    console.error(
      `\nNo cached data for ${opts.date}. Run "npm run scrape -- fetch" first.`
    );
    process.exit(1);
  }

  if (opts.dryRun) {
    await printDryRunSummary(session, opts.date);
    await session.flush();
    return;
  }

  if (session.pendingCount === 0 && !opts.wait) {
    console.log("\nNothing to assess — every cached job already has a decision.");
    await finishSession(opts.date, session);
    return;
  }

  if (opts.wait) {
    console.log(
      `\nAssessing ${session.pendingCount} pending job(s); watching cache/${opts.date}/ for more (Ctrl-C to stop)...`
    );
  } else {
    console.log(`\nAssessing ${session.pendingCount} job(s) with concurrency ${concurrency}...`);
  }

  registerSigint(session);
  const untilDone = () => !opts.wait;
  const summary = await session.run(untilDone);
  await finishSession(opts.date, session, summary);
}

async function cmdReport(opts: CliOptions): Promise<void> {
  const data = await buildReportData(opts.date);
  if (data.sourceSummaries.length === 0) {
    console.error(`\nNo cached data for ${opts.date}. Run a fetch first.`);
    process.exit(1);
  }
  const reportPath = await writeReport(data);
  console.log(`\nReport: ${reportPath}`);
}

async function cmdRun(opts: CliOptions): Promise<void> {
  await loadStore();
  const sources = await buildSources(opts.sources);
  if (sources.length === 0) {
    console.error("\nERROR: no sources available (is cookie.txt missing for Wellfound?).");
    process.exit(1);
  }

  console.log(`\n=== Job Scraper — ${opts.date} ===`);
  console.log(`\nFetching ${sources.length} source(s) in parallel...`);

  const fetching = new Set<string>(sources.map((s) => s.name));
  const session = new AssessmentSession({
    date: opts.date,
    concurrency: getConcurrency(),
    limit: opts.limit,
    events: makeEvents(opts.date, fetching),
  });

  let settled = 0;
  const fetchPromises = sources.map(async (source) => {
    const result = await runFetch(source, opts.date);
    settled++;
    fetching.delete(source.name);
    await session.scan();
    return result;
  });
  const allFetches = Promise.all(fetchPromises);

  if (opts.dryRun) {
    await allFetches;
    await session.scan();
    await printDryRunSummary(session, opts.date);
    await session.flush();
    return;
  }

  console.log(`\nAssessing as sources land (Hacker News last)...`);
  registerSigint(session);
  const summary = await session.run(() => settled === sources.length);

  const results = await allFetches;
  if (results.every((r) => r.failed)) {
    console.error("\nERROR: all sources failed or returned no jobs.");
    process.exit(1);
  }

  const data = await finishSession(opts.date, session, summary);
  await maybeSendEmail(data);
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));

  switch (opts.command) {
    case "fetch":
      await cmdFetch(opts);
      break;
    case "assess":
      await cmdAssess(opts);
      break;
    case "report":
      await cmdReport(opts);
      break;
    case "email":
      await cmdEmail(opts);
      break;
    case "run":
      await cmdRun(opts);
      break;
  }
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
