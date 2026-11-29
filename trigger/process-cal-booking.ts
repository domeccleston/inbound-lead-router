import { logger, task } from "@trigger.dev/sdk/v3";
import { upsertInboundLeadRecords } from "../src/integrations/attio";
import type { NormalizedCalBooking } from "../src/integrations/cal";
import { postSlackMessage } from "../src/integrations/slack";
import type { InboundMode } from "../src/integrations/trigger";
import { extractDomainFromEmail } from "../src/domain/email";

export interface ProcessCalBookingPayload {
  mode: InboundMode;
  booking: NormalizedCalBooking;
}

export const processCalBookingTask = task({
  id: "process-cal-booking",
  queue: { concurrencyLimit: 1 },
  maxDuration: 120,
  run: async ({ mode, booking }: ProcessCalBookingPayload) => {
    const message = [
      `📅 *Meeting ${booking.event.replace("BOOKING_", "").toLowerCase()}* (${mode})`,
      `• *Attendee:* ${booking.attendeeName ? `${booking.attendeeName} (${booking.attendeeEmail})` : booking.attendeeEmail}`,
      `• *Host:* ${booking.organizerEmail}`,
      booking.startTime ? `• *Start:* ${booking.startTime}` : null,
      booking.leadUuid ? `• *Lead UUID:* \`${booking.leadUuid}\`` : null,
    ]
      .filter(Boolean)
      .join("\n");

    if (mode === "shadow") {
      logger.info("Shadow mode: skipping CRM booking updates", {
        bookingUid: booking.bookingUid,
      });
      await postSlackMessage(
        process.env.SLACK_SHADOW_MEETINGS_CHANNEL_ID,
        message
      );
      return { mode: "shadow", writes: 0, bookingUid: booking.bookingUid };
    }

    if (process.env.INBOUND_LIVE_ENABLED !== "true") {
      throw new Error("Refusing live execution: INBOUND_LIVE_ENABLED is not 'true'");
    }

    const domain = extractDomainFromEmail(booking.attendeeEmail) ?? "unknown";
    const records = await upsertInboundLeadRecords({
      leadUuid: booking.leadUuid ?? booking.bookingUid,
      email: booking.attendeeEmail,
      firstName: booking.attendeeName?.split(" ")[0],
      lastName: booking.attendeeName?.split(" ").slice(1).join(" "),
      domain,
      tierLabel: "Booked",
      segment: null,
    });

    await postSlackMessage(process.env.SLACK_MEETINGS_CHANNEL_ID, message);
    return { mode: "live", bookingUid: booking.bookingUid, records };
  },
});
