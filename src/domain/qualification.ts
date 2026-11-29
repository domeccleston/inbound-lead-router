import {
  ALWAYS_BOOK_EMAIL_DOMAINS,
  EXCLUDED_AUTOBOOK_COUNTRIES,
  PRODUCT_HELP_VALUES,
  QUALIFICATION_CRITERIA,
  type QualificationCriteria,
} from "../config/routing";
import { normalizeCountryCode } from "./country";
import { hasOrgDomain, isFreeEmailDomain, isUniversityDomain } from "./email";

export interface CompanyEnrichment {
  name: string | null;
  employees: number | null;
  funding: number | null;
  industry: string | null;
  country: string | null;
  canonicalDomain: string | null;
}

export interface QualificationResult {
  qualified: boolean;
  reason: string;
}

/**
 * Distinguishing `"unresolved"` from Tier 3 prevents silently lumping
 * enrichment misses in with genuinely small companies.
 */
export type LeadTier = 1 | 2 | 3 | "unresolved";

const LEAD_TIER_LABELS: Record<LeadTier, string> = {
  1: "Inbound Tier 1",
  2: "Inbound Tier 2",
  3: "Inbound Tier 3",
  unresolved: "Inbound Tier Unresolved",
};

export function leadTierLabel(tier: LeadTier): string {
  return LEAD_TIER_LABELS[tier];
}

export function qualifyLead(
  domain: string,
  enrichment: Pick<CompanyEnrichment, "employees" | "funding">,
  criteria: QualificationCriteria = QUALIFICATION_CRITERIA
): QualificationResult {
  if (isFreeEmailDomain(domain)) {
    return { qualified: false, reason: "free_email_domain" };
  }
  if (isUniversityDomain(domain)) {
    return { qualified: false, reason: "academic_domain" };
  }
  if (
    enrichment.employees !== null &&
    enrichment.employees >= criteria.minEmployees
  ) {
    return { qualified: true, reason: "employees" };
  }
  if (
    enrichment.funding !== null &&
    enrichment.funding >= criteria.minFundingUsd
  ) {
    return { qualified: true, reason: "funding" };
  }
  if (enrichment.employees === null && enrichment.funding === null) {
    return { qualified: false, reason: "enrichment_unresolved" };
  }
  return { qualified: false, reason: "below_threshold" };
}

export function assignLeadTier(
  employeeCount: number | null,
  qualified: boolean,
  enrichmentRan: boolean,
  criteria: QualificationCriteria = QUALIFICATION_CRITERIA
): LeadTier {
  if (qualified) return 1;
  if (!enrichmentRan) return 3;
  if (employeeCount === null) return "unresolved";
  if (employeeCount >= criteria.minEmployees) return 1;
  if (employeeCount >= criteria.tier2MinEmployees) return 2;
  return 3;
}

function normalizeText(value?: string | null): string {
  return (value ?? "")
    .trim()
    .toLowerCase()
    .replaceAll("’", "'")
    .replaceAll("'s", "s")
    .replace(/\s+/g, " ");
}

export function isSupportInquiry(
  help?: string | null,
  support?: string | null
): boolean {
  if (normalizeText(support).length > 0) return true;
  return PRODUCT_HELP_VALUES.has(normalizeText(help));
}

export function shouldSendToCrm(
  help?: string | null,
  support?: string | null
): boolean {
  return !isSupportInquiry(help, support);
}

export function isCountryExcludedFromAutobook(
  country?: string | null,
  excludedCountries: ReadonlySet<string> = EXCLUDED_AUTOBOOK_COUNTRIES
): boolean {
  const normalizedCode = normalizeCountryCode(country);
  if (!normalizedCode) return false;
  for (const entry of excludedCountries) {
    const entryCode = normalizeCountryCode(entry) ?? entry.toUpperCase().trim();
    if (entryCode === normalizedCode) return true;
  }
  return false;
}

export interface BookingEligibilityInput {
  email: string;
  domain: string;
  qualified: boolean;
  tier: LeadTier;
  hasAccountOwner?: boolean;
  help?: string | null;
  support?: string | null;
  hqCountry?: string | null;
  excludedCountries?: ReadonlySet<string>;
}

export function shouldShowBookingRedirect(
  input: BookingEligibilityInput
): boolean {
  const emailLower = input.email.trim().toLowerCase();
  if (
    ALWAYS_BOOK_EMAIL_DOMAINS.some((d) => emailLower.endsWith(`@${d}`))
  ) {
    return true;
  }

  if (isSupportInquiry(input.help, input.support)) {
    return false;
  }

  if (isCountryExcludedFromAutobook(input.hqCountry, input.excludedCountries)) {
    return false;
  }

  // Existing CRM-owned accounts always route straight to their AE's calendar,
  // bypassing size thresholds and enrichment misses.
  if (input.hasAccountOwner) {
    return true;
  }

  // Example policy: non-US `.org` domains often represent NGOs/schools; route async.
  const normalizedCountry = normalizeCountryCode(input.hqCountry);
  const isKnownNonUs = Boolean(normalizedCountry) && normalizedCountry !== "US";
  if (isKnownNonUs && hasOrgDomain(input.domain)) {
    return false;
  }

  return input.qualified;
}
