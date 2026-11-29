import { lookup as dnsLookup } from "node:dns/promises";
import type { CompanyEnrichment } from "../domain/qualification";

export type FetchLike = (
  input: RequestInfo | URL,
  init?: RequestInit
) => Promise<Response>;

export type LookupHostFn = (hostname: string) => Promise<string[]>;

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
const MAX_CACHE_ENTRIES = 5_000;
const MAX_REDIRECT_HOPS = 3;
const PARALLEL_POLL_INTERVAL_MS = 400;

interface CacheEntry {
  value: CompanyEnrichment;
  canonicalDomain: string | null;
  expiresAt: number;
}

const cache = new Map<string, CacheEntry>();

function getCacheEntry(key: string): CacheEntry | undefined {
  const entry = cache.get(key);
  if (!entry) return undefined;
  if (entry.expiresAt <= Date.now()) {
    cache.delete(key);
    return undefined;
  }
  // Refresh insertion order for LRU eviction.
  cache.delete(key);
  cache.set(key, entry);
  return entry;
}

function setCacheEntry(key: string, entry: CacheEntry, maxEntries = MAX_CACHE_ENTRIES): void {
  cache.delete(key);
  while (cache.size >= maxEntries) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey === undefined) break;
    cache.delete(oldestKey);
  }
  cache.set(key, entry);
}

export function getEnrichmentCacheSize(): number {
  return cache.size;
}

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
  "canva.com": {
    name: "Canva",
    employees: 4_500,
    funding: 570_000_000,
    industry: "Design & Software",
    country: "AU",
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

function combineSignals(timeoutMs: number, external?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(Math.max(1, timeoutMs));
  return external ? AbortSignal.any([timeout, external]) : timeout;
}

export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(signal.reason ?? new Error("Aborted"));
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("Aborted"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function isDisallowedRedirectHost(host: string): boolean {
  const normalized = host.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (!normalized || !normalized.includes(".")) return true;
  // Reject IPv4 literals and IPv6 literals.
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(normalized) || normalized.includes(":")) {
    return true;
  }
  return DISALLOWED_REDIRECT_SUFFIXES.some(
    (suffix) => normalized === suffix || normalized.endsWith(`.${suffix}`)
  );
}

/**
 * Returns true if an IPv4/IPv6 address belongs to loopback, RFC1918 private,
 * link-local / cloud metadata (169.254.0.0/16), CGNAT, ULA, or reserved space.
 */
export function isPrivateOrReservedIp(ip: string): boolean {
  const clean = ip.trim().toLowerCase();
  if (clean.startsWith("::ffff:")) {
    return isPrivateOrReservedIp(clean.slice("::ffff:".length));
  }

  // IPv4
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(clean)) {
    const parts = clean.split(".").map(Number);
    const [a, b] = parts;
    if (parts.some((n) => n < 0 || n > 255)) return true;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 100 && b! >= 64 && b! <= 127) return true; // CGNAT 100.64.0.0/10
    if (a === 169 && b === 254) return true; // Link-local / AWS metadata
    if (a === 172 && b! >= 16 && b! <= 31) return true; // RFC1918
    if (a === 192 && b === 168) return true; // RFC1918
    if (a! >= 224) return true; // Multicast / reserved
    return false;
  }

  // IPv6
  if (clean === "::" || clean === "::1") return true;
  if (/^(fc|fd)/i.test(clean)) return true; // ULA fc00::/7
  if (/^fe[89ab]/i.test(clean)) return true; // Link-local fe80::/10
  if (clean.startsWith("ff")) return true; // Multicast
  return false;
}

async function defaultLookupHost(hostname: string): Promise<string[]> {
  const records = await dnsLookup(hostname, { all: true });
  return records.map((r) => r.address);
}

async function isSafePublicHost(
  hostname: string,
  lookupHostFn: LookupHostFn
): Promise<boolean> {
  if (isDisallowedRedirectHost(hostname)) return false;
  try {
    const addresses = await lookupHostFn(hostname);
    if (addresses.length === 0) return false;
    return addresses.every((ip) => !isPrivateOrReservedIp(ip));
  } catch {
    return false;
  }
}

/**
 * Follows up to `MAX_REDIRECT_HOPS` HTTP redirects manually (`redirect: "manual"`)
 * on an email domain (e.g. legacy.com -> newbrand.com) BEFORE hitting the
 * enrichment provider. Validates hostname AND resolved IPs prior to every hop
 * so internal/private/metadata targets are never requested.
 */
