import { readFile, writeFile, rename, mkdir } from "node:fs/promises";
import { resolve, dirname } from "node:path";
import type { NormalizedJob, SeenJobsFile, SeenJobsFileV1, SeenJobEntry } from "./types.js";

const PROJECT_ROOT = resolve(import.meta.dirname, "..");
const STATE_FILE = resolve(PROJECT_ROOT, "state", "seen-job-ids.json");

let jobs: Record<string, SeenJobEntry> = {};
let fingerprints: Record<string, string> = {};

function isV2Store(value: unknown): value is SeenJobsFile {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { version?: unknown }).version === 2
  );
}

export async function loadStore(): Promise<void> {
  try {
    const raw = await readFile(STATE_FILE, "utf-8");
    const parsed: unknown = JSON.parse(raw);

    if (isV2Store(parsed)) {
      jobs = parsed.jobs ?? {};
      fingerprints = parsed.fingerprints ?? {};
    } else {
      // v1: flat map of raw Wellfound job IDs — migrate to prefixed keys
      const legacy = parsed as SeenJobsFileV1;
      console.log("  Migrating seen-jobs store to v2 (source-prefixed keys)...");
      jobs = {};
      for (const [id, entry] of Object.entries(legacy)) {
        jobs[`wellfound:${id}`] = entry;
      }
      fingerprints = {};
    }
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      jobs = {};
      fingerprints = {};
    } else {
      throw err;
    }
  }
}

export async function saveStore(): Promise<void> {
  await mkdir(dirname(STATE_FILE), { recursive: true });
  const store: SeenJobsFile = { version: 2, jobs, fingerprints };
  const tmpFile = STATE_FILE + ".tmp";
  await writeFile(tmpFile, JSON.stringify(store, null, 2), "utf-8");
  await rename(tmpFile, STATE_FILE);
}

function jobKey(source: string, id: string): string {
  return `${source}:${id}`;
}

export function isNewJob(job: NormalizedJob): boolean {
  if (jobs[jobKey(job.source, job.id)]) return false;
  if (job.reposted) return false;
  return true;
}

/**
 * True when an equivalent job from a different board was already recorded.
 * Matches on a normalized company+title fingerprint, so minor differences in
 * casing, punctuation, and spacing across boards still match.
 */
export function isDuplicate(job: NormalizedJob): boolean {
  const fp = fingerprint(job);
  if (!fp) return false;
  const existingKey = fingerprints[fp];
  return !!existingKey && existingKey !== jobKey(job.source, job.id);
}

export function fingerprint(job: NormalizedJob): string | null {
  if (!job.companyName || /^(unknown|n\/a)$/i.test(job.companyName)) {
    return null;
  }
  const normalize = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
  const company = normalize(job.companyName);
  const title = normalize(job.title);
  if (!company || !title) return null;
  return `${company}::${title}`;
}

export function markSeen(
  job: NormalizedJob,
  fit: "high" | "medium" | "low"
): void {
  const entry: SeenJobEntry = {
    firstSeenAt: new Date().toISOString(),
    liveStartAt: job.liveStartAt,
    assessedAt: new Date().toISOString(),
    fit,
  };
  const key = jobKey(job.source, job.id);
  jobs[key] = entry;

  const fp = fingerprint(job);
  if (fp && !fingerprints[fp]) {
    fingerprints[fp] = key;
  }
}

export function isSeenJobId(source: string, jobId: string): boolean {
  return !!jobs[jobKey(source, jobId)];
}

export function getSeenCount(): number {
  return Object.keys(jobs).length;
}
