import { logger, task } from "@trigger.dev/sdk/v3";
import type { CompanyEnrichment } from "../src/domain/qualification";
import {
  reconcileDeepEnrichment,
  type RoutingDecision,
} from "../src/domain/routing";
import {
  lookupCompanyAccountOwner,
  upsertInboundLeadRecords,
} from "../src/integrations/attio";
import { buildCalBookingUrl } from "../src/integrations/cal";
import { enrichCompanyDeep } from "../src/integrations/enrichment";
import { postSlackMessage } from "../src/integrations/slack";
import type { InboundMode } from "../src/integrations/trigger";

export interface ProcessInboundLeadPayload {
  mode: InboundMode;
  leadUuid: string;
  email: string;
  firstName: string;
  lastName: string;
  companyName: string;
  domain: string;
  decision: RoutingDecision;
  enrichment: CompanyEnrichment;
  answers: { help: string; notes: string };
}

export interface ProcessInboundLeadDeps {
  enrichCompanyDeep: typeof enrichCompanyDeep;
  lookupCompanyAccountOwner: typeof lookupCompanyAccountOwner;
  upsertInboundLeadRecords: typeof upsertInboundLeadRecords;
  postSlackMessage: typeof postSlackMessage;
  logInfo: (message: string, properties?: Record<string, unknown>) => void;
}

const DEFAULT_DEPS: ProcessInboundLeadDeps = {
  enrichCompanyDeep,
  lookupCompanyAccountOwner,
  upsertInboundLeadRecords,
  postSlackMessage,
  logInfo: (message, properties) => logger.info(message, properties),
};

export async function handleProcessInboundLead(
  payload: ProcessInboundLeadPayload,
  overrides: Partial<ProcessInboundLeadDeps> = {}
) {
  const deps: ProcessInboundLeadDeps = { ...DEFAULT_DEPS, ...overrides };

  let decision = payload.decision;
  let enrichment = payload.enrichment;
  let resolvedDomain = payload.domain;
  let companyName = payload.companyName;
  let needsBookingOutreach = false;

  // Two-speed enrichment: only run slower async enrichment when the fast browser
  // pass ran on a corporate domain and returned an unresolved miss (avoid burning
  // credits re-enriching Tier 2/3 SMBs that PDL already confidently identified).
  if (decision.enrichmentRan && decision.tier === "unresolved") {
    const deep = await deps.enrichCompanyDeep(payload.decision.submittedDomain);
    if (deep) {
      const canonical = deep.canonicalDomain ?? resolvedDomain;
      const owner =
        (await deps.lookupCompanyAccountOwner(canonical)) ??
        (canonical !== payload.decision.submittedDomain
          ? await deps.lookupCompanyAccountOwner(payload.decision.submittedDomain)
          : null);

      const reconciled = reconcileDeepEnrichment({
        leadUuid: payload.leadUuid,
        email: payload.email,
        submittedDomain: payload.decision.submittedDomain,
        browserBookingOffered: payload.decision.showBooking,
        deepEnrichment: deep,
        accountOwner: owner,
        help: payload.answers.help,
        ipCountry: payload.decision.countryUsed,
      });

      decision = reconciled.decision;
      enrichment = deep;
      resolvedDomain = reconciled.resolvedDomain;
      companyName = reconciled.companyName || companyName;
      needsBookingOutreach = reconciled.needsBookingOutreach;
    }
  }

  const recoveryBookingUrl = needsBookingOutreach
    ? buildCalBookingUrl(decision.bookingUrl, {
        firstName: payload.firstName,
        lastName: payload.lastName,
        email: payload.email,
        leadUuid: payload.leadUuid,
      })
    : null;

  const header = needsBookingOutreach
    ? `🚨 *Missed booking link — follow up needed* (${payload.mode})`
    : `${decision.qualified ? "✅" : "ℹ️"} *New inbound lead* (${payload.mode})`;

  const summary = [
    header,
    `• *Company:* ${companyName || resolvedDomain}`,
    `• *Contact:* ${[payload.firstName, payload.lastName].filter(Boolean).join(" ") || payload.email} (${payload.email})`,
    `• *Tier:* ${decision.tierLabel} — ${decision.qualificationReason}`,
    `• *Route:* ${decision.accountOwnerEmail ? `Owner ${decision.accountOwnerEmail}` : decision.segment ?? "Fallback"}`,
    `• *Booking link shown:* ${payload.decision.showBooking ? "Yes" : "No"}`,
    recoveryBookingUrl
      ? `• *Action:* Deep enrichment qualified this account after redirect — send ${recoveryBookingUrl}`
      : null,
    payload.answers.notes ? `• *Notes:* ${payload.answers.notes}` : null,
  ]
    .filter(Boolean)
    .join("\n");

  if (payload.mode === "shadow") {
    deps.logInfo("Shadow mode: skipping CRM writes", {
      leadUuid: payload.leadUuid,
      needsBookingOutreach,
    });
    await deps.postSlackMessage(
      process.env.SLACK_SHADOW_LEADS_CHANNEL_ID,
      summary,
      { shadow: true }
    );
    return {
      mode: "shadow" as const,
      writes: 0,
      leadUuid: payload.leadUuid,
      needsBookingOutreach,
    };
  }

  const records = await deps.upsertInboundLeadRecords({
    leadUuid: payload.leadUuid,
    email: payload.email,
    firstName: payload.firstName,
    lastName: payload.lastName,
    domain: resolvedDomain,
    companyName: companyName || null,
    tierLabel: decision.tierLabel,
    segment: decision.segment,
    enrichment,
    answers: payload.answers,
  });

  await deps.postSlackMessage(process.env.SLACK_LEADS_CHANNEL_ID, summary);

  return {
    mode: "live" as const,
    leadUuid: payload.leadUuid,
    needsBookingOutreach,
    records,
  };
}

export const processInboundLeadTask = task({
  id: "process-inbound-lead",
  maxDuration: 180,
  run: async (payload: ProcessInboundLeadPayload) =>
    handleProcessInboundLead(payload),
});
