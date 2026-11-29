import { logger, task } from "@trigger.dev/sdk/v3";
import type { CompanyEnrichment } from "../src/domain/qualification";
import type { RoutingDecision } from "../src/domain/routing";
import { upsertInboundLeadRecords } from "../src/integrations/attio";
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
  maxDuration: 120,
  run: async (payload: ProcessInboundLeadPayload) => {
    const summary = [
      `${payload.decision.qualified ? "✅" : "ℹ️"} *New inbound lead* (${payload.mode})`,
      `• *Company:* ${payload.companyName || payload.domain}`,
      `• *Contact:* ${[payload.firstName, payload.lastName].filter(Boolean).join(" ") || payload.email} (${payload.email})`,
      `• *Tier:* ${payload.decision.tierLabel} — ${payload.decision.qualificationReason}`,
      `• *Route:* ${payload.decision.accountOwnerEmail ? `Owner ${payload.decision.accountOwnerEmail}` : payload.decision.segment ?? "Fallback"}`,
      `• *Booking link shown:* ${payload.decision.showBooking ? "Yes" : "No"}`,
      payload.answers.notes ? `• *Notes:* ${payload.answers.notes}` : null,
    ]
      .filter(Boolean)
      .join("\n");

    if (payload.mode === "shadow") {
      logger.info("Shadow mode: skipping CRM writes", { leadUuid: payload.leadUuid });
      await postSlackMessage(process.env.SLACK_SHADOW_LEADS_CHANNEL_ID, summary);
      return { mode: "shadow", writes: 0, leadUuid: payload.leadUuid };
    }

    assertLiveApproved();
    const records = await upsertInboundLeadRecords({
      leadUuid: payload.leadUuid,
      email: payload.email,
      firstName: payload.firstName,
      lastName: payload.lastName,
      domain: payload.domain,
      companyName: payload.companyName || null,
      tierLabel: payload.decision.tierLabel,
      segment: payload.decision.segment,
    });

    await postSlackMessage(process.env.SLACK_LEADS_CHANNEL_ID, summary);

    return {
      mode: "live",
      leadUuid: payload.leadUuid,
      records,
    };
  },
});
