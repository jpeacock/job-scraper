import type { JobSource, NormalizedJob } from "../types.js";
import { decodeEntities, htmlToText } from "./text-utils.js";

const FEED_URLS = [
  "https://weworkremotely.com/categories/remote-programming-jobs.rss",
];

interface RssItem {
  title: string;
  link: string;
  guid: string;
  pubDate: string;
  description: string;
  region: string;
  categories: string[];
}

function extractField(item: string, tag: string): string {
  const match = item.match(
    new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`, "i")
  );
  return match ? match[1].trim() : "";
}

function parseFeed(xml: string): RssItem[] {
  const items: RssItem[] = [];
  for (const match of xml.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
    const raw = match[1];
    items.push({
      title: decodeEntities(extractField(raw, "title")),
      link: extractField(raw, "link"),
      guid: extractField(raw, "guid"),
      pubDate: extractField(raw, "pubDate"),
      description: extractField(raw, "description"),
      region: decodeEntities(extractField(raw, "region")),
      categories: [...raw.matchAll(/<category>([\s\S]*?)<\/category>/g)].map(
        (c) => decodeEntities(c[1].trim())
      ),
    });
  }
  return items;
}

function itemToJob(item: RssItem): NormalizedJob | null {
  if (!item.title || !item.link) {
    return null;
  }

  // WWR titles are "Company: Job Title"
  let companyName = "Unknown";
  let title = item.title;
  const colonIdx = item.title.indexOf(":");
  if (colonIdx > 0) {
    companyName = item.title.slice(0, colonIdx).trim();
    title = item.title.slice(colonIdx + 1).trim();
  }

  // WWR descriptions are HTML, entity-encoded inside the XML
  const description = htmlToText(item.description);

  return {
    id: item.guid || item.link,
    title,
    description,
    compensation: "",
    equity: null,
    jobType: /contract|freelance|part-time/i.test(item.title)
      ? "contract"
      : "full-time",
    remote: true,
    remoteKind: "REMOTE",
    locationNames: item.region ? [item.region] : [],
    acceptedRemoteLocationNames: [],
    primaryRoleTitle: "",
    slug: "",
    reposted: false,
    liveStartAt: item.pubDate
      ? Math.floor(Date.parse(item.pubDate) / 1000)
      : Math.floor(Date.now() / 1000),
    companyName,
    companySlug: "",
    companySize: "",
    companyHighConcept: "",
    badges: item.categories,
    source: "wwr",
    url: item.link,
  };
}

export function createWwrSource(): JobSource {
  return {
    name: "wwr",
    fetchJobs: async () => {
      const jobs = [];
      for (const feedUrl of FEED_URLS) {
        console.log(`  Fetching ${feedUrl}...`);
        const res = await fetch(feedUrl, {
          headers: { "User-Agent": "job-scraper/1.0" },
        });
        if (!res.ok) {
          throw new Error(`WWR feed failed (HTTP ${res.status})`);
        }
        const xml = await res.text();
        const items = parseFeed(xml);
        console.log(`  ${items.length} items in feed`);
        jobs.push(...items.map(itemToJob).filter((j): j is NormalizedJob => j !== null));
      }
      return jobs;
    },
  };
}
