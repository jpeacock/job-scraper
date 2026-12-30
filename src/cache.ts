import { readFile, writeFile, rename, mkdir, readdir } from "node:fs/promises";
import { resolve, dirname, join } from "node:path";
import type { NormalizedJob } from "./types.js";

const PROJECT_ROOT = resolve(import.meta.dirname, "..");
const CACHE_ROOT = resolve(PROJECT_ROOT, "cache");
const DECISIONS_FILE = "assessments.json";

export interface SourceCacheFile {
  source: string;
  fetchedAt: string;
  failed: boolean;
  error?: string;
  jobs: NormalizedJob[];
}

export interface GateInfo {
  model: string;
  p: number;
  roleClass?: string;
  threshold: number;
}

export type DecisionEntry =
  | {
      kind: "assessed";
      fit: "high" | "medium" | "low";
      score: number;
      reasons: string[];
      redFlags: string[];
      assessedAt: string;
      roleClass?: string;
      dayToDayQuote?: string;
      /** Job snapshot (description truncated) so reports survive source-board churn */
      job?: NormalizedJob;
      gate?: GateInfo;
    }
  | { kind: "prefiltered"; reason: string }
  | { kind: "skipped"; reason: "reposted" | "already seen" | "cross-board duplicate" }
  | { kind: "gated"; gate: GateInfo; reason: string };

export type DecisionsFile = Record<string, DecisionEntry>;

function dayDir(date: string): string {
  return resolve(CACHE_ROOT, date);
}

async function writeAtomic(filePath: string, content: string): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  const tmpFile = filePath + ".tmp";
  await writeFile(tmpFile, content, "utf-8");
  await rename(tmpFile, filePath);
}

export async function saveSourceJobs(
  date: string,
  source: string,
  jobs: NormalizedJob[]
): Promise<void> {
  const file: SourceCacheFile = {
    source,
    fetchedAt: new Date().toISOString(),
    failed: false,
    jobs,
  };
  await writeAtomic(
    resolve(dayDir(date), `${source}.json`),
    JSON.stringify(file, null, 2)
  );
}

export async function markSourceFailed(
  date: string,
  source: string,
  error: string
): Promise<void> {
  const file: SourceCacheFile = {
    source,
    fetchedAt: new Date().toISOString(),
    failed: true,
    error,
    jobs: [],
  };
  await writeAtomic(
    resolve(dayDir(date), `${source}.json`),
    JSON.stringify(file, null, 2)
  );
}

function isSourceCacheFile(value: unknown): value is SourceCacheFile {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as SourceCacheFile).source === "string" &&
    typeof (value as SourceCacheFile).fetchedAt === "string" &&
    Array.isArray((value as SourceCacheFile).jobs)
  );
}

export async function listSourceFiles(date: string): Promise<SourceCacheFile[]> {
  const dir = dayDir(date);
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }

  const files: SourceCacheFile[] = [];
  for (const name of names.sort()) {
    if (!name.endsWith(".json") || name === DECISIONS_FILE) continue;
    try {
      const parsed: unknown = JSON.parse(await readFile(join(dir, name), "utf-8"));
      if (isSourceCacheFile(parsed)) {
        files.push(parsed);
      } else {
        console.warn(`  WARNING: skipping malformed cache file cache/${date}/${name}`);
      }
    } catch (err) {
      console.warn(
        `  WARNING: could not read cache/${date}/${name} (${(err as Error).message})`
      );
    }
  }
  return files;
}

export async function loadDecisions(date: string): Promise<DecisionsFile> {
  try {
    const raw = await readFile(resolve(dayDir(date), DECISIONS_FILE), "utf-8");
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === "object" && parsed !== null) {
      return parsed as DecisionsFile;
    }
    return {};
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw err;
  }
}

export async function saveDecisions(
  date: string,
  decisions: DecisionsFile
): Promise<void> {
  await writeAtomic(
    resolve(dayDir(date), DECISIONS_FILE),
    JSON.stringify(decisions, null, 2)
  );
}
