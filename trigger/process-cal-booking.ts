import { logger, task } from "@trigger.dev/sdk/v3";
import { extractDomainFromEmail } from "../src/domain/email";
import {
  assignCompanyOwnerIfEmpty,
  lookupCompanyAccountOwner,
  upsertCalBookingRecord,
  upsertInboundLeadRecords,
} from "../src/integrations/attio";
import type { NormalizedCalBooking } from "../src/integrations/cal";
import { postSlackMessage } from "../src/integrations/slack";
import type { InboundMode } from "../src/integrations/trigger";

export interface ProcessCalBookingPayload {
  mode: InboundMode;
  booking: NormalizedCalBooking;
}

export interface ProcessCalBookingDeps {
  lookupCompanyAccountOwner: typeof lookupCompanyAccountOwner;
  upsertInboundLeadRecords: typeof upsertInboundLeadRecords;
  upsertCalBookingRecord: typeof upsertCalBookingRecord;
  assignCompanyOwnerIfEmpty: typeof assignCompanyOwnerIfEmpty;
  postSlackMessage: typeof postSlackMessage;
  logInfo: (message: string, properties?: Record<string, unknown>) => void;
}

const DEFAULT_DEPS: ProcessCalBookingDeps = {
  lookupCompanyAccountOwner,
  upsertInboundLeadRecords,
  upsertCalBookingRecord,
  assignCompanyOwnerIfEmpty,
  postSlackMessage,
  logInfo: (message, properties) => logger.info(message, properties),
};

export async function handleProcessCalBooking(
  { mode, booking }: ProcessCalBookingPayload,
  overrides: Partial<ProcessCalBookingDeps> = {}
) {
  const deps: ProcessCalBookingDeps = { ...DEFAULT_DEPS, ...overrides };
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
    const existingOwner = await deps.lookupCompanyAccountOwner(domain);
    deps.logInfo("Shadow mode: skipping CRM booking updates", {
      originalBookingUid: booking.originalBookingUid,
      wouldAssignOwner: !existingOwner,
    });
    await deps.postSlackMessage(
      process.env.SLACK_SHADOW_MEETINGS_CHANNEL_ID,
      message,
      { shadow: true }
    );
    return {
      mode: "shadow" as const,
      writes: 0,
      originalBookingUid: booking.originalBookingUid,
      wouldAssignOwner: !existingOwner,
    };
  }

  if (process.env.INBOUND_LIVE_ENABLED !== "true") {
    throw new Error("Refusing live execution: INBOUND_LIVE_ENABLED is not 'true'");
  }

  const records = await deps.upsertInboundLeadRecords({
    leadUuid: booking.leadUuid ?? booking.originalBookingUid,
    email: booking.attendeeEmail,
    firstName: booking.attendeeName?.split(" ")[0],
    lastName: booking.attendeeName?.split(" ").slice(1).join(" "),
    domain,
    tierLabel: "Booked",
    segment: null,
    skipNote: true,
  });

  // Upsert meeting record keyed on originalBookingUid across create/reschedule/cancel.
  const bookingTargetId = records.personId ?? records.companyId;
  const bookingRecord = bookingTargetId
    ? await deps.upsertCalBookingRecord({
        parentObject: records.personId ? "people" : "companies",
        parentRecordId: bookingTargetId,
        booking,
      })
    : { noteId: null, action: "skipped" as const };

  // Only assign company owner on initial booking, and never clobber an existing owner.
  const ownerOutcome =
    booking.event === "BOOKING_CREATED" && records.companyId
      ? await deps.assignCompanyOwnerIfEmpty(
          records.companyId,
          booking.organizerEmail,
          domain
        )
      : "skipped";

  await deps.postSlackMessage(process.env.SLACK_MEETINGS_CHANNEL_ID, message);
  return {
    mode: "live" as const,
    originalBookingUid: booking.originalBookingUid,
    records,
    bookingRecord,
    ownerOutcome,
  };
}

export const processCalBookingTask = task({
  id: "process-cal-booking",
  queue: { concurrencyLimit: 1 },
  maxDuration: 120,
  run: async (payload: ProcessCalBookingPayload) =>
    handleProcessCalBooking(payload),
});
