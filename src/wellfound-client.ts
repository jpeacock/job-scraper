import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { chromium, type BrowserContext, type Page } from "playwright";
import type {
  WellfoundGraphQLResponse,
  StartupSearchResult,
  PromotedResult,
  NormalizedJob,
  GraphQLPayload,
  JobListing,
} from "./types.js";

const GRAPHQL_URL = "https://wellfound.com/graphql";
const PROJECT_ROOT = resolve(import.meta.dirname, "..");

interface CookieParam {
  name: string;
  value: string;
  domain: string;
  path: string;
}

function parseCookieString(raw: string): CookieParam[] {
  return raw.split(";").map((pair) => {
    const eqIdx = pair.indexOf("=");
    const name = pair.slice(0, eqIdx).trim();
    const value = pair.slice(eqIdx + 1).trim();
    return { name, value, domain: ".wellfound.com", path: "/" };
  });
}

function allSeenOrReposted(
  jobs: NormalizedJob[],
  isSeenJob?: (jobId: string) => boolean
): boolean {
  if (!isSeenJob || jobs.length === 0) return false;
  return jobs.every((job) => job.reposted || isSeenJob(job.id));
}

function normalizeJob(
  listing: JobListing,
  startup: StartupSearchResult
): NormalizedJob {
  return {
    id: listing.id,
    title: listing.title,
    description: listing.description,
    compensation: listing.compensation,
    equity: listing.equity,
    jobType: listing.jobType,
    remote: listing.remote,
    remoteKind: listing.remoteConfig.kind,
    locationNames: listing.locationNames,
    acceptedRemoteLocationNames: listing.acceptedRemoteLocationNames,
    primaryRoleTitle: listing.primaryRoleTitle,
    slug: listing.slug,
    reposted: listing.reposted,
    liveStartAt: listing.liveStartAt,
    companyName: startup.name,
    companySlug: startup.slug,
    companySize: startup.companySize,
    companyHighConcept: startup.highConcept,
    badges: startup.badges.map((b) => b.label),
    source: "wellfound",
    url: listing.slug
      ? `https://wellfound.com/jobs?from=email&job_listing_slug=${listing.id}-${listing.slug}`
      : null,
  };
}

function extractJobsFromResponse(
  response: WellfoundGraphQLResponse
): NormalizedJob[] {
  const jobs: NormalizedJob[] = [];
  const edges = response.data.talent.jobSearchResults.startups.edges;
  let skippedResults = 0;

  for (const edge of edges) {
    const startup =
      edge.node.__typename === "PromotedResult"
        ? (edge.node as PromotedResult).promotedStartup
        : (edge.node as StartupSearchResult);

    // Wellfound can include result nodes without highlighted listings. These
    // nodes do not contain a job that this search can assess, so ignore them
    // instead of failing the complete source fetch.
    if (!startup || !Array.isArray(startup.highlightedJobListings)) {
      skippedResults++;
      continue;
    }

    for (const listing of startup.highlightedJobListings) {
      jobs.push(normalizeJob(listing, startup));
    }
  }

  if (skippedResults > 0) {
    console.warn(
      `  Skipped ${skippedResults} Wellfound result node(s) without highlighted job listings.`
    );
  }

  return jobs;
}

function isJobSearchRequest(request: {
  url: () => string;
  method: () => string;
  postData: () => string | null;
}): boolean {
  if (request.url() !== GRAPHQL_URL || request.method() !== "POST") {
    return false;
  }
  try {
    const body = JSON.parse(request.postData() ?? "{}");
    return body.operationName === "JobSearchResultsX";
  } catch {
    return false;
  }
}

export interface FetchOptions {
  cookie: string;
  isSeenJob?: (jobId: string) => boolean;
}

