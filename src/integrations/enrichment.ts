import type { CompanyEnrichment } from "../domain/qualification";

export type FetchLike = (
  input: RequestInfo | URL,
  init?: RequestInit
) => Promise<Response>;

export const EMPTY_ENRICHMENT: CompanyEnrichment = {
  name: null,
  employees: null,
  funding: null,
  industry: null,
  country: null,
  canonicalDomain: null,
};

const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const NEGATIVE_CACHE_TTL_MS = 2 * 60 * 1000;
const PARALLEL_POLL_INTERVAL_MS = 400;

interface CacheEntry {
  value: CompanyEnrichment;
  canonicalDomain: string | null;
  expiresAt: number;
}

const cache = new Map<string, CacheEntry>();

const MOCK_COMPANIES: Record<string, CompanyEnrichment> = {
  "stripe.com": {
    name: "Stripe",
    employees: 8_000,
    funding: 8_700_000_000,
    industry: "Financial Services",
    country: "US",
    canonicalDomain: null,
  },
  "midmarket.io": {
    name: "Midmarket Cloud",
    employees: 320,
    funding: 45_000_000,
    industry: "Software & SaaS",
    country: "US",
    canonicalDomain: null,
  },
  "linear.app": {
    name: "Linear",
    employees: 120,
    funding: 52_000_000,
    industry: "Software & SaaS",
    country: "US",
    canonicalDomain: null,
  },
  "seedco.ai": {
    name: "SeedCo AI",
    employees: 22,
    funding: 25_000_000,
    industry: "Artificial Intelligence",
    country: "US",
    canonicalDomain: null,
  },
  "monzo.com": {
    name: "Monzo",
    employees: 3_500,
    funding: 1_500_000_000,
    industry: "Financial Services",
    country: "GB",
    canonicalDomain: null,
  },
  "euroai.de": {
    name: "EuroAI GmbH",
    employees: 35,
    funding: 18_000_000,
    industry: "Artificial Intelligence",
    country: "DE",
    canonicalDomain: null,
  },
  "acme-customer.com": {
    name: "Northstar Corp",
    employees: 1_200,
    funding: 180_000_000,
    industry: "Software & SaaS",
    country: "US",
    canonicalDomain: null,
  },
  "growingco.io": {
    name: "GrowingCo",
    employees: 55,
    funding: 4_000_000,
    industry: "Software & SaaS",
    country: "US",
    canonicalDomain: null,
  },
  "smallshop.io": {
    name: "Small Shop",
    employees: 12,
    funding: 0,
    industry: "Retail",
    country: "US",
    canonicalDomain: null,
  },
  "globalcharity.org": {
    name: "Global Charity Foundation",
    employees: 400,
    funding: 0,
    industry: "Non-profit",
    country: "GB",
    canonicalDomain: null,
  },
};

/**
 * Hosts that should never be accepted as a company's canonical domain when
 * following HTTP redirects (SSO login gates, parking pages, generic hosting/CDNs).
 */
const DISALLOWED_REDIRECT_SUFFIXES = [
  "localhost",
  "local",
  "internal",
  "arpa",
  "microsoftonline.com",
  "accounts.google.com",
  "sites.google.com",
  "okta.com",
  "auth0.com",
  "onelogin.com",
  "myshopify.com",
  "squarespace.com",
  "wixsite.com",
  "wordpress.com",
  "webflow.io",
  "netlify.app",
  "vercel.app",
  "herokuapp.com",
  "github.io",
  "pages.dev",
  "linktr.ee",
  "sedoparking.com",
  "godaddy.com",
  "hugedomains.com",
  "dan.com",
  "afternic.com",
  "parkingcrew.net",
  "cloudflare.com",
  "cloudfront.net",
  "amazonaws.com",
];

export function resetEnrichmentCache(): void {
  cache.clear();
}

export function isDisallowedRedirectHost(host: string): boolean {
  const normalized = host.trim().toLowerCase().replace(/\.$/, "");
  if (!normalized || !normalized.includes(".")) return true;
  // Reject IPv4 literals and bracketed/colon IPv6 literals.
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(normalized) || normalized.includes(":")) {
    return true;
  }
  return DISALLOWED_REDIRECT_SUFFIXES.some(
    (suffix) => normalized === suffix || normalized.endsWith(`.${suffix}`)
  );
}

