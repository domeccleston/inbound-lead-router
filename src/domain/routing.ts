import { resolveTerritory, type RoutingSegment } from "../config/routing";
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
  const enrichmentRan =
    !isFreeEmailDomain(input.domain) && !isUniversityDomain(input.domain);

  const qualification = qualifyLead(input.domain, input.enrichment);
  const tier = assignLeadTier(
    input.enrichment.employees,
    qualification.qualified,
    enrichmentRan
  );

  // Fall back to GeoIP country if enrichment didn't return an HQ country.
  const countryUsed = input.enrichment.country || input.ipCountry || null;
  const territory = resolveTerritory(countryUsed, input.enrichment.employees);

  const showBooking = shouldShowBookingRedirect({
    email: input.email,
    domain: input.domain,
    qualified: qualification.qualified,
    tier,
    help: input.help,
    support: input.support,
    hqCountry: countryUsed,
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

/**
 * Emit one structured JSON log line per routing decision so you can audit
 * unresolved rates, tier splits, and latency directly in Vercel/CloudWatch logs.
 */
export function logRoutingDecision(
  decision: RoutingDecision,
  meta: { durationMs: number; isTest: boolean }
): void {
  console.log(
    JSON.stringify({
      event: "inbound_routing_decision",
      lead_uuid: decision.leadUuid,
      submitted_domain: decision.submittedDomain,
      canonical_domain: decision.canonicalDomain,
      enrichment_ran: decision.enrichmentRan,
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
