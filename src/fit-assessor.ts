import OpenAI from "openai";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { NormalizedJob, FitAssessment, RoleClass } from "./types.js";

const PROJECT_ROOT = resolve(import.meta.dirname, "..");
const DEFAULT_MODEL = "moonshotai/kimi-k3.2-flash";
// Generous: thinking models spend output tokens on reasoning before the JSON;
// truncation turns into a parse failure and (worse) a wrongly-hidden job.
const MAX_TOKENS = 16384;

let candidateProfile: string | null = null;
let client: OpenAI | null = null;

/** Overridable per-call (fixture harness) or via ASSESS_MODEL env. */
function getModel(override?: string): string {
  return override || process.env.ASSESS_MODEL?.trim() || DEFAULT_MODEL;
}

async function getCandidateProfile(): Promise<string> {
  if (!candidateProfile) {
    candidateProfile = await readFile(
      resolve(PROJECT_ROOT, "candidate-profile.md"),
      "utf-8"
    );
  }
  return candidateProfile;
}

function getClient(): OpenAI {
  if (!client) {
    client = new OpenAI({
      baseURL: "https://openrouter.ai/api/v1",
      apiKey: process.env.OPENROUTER_API_KEY,
      defaultHeaders: {
        "X-Title": "Wellfound Job Scraper",
      },
    });
  }
  return client;
}

function formatCompanySize(raw: string): string {
  if (!raw) return "Not specified";
  return `${raw.replace("SIZE_", "").replace(/_/g, "-")} employees`;
}

function formatJobForAssessment(job: NormalizedJob): string {
  return [
    `## Job Posting`,
    `**Source:** ${job.source}`,
    `**Title:** ${job.title}`,
    `**Company:** ${job.companyName}`,
    `**Company Description:** ${job.companyHighConcept || "Not specified"}`,
    `**Company Size:** ${formatCompanySize(job.companySize)}`,
    `**Role Type:** ${job.primaryRoleTitle || "Not specified"}`,
    `**Job Type:** ${job.jobType || "Not specified"}`,
    `**Compensation:** ${job.compensation || "Not specified"}`,
    job.equity ? `**Equity:** ${job.equity}` : null,
    `**Remote:** ${job.remote ? "Yes" : "No"}${job.remoteKind ? ` (${job.remoteKind.replace(/_/g, " ").toLowerCase()})` : ""}`,
    `**Locations:** ${job.locationNames.length > 0 ? job.locationNames.join(", ") : "Not specified"}`,
    job.acceptedRemoteLocationNames.length > 0
      ? `**Remote Locations Accepted:** ${job.acceptedRemoteLocationNames.join(", ")}`
      : null,
    `**Badges:** ${job.badges.join(", ") || "None"}`,
    ``,
    `### Full Description`,
    job.description,
  ]
    .filter(Boolean)
    .join("\n");
}

const SYSTEM_PROMPT = `You are a meticulous, skeptical job-posting screener. You evaluate one job posting against one candidate's profile. Work in two phases, in this order.

## Phase 1 — Classify the role

Determine what the person in this role will actually spend their time doing day-to-day, using evidence from the posting itself. Never judge by title, company, industry, or buzzwords — titles like "AI Lead", "Head of AI", or "Forward Deployed" can be engineering, clinical, sales, or operations roles; only the described work settles it.

Set "roleClass" to exactly one of:
- "engineering_leadership": leads engineers and/or architecture while staying hands-on with code or systems design
- "hands_on_engineering": builds and ships software as an individual contributor (includes forward-deployed and client-facing engineering)
- "engineering_adjacent": technical work that is not primarily building software — pre-sales/solutions architect, sales engineer, TPM/PM, QA, support, analyst, academic research
- "clinical": patient care, clinical practice, or licensed medical work (physician, nurse, therapist, pharmacist)
- "non_technical": sales, marketing, recruiting, operations, finance, legal, HR, administration

Also set "dayToDayQuote": a short verbatim quote (max ~40 words) from the posting that best reveals the day-to-day work.

## Phase 2 — Score against the profile

Hard rules:
1. If roleClass is anything other than "engineering_leadership" or "hands_on_engineering", fit MUST be "low", with the classification as the first reason.
2. Apply the profile's auto-skip rules strictly.
3. Precision over recall: a false positive wastes the candidate's time; a false negative is recoverable. Missing salary is acceptable (founder and CTO roles often omit it) — missing evidence of actual engineering work is not: when the posting never describes building software, score low.

Scoring bands:
- "high" (70-100): clear match to a profile Target Role plus 4+ of the Sample High-Match Posting Signals
- "medium" (40-69): plausible Target Role match, 2-3 signals, no auto-skip triggers
- "low" (1-39): everything else

Guard against halo effects: a prestigious company, an exciting domain (healthtech, AI), or a high salary must never raise the score unless the work itself matches a Target Role.

Return ONLY valid JSON with exactly these keys:
{"roleClass": "engineering_leadership" | "hands_on_engineering" | "engineering_adjacent" | "clinical" | "non_technical", "dayToDayQuote": "...", "fit": "high" | "medium" | "low", "score": <number 1-100>, "reasons": ["..."], "redFlags": ["..."]}`;

const VALID_ROLE_CLASSES: RoleClass[] = [
  "engineering_leadership",
  "hands_on_engineering",
  "engineering_adjacent",
  "clinical",
  "non_technical",
];

export async function assessFit(
  job: NormalizedJob,
  opts?: { model?: string }
): Promise<FitAssessment> {
  const profile = await getCandidateProfile();
  const jobText = formatJobForAssessment(job);

  const response = await getClient().chat.completions.create({
    model: getModel(opts?.model),
    max_tokens: MAX_TOKENS,
    messages: [
      {
        role: "system",
        content: SYSTEM_PROMPT,
      },
      {
        role: "user",
        content: `# Candidate Profile\n\n${profile}\n\n---\n\n${jobText}`,
      },
    ],
  });

  const text = response.choices[0]?.message?.content ?? "";

  const jsonMatch = text.match(/\{[\s\S]*\}/);
  if (!jsonMatch) {
    throw new Error(
      `assessment response contained no JSON (${text.length} chars, ` +
        `likely truncated or non-JSON output)`
    );
  }

  const parsed = JSON.parse(jsonMatch[0]) as FitAssessment;

  if (!["high", "medium", "low"].includes(parsed.fit)) {
    parsed.fit = "low";
  }
  if (typeof parsed.score !== "number") {
    parsed.score = 0;
  }
  if (!Array.isArray(parsed.reasons)) {
    parsed.reasons = [];
  }
  if (!Array.isArray(parsed.redFlags)) {
    parsed.redFlags = [];
  }
  if (!VALID_ROLE_CLASSES.includes(parsed.roleClass as RoleClass)) {
    parsed.roleClass = undefined;
  }
  if (typeof parsed.dayToDayQuote !== "string") {
    parsed.dayToDayQuote = undefined;
  }

  return parsed;
}
