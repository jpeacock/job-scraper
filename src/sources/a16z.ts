import { chromium, type Page } from "playwright";
import type { JobSource, NormalizedJob } from "../types.js";
import { isSeenJobId } from "../job-store.js";

const BASE_URL = "https://jobs.a16z.com";

interface RawA16zJob {
  company: string;
  title: string;
  href: string;
  slug: string;
  fullText: string;
}

/**
 * Parse the "fullText" of an article element into structured fields.
 * Typical format:
 *   "MercuryAML Investigator IIIUSD 121,700–152,100 ...·San Francisco·Posted 3 hours agoFintech·Venture·1,000–5,000 employees ApplyInterested"
 */
function parseCardText(fullText: string): {
  salary: string;
  location: string;
  posted: string;
  stage: string;
  companySize: string;
  industries: string[];
} {
  const parts = fullText.split("·").map((s) => s.trim());

  let salary = "";
  let location = "";
  let posted = "";
  let stage = "";
  let companySize = "";
  const industries: string[] = [];

  for (const part of parts) {
    if (/^Posted /i.test(part)) {
      posted = part.replace(/Posted\s+/i, "");
    } else if (/employees$/i.test(part)) {
      companySize = part;
    } else if (/^(Seed|Venture|Growth|IPO|Series)/i.test(part)) {
      stage = part;
    } else if (/USD|\$/i.test(part)) {
      // Cards glue company + title + salary into one run of text — keep only
      // the salary portion so compensation stays parseable.
      const idx = part.search(/\$|USD/i);
      salary = idx >= 0 ? part.slice(idx).trim() : part;
    } else if (
      part.length > 2 &&
      !["Apply", "Interested", "ApplyInterested"].includes(part) &&
      !/^\d/.test(part)
    ) {
      if (!location && /[A-Z]{2}|Remote|United States|worldwide/i.test(part)) {
        location = part;
      } else if (
        /^(AI|Bio|Consumer|Crypto|Enterprise|Fintech|Gaming|Health|SaaS|Security|Infra)/i.test(
          part
        )
      ) {
        industries.push(part);
      }
    }
  }

  return { salary, location, posted, stage, companySize, industries };
}

function postedToTimestamp(posted: string): number {
  const now = Date.now() / 1000;
  const match = posted.match(/(\d+)\s+(minute|hour|day|week|month)/i);
  if (!match) return now;
  const n = parseInt(match[1], 10);
  const unit = match[2].toLowerCase();
  const multiplier: Record<string, number> = {
    minute: 60,
    hour: 3600,
    day: 86400,
    week: 604800,
    month: 2592000,
  };
  return now - n * (multiplier[unit] ?? 86400);
}

async function extractJobsFromPage(page: Page): Promise<RawA16zJob[]> {
  return page.evaluate((baseUrl: string) => {
    const articles = document.querySelectorAll("article");
    return Array.from(articles).map((article) => {
      const companyLink = article.querySelector('a[href^="/jobs/"]');
      const titleLink = article.querySelector("h2 a") as HTMLAnchorElement | null;
      const fullText = article.textContent?.trim() ?? "";
      const href = titleLink?.href ?? "";
      const slug = href.replace(baseUrl + "/jobs/", "");

      return {
        company: companyLink?.textContent?.trim() ?? "Unknown",
        title: titleLink?.textContent?.trim() ?? "",
        href,
        slug,
        fullText,
      };
    });
  }, BASE_URL);
}

async function clickShowMoreUntilDone(page: Page, maxClicks = 50): Promise<void> {
  let clicks = 0;
  while (clicks < maxClicks) {
    const btn = page.locator('button:has-text("Show more")');
    if ((await btn.count()) === 0) break;

    try {
      await btn.click();
      await page.waitForTimeout(1500);
      clicks++;

      if (clicks % 10 === 0) {
        const count = await page.locator("article").count();
        console.log(`    ${count} jobs loaded after ${clicks} clicks...`);
      }
    } catch {
      break;
    }
  }
}

/**
 * Listing cards only contain ~150 chars of text — not enough to judge fit.
 * Fetch each unseen job's detail page (static HTML, no bot protection) and
 * replace the card text with the full posting description from the
 * `div.prose-job` container. Jobs already in the seen store keep their thin
 * card text since they will be skipped at admission time anyway.
 */
