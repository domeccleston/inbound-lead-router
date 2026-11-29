import type { CompanyEnrichment } from "../domain/qualification";

const EMPTY_ENRICHMENT: CompanyEnrichment = {
  name: null,
  employees: null,
  funding: null,
  industry: null,
  country: null,
  canonicalDomain: null,
};

const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const cache = new Map<string, { value: CompanyEnrichment; expiresAt: number }>();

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

export function resetEnrichmentCache(): void {
  cache.clear();
}

/**
 * Follow HTTP redirects on an email domain (e.g. legacy.com -> newbrand.com)
 * BEFORE hitting the enrichment provider, so misses aren't cached under aliases.
 */
export async function resolveCanonicalDomain(
  domain: string,
  timeoutMs = 2_000
): Promise<string> {
  try {
    const res = await fetch(`https://${domain}`, {
      method: "HEAD",
      redirect: "follow",
      signal: AbortSignal.timeout(timeoutMs),
    });
    const host = new URL(res.url).hostname.replace(/^www\./, "").toLowerCase();
    return host || domain;
  } catch {
    return domain;
  }
}

async function enrichWithPdl(domain: string): Promise<CompanyEnrichment> {
  const apiKey = process.env.PDL_API_KEY;
  if (!apiKey) return EMPTY_ENRICHMENT;

  const url = new URL("https://api.peopledatalabs.com/v5/company/enrich");
  url.searchParams.set("website", domain);

  const res = await fetch(url, {
    headers: { "X-Api-Key": apiKey },
    signal: AbortSignal.timeout(4_000),
  });
  if (!res.ok) return EMPTY_ENRICHMENT;

  const data = (await res.json()) as {
    name?: string;
    employee_count?: number;
    total_funding_raised?: number;
    industry?: string;
    location?: { country?: string };
  };

  return {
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
  };
}

async function enrichWithParallel(domain: string): Promise<CompanyEnrichment> {
  const apiKey = process.env.PARALLEL_API_KEY;
  if (!apiKey) return EMPTY_ENRICHMENT;

  const res = await fetch("https://api.parallel.ai/v1/tasks/runs", {
    method: "POST",
    headers: {
      "x-api-key": apiKey,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      processor: "lite",
      input: { domain },
      task_spec: {
        output_schema: {
          type: "json",
          json_schema: {
            type: "object",
            properties: {
              name: { type: "string" },
              employee_count: { type: "integer" },
              funding_usd: { type: "number" },
              industry: { type: "string" },
              country: { type: "string" },
            },
          },
        },
      },
    }),
    signal: AbortSignal.timeout(8_000),
  });
  if (!res.ok) return EMPTY_ENRICHMENT;

  const body = (await res.json()) as {
    output?: {
      content?: {
        name?: string;
        employee_count?: number;
        funding_usd?: number;
        industry?: string;
        country?: string;
      };
    };
  };
  const out = body.output?.content;
  if (!out) return EMPTY_ENRICHMENT;

  return {
    name: out.name ?? null,
    employees:
      typeof out.employee_count === "number" ? out.employee_count : null,
    funding: typeof out.funding_usd === "number" ? out.funding_usd : null,
    industry: out.industry ?? null,
    country: out.country ?? null,
    canonicalDomain: null,
  };
}

export async function enrichCompanyRealtime(
  submittedDomain: string
): Promise<CompanyEnrichment> {
  const provider = (process.env.ENRICHMENT_PROVIDER ?? "mock").toLowerCase();

  if (provider === "mock") {
    return (
      MOCK_COMPANIES[submittedDomain.toLowerCase()] ?? { ...EMPTY_ENRICHMENT }
    );
  }

  const canonical = await resolveCanonicalDomain(submittedDomain);
  const lookupDomain = canonical || submittedDomain;
  const cached = cache.get(lookupDomain);
  if (cached && cached.expiresAt > Date.now()) {
    return {
      ...cached.value,
      canonicalDomain:
        lookupDomain !== submittedDomain ? lookupDomain : null,
    };
  }

  let result: CompanyEnrichment;
  try {
    result =
      provider === "parallel"
        ? await enrichWithParallel(lookupDomain)
        : await enrichWithPdl(lookupDomain);
  } catch {
    result = { ...EMPTY_ENRICHMENT };
  }

  const enriched: CompanyEnrichment = {
    ...result,
    canonicalDomain: lookupDomain !== submittedDomain ? lookupDomain : null,
  };

  cache.set(lookupDomain, {
    value: enriched,
    expiresAt: Date.now() + CACHE_TTL_MS,
  });
  return enriched;
}

/**
 * Second-pass async enrichment for background workers (e.g. Parallel `base` tier).
 * Resolves email-only corporate domains (e.g. `mail-alias.example` -> `acme.example`)
 * and recovers enterprise leads that missed the fast synchronous browser timeout.
 */
export async function enrichCompanyDeep(
  submittedDomain: string
): Promise<CompanyEnrichment | null> {
  const apiKey = process.env.PARALLEL_API_KEY;
  if (!apiKey) return null;

  const res = await fetch("https://api.parallel.ai/v1/tasks/runs", {
    method: "POST",
    headers: {
      "x-api-key": apiKey,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      processor: process.env.DEEP_ENRICHMENT_PROCESSOR ?? "base",
      input: { domain: submittedDomain },
      task_spec: {
        output_schema: {
          type: "json",
          json_schema: {
            type: "object",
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
          },
        },
      },
    }),
    signal: AbortSignal.timeout(45_000),
  });
  if (!res.ok) return null;

  const body = (await res.json()) as {
    output?: {
      content?: {
        company_domain?: string;
        name?: string;
        employee_count?: number;
        funding_usd?: number;
        industry?: string;
        country?: string;
      };
    };
  };
  const out = body.output?.content;
  if (!out) return null;

  const canonical = out.company_domain?.trim().toLowerCase() || null;
  return {
    name: out.name ?? null,
    employees: typeof out.employee_count === "number" ? out.employee_count : null,
    funding: typeof out.funding_usd === "number" ? out.funding_usd : null,
    industry: out.industry ?? null,
    country: out.country ?? null,
    canonicalDomain:
      canonical && canonical !== submittedDomain.toLowerCase() ? canonical : null,
  };
}