export async function fetchAllJobs({ cookie, isSeenJob }: FetchOptions): Promise<NormalizedJob[]> {
  const payloadRaw = await readFile(
    resolve(PROJECT_ROOT, "payload.json"),
    "utf-8"
  );
  const basePayload: GraphQLPayload = JSON.parse(payloadRaw);
  const cookies = parseCookieString(cookie);

  console.log("  Launching browser...");
  const browser = await chromium.launch({ headless: false });
  const context: BrowserContext = await browser.newContext();
  await context.addCookies(cookies);

  const page: Page = await context.newPage();

  try {
    // Observe the request and response while navigation runs. Promise.all
    // attaches rejection handlers to every operation immediately, so closing
    // the page after any one failure cannot create an unhandled rejection.
    const [jobSearchRequest, page1Response] = await Promise.all([
      page.waitForRequest(
        (request) => isJobSearchRequest(request),
        { timeout: 90000 }
      ),
      page.waitForResponse(
        (response) => isJobSearchRequest(response.request()),
        { timeout: 90000 }
      ),
      (async () => {
        console.log("  Navigating to wellfound.com/jobs...");
        try {
          await page.goto("https://wellfound.com/jobs", {
            waitUntil: "commit",
            timeout: 30000,
          });
        } catch (error) {
          if ((error as Error).message.includes("ERR_TOO_MANY_REDIRECTS")) {
            throw new Error(
              "Wellfound rejected the saved session cookie (redirect loop). " +
                "Refresh cookie.txt from a current logged-in Wellfound session."
            );
          }
          throw error;
        }

        // Wait for the page title to confirm we passed Cloudflare.
        await page.waitForFunction(
          () => !document.title.toLowerCase().includes("security check"),
          { timeout: 90000 }
        );
        console.log(`  Page loaded: "${await page.title()}"`);
      })(),
    ]);

    // Reuse the real browser headers, including DataDome's injected headers,
    // for subsequent pagination requests.
    const realHeaders = jobSearchRequest.headers();
    console.log("  Captured GraphQL request headers from page.");

    // Capture the page's own first GraphQL response
    console.log("  Fetching page 1 (from page's own request)...");
    const page1Data =
      (await page1Response.json()) as WellfoundGraphQLResponse;

    const allJobs: NormalizedJob[] = [];
    const page1Jobs = extractJobsFromResponse(page1Data);
    allJobs.push(...page1Jobs);
    let consecutiveSeenPages = allSeenOrReposted(page1Jobs, isSeenJob) ? 1 : 0;

    let hasNextPage = page1Data.data.talent.jobSearchResults.hasNextPage;
    let pageNum = 2;

    while (hasNextPage) {
      const payload = {
        ...basePayload,
        variables: {
          ...basePayload.variables,
          filterConfigurationInput: {
            ...basePayload.variables.filterConfigurationInput,
            page: pageNum,
          },
        },
      };

      console.log(`  Fetching page ${pageNum}...`);

      const data = await page.evaluate(
        async ({ url, body, headers }) => {
          const res = await fetch(url, {
            method: "POST",
            headers,
            credentials: "include",
            body: JSON.stringify(body),
          });

          if (!res.ok) {
            return {
              error: true as const,
              status: res.status,
              body: await res.text().catch(() => ""),
            };
          }

          return { error: false as const, data: await res.json() };
        },
        {
          url: GRAPHQL_URL,
          body: payload,
          headers: realHeaders,
        }
      );

      if (data.error) {
        throw new Error(
          `GraphQL request failed on page ${pageNum} (HTTP ${data.status}): ${data.body?.slice(0, 200)}`
        );
      }

      const pageData = data.data as WellfoundGraphQLResponse;
      const pageJobs = extractJobsFromResponse(pageData);
      allJobs.push(...pageJobs);

      if (allSeenOrReposted(pageJobs, isSeenJob)) {
        consecutiveSeenPages++;
      } else {
        consecutiveSeenPages = 0;
      }

      // Results are sorted by most recent. If 2 consecutive pages have
      // only seen/reposted jobs, all remaining pages will be older — stop early.
      if (consecutiveSeenPages >= 2) {
        console.log(`  Stopping early — last ${consecutiveSeenPages} pages had no new jobs.`);
        break;
      }

      hasNextPage = pageData.data.talent.jobSearchResults.hasNextPage;
      pageNum++;

      if (hasNextPage) {
        await page.waitForTimeout(1500);
      }
    }

    console.log(
      `  Fetched ${allJobs.length} total listings across ${pageNum - 1} page(s).`
    );
    return allJobs;
  } finally {
    await browser.close();
  }
}
