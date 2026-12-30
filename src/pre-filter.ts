import type { NormalizedJob } from "./types.js";
import { ROLE_KEYWORD_RE } from "./sources/hacker-news.js";

const MAX_AGE_DAYS = 14;
const MIN_SALARY_K = 170;

const HN_MIN_DESCRIPTION_LENGTH = 200;

const US_LOCATION_RE =
  /\b(united states|usa|u\.s\.|us only|us-based|us based|north america|america|nyc|new york|san francisco|bay area|silicon valley|seattle|austin|boston|chicago|denver|los angeles|portland|boulder|remote)\b/i;

const SKIP_TITLE_KEYWORDS = [
  "mobile",
  "ios",
  "android",
  "swift",
  "kotlin",
  "react native",
  "flutter",
  "scrum master",
  "agile coach",
  "data analyst",
  "data scientist",
  "machine learning engineer",
  "devops engineer",
  "sre",
  "site reliability",
  "qa ",
  "quality assurance",
  "test engineer",
  "security engineer",
  "cybersecurity",
  "blockchain",
  "web3",
  "solidity",
  "smart contract",
  "game engineer",
  "game developer",
  "unity",
  "unreal",
  "embedded",
  "firmware",
  "hardware",
  "mechanical",
  "electrical engineer",
  "sales representative",
  "account executive",
  "recruiter",
  "marketing manager",
  "product marketing",
  "graphic designer",
  "ux researcher",
  "content writer",
  "copywriter",
  "customer success",
  "customer support",
  "java developer",
  "java engineer",
  ".net developer",
  ".net engineer",
  "c# developer",
  "c++ developer",
  "scala developer",
  "erlang",
  "haskell",
  "rust engineer",
  "go engineer",
  "golang",
  "clinical",
  "physician",
  "clinician",
  "nurse",
  "psychiatrist",
  "psychologist",
  "therapist",
  "surgeon",
  "pharmacist",
  "dentist",
  "veterinarian",
  "medical director",
];

const SKIP_ROLE_TYPES = [
  "Mobile Developer",
  "Data Scientist",
  "Designer",
  "DevOps Engineer",
  "QA Engineer",
  "Sales",
  "Marketing",
  "Recruiter",
  "Customer Success",
];

const SKIP_COMPANY_SIZES = [
  //"SIZE_1001_5000",
  "SIZE_5001_10000",
  "SIZE_10001_PLUS",
  "SIZE_10001",
];

export interface FilterResult {
  job: NormalizedJob;
  reason: string;
}

/**
 * Extracts an annual salary range from a compensation string. Handles
 * "$130K – $180K", "USD 121,700–152,100", "$85.4K–$183.7K/year", and bare
 * "170-200" shorthand. Non-annual (hourly/weekly/monthly) strings and
 * 401(k) mentions are ignored.
 */
function parseSalaryRange(comp: string): { min: number; max: number } | null {
  if (!comp || /\b(hour|hr|weekly|week|month)\b/i.test(comp)) return null;

  const values: number[] = [];
  for (const match of comp.matchAll(
    /(?:\$|usd\s*)?(\d{1,3}(?:,\d{3})+|\d+(?:\.\d+)?)(k)?/gi
  )) {
    let num = parseFloat(match[1].replace(/,/g, ""));
    if (num === 401) continue;
    if (num < 1000 && (match[2] || num >= 40)) {
      num *= 1000;
    }
    if (num >= 30000 && num <= 2000000) values.push(num);
  }
  if (values.length === 0) return null;
  return { min: Math.min(...values), max: Math.max(...values) };
}

function daysSincePosted(liveStartAt: number): number {
  const now = Date.now() / 1000;
  return Math.floor((now - liveStartAt) / 86400);
}

export function preFilter(jobs: NormalizedJob[]): {
  passed: NormalizedJob[];
  skipped: FilterResult[];
} {
  const passed: NormalizedJob[] = [];
  const skipped: FilterResult[] = [];

  for (const job of jobs) {
    const reason = getSkipReason(job);
    if (reason) {
      skipped.push({ job, reason });
    } else {
      passed.push(job);
    }
  }

  return { passed, skipped };
}

function hnSkipReason(job: NormalizedJob): string | null {
  const title = job.title.trim();
  if (!title || /^untitled hn posting$/i.test(title)) {
    return "HN: unparseable title";
  }
  if (!ROLE_KEYWORD_RE.test(title)) {
    return "HN: no role keyword in title";
  }
  if (job.description.length < HN_MIN_DESCRIPTION_LENGTH) {
    return "HN: description too short";
  }
  const isRemote = job.remote || /\bremote\b/i.test(title);
  const locationText = [title, ...job.locationNames].join(" ");
  if (!isRemote && !US_LOCATION_RE.test(locationText)) {
    return "HN: no remote/US indicator";
  }
  return null;
}

function getSkipReason(job: NormalizedJob): string | null {
  if (job.source === "hackernews") {
    const hnReason = hnSkipReason(job);
    if (hnReason) return hnReason;
  }

  const age = daysSincePosted(job.liveStartAt);
  if (age > MAX_AGE_DAYS) {
    return `too old (${age} days)`;
  }

  if (job.jobType === "contract") {
    return "contract role";
  }

  const salary = parseSalaryRange(job.compensation);
  if (salary && salary.max < MIN_SALARY_K) {
    return `salary too low (max $${salary.max}K)`;
  }

  const titleLower = job.title.toLowerCase();
  for (const keyword of SKIP_TITLE_KEYWORDS) {
    if (titleLower.includes(keyword)) {
      return `title keyword: "${keyword}"`;
    }
  }

  const roleLower = job.primaryRoleTitle.toLowerCase();
  for (const role of SKIP_ROLE_TYPES) {
    if (roleLower === role.toLowerCase()) {
      return `role type: ${role}`;
    }
  }

  if (SKIP_COMPANY_SIZES.includes(job.companySize)) {
    return `company too large (${job.companySize.replace("SIZE_", "").replace(/_/g, "-")})`;
  }

  return null;
}