/**
 * Follow HTTP redirects on an email domain (e.g. legacy.com -> newbrand.com)
 * BEFORE hitting the enrichment provider, while rejecting private/loopback
 * hosts and non-company SaaS/SSO/parking redirect targets.
 */
export async function resolveCanonicalDomain(
  domain: string,
  timeoutMs = 1_500,
  fetchFn: FetchLike = fetch
): Promise<string> {
  const normalizedInput = domain.trim().toLowerCase();
  if (isDisallowedRedirectHost(normalizedInput)) {
    return normalizedInput;
  }

  try {
    const res = await fetchFn(`https://${normalizedInput}`, {
      method: "HEAD",
      redirect: "follow",
      signal: AbortSignal.timeout(timeoutMs),
    });
    const host = new URL(res.url).hostname.replace(/^www\./, "").toLowerCase();
    if (!host || isDisallowedRedirectHost(host)) {
      return normalizedInput;
    }
    return host;
  } catch {
    return normalizedInput;
  }
}

interface ProviderLookupOutcome {
  enrichment: CompanyEnrichment;
  /** True when the provider returned a definitive answer (hit or clean 404), false on timeout/5xx/429. */
  cacheable: boolean;
}

function hasAnyEnrichmentSignal(e: CompanyEnrichment): boolean {
  return (
    e.name !== null ||
    e.employees !== null ||
    e.funding !== null ||
    e.industry !== null ||
    e.country !== null
  );
}

async function enrichWithPdl(
  domain: string,
  fetchFn: FetchLike = fetch
): Promise<ProviderLookupOutcome> {
  const apiKey = process.env.PDL_API_KEY;
  if (!apiKey) return { enrichment: { ...EMPTY_ENRICHMENT }, cacheable: false };

  const url = new URL("https://api.peopledatalabs.com/v5/company/enrich");
  url.searchParams.set("website", domain);

  const res = await fetchFn(url, {
    headers: { "X-Api-Key": apiKey },
    signal: AbortSignal.timeout(4_000),
  });

  if (res.status === 404) {
    return { enrichment: { ...EMPTY_ENRICHMENT }, cacheable: true };
  }
  if (!res.ok) {
    return { enrichment: { ...EMPTY_ENRICHMENT }, cacheable: false };
  }

  const data = (await res.json()) as {
    name?: string;
    employee_count?: number;
    total_funding_raised?: number;
    industry?: string;
    location?: { country?: string };
  };

  return {
    enrichment: {
      name: data.name ?? null,
      employees:
        typeof data.employee_count === "number" ? data.employee_count : null,
      funding:
        typeof data.total_funding_raised === "number"
          ? data.total_funding_raised
          : null,
      industry: data.industry ?? null,
      country: data.location?.country ?? null,
      canonicalDomain: null,
    },
    cacheable: true,
  };
}

interface ParallelTaskContent {
  company_domain?: string;
  name?: string;
  employee_count?: number;
  funding_usd?: number;
  industry?: string;
  country?: string;
}

interface ParallelTaskRunResponse {
  run_id?: string;
  status?: string;
  output?: { content?: ParallelTaskContent };
  result?: { output?: { content?: ParallelTaskContent } };
}

function extractParallelContent(
  body: ParallelTaskRunResponse
): ParallelTaskContent | null {
  return body.output?.content ?? body.result?.output?.content ?? null;
}

/**
 * Executes a Parallel Tasks API run and retrieves its structured output.
 *
 * Parallel's `POST /v1/tasks/runs` is asynchronous (returns `run_id` with
 * `status: "queued"`). This helper supports both immediate `output.content`
 * responses and polling `GET /v1/tasks/runs/{run_id}/result` within `timeoutMs`.
 */
