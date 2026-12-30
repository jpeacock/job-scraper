import { readFile, writeFile, rename, mkdir } from "node:fs/promises";
import { resolve, dirname } from "node:path";
import type { NormalizedJob } from "./types.js";

const PROJECT_ROOT = resolve(import.meta.dirname, "..");
const STATE_FILE = resolve(PROJECT_ROOT, "state", "gate-eval.json");
const DECISIONS_URL = "https://openrouter.ai/api/v1/decisions";
const GATE_TIMEOUT_MS = 15000;
const MIN_GOOD_JOBS_FOR_PROMOTION = 5;
const MAX_RECORDED_DROPS = 50;

const CONDENSED_PROFILE = `Candidate targets: (1) Forward Deployed Engineer, (2) CTO / VP Engineering at seed-Series B startups, (3) Director of Engineering with hands-on architecture and coding, (4) Founding Engineer / technical co-founder. Must involve hands-on technical work building software. Remote or Twin Cities hybrid, full-time. Not a match: sales/marketing/recruiting/ops-only, clinical/medical roles, pure research, TPM/PM/pre-sales, contract roles.`;

export type GateMode = "off" | "eval" | "active";

export interface GateVerdict {
  model: string;
  p: number;
  roleClass?: string;
  threshold: number;
  pass: boolean;
  error?: string;
}

interface DropRecord {
  date: string;
  title: string;
  company: string;
  fit: string;
  score: number;
  p: number;
}

interface GateEvalState {
  version: 1;
  mode: "eval" | "active";
  startedAt: string;
  promotedAt?: string;
  evalDays: number;
  totals: {
    gated: number;
    forwarded: number;
    rejected: number;
    errors: number;
    goodSeen: number;
    goodDropped: number;
  };
  drops: DropRecord[];
}

let state: GateEvalState | null = null;
let stateLoaded = false;

export function gateModel(): string {
  return process.env.GATE_MODEL?.trim() || "liquid/d1.3-ultra";
}

export function gateThreshold(): number {
  const raw = parseFloat(process.env.GATE_THRESHOLD ?? "");
  return Number.isFinite(raw) ? raw : 0.2;
}

function evalDays(): number {
  const raw = parseInt(process.env.GATE_EVAL_DAYS ?? "", 10);
  return Number.isFinite(raw) && raw > 0 ? raw : 7;
}

function freshState(mode: "eval" | "active"): GateEvalState {
  return {
    version: 1,
    mode,
    startedAt: new Date().toISOString(),
    evalDays: evalDays(),
    totals: { gated: 0, forwarded: 0, rejected: 0, errors: 0, goodSeen: 0, goodDropped: 0 },
    drops: [],
  };
}

export async function initGateState(): Promise<void> {
  if (stateLoaded) return;
  stateLoaded = true;
  try {
    const raw = await readFile(STATE_FILE, "utf-8");
    state = JSON.parse(raw) as GateEvalState;
  } catch {
    state = null;
  }
}

/**
 * Mode resolution:
 * - GATE_MODE=off always wins (kill switch)
 * - an existing state file drives eval → active transitions
 * - GATE_MODE=eval|active bootstraps a fresh state file when none exists
 * - otherwise off (today's behavior)
 */
export function getGateMode(): GateMode {
  const env = (process.env.GATE_MODE ?? "").trim().toLowerCase();
  if (env === "off") return "off";
  if (state) return state.mode;
  if (env === "eval" || env === "active") return env;
  return "off";
}

export async function ensureStateForMode(mode: GateMode): Promise<void> {
  if (mode !== "off" && !state) {
    state = freshState(mode);
    await saveGateState();
  }
}

export async function saveGateState(): Promise<void> {
  if (!state) return;
  await mkdir(dirname(STATE_FILE), { recursive: true });
  const tmp = STATE_FILE + ".tmp";
  await writeFile(tmp, JSON.stringify(state, null, 2), "utf-8");
  await rename(tmp, STATE_FILE);
}

