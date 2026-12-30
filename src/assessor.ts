import {
  listSourceFiles,
  loadDecisions,
  saveDecisions,
  type DecisionsFile,
} from "./cache.js";
import { isNewJob, isDuplicate, markSeen, saveStore, fingerprint } from "./job-store.js";
import { preFilter } from "./pre-filter.js";
import { assessFit } from "./fit-assessor.js";
import {
  initGateState,
  ensureStateForMode,
  getGateMode,
  gateJob,
  recordGateCall,
  recordEvalOutcome,
  maybePromote,
  saveGateState,
  gateReportLine,
  type GateVerdict,
  type GateMode,
} from "./decision-gate.js";
import type { FitAssessment, NormalizedJob } from "./types.js";

const POLL_INTERVAL_MS = 2000;
const STORE_CHECKPOINT_EVERY = 20;
const MAX_ATTEMPTS_PER_JOB = 2;

export function jobKeyOf(job: NormalizedJob): string {
  return `${job.source}:${job.id}`;
}

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

export interface ScanInfo {
  source: string;
  fetched: number;
  candidates: number;
  prefiltered: number;
  skipped: number;
  failed: boolean;
}

export interface SessionEvents {
  onScan?: (info: ScanInfo) => void;
  onGate?: (job: NormalizedJob, verdict: GateVerdict, mode: GateMode) => void;
  onAssessed?: (
    job: NormalizedJob,
    assessment: FitAssessment,
    completed: number,
    pending: number
  ) => void;
  onAssessmentError?: (job: NormalizedJob, message: string) => void;
}

export interface FailedJobInfo {
  source: string;
  title: string;
  company: string;
  message: string;
}

export interface SessionSummary {
  completed: number;
  pending: number;
  failedJobs: FailedJobInfo[];
  counts: { high: number; medium: number; low: number };
  gateNote?: string;
}

export interface DecisionCounts {
  seen: number;
  reposted: number;
  duplicates: number;
  prefiltered: Map<string, number>;
  candidates: number;
  assessed: number;
}

/**
 * Processes jobs from the day's cache directory. Fetch sources write
 * cache/<date>/<source>.json files; this session scans them (on demand or on
 * a poll interval), admits unseen jobs through the pre-filter, and assesses
 * candidates with a bounded worker pool. Hacker News jobs are held in a
 * separate lane and only assessed when no other source has pending work.
 *
 * Every decision is persisted to cache/<date>/assessments.json immediately;
 * the seen-jobs store is checkpointed every 20 mutations and on shutdown.
 */
export class AssessmentSession {
  private decisions: DecisionsFile = {};
  private normal: NormalizedJob[] = [];
  private hn: NormalizedJob[] = [];
  private pendingFingerprints = new Set<string>();
  private loadedSources = new Map<string, string>();
  private attempts = new Map<string, number>();
  private inFlight = 0;
  private completed = 0;
  private failedJobs: FailedJobInfo[] = [];
  private storeMutations = 0;
  private dirtyDecisions = false;
  private gateDirty = false;
  private stopRequested = false;
  private finished = false;
  private initialised = false;
  private scanChain: Promise<void> = Promise.resolve();
  private persistChain: Promise<void> = Promise.resolve();
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private untilDone: () => boolean = () => true;

  constructor(
    private readonly opts: {
      date: string;
      concurrency: number;
      limit?: number | null;
      events?: SessionEvents;
    }
  ) {}

  get pendingCount(): number {
    return this.normal.length + this.hn.length + this.inFlight;
  }

  get isIdle(): boolean {
    return this.normal.length + this.hn.length === 0 && this.inFlight === 0;
  }

  get completedCount(): number {
    return this.completed;
  }

  /** True once --limit completed assessments have been reached. */
  get limitReached(): boolean {
    return this.opts.limit != null && this.completed >= this.opts.limit;
  }

  getPendingJobs(): NormalizedJob[] {
    return [...this.normal, ...this.hn];
  }

  requestStop(): void {
    this.stopRequested = true;
  }

  /** Force-persist decisions and the seen-jobs store now. */
  async flush(): Promise<void> {
    await this.persist(true);
  }

  getDecisionCounts(): DecisionCounts {
    const counts: DecisionCounts = {
      seen: 0,
      reposted: 0,
      duplicates: 0,
      prefiltered: new Map(),
      candidates: this.pendingCount,
      assessed: 0,
    };
    for (const decision of Object.values(this.decisions)) {
      if (decision.kind === "assessed") {
        counts.assessed++;
      } else if (decision.kind === "prefiltered") {
        const key = decision.reason.startsWith("title keyword")
          ? "title keyword mismatch"
          : decision.reason;
        counts.prefiltered.set(key, (counts.prefiltered.get(key) ?? 0) + 1);
      } else if (decision.reason === "already seen") {
        counts.seen++;
      } else if (decision.reason === "reposted") {
        counts.reposted++;
      } else {
        counts.duplicates++;
      }
    }
    return counts;
  }

