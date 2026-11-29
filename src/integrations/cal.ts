import { createHmac, timingSafeEqual } from "node:crypto";

export interface CalWebhookPayload {
  triggerEvent?: string;
  createdAt?: string;
  payload?: {
    uid?: string;
    title?: string;
    startTime?: string;
    endTime?: string;
    organizer?: { email?: string; name?: string };
    attendees?: Array<{ email?: string; name?: string }>;
    metadata?: Record<string, unknown>;
  };
}

export interface NormalizedCalBooking {
  event: "BOOKING_CREATED" | "BOOKING_RESCHEDULED" | "BOOKING_CANCELLED";
  bookingUid: string;
  title: string;
  startTime: string;
  organizerEmail: string;
  attendeeEmail: string;
  attendeeName: string | null;
  leadUuid: string | null;
}

const SUPPORTED_EVENTS = new Set([
  "BOOKING_CREATED",
  "BOOKING_RESCHEDULED",
  "BOOKING_CANCELLED",
]);

/**
 * Constant-time HMAC-SHA256 verification against Cal.com's `X-Cal-Signature-256` header.
 */
export function isValidCalSignature(
  rawBody: string,
  signatureHeader: string | null | undefined,
  secret: string
): boolean {
  if (!signatureHeader || !secret) return false;
  const expected = createHmac("sha256", secret).update(rawBody).digest("hex");
  const provided = signatureHeader.trim().toLowerCase();
  if (expected.length !== provided.length) return false;
  return timingSafeEqual(Buffer.from(expected), Buffer.from(provided));
}

/**
 * Reads primary + rotated signing secrets from `CAL_WEBHOOK_SECRET` and `CAL_WEBHOOK_SECRETS`.
 */
export function getCalSigningSecrets(): string[] {
  const secrets: string[] = [];
  if (process.env.CAL_WEBHOOK_SECRET) {
    secrets.push(process.env.CAL_WEBHOOK_SECRET);
  }
  if (process.env.CAL_WEBHOOK_SECRETS) {
    const parsed: unknown = JSON.parse(process.env.CAL_WEBHOOK_SECRETS);
    if (
      !Array.isArray(parsed) ||
      parsed.some((s) => typeof s !== "string" || !s)
    ) {
      throw new Error("CAL_WEBHOOK_SECRETS must be a JSON array of non-empty strings");
    }
    secrets.push(...parsed);
  }
  return secrets;
}

export function normalizeCalWebhook(
  input: CalWebhookPayload
): NormalizedCalBooking | null {
  const event = input.triggerEvent;
  if (!event || !SUPPORTED_EVENTS.has(event)) return null;

  const p = input.payload;
  const bookingUid = p?.uid?.trim();
  const organizerEmail = p?.organizer?.email?.trim().toLowerCase();
  const attendee = p?.attendees?.[0];
  const attendeeEmail = attendee?.email?.trim().toLowerCase();

  if (!bookingUid || !organizerEmail || !attendeeEmail) {
    throw new Error("Cal webhook missing uid, organizer email, or attendee email");
  }

  const rawLeadUuid = p?.metadata?.lead_uuid;
  return {
    event: event as NormalizedCalBooking["event"],
    bookingUid,
    title: p?.title ?? "Sales meeting",
    startTime: p?.startTime ?? "",
    organizerEmail,
    attendeeEmail,
    attendeeName: attendee?.name ?? null,
    leadUuid: typeof rawLeadUuid === "string" ? rawLeadUuid : null,
  };
}