export async function runParallelTask(options: {
  apiKey: string;
  processor: string;
  input: Record<string, unknown>;
  properties: Record<string, unknown>;
  timeoutMs: number;
  pollIntervalMs?: number;
  fetchFn?: FetchLike;
}): Promise<{ content: ParallelTaskContent | null; transientError: boolean }> {
  const fetchFn = options.fetchFn ?? fetch;
  const pollIntervalMs = options.pollIntervalMs ?? PARALLEL_POLL_INTERVAL_MS;
  const deadline = Date.now() + options.timeoutMs;

  const createRes = await fetchFn("https://api.parallel.ai/v1/tasks/runs", {
    method: "POST",
    headers: {
      "x-api-key": options.apiKey,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      processor: options.processor,
      input: options.input,
      task_spec: {
        output_schema: {
          type: "json",
          json_schema: {
            type: "object",
            properties: options.properties,
          },
        },
      },
    }),
    signal: AbortSignal.timeout(Math.max(500, deadline - Date.now())),
  });

  if (!createRes.ok) {
    return { content: null, transientError: true };
  }

  const created = (await createRes.json()) as ParallelTaskRunResponse;
  const immediate = extractParallelContent(created);
  if (immediate) {
    return { content: immediate, transientError: false };
  }

  const runId = created.run_id?.trim();
  if (!runId) {
    return { content: null, transientError: false };
  }

  while (Date.now() < deadline) {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) break;

    const resultUrl = `https://api.parallel.ai/v1/tasks/runs/${encodeURIComponent(runId)}/result`;
    const resultRes = await fetchFn(resultUrl, {
      method: "GET",
      headers: { "x-api-key": options.apiKey },
      signal: AbortSignal.timeout(Math.max(250, remainingMs)),
    });

    if (resultRes.status === 202 || resultRes.status === 408) {
      const waitMs = Math.min(pollIntervalMs, Math.max(0, deadline - Date.now()));
      if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
      continue;
    }

    if (!resultRes.ok) {
      return { content: null, transientError: true };
    }

    const resultBody = (await resultRes.json()) as ParallelTaskRunResponse;
    const content = extractParallelContent(resultBody);
    if (content) {
      return { content, transientError: false };
    }

    const status = resultBody.status?.toLowerCase();
    if (status === "queued" || status === "running") {
      const waitMs = Math.min(pollIntervalMs, Math.max(0, deadline - Date.now()));
      if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
      continue;
    }

    return { content: null, transientError: status === "failed" };
  }

  return { content: null, transientError: true };
}

export async function enrichWithParallel(
  domain: string,
  options: { timeoutMs?: number; pollIntervalMs?: number; fetchFn?: FetchLike } = {}
): Promise<ProviderLookupOutcome> {
  const apiKey = process.env.PARALLEL_API_KEY;
  if (!apiKey) return { enrichment: { ...EMPTY_ENRICHMENT }, cacheable: false };

  const { content, transientError } = await runParallelTask({
    apiKey,
    processor: "lite",
    input: { domain },
    properties: {
      name: { type: "string" },
      employee_count: { type: "integer" },
      funding_usd: { type: "number" },
      industry: { type: "string" },
      country: { type: "string" },
    },
    timeoutMs: options.timeoutMs ?? 8_000,
    pollIntervalMs: options.pollIntervalMs,
    fetchFn: options.fetchFn,
  });

  if (!content) {
    return {
      enrichment: { ...EMPTY_ENRICHMENT },
      cacheable: !transientError,
    };
  }

  return {
    enrichment: {
      name: content.name ?? null,
      employees:
        typeof content.employee_count === "number"
          ? content.employee_count
          : null,
      funding:
        typeof content.funding_usd === "number" ? content.funding_usd : null,
      industry: content.industry ?? null,
      country: content.country ?? null,
      canonicalDomain: null,
    },
    cacheable: true,
  };
}

