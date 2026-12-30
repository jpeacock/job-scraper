export interface WellfoundGraphQLResponse {
  data: {
    talent: {
      __typename: string;
      jobSearchResults: {
        __typename: string;
        hasNextPage: boolean;
        rawQuery: string | null;
        startups: {
          __typename: string;
          edges: StartupSearchResultEdge[];
        };
      };
    };
  };
}

export interface StartupSearchResultEdge {
  __typename: string;
  node: PromotedResult | StartupSearchResult;
}

export interface PromotedResult {
  __typename: "PromotedResult";
  id: string;
  promotedStartup: StartupSearchResult;
  promotionId: string;
}

export interface StartupSearchResult {
  __typename: "StartupSearchResult";
  id: string;
  startupId: string;
  highlightedJobListings: JobListing[];
  badges: Badge[];
  companySize: string;
  highConcept: string;
  locationTaggings: LocationTag[];
  logoUrl: string;
  name: string;
  slug: string;
  newsStoryHeadline: string | null;
  newsStoryPublishedDate: string | null;
  newsStorySnippet: string | null;
  newsStorySource: string | null;
  newsStoryThumbnailUrl: string | null;
  newsStoryUrl: string | null;
}

export interface JobListing {
  __typename: string;
  acceptedRemoteLocationNames: string[];
  atsSource: string | null;
  autoPosted: boolean;
  currentUserApplied: boolean;
  description: string;
  id: string;
  jobType: string;
  lastRespondedAt: number | null;
  liveStartAt: number;
  locationNames: string[];
  primaryRoleTitle: string;
  remote: boolean;
  remoteConfig: RemoteConfig;
  reposted: boolean;
  slug: string;
  title: string;
  compensation: string;
  equity: string | null;
  isBookmarked: boolean;
}

export interface RemoteConfig {
  __typename: string;
  id: string;
  kind: "REMOTE" | "ONSITE_OR_REMOTE" | "ONSITE";
  wfhFlexible: boolean;
}

export interface Badge {
  __typename: string;
  avatarUrl: string | null;
  data: string | null;
  id: string;
  label: string;
  name: string;
  rating: number | null;
  tooltip: string | null;
}

export interface LocationTag {
  __typename: string;
  displayName: string;
  id: string;
}

export interface NormalizedJob {
  id: string;
  title: string;
  description: string;
  compensation: string;
  equity: string | null;
  jobType: string;
  remote: boolean;
  remoteKind: string;
  locationNames: string[];
  acceptedRemoteLocationNames: string[];
  primaryRoleTitle: string;
  slug: string;
  reposted: boolean;
  liveStartAt: number;
  companyName: string;
  companySlug: string;
  companySize: string;
  companyHighConcept: string;
  badges: string[];
  /** Which job board this listing came from (e.g. "wellfound") */
  source: string;
  /** Direct link to the posting, when the source provides one */
  url: string | null;
}

export interface JobSource {
  /** Short name used in logs, store keys, and reports */
  name: string;
  /** Fetch all current job listings from this source */
  fetchJobs(): Promise<NormalizedJob[]>;
}

/**
 * Phase-1 role classification assigned by the LLM before scoring — see the
 * system prompt in fit-assessor.ts. Anything other than the two engineering
 * classes forces fit "low".
 */
export type RoleClass =
  | "engineering_leadership"
  | "hands_on_engineering"
  | "engineering_adjacent"
  | "clinical"
  | "non_technical";

export interface FitAssessment {
  roleClass?: RoleClass;
  /** Verbatim quote from the posting revealing the day-to-day work */
  dayToDayQuote?: string;
  fit: "high" | "medium" | "low";
  score: number;
  reasons: string[];
  redFlags: string[];
}

export interface AssessedJob {
  job: NormalizedJob;
  assessment: FitAssessment;
}

export interface SeenJobEntry {
  firstSeenAt: string;
  liveStartAt: number;
  assessedAt: string;
  fit: "high" | "medium" | "low";
}

export interface SeenJobEntry {
  firstSeenAt: string;
  liveStartAt: number;
  assessedAt: string;
  fit: "high" | "medium" | "low";
}

/**
 * On-disk store (state/seen-job-ids.json), version 2.
 * - `jobs` is keyed by "<source>:<id>"
 * - `fingerprints` maps a normalized "<company>::<title>" key to the job key
 *   that first recorded it, so the same posting seen on multiple boards is
 *   only assessed once.
 */
export interface SeenJobsFile {
  version: 2;
  jobs: Record<string, SeenJobEntry>;
  fingerprints: Record<string, string>;
}

/**
 * Legacy v1 format: a flat map of raw Wellfound job IDs to entries.
 * Migrated to v2 on first load.
 */
export interface SeenJobsFileV1 {
  [jobId: string]: SeenJobEntry;
}

export interface GraphQLPayload {
  operationName: string;
  variables: {
    filterConfigurationInput: {
      page: number;
      [key: string]: unknown;
    };
  };
  extensions: {
    operationId: string;
  };
}
