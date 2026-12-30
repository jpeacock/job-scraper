import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { JobSource } from "../types.js";
import { fetchAllJobs } from "../wellfound-client.js";
import { isSeenJobId } from "../job-store.js";

const PROJECT_ROOT = resolve(import.meta.dirname, "..", "..");

async function loadCookie(): Promise<string | null> {
  const cookieFile = resolve(PROJECT_ROOT, "cookie.txt");
  try {
    const raw = await readFile(cookieFile, "utf-8");
    if (!raw.trim()) {
      throw new Error("cookie.txt is empty");
    }
    return raw.trim();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      console.error(
        "  WARNING: cookie.txt not found — skipping Wellfound.\n" +
          "    To re-enable: paste your full Wellfound cookie string into:\n" +
          `      ${cookieFile}\n` +
          "    (See README for instructions.)"
      );
    } else {
      console.error(`  WARNING: could not read cookie.txt (${(err as Error).message}) — skipping Wellfound.`);
    }
    return null;
  }
}

/**
 * Returns null (with a logged warning) when the Wellfound cookie is missing,
 * so the scraper can continue with the other sources.
 */
export async function createWellfoundSource(): Promise<JobSource | null> {
  const cookie = await loadCookie();
  if (!cookie) {
    return null;
  }
  return {
    name: "wellfound",
    fetchJobs: () =>
      fetchAllJobs({
        cookie,
        // Raw Wellfound IDs are prefixed with the source name in the store
        isSeenJob: (jobId) => isSeenJobId("wellfound", jobId),
      }),
  };
}