export async function enrichCompanyRealtime(
  submittedDomain: string,
  options: { fetchFn?: FetchLike; resolveDomainFn?: typeof resolveCanonicalDomain } = {}
): Promise<CompanyEnrichment> {
  const normalizedSubmitted = submittedDomain.trim().toLowerCase();
  const provider = (process.env.ENRICHMENT_PROVIDER ?? "mock").toLowerCase();

  if (provider === "mock") {
    return (
      MOCK_COMPANIES[normalizedSubmitted] ?? { ...EMPTY_ENRICHMENT }
    );
  }

  // Check cache BEFORE making a synchronous HEAD redirect request.
  const cachedBySubmitted = cache.get(normalizedSubmitted);
  if (cachedBySubmitted && cachedBySubmitted.expiresAt > Date.now()) {
    return {
      ...cachedBySubmitted.value,
      canonicalDomain: cachedBySubmitted.canonicalDomain,
    };
  }

  const resolveDomain = options.resolveDomainFn ?? resolveCanonicalDomain;
  const canonical = await resolveDomain(normalizedSubmitted, 1_500, options.fetchFn);
  const lookupDomain = canonical || normalizedSubmitted;
  const canonicalDiff =
    lookupDomain !== normalizedSubmitted ? lookupDomain : null;

  const cachedByCanonical = cache.get(lookupDomain);
  if (cachedByCanonical && cachedByCanonical.expiresAt > Date.now()) {
    return {
      ...cachedByCanonical.value,
      canonicalDomain: canonicalDiff,
    };
  }

  let outcome: ProviderLookupOutcome;
  try {
    outcome =
      provider === "parallel"
        ? await enrichWithParallel(lookupDomain, { fetchFn: options.fetchFn })
        : await enrichWithPdl(lookupDomain, options.fetchFn);
  } catch {
    // Never poison the cache on transient network errors or timeouts.
    return { ...EMPTY_ENRICHMENT, canonicalDomain: canonicalDiff };
  }

  const enriched: CompanyEnrichment = {
    ...outcome.enrichment,
    canonicalDomain: canonicalDiff,
  };

  if (outcome.cacheable) {
    const ttlMs = hasAnyEnrichmentSignal(enriched)
      ? CACHE_TTL_MS
      : NEGATIVE_CACHE_TTL_MS;
    const expiresAt = Date.now() + ttlMs;
    cache.set(lookupDomain, {
      value: enriched,
      canonicalDomain: null,
      expiresAt,
    });
    cache.set(normalizedSubmitted, {
      value: enriched,
      canonicalDomain: canonicalDiff,
      expiresAt,
    });
  }

  return enriched;
}

/**
 * Second-pass async enrichment for background workers (e.g. Parallel `base` tier).
 * Resolves email-only corporate domains (e.g. `mail-alias.example` -> `acme.example`)
 * and recovers enterprise leads that missed the fast synchronous browser timeout.
 */
export async function enrichCompanyDeep(
  submittedDomain: string,
  options: { timeoutMs?: number; pollIntervalMs?: number; fetchFn?: FetchLike } = {}
): Promise<CompanyEnrichment | null> {
  const apiKey = process.env.PARALLEL_API_KEY;
  if (!apiKey) return null;

  const { content } = await runParallelTask({
    apiKey,
    processor: process.env.DEEP_ENRICHMENT_PROCESSOR ?? "base",
    input: { domain: submittedDomain },
    properties: {
      company_domain: {
        type: "string",
        description:
          "Primary website domain of the employer using this email domain (may differ for email-only domains). Return the input domain if no alternative is established.",
      },
      name: { type: "string" },
      employee_count: { type: "integer" },
      funding_usd: { type: "number" },
      industry: { type: "string" },
      country: { type: "string" },
    },
    timeoutMs: options.timeoutMs ?? 45_000,
    pollIntervalMs: options.pollIntervalMs,
    fetchFn: options.fetchFn,
  });

  if (!content) return null;

  const canonical = content.company_domain?.trim().toLowerCase() || null;
  return {
    name: content.name ?? null,
    employees:
      typeof content.employee_count === "number"
        ? content.employee_count
        : null,
    funding:
      typeof content.funding_usd === "number" ? content.funding_usd : null,
    industry: content.industry ?? null,
    country: content.country ?? null,
    canonicalDomain:
      canonical && canonical !== submittedDomain.toLowerCase()
        ? canonical
        : null,
  };
}