  /**
   * Scan the cache directory for new or re-fetched source files. Scans are
   * serialized; concurrent callers wait for the same pass. Never rejects —
   * errors are logged and swallowed so poll timers stay alive.
   */
  scan(): Promise<void> {
    const next = this.scanChain.then(() => this.doScan());
    this.scanChain = next.catch((err: unknown) => {
      console.error(`  WARNING: cache scan failed — ${(err as Error).message}`);
    });
    return this.scanChain;
  }

  private async doScan(): Promise<void> {
    if (!this.initialised) {
      this.decisions = await loadDecisions(this.opts.date);
      await initGateState();
      await ensureStateForMode(getGateMode());
      this.initialised = true;
    }
    const files = await listSourceFiles(this.opts.date);
    for (const file of files) {
      if (this.loadedSources.get(file.source) === file.fetchedAt) continue;
      this.loadedSources.set(file.source, file.fetchedAt);
      if (file.failed) {
        this.opts.events?.onScan?.({
          source: file.source,
          fetched: 0,
          candidates: 0,
          prefiltered: 0,
          skipped: 0,
          failed: true,
        });
        continue;
      }
      const admitted = this.admit(file.jobs);
      this.opts.events?.onScan?.({ source: file.source, fetched: file.jobs.length, ...admitted, failed: false });
    }
    await this.persist();
  }

  private admit(jobs: NormalizedJob[]): {
    candidates: number;
    prefiltered: number;
    skipped: number;
  } {
    let candidates = 0;
    let prefiltered = 0;
    let skipped = 0;

    for (const job of jobs) {
      const key = jobKeyOf(job);
      if (this.decisions[key]) continue;

      if (job.reposted) {
        this.decisions[key] = { kind: "skipped", reason: "reposted" };
        this.dirtyDecisions = true;
        skipped++;
        continue;
      }
      if (!isNewJob(job)) {
        this.decisions[key] = { kind: "skipped", reason: "already seen" };
        this.dirtyDecisions = true;
        skipped++;
        continue;
      }
      const fp = fingerprint(job);
      if ((fp !== null && this.pendingFingerprints.has(fp)) || isDuplicate(job)) {
        this.decisions[key] = { kind: "skipped", reason: "cross-board duplicate" };
        this.dirtyDecisions = true;
        skipped++;
        continue;
      }

      const { passed, skipped: filteredOut } = preFilter([job]);
      if (filteredOut.length > 0) {
        this.decisions[key] = { kind: "prefiltered", reason: filteredOut[0].reason };
        this.dirtyDecisions = true;
        markSeen(job, "low");
        this.storeMutations++;
        prefiltered++;
        continue;
      }

      if (fp !== null) this.pendingFingerprints.add(fp);
      this.enqueue(job);
      candidates++;
    }

    return { candidates, prefiltered, skipped };
  }

  private enqueue(job: NormalizedJob): void {
    if (job.source === "hackernews") {
      this.hn.push(job);
    } else {
      this.normal.push(job);
    }
  }

  private take(): NormalizedJob | null {
    if (this.normal.length > 0) return this.normal.shift() ?? null;
    if (this.hn.length > 0) return this.hn.shift() ?? null;
    return null;
  }

  /**
   * Runs the worker pool until `untilDone()` returns true while idle (after a
   * final verification scan), until the --limit cap is reached, or until
   * requestStop() is called (SIGINT). On stop, in-flight assessments finish
   * but queued work is left pending.
   */
  async run(untilDone: () => boolean): Promise<SessionSummary> {
    if (!this.initialised) {
      this.decisions = await loadDecisions(this.opts.date);
      await initGateState();
      await ensureStateForMode(getGateMode());
      this.initialised = true;
    }
    this.untilDone = untilDone;

    this.pollTimer = setInterval(() => {
      void this.scan();
    }, POLL_INTERVAL_MS);

    const workers = Array.from({ length: this.opts.concurrency }, () =>
      this.workerLoop()
    );
    // Attach handlers immediately so a worker crash is never an unhandled rejection.
    const workersDone = Promise.all(workers);

    while (!this.stopRequested) {
      if (this.limitReached) break;
      if (this.isIdle && this.untilDone()) {
        await this.scan();
        if (this.isIdle && this.untilDone()) break;
        continue;
      }
      await sleep(400);
    }
    this.finished = true;
    await workersDone;
    if (this.pollTimer) clearInterval(this.pollTimer);
    await this.persist(true);

    const promotion = maybePromote();
    await saveGateState();
    const mode = getGateMode();
    const gateNote = promotion.promoted
      ? `Gate PROMOTED: ${promotion.reason}`
      : mode === "eval"
        ? `Gate eval: ${promotion.reason}`
        : mode === "active"
          ? (gateReportLine() ?? undefined)
          : undefined;

    return this.summarize(gateNote);
  }

