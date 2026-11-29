import { logger, task } from "@trigger.dev/sdk/v3";
import { extractDomainFromEmail } from "../src/domain/email";
import {
  assignCompanyOwnerIfEmpty,
  lookupCompanyAccountOwner,
  upsertInboundLeadRecords,
} from "../src/integrations/attio";
import type { NormalizedCalBooking } from "../src/integrations/cal";
import { postSlackMessage } from "../src/integrations/slack";
import type { InboundMode } from "../src/integrations/trigger";

export interface ProcessCalBookingPayload {
  mode: InboundMode;
  booking: NormalizedCalBooking;
}

export const processCalBookingTask = task({
  id: "process-cal-booking",
  queue: { concurrencyLimit: 1 },
  maxDuration: 120,
  run: async ({ mode, booking }: ProcessCalBookingPayload) => {
    const domain = extractDomainFromEmail(booking.attendeeEmail) ?? "unknown";
    const isReschedule = booking.originalBookingUid !== booking.bookingUid;

    const message = [
      `📅 *Meeting ${booking.event.replace("BOOKING_", "").toLowerCase()}* (${mode})`,
      `• *Attendee:* ${booking.attendeeName ? `${booking.attendeeName} (${booking.attendeeEmail})` : booking.attendeeEmail}`,
      `• *Host:* ${booking.organizerEmail}`,
      booking.bookedBy ? `• *Booked by (SDR credit):* ${booking.bookedBy}` : null,
      booking.startTime ? `• *Start:* ${booking.startTime}` : null,
      isReschedule
        ? `• *Rescheduled from:* \`${booking.originalBookingUid}\` → \`${booking.bookingUid}\``
        : `• *Booking UID:* \`${booking.originalBookingUid}\``,
      booking.leadUuid ? `• *Lead UUID:* \`${booking.leadUuid}\`` : null,
    ]
      .filter(Boolean)
      .join("\n");

    if (mode === "shadow") {
      const existingOwner = await lookupCompanyAccountOwner(domain);
      logger.info("Shadow mode: skipping CRM booking updates", {
        originalBookingUid: booking.originalBookingUid,
        wouldAssignOwner: !existingOwner,
      });
      await postSlackMessage(
        process.env.SLACK_SHADOW_MEETINGS_CHANNEL_ID,
        message
      );
      return {
        mode: "shadow",
        writes: 0,
        originalBookingUid: booking.originalBookingUid,
        wouldAssignOwner: !existingOwner,
      };
    }

    if (process.env.INBOUND_LIVE_ENABLED !== "true") {
      throw new Error("Refusing live execution: INBOUND_LIVE_ENABLED is not 'true'");
    }

    const records = await upsertInboundLeadRecords({
      leadUuid: booking.leadUuid ?? booking.originalBookingUid,
      email: booking.attendeeEmail,
      firstName: booking.attendeeName?.split(" ")[0],
      lastName: booking.attendeeName?.split(" ").slice(1).join(" "),
      domain,
      tierLabel: "Booked",
      segment: null,
    });

    // Only assign company owner on initial booking, and never clobber an existing owner.
    const ownerOutcome =
      booking.event === "BOOKING_CREATED" && records.companyId
        ? await assignCompanyOwnerIfEmpty(
            records.companyId,
            booking.organizerEmail
          )
        : "skipped";

    await postSlackMessage(process.env.SLACK_MEETINGS_CHANNEL_ID, message);
    return {
      mode: "live",
      originalBookingUid: booking.originalBookingUid,
      records,
      ownerOutcome,
    };
  },
});
