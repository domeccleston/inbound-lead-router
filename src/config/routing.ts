import {
  resolveSalesRegion,
  type SalesRegion,
} from "../domain/country";

/**
 * Single source of truth for your inbound routing rules.
 *
 * Edit this file to customize qualification thresholds, territory round-robin
 * Cal.com links, existing-owner direct links, and support/booking exclusions.
 */

export type RoutingSegment =
  | "US Enterprise"
  | "US Mid-market"
  | "US SMB"
  | "EMEA Enterprise"
  | "EMEA SMB"
  | "APAC";

export interface QualificationCriteria {
  /** Minimum employee headcount to auto-qualify for instant booking (Tier 1). */
  minEmployees: number;
  /** Alternative funding threshold (USD) for smaller high-growth startups. */
  minFundingUsd: number;
  /** Minimum employee headcount for Tier 2 (below Tier 1, above Tier 3). */
  tier2MinEmployees: number;
}

export const QUALIFICATION_CRITERIA: QualificationCriteria = {
  minEmployees: 100,
  minFundingUsd: 10_000_000,
  tier2MinEmployees: 30,
};

/**
 * Fallback region when company HQ and GeoIP country are both unknown.
 * Override via `DEFAULT_REGION` (`"US"` | `"EMEA"` | `"APAC"`). Defaults to `"US"`.
 */
export function getDefaultRegion(): SalesRegion {
  const raw = process.env.DEFAULT_REGION?.trim().toUpperCase();
  if (raw === "EMEA" || raw === "APAC" || raw === "US") return raw;
  return "US";
}

/**
 * Territory booking URLs (Cal.com team round-robin links).
 * Override via environment variables without touching code.
 */
export function getSegmentUrls(): Record<RoutingSegment, string> {
  return {
    "US Enterprise":
      process.env.US_ENTERPRISE_BOOKING_URL ||
      "https://cal.com/team/acme-sales/us-enterprise",
    "US Mid-market":
      process.env.US_MIDMARKET_BOOKING_URL ||
      "https://cal.com/team/acme-sales/us-midmarket",
    "US SMB":
      process.env.US_SMB_BOOKING_URL ||
      "https://cal.com/team/acme-sales/us-smb",
    "EMEA Enterprise":
      process.env.EMEA_ENTERPRISE_BOOKING_URL ||
      "https://cal.com/team/acme-sales/emea-enterprise",
    "EMEA SMB":
      process.env.EMEA_SMB_BOOKING_URL ||
      "https://cal.com/team/acme-sales/emea-smb",
    APAC:
      process.env.APAC_BOOKING_URL ||
      "https://cal.com/team/acme-sales/apac",
  };
}

/**
 * Direct Cal.com links keyed by CRM workspace-member email (lowercase).
 * When an inbound lead matches an already-owned company in your CRM, they
 * bypass territory round-robin and book directly with the account owner.
 */
export const REP_BOOKING_URLS: Record<string, string> = {
  "alex@acme.example": "https://cal.com/team/acme-sales/alex",
  "jordan@acme.example": "https://cal.com/team/acme-sales/jordan",
  "sam@acme.example": "https://cal.com/team/acme-sales/sam",
  "priya@acme.example": "https://cal.com/team/acme-sales/priya",
};

/**
 * Internal domains that always see a booking link (handy for QA by your own team).
 */
export const ALWAYS_BOOK_EMAIL_DOMAINS: readonly string[] = ["acme.example"];

/**
 * Form `help` values that represent product support rather than sales inquiries.
 * Leads matching these are redirected to the thank-you page and excluded from CRM sales pipelines.
 */
export const PRODUCT_HELP_VALUES = new Set([
  "i need help using the product",
  "i need help using acme",
  "product support",
]);

/**
 * Countries excluded from automatic self-serve booking redirects (optional).
 * Accepts ISO-2 codes (e.g. `"RU"`) or full names (e.g. `"Russia"`); normalized automatically.
 * Matching leads still enter the CRM for async SDR review.
 */
export const EXCLUDED_AUTOBOOK_COUNTRIES = new Set<string>([]);

/**
 * Territory resolver: plain TypeScript — easy to read, test, and backtest.
 *
 * Maps Americas (US, CA, LATAM) to US segments, EMEA countries to EMEA segments,
 * APAC countries to APAC, and unknown countries to `getDefaultRegion()`.
 */
export function resolveTerritory(
  companyCountry: string | null,
  employeeCount: number | null,
  defaultRegion: SalesRegion = getDefaultRegion()
): { segment: RoutingSegment; bookingUrl: string } {
  const urls = getSegmentUrls();
  const region = resolveSalesRegion(companyCountry, defaultRegion);

  if (region === "US") {
    if (employeeCount !== null && employeeCount >= 500) {
      return { segment: "US Enterprise", bookingUrl: urls["US Enterprise"] };
    }
    if (employeeCount !== null && employeeCount >= 200) {
      return { segment: "US Mid-market", bookingUrl: urls["US Mid-market"] };
    }
    return { segment: "US SMB", bookingUrl: urls["US SMB"] };
  }

  if (region === "APAC") {
    return { segment: "APAC", bookingUrl: urls.APAC };
  }

  if (employeeCount !== null && employeeCount >= 250) {
    return { segment: "EMEA Enterprise", bookingUrl: urls["EMEA Enterprise"] };
  }
  return { segment: "EMEA SMB", bookingUrl: urls["EMEA SMB"] };
}