  private async workerLoop(): Promise<void> {
    while (!this.stopRequested && !this.finished) {
      if (this.opts.limit != null && this.completed + this.inFlight >= this.opts.limit) {
        return;
      }
      const job = this.take();
      if (!job) {
        await sleep(250);
        continue;
      }
      if (this.decisions[jobKeyOf(job)]) continue;
      await this.assessJob(job);
    }
  }

  private async assessJob(job: NormalizedJob): Promise<void> {
    const key = jobKeyOf(job);
    this.inFlight++;
    const mode = getGateMode();
    try {
      let verdict: GateVerdict | null = null;
      if (mode !== "off") {
        verdict = await gateJob(job);
        recordGateCall(verdict);
        this.gateDirty = true;
        this.opts.events?.onGate?.(job, verdict, mode);

        if (mode === "active" && !verdict.pass && !verdict.error) {
          markSeen(job, "low");
          this.storeMutations++;
          this.decisions[key] = {
            kind: "gated",
            gate: {
              model: verdict.model,
              p: verdict.p,
              roleClass: verdict.roleClass,
              threshold: verdict.threshold,
            },
            reason: `gate rejected (P=${verdict.p.toFixed(2)})`,
          };
          this.dirtyDecisions = true;
          return;
        }
      }

      const assessment = await assessFit(job);
      markSeen(job, assessment.fit);
      this.storeMutations++;
      this.decisions[key] = {
        kind: "assessed",
        fit: assessment.fit,
        score: assessment.score,
        reasons: assessment.reasons,
        redFlags: assessment.redFlags,
        assessedAt: new Date().toISOString(),
        roleClass: assessment.roleClass,
        dayToDayQuote: assessment.dayToDayQuote,
        job: { ...job, description: job.description.slice(0, 1500) },
        ...(verdict
          ? {
              gate: {
                model: verdict.model,
                p: verdict.p,
                roleClass: verdict.roleClass,
                threshold: verdict.threshold,
              },
            }
          : {}),
      };
      this.dirtyDecisions = true;
      this.completed++;
      if (verdict) recordEvalOutcome(verdict, assessment.fit, assessment.score, job);
      const fp = fingerprint(job);
      if (fp !== null) this.pendingFingerprints.delete(fp);
      this.opts.events?.onAssessed?.(job, assessment, this.completed, this.pendingCount);
    } catch (err) {
      const message = (err as Error).message;
      const attempts = (this.attempts.get(key) ?? 0) + 1;
      this.attempts.set(key, attempts);
      if (attempts >= MAX_ATTEMPTS_PER_JOB) {
        this.failedJobs.push({
          source: job.source,
          title: job.title,
          company: job.companyName,
          message,
        });
        const fp = fingerprint(job);
        if (fp !== null) this.pendingFingerprints.delete(fp);
        // Deliberately not recorded in decisions so a later session retries it.
      } else {
        this.enqueue(job);
      }
      this.opts.events?.onAssessmentError?.(job, message);
    } finally {
      this.inFlight--;
      await this.persist();
    }
  }

  /**
   * Serialized persistence: concurrent worker completions and cache scans all
   * funnel through one chain so two writes never race on the same temp file.
   */
  private persist(force = false): Promise<void> {
    const next = this.persistChain.then(() => this.doPersist(force));
    this.persistChain = next.catch(() => {});
    return next;
  }

  private async doPersist(force = false): Promise<void> {
    if (this.dirtyDecisions) {
      await saveDecisions(this.opts.date, this.decisions);
      this.dirtyDecisions = false;
    }
    if (this.gateDirty) {
      await saveGateState();
      this.gateDirty = false;
    }
    if (this.storeMutations > 0 && (force || this.storeMutations >= STORE_CHECKPOINT_EVERY)) {
      await saveStore();
      this.storeMutations = 0;
    }
  }

  private summarize(gateNote?: string): SessionSummary {
    const counts = { high: 0, medium: 0, low: 0 };
    for (const decision of Object.values(this.decisions)) {
      if (decision.kind === "assessed") counts[decision.fit]++;
    }
    return {
      completed: this.completed,
      pending: this.pendingCount,
      failedJobs: this.failedJobs,
      counts,
      gateNote,
    };
  }
}