export async function resolveCanonicalDomain(
  domain: string,
  options: {
    timeoutMs?: number;
    signal?: AbortSignal;
    fetchFn?: FetchLike;
    lookupHostFn?: LookupHostFn;
  } = {}
): Promise<string> {
  const normalizedInput = domain.trim().toLowerCase();
  if (isDisallowedRedirectHost(normalizedInput)) {
    return normalizedInput;
  }

  const fetchFn = options.fetchFn ?? fetch;
  const lookupHostFn = options.lookupHostFn ?? defaultLookupHost;
  const deadline = Date.now() + (options.timeoutMs ?? 1_500);
  let currentUrl = new URL(`https://${normalizedInput}`);

  try {
    for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
      if (options.signal?.aborted) return normalizedInput;
      if (currentUrl.protocol !== "https:" && currentUrl.protocol !== "http:") {
        return normalizedInput;
      }

      const hostname = currentUrl.hostname.toLowerCase();
      if (!(await isSafePublicHost(hostname, lookupHostFn))) {
        return normalizedInput;
      }

      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) return normalizedInput;

      const res = await fetchFn(currentUrl.toString(), {
        method: "HEAD",
        redirect: "manual",
        signal: combineSignals(remainingMs, options.signal),
      });

      const isRedirect =
        res.status === 301 ||
        res.status === 302 ||
        res.status === 303 ||
        res.status === 307 ||
        res.status === 308;

      const location = res.headers.get("location");
      if (isRedirect && location) {
        if (hop === MAX_REDIRECT_HOPS) return normalizedInput;
        currentUrl = new URL(location, currentUrl);
        continue;
      }

      const finalHost = hostname.replace(/^www\./, "");
      return !finalHost || isDisallowedRedirectHost(finalHost)
        ? normalizedInput
        : finalHost;
    }
  } catch {
    return normalizedInput;
  }

  return normalizedInput;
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
  fetchFn: FetchLike = fetch,
  signal?: AbortSignal
): Promise<ProviderLookupOutcome> {
  const apiKey = process.env.PDL_API_KEY;
  if (!apiKey) return { enrichment: { ...EMPTY_ENRICHMENT }, cacheable: false };

  const url = new URL("https://api.peopledatalabs.com/v5/company/enrich");
  url.searchParams.set("website", domain);

  const res = await fetchFn(url, {
    headers: { "X-Api-Key": apiKey },
    signal: combineSignals(4_000, signal),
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
 * `status: "queued"`). Supports both immediate `output.content` responses and
 * polling `GET /v1/tasks/runs/{run_id}/result` within `timeoutMs`.
 */
export async function runParallelTask(options: {
  apiKey: string;
  processor: string;
  input: Record<string, unknown>;
  properties: Record<string, unknown>;
  timeoutMs: number;
  pollIntervalMs?: number;
  signal?: AbortSignal;
  fetchFn?: FetchLike;
}): Promise<{ content: ParallelTaskContent | null; transientError: boolean }> {
  const fetchFn = options.fetchFn ?? fetch;
  const pollIntervalMs = options.pollIntervalMs ?? PARALLEL_POLL_INTERVAL_MS;
  const deadline = Date.now() + options.timeoutMs;

  if (options.signal?.aborted) {
    return { content: null, transientError: true };
  }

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
    signal: combineSignals(Math.max(500, deadline - Date.now()), options.signal),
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

  while (Date.now() < deadline && !options.signal?.aborted) {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) break;

    const resultUrl = `https://api.parallel.ai/v1/tasks/runs/${encodeURIComponent(runId)}/result`;
    const resultRes = await fetchFn(resultUrl, {
      method: "GET",
      headers: { "x-api-key": options.apiKey },
      signal: combineSignals(Math.max(250, remainingMs), options.signal),
    });

    if (resultRes.status === 202 || resultRes.status === 408) {
      const waitMs = Math.min(pollIntervalMs, Math.max(0, deadline - Date.now()));
      if (waitMs > 0) await abortableSleep(waitMs, options.signal);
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
      if (waitMs > 0) await abortableSleep(waitMs, options.signal);
      continue;
    }

    return { content: null, transientError: status === "failed" };
  }

  return { content: null, transientError: true };
}

export async function enrichWithParallel(
  domain: string,
  options: {
    timeoutMs?: number;
    pollIntervalMs?: number;
    signal?: AbortSignal;
    fetchFn?: FetchLike;
  } = {}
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
    signal: options.signal,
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
  options: {
    signal?: AbortSignal;
    fetchFn?: FetchLike;
    lookupHostFn?: LookupHostFn;
    resolveDomainFn?: (domain: string, signal?: AbortSignal) => Promise<string>;
    maxCacheEntries?: number;
  } = {}
): Promise<CompanyEnrichment> {
  const normalizedSubmitted = submittedDomain.trim().toLowerCase();
  const provider = (process.env.ENRICHMENT_PROVIDER ?? "mock").toLowerCase();

  if (provider === "mock") {
    return MOCK_COMPANIES[normalizedSubmitted] ?? { ...EMPTY_ENRICHMENT };
  }

  // Check cache BEFORE making a synchronous HEAD redirect request.
  const cachedBySubmitted = getCacheEntry(normalizedSubmitted);
  if (cachedBySubmitted) {
    return {
      ...cachedBySubmitted.value,
      canonicalDomain: cachedBySubmitted.canonicalDomain,
    };
  }

  const canonical = options.resolveDomainFn
    ? await options.resolveDomainFn(normalizedSubmitted, options.signal)
    : await resolveCanonicalDomain(normalizedSubmitted, {
        timeoutMs: 1_500,
        signal: options.signal,
        fetchFn: options.fetchFn,
        lookupHostFn: options.lookupHostFn,
      });

  const lookupDomain = canonical || normalizedSubmitted;
  const canonicalDiff =
    lookupDomain !== normalizedSubmitted ? lookupDomain : null;

  const cachedByCanonical = getCacheEntry(lookupDomain);
  if (cachedByCanonical) {
    return {
      ...cachedByCanonical.value,
      canonicalDomain: canonicalDiff,
    };
  }

  let outcome: ProviderLookupOutcome;
  try {
    outcome =
      provider === "parallel"
        ? await enrichWithParallel(lookupDomain, {
            signal: options.signal,
            fetchFn: options.fetchFn,
          })
        : await enrichWithPdl(lookupDomain, options.fetchFn, options.signal);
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
    setCacheEntry(
      lookupDomain,
      { value: enriched, canonicalDomain: null, expiresAt },
      options.maxCacheEntries
    );
    if (normalizedSubmitted !== lookupDomain) {
      setCacheEntry(
        normalizedSubmitted,
        { value: enriched, canonicalDomain: canonicalDiff, expiresAt },
        options.maxCacheEntries
      );
    }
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