async function enrichUnseenDescriptions(
  page: Page,
  jobs: NormalizedJob[]
): Promise<void> {
  const unseen = jobs.filter(
    (j) => j.url && !isSeenJobId("a16z", j.id) && j.description.length < 500
  );
  if (unseen.length === 0) return;
  console.log(
    `  Enriching ${unseen.length} unseen job(s) with full descriptions from detail pages...`
  );

  let enriched = 0;
  for (const job of unseen) {
    try {
      const description = await page.evaluate(async (url: string) => {
        const res = await fetch(url, { credentials: "omit" });
        if (!res.ok) return null;
        const html = await res.text();
        const doc = new DOMParser().parseFromString(html, "text/html");
        const el = doc.querySelector("div.prose-job");
        if (!el) return null;
        const blocks = Array.from(el.querySelectorAll("h1, h2, h3, p, li"));
        const lines = blocks
          .map((b) => (b.textContent ?? "").replace(/\s+/g, " ").trim())
          .filter(Boolean);
        return lines.join("\n\n");
      }, job.url!);

      if (description && description.length > job.description.length) {
        job.description = description;
        enriched++;
      }
    } catch {
      // Detail fetch failed — keep the thin card text for this job.
    }
    await page.waitForTimeout(350);
  }
  console.log(`  Enriched ${enriched}/${unseen.length} job descriptions`);
}

export function createA16zSource(): JobSource {
  return {
    name: "a16z",
    fetchJobs: async () => {
      console.log("  Launching browser for a16z...");
      const browser = await chromium.launch({ headless: true });

      try {
        const page = await browser.newPage();
        await page.goto(`${BASE_URL}/`, {
          waitUntil: "domcontentloaded",
          timeout: 30000,
        });
        await page.waitForTimeout(3000);

        // Optional "Posted" filter. The click is unreliable across page loads
        // and "Past week" would silently drop 8-14 day old postings that the
        // pre-filter's age check would otherwise keep, so by default we scrape
        // the full board. Set A16Z_POSTED_FILTER=past-week to re-enable.
        if ((process.env.A16Z_POSTED_FILTER ?? "anytime").toLowerCase() === "past-week") {
          try {
            const postedFilter = page.locator('text="Anytime"').first();
            if ((await postedFilter.count()) > 0) {
              await postedFilter.click();
              await page.waitForTimeout(500);
              const pastWeek = page.locator('text="Past week"').first();
              if ((await pastWeek.count()) > 0) {
                await pastWeek.click();
                await page.waitForTimeout(2000);
                console.log('  Applied "Past week" filter');
              }
            }
          } catch {
            console.log("  Could not apply posted filter — scraping unfiltered");
          }
        } else {
          console.log("  Scraping full board (A16Z_POSTED_FILTER=anytime)");
        }

        // Click "Show more" to load all visible results
        await clickShowMoreUntilDone(page);

        const articleCount = await page.locator("article").count();
        console.log(`  ${articleCount} job cards rendered`);

        // Extract raw data from all article elements
        const rawJobs = await extractJobsFromPage(page);

        // Parse each into a NormalizedJob
        const jobs: NormalizedJob[] = [];
        for (const raw of rawJobs) {
          if (!raw.title || !raw.href) continue;

          const parsed = parseCardText(raw.fullText);
          const remote =
            /remote/i.test(parsed.location) || /remote/i.test(raw.fullText);

          jobs.push({
            id: raw.slug || raw.href,
            title: raw.title,
            description: raw.fullText,
            compensation: parsed.salary,
            equity: null,
            jobType: "full-time",
            remote,
            remoteKind: remote ? "REMOTE" : "",
            locationNames: parsed.location ? [parsed.location] : [],
            acceptedRemoteLocationNames: [],
            primaryRoleTitle: "",
            slug: raw.slug,
            reposted: false,
            liveStartAt: postedToTimestamp(parsed.posted),
            companyName: raw.company,
            companySlug: "",
            companySize: parsed.companySize,
            companyHighConcept: "",
            badges: [
              ...(parsed.stage ? [parsed.stage] : []),
              ...parsed.industries,
            ],
            source: "a16z",
            url: raw.href,
          });
        }

        await enrichUnseenDescriptions(page, jobs);

        return jobs;
      } finally {
        await browser.close();
      }
    },
  };
}
