import { writeFile, mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import type { AssessedJob } from "./types.js";

const PROJECT_ROOT = resolve(import.meta.dirname, "..");
const REPORTS_DIR = resolve(PROJECT_ROOT, "reports");

export interface SourceSummaryEntry {
  name: string;
  fetched: number;
  failed: boolean;
}

export interface ReportData {
  date: string;
  sourceSummaries: SourceSummaryEntry[];
  assessed: AssessedJob[];
  skippedSeen: number;
  skippedReposted: number;
  skippedDuplicates: number;
  prefilteredReasons: string[];
  gatedOut?: number;
  gateLine?: string;
  progressNote?: string;
}

function formatCompanySize(raw: string): string {
  if (!raw) return "—";
  return `${raw.replace("SIZE_", "").replace(/_/g, "–")} employees`;
}

function formatDate(ts: number): string {
  return new Date(ts * 1000).toLocaleDateString("en-US", {
    year: "numeric",
    month: "short",
    day: "numeric",
  });
}

/** Short single-line excerpt of a job description, for email/report scope context. */
export function descriptionExcerpt(text: string, maxLen = 240): string {
  const clean = text
    .replace(/[*_]{1,2}/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (clean.length <= maxLen) return clean;
  const cut = clean.slice(0, maxLen);
  const lastSpace = cut.lastIndexOf(" ");
  return `${cut.slice(0, lastSpace > 0 ? lastSpace : maxLen)}…`;
}

function renderJobSection(assessed: AssessedJob): string {
  const { job, assessment } = assessed;
  const lines: string[] = [];

  lines.push(`### ${job.title}`);
  lines.push(``);
  lines.push(`| Field | Value |`);
  lines.push(`|-------|-------|`);
  lines.push(
    `| **Company** | ${job.companyName}${job.companyHighConcept ? ` — *${job.companyHighConcept}*` : ""} |`
  );
  lines.push(`| **Source** | ${job.source} |`);
  lines.push(`| **Size** | ${formatCompanySize(job.companySize)} |`);
  lines.push(
    `| **Compensation** | ${job.compensation || "—"}${job.equity ? ` + ${job.equity} equity` : ""} |`
  );
  lines.push(`| **Type** | ${job.jobType || "—"} |`);
  lines.push(
    `| **Location** | ${job.locationNames.length > 0 ? job.locationNames.join(", ") : "—"}${job.remoteKind ? ` (${job.remoteKind.replace(/_/g, " ").toLowerCase()})` : ""} |`
  );
  lines.push(`| **Posted** | ${formatDate(job.liveStartAt)} |`);
  if (job.badges.length > 0) {
    lines.push(`| **Badges** | ${job.badges.join(", ")} |`);
  }
  if (job.url) {
    lines.push(`| **Link** | [View posting](${job.url}) |`);
  }
  lines.push(``);
  lines.push(`**Fit Score:** ${assessment.score}/100`);
  lines.push(``);

  const scope = assessment.dayToDayQuote || descriptionExcerpt(job.description);
  if (scope) {
    lines.push(`**What you'd do:** ${scope}`);
    lines.push(``);
  }

  if (assessment.reasons.length > 0) {
    lines.push(`**Why it matches:**`);
    for (const r of assessment.reasons) {
      lines.push(`- ${r}`);
    }
    lines.push(``);
  }

  if (assessment.redFlags.length > 0) {
    lines.push(`**Red flags:**`);
    for (const f of assessment.redFlags) {
      lines.push(`- ⚠ ${f}`);
    }
    lines.push(``);
  }

  lines.push(`---`);
  lines.push(``);
  return lines.join("\n");
}

export async function writeReport(data: ReportData): Promise<string> {
  const high = data.assessed.filter((a) => a.assessment.fit === "high");
  const medium = data.assessed.filter((a) => a.assessment.fit === "medium");
  const low = data.assessed.filter((a) => a.assessment.fit === "low");

  high.sort((a, b) => b.assessment.score - a.assessment.score);
  medium.sort((a, b) => b.assessment.score - a.assessment.score);

  const lines: string[] = [];

  lines.push(`# Daily Job Report — ${data.date}`);
  lines.push(``);
  lines.push(`## Summary`);
  lines.push(``);
  if (data.progressNote) {
    lines.push(`> ${data.progressNote}`);
    lines.push(``);
  }
  lines.push(`- **Sources:**`);
  for (const s of data.sourceSummaries) {
    lines.push(
      `  - ${s.name}: ${s.failed ? "FAILED (fetch error)" : `${s.fetched} fetched`}`
    );
  }
  lines.push(`- **Already seen (skipped):** ${data.skippedSeen}`);
  lines.push(`- **Reposted (skipped):** ${data.skippedReposted}`);
  lines.push(`- **Cross-board duplicates (skipped):** ${data.skippedDuplicates}`);
  lines.push(`- **Pre-filtered (deterministic skip):** ${data.prefilteredReasons.length}`);
  const breakdown = new Map<string, number>();
  for (const reason of data.prefilteredReasons) {
    const key = reason.startsWith("title keyword") ? "title keyword mismatch" : reason;
    breakdown.set(key, (breakdown.get(key) ?? 0) + 1);
  }
  for (const [reason, count] of [...breakdown.entries()].sort((a, b) => b[1] - a[1])) {
    lines.push(`  - ${reason}: ${count}`);
  }
  if (data.gatedOut) {
    lines.push(`- **Gated out (decision model):** ${data.gatedOut}`);
  }
  lines.push(`- **Assessed:** ${data.assessed.length}`);
  lines.push(`- **High fit:** ${high.length}`);
  lines.push(`- **Medium fit:** ${medium.length}`);
  lines.push(`- **Low fit (excluded):** ${low.length}`);
  if (data.gateLine) {
    lines.push(`- **Gate:** ${data.gateLine}`);
  }
  lines.push(``);

  if (high.length === 0 && medium.length === 0) {
    lines.push(`*No high or medium fit jobs found today.*`);
    lines.push(``);
  }

  if (high.length > 0) {
    lines.push(`## High Fit`);
    lines.push(``);
    for (const a of high) {
      lines.push(renderJobSection(a));
    }
  }

  if (medium.length > 0) {
    lines.push(`## Medium Fit`);
    lines.push(``);
    for (const a of medium) {
      lines.push(renderJobSection(a));
    }
  }

  await mkdir(REPORTS_DIR, { recursive: true });
  const filePath = resolve(REPORTS_DIR, `${data.date}.md`);
  await writeFile(filePath, lines.join("\n"), "utf-8");
  return filePath;
}