export async function gateJob(job: NormalizedJob): Promise<GateVerdict> {
  const model = gateModel();
  const threshold = gateThreshold();

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), GATE_TIMEOUT_MS);
    const res = await fetch(DECISIONS_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${process.env.OPENROUTER_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model,
        state:
          `# Candidate\n${CONDENSED_PROFILE}\n\n# Posting\n` +
          `Title: ${job.title}\nCompany: ${job.companyName}\n` +
          `Comp: ${job.compensation || "n/a"}\n\n${job.description.slice(0, 9000)}`,
        questions: {
          is_target: {
            type: "noul",
            instructions:
              "The role described is plausibly a hands-on software engineering or engineering leadership role matching the candidate's target roles, based on the day-to-day work described.",
            criteria: { true: "Plausibly a match", false: "Not a match" },
          },
          role_class: {
            type: "choice",
            instructions: "Which best describes the day-to-day work?",
            criteria: {
              engineering_leadership: "Leads engineers while staying hands-on with code/architecture",
              hands_on_engineering: "Builds software as an individual contributor",
              engineering_adjacent: "Technical work not primarily building software (pre-sales, TPM, QA, support, analyst)",
              clinical: "Patient care or licensed medical work",
              non_technical: "Sales, marketing, recruiting, operations, finance, admin",
            },
          },
        },
      }),
      signal: controller.signal,
    });
    clearTimeout(timer);

    const json = await res.json();
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}: ${JSON.stringify(json).slice(0, 180)}`);
    }
    const answers = json.answers ?? json.result?.answers ?? json;
    const target = answers.is_target ?? {};
    const cls = answers.role_class ?? {};
    const p: number =
      typeof target.noul === "number" ? target.noul : target.probability ?? target.p ?? 0;
    return { model, threshold, p, roleClass: cls.choice, pass: p >= threshold };
  } catch (err) {
    // Fail open: a gate outage must never hide a candidate from the scorer.
    return { model, threshold, p: -1, pass: true, error: (err as Error).message };
  }
}

export function recordGateCall(verdict: GateVerdict): void {
  if (!state) return;
  state.totals.gated++;
  if (verdict.error) state.totals.errors++;
  else if (verdict.pass) state.totals.forwarded++;
  else state.totals.rejected++;
}

export function recordEvalOutcome(
  verdict: GateVerdict,
  fit: "high" | "medium" | "low",
  score: number,
  job: NormalizedJob
): void {
  if (!state || state.mode !== "eval" || fit === "low") return;
  state.totals.goodSeen++;
  if (!verdict.pass && !verdict.error) {
    state.totals.goodDropped++;
    if (state.drops.length < MAX_RECORDED_DROPS) {
      state.drops.push({
        date: new Date().toISOString().slice(0, 10),
        title: job.title,
        company: job.companyName,
        fit,
        score,
        p: verdict.p,
      });
    }
  }
}

/**
 * Promote eval → active only when the window has elapsed, at least
 * MIN_GOOD_JOBS_FOR_PROMOTION good jobs were observed, and the gate rejected
 * none of them. Any drop keeps it in eval forever (visible in reports).
 */
export function maybePromote(): { promoted: boolean; reason: string } {
  if (!state || state.mode !== "eval") return { promoted: false, reason: "" };
  const t = state.totals;
  if (t.goodDropped > 0) {
    return {
      promoted: false,
      reason: `${t.goodDropped} good job(s) would have been dropped — will not promote`,
    };
  }
  const days = (Date.now() - Date.parse(state.startedAt)) / 86400000;
  if (days < state.evalDays) {
    return { promoted: false, reason: `day ${Math.floor(days) + 1}/${state.evalDays}` };
  }
  if (t.goodSeen < MIN_GOOD_JOBS_FOR_PROMOTION) {
    return {
      promoted: false,
      reason: `only ${t.goodSeen}/${MIN_GOOD_JOBS_FOR_PROMOTION} good jobs observed — extending evaluation`,
    };
  }
  state.mode = "active";
  state.promotedAt = new Date().toISOString();
  return {
    promoted: true,
    reason: `promoted after ${Math.floor(days)} days: ${t.goodSeen} good jobs kept, 0 dropped`,
  };
}

export function gateReportLine(): string | null {
  const mode = getGateMode();
  if (mode === "off" || !state) return null;
  const t = state.totals;
  if (mode === "eval") {
    const days = Math.min(
      state.evalDays,
      Math.floor((Date.now() - Date.parse(state.startedAt)) / 86400000) + 1
    );
    return (
      `Gate eval (shadow): day ${days}/${state.evalDays} · ${t.gated} gated, ` +
      `${t.forwarded} forwarded · ${t.goodDropped} good jobs dropped (${t.goodSeen} seen)`
    );
  }
  return `Decision-model gate (${gateModel()}): ${t.rejected} rejected, ${t.forwarded} forwarded at P≥${gateThreshold()}`;
}
