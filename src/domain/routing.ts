import {
  QUALIFICATION_CRITERIA,
  resolveTerritory,
  type QualificationCriteria,
  type RoutingSegment,
} from "../config/routing";
import { normalizeCountryCode, type SalesRegion } from "./country";
import {
  assignLeadTier,
  leadTierLabel,
  qualifyLead,
  shouldSendToCrm,
  shouldShowBookingRedirect,
  type CompanyEnrichment,
  type LeadTier,
} from "./qualification";
import { isFreeEmailDomain, isUniversityDomain } from "./email";

export interface AccountOwner {
  email: string;
  bookingUrl: string;
}

export interface RoutingDecisionInput {
  leadUuid: string;
  email: string;
  domain: string;
  enrichment: CompanyEnrichment;
  accountOwner: AccountOwner | null;
  help?: string | null;
  support?: string | null;
  ipCountry?: string | null;
  criteria?: QualificationCriteria;
  defaultRegion?: SalesRegion;
  excludedCountries?: ReadonlySet<string>;
}

export interface RoutingDecision {
  leadUuid: string;
  email: string;
  submittedDomain: string;
  canonicalDomain: string | null;
  enrichmentRan: boolean;
  qualified: boolean;
  qualificationReason: string;
  tier: LeadTier;
  tierLabel: string;
  segment: RoutingSegment | null;
  accountOwnerEmail: string | null;
  bookingUrl: string;
  showBooking: boolean;
  sendToCrm: boolean;
  countryUsed: string | null;
}

/**
 * Pure decision function: takes normalized submission + enrichment + CRM owner
 * and returns a complete, auditable routing decision.
 */
export function evaluateLeadRoute(input: RoutingDecisionInput): RoutingDecision {
  const criteria = input.criteria ?? QUALIFICATION_CRITERIA;
  const enrichmentRan =
    !isFreeEmailDomain(input.domain) && !isUniversityDomain(input.domain);

  const qualification = qualifyLead(input.domain, input.enrichment, criteria);
  const tier = assignLeadTier(
    input.enrichment.employees,
    qualification.qualified,
    enrichmentRan,
    criteria
  );

  // Normalize country from enrichment first, falling back to GeoIP header.
  const countryUsed =
    normalizeCountryCode(input.enrichment.country) ??
    normalizeCountryCode(input.ipCountry) ??
    null;
  const territory = resolveTerritory(
    countryUsed,
    input.enrichment.employees,
    input.defaultRegion
  );

  const showBooking = shouldShowBookingRedirect({
    email: input.email,
    domain: input.domain,
    qualified: qualification.qualified,
    tier,
    hasAccountOwner: Boolean(input.accountOwner),
    help: input.help,
    support: input.support,
    hqCountry: countryUsed,
    excludedCountries: input.excludedCountries,
  });

  return {
    leadUuid: input.leadUuid,
    email: input.email,
    submittedDomain: input.domain,
    canonicalDomain: input.enrichment.canonicalDomain,
    enrichmentRan,
    qualified: qualification.qualified,
    qualificationReason: qualification.reason,
    tier,
    tierLabel: leadTierLabel(tier),
    segment: input.accountOwner ? null : territory.segment,
    accountOwnerEmail: input.accountOwner?.email ?? null,
    bookingUrl: input.accountOwner?.bookingUrl ?? territory.bookingUrl,
    showBooking,
    sendToCrm: shouldSendToCrm(input.help, input.support),
    countryUsed,
  };
}

export interface DeepEnrichmentReconciliation {
  decision: RoutingDecision;
  resolvedDomain: string;
  companyName: string | null;
  /**
   * True when the fast browser pass sent the prospect to the fallback page
   * (e.g. PDL miss or email-only domain alias), but deeper async enrichment
   * subsequently proved they qualified for an instant booking link.
   */
  needsBookingOutreach: boolean;
}

/**
 * Re-evaluates a lead after slower async enrichment finishes in the background
 * worker. Flags `needsBookingOutreach` whenever a qualified buyer missed the
 * instant booking redirect so an AE/SDR can send their direct booking link.
 */
export function reconcileDeepEnrichment(input: {
  leadUuid: string;
  email: string;
  submittedDomain: string;
  browserBookingOffered: boolean;
  deepEnrichment: CompanyEnrichment;
  accountOwner: AccountOwner | null;
  help?: string | null;
  support?: string | null;
  ipCountry?: string | null;
}): DeepEnrichmentReconciliation {
  const resolvedDomain =
    input.deepEnrichment.canonicalDomain?.trim().toLowerCase() ||
    input.submittedDomain;

  const decision = evaluateLeadRoute({
    leadUuid: input.leadUuid,
    email: input.email,
    domain: input.submittedDomain,
    enrichment: input.deepEnrichment,
    accountOwner: input.accountOwner,
    help: input.help,
    support: input.support,
    ipCountry: input.ipCountry,
  });

  return {
    decision,
    resolvedDomain,
    companyName: input.deepEnrichment.name,
    needsBookingOutreach: decision.showBooking && !input.browserBookingOffered,
  };
}

/**
 * Emit one structured JSON log line per routing decision so you can audit
 * unresolved rates, tier splits, and latency directly in Vercel/CloudWatch logs.
 */
export function logRoutingDecision(
  decision: RoutingDecision,
  meta: { durationMs: number; isTest: boolean; timedOut?: boolean }
): void {
  console.log(
    JSON.stringify({
      event: "inbound_routing_decision",
      lead_uuid: decision.leadUuid,
      submitted_domain: decision.submittedDomain,
      canonical_domain: decision.canonicalDomain,
      enrichment_ran: decision.enrichmentRan,
      enrichment_timed_out: Boolean(meta.timedOut),
      qualified: decision.qualified,
      qualification_reason: decision.qualificationReason,
      tier: decision.tier,
      segment: decision.segment,
      has_account_owner: decision.accountOwnerEmail !== null,
      show_booking: decision.showBooking,
      send_to_crm: decision.sendToCrm,
      country_used: decision.countryUsed,
      duration_ms: Math.round(meta.durationMs),
      is_test: meta.isTest,
    })
  );
}
