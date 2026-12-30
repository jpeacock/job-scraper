import type { JobSource, NormalizedJob } from "../types.js";
import { htmlToText } from "./text-utils.js";

const ALGOLIA_BASE = "https://hn.algolia.com/api/v1";
const MIN_DESCRIPTION_LENGTH = 100;

interface AlgoliaHit {
  objectID: string;
  title: string | null;
  created_at: string | null;
}

interface AlgoliaItem {
  id: number;
  author: string | null;
  text: string | null;
  created_at: string;
  children: AlgoliaItem[] | null;
}

export const ROLE_KEYWORD_RE =
  /(engineer|engineering|developer|programmer|scientist|manager|architect|designer|analyst|lead|director|head of|founder|devops|sre|security|research|ops\b|data\b)/i;

const REMOTE_RE = /\b(remote|anywhere|worldwide|distributed)\b/i;
const CONTRACT_RE = /\b(contract|contractor|freelance|freelancer)\b/i;
const ONSITE_TOKEN_RE = /^(remote|onsite|on-site|hybrid|visa|no visa|us only)$/i;

/**
 * Find the most recent "Ask HN: Who is hiring?" thread. These are posted
 * monthly by the `whoishiring` account.
 */
async function findHiringThreadId(): Promise<number> {
  const res = await fetch(
    `${ALGOLIA_BASE}/search_by_date?tags=story,author_whoishiring&hitsPerPage=12`
  );
  if (!res.ok) {
    throw new Error(`HN story search failed (HTTP ${res.status})`);
  }
  const data = (await res.json()) as { hits: AlgoliaHit[] };
  const thread = data.hits.find(
    (h) => h.title && /^ask hn: who is hiring\?/i.test(h.title)
  );
  if (!thread) {
    throw new Error("Could not find a recent 'Who is hiring?' thread");
  }
  return parseInt(thread.objectID, 10);
}

async function fetchThreadComments(threadId: number): Promise<AlgoliaItem[]> {
  const res = await fetch(`${ALGOLIA_BASE}/items/${threadId}`);
  if (!res.ok) {
    throw new Error(`HN thread fetch failed (HTTP ${res.status})`);
  }
  const story = (await res.json()) as AlgoliaItem;
  // Top-level comments are the job posts; nested children are discussion replies.
  return (story.children ?? []).filter((c) => c.text);
}

interface ParsedHeader {
  company: string;
  title: string;
  locationTokens: string[];
}

/**
 * HN convention (loosely followed): the first line is
 * "Company | Location | REMOTE | Title" or "Company: Title".
 */
function parseHeader(firstLine: string): ParsedHeader {
  let company = "";
  let title = "";
  let locationTokens: string[] = [];

  if (firstLine.includes("|")) {
    const tokens = firstLine
      .split("|")
      .map((t) => t.trim())
      .filter(Boolean);
    if (tokens.length > 0) {
      company = tokens[0];
      const roleToken = tokens.find((t, i) => i > 0 && ROLE_KEYWORD_RE.test(t));
      title = roleToken ?? tokens[tokens.length - 1];
      locationTokens = tokens
        .slice(1)
        .filter((t) => t !== title && !ONSITE_TOKEN_RE.test(t) && t.length < 60);
    }
  } else if (firstLine.includes(":")) {
    const colonIdx = firstLine.indexOf(":");
    company = firstLine.slice(0, colonIdx).trim();
    title = firstLine.slice(colonIdx + 1).trim();
  } else {
    title = firstLine;
  }

  return {
    company: company.replace(/[^a-zA-Z0-9 &.'-]/g, "").trim(),
    title: title.slice(0, 120).trim(),
    locationTokens,
  };
}

function commentToJob(comment: AlgoliaItem): NormalizedJob | null {
  const text = htmlToText(comment.text ?? "");
  if (text.length < MIN_DESCRIPTION_LENGTH) {
    return null;
  }

  const firstLine = text.split("\n")[0].trim();
  const { company, title, locationTokens } = parseHeader(firstLine);
  const remote = REMOTE_RE.test(firstLine) || REMOTE_RE.test(text.slice(0, 500));
  const jobType = CONTRACT_RE.test(firstLine) ? "contract" : "";

  return {
    id: String(comment.id),
    title: title || "Untitled HN posting",
    description: text,
    compensation: "",
    equity: null,
    jobType,
    remote,
    remoteKind: remote ? "REMOTE" : "",
    locationNames: locationTokens,
    acceptedRemoteLocationNames: [],
    primaryRoleTitle: "",
    slug: "",
    reposted: false,
    liveStartAt: Math.floor(Date.parse(comment.created_at) / 1000),
    companyName: company || "Unknown",
    companySlug: "",
    companySize: "",
    companyHighConcept: "",
    badges: [],
    source: "hackernews",
    url: `https://news.ycombinator.com/item?id=${comment.id}`,
  };
}

export function createHackerNewsSource(): JobSource {
  return {
    name: "hackernews",
    fetchJobs: async () => {
      const threadId = await findHiringThreadId();
      const comments = await fetchThreadComments(threadId);
      console.log(
        `  Found ${comments.length} comments in thread ${threadId} (https://news.ycombinator.com/item?id=${threadId})`
      );
      const jobs = comments
        .map(commentToJob)
        .filter((j): j is NormalizedJob => j !== null);
      console.log(`  Parsed ${jobs.length} job postings`);
      return jobs;
    },
  };
}
