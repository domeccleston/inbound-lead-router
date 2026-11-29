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

function assertLiveApproved(): void {
  if (process.env.INBOUND_LIVE_ENABLED !== "true") {
    throw new Error("Refusing live execution: INBOUND_LIVE_ENABLED is not 'true'");
  }
}

export const processInboundLeadTask = task({
  id: "process-inbound-lead",
  maxDuration: 180,
  run: async (payload: ProcessInboundLeadPayload) => {
    let decision = payload.decision;
    let resolvedDomain = payload.domain;
    let companyName = payload.companyName;
    let needsBookingOutreach = false;

    // Two-speed enrichment: if the fast browser pass ran (corporate domain) and
    // either missed or wants deeper research, run Parallel async enrichment and
    // flag `needsBookingOutreach` if a qualified buyer was sent to `/thanks.html`.
    if (decision.enrichmentRan && (!decision.showBooking || decision.tier === "unresolved")) {
      const deep = await enrichCompanyDeep(payload.decision.submittedDomain);
      if (deep) {
        const canonical = deep.canonicalDomain ?? resolvedDomain;
        const owner =
          (await lookupCompanyAccountOwner(canonical)) ??
          (canonical !== payload.decision.submittedDomain
            ? await lookupCompanyAccountOwner(payload.decision.submittedDomain)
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
        resolvedDomain = reconciled.resolvedDomain;
        companyName = reconciled.companyName || companyName;
        needsBookingOutreach = reconciled.needsBookingOutreach;
      }
    }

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
      needsBookingOutreach
        ? `• *Action:* Deep enrichment qualified this account after redirect — send ${decision.bookingUrl}`
        : null,
      payload.answers.notes ? `• *Notes:* ${payload.answers.notes}` : null,
    ]
      .filter(Boolean)
      .join("\n");

    if (payload.mode === "shadow") {
      logger.info("Shadow mode: skipping CRM writes", {
        leadUuid: payload.leadUuid,
        needsBookingOutreach,
      });
      await postSlackMessage(process.env.SLACK_SHADOW_LEADS_CHANNEL_ID, summary);
      return {
        mode: "shadow",
        writes: 0,
        leadUuid: payload.leadUuid,
        needsBookingOutreach,
      };
    }

    assertLiveApproved();
    const records = await upsertInboundLeadRecords({
      leadUuid: payload.leadUuid,
      email: payload.email,
      firstName: payload.firstName,
      lastName: payload.lastName,
      domain: resolvedDomain,
      companyName: companyName || null,
      tierLabel: decision.tierLabel,
      segment: decision.segment,
    });

    await postSlackMessage(process.env.SLACK_LEADS_CHANNEL_ID, summary);

    return {
      mode: "live",
      leadUuid: payload.leadUuid,
      needsBookingOutreach,
      records,
    };
  },
});
