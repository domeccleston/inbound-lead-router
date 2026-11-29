import { createHmac, timingSafeEqual } from "node:crypto";
import { ALWAYS_BOOK_EMAIL_DOMAINS } from "../config/routing";
import { extractDomainFromEmail } from "../domain/email";

export interface CalWebhookPayload {
  triggerEvent?: string;
  createdAt?: string;
  payload?: {
    uid?: string;
    rescheduleUid?: string;
    title?: string;
    startTime?: string;
    endTime?: string;
    organizer?: { email?: string; name?: string };
    attendees?: Array<{ email?: string; name?: string }>;
    responses?: Record<string, { value?: unknown }>;
    metadata?: Record<string, unknown>;
  };
}

export interface NormalizedCalBooking {
  event: "BOOKING_CREATED" | "BOOKING_RESCHEDULED" | "BOOKING_CANCELLED";
  bookingUid: string;
  /**
   * Stable meeting identity across reschedules. Cal.com mints a new `uid` on
   * reschedule and points `rescheduleUid` at the previous booking; keying CRM
   * writes on `originalBookingUid` (with note-body fallback for chained reschedules
   * and cancellations) prevents duplicate meeting records.
   */
  originalBookingUid: string;
  title: string;
  startTime: string;
  organizerEmail: string;
  attendeeEmail: string;
  attendeeName: string | null;
  leadUuid: string | null;
  /** Optional SDR attribution passed via hidden Cal.com field `?booked-by=...`. */
  bookedBy: string | null;
}

const SUPPORTED_EVENTS = new Set([
  "BOOKING_CREATED",
  "BOOKING_RESCHEDULED",
  "BOOKING_CANCELLED",
]);

/**
 * Appends Cal.com prefill query params (`name`, `email`, `metadata[lead_uuid]`)
 * so both synchronous redirects and async deep-enrichment recovery links preserve
 * end-to-end lead attribution.
 */
export function buildCalBookingUrl(
  bookingUrl: string,
  prospect: {
    firstName?: string;
    lastName?: string;
    email: string;
    leadUuid: string;
  }
): string {
  const params = new URLSearchParams();
  const fullName = [prospect.firstName, prospect.lastName]
    .filter(Boolean)
    .join(" ")
    .trim();
  if (fullName) params.set("name", fullName);
  params.set("email", prospect.email);
  params.set("metadata[lead_uuid]", prospect.leadUuid);
  return `${bookingUrl}${bookingUrl.includes("?") ? "&" : "?"}${params.toString()}`;
}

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

function selectProspectAttendee(
  attendees: Array<{ email?: string; name?: string }> | undefined,
  organizerEmail: string
): { email?: string; name?: string } | undefined {
  const valid = (attendees ?? []).filter((a) => a.email?.trim());
  if (valid.length <= 1) return valid[0];

  const internalDomains = new Set(
    ALWAYS_BOOK_EMAIL_DOMAINS.map((d) => d.trim().toLowerCase())
  );
  const organizerDomain = extractDomainFromEmail(organizerEmail);
  if (organizerDomain) internalDomains.add(organizerDomain);

  const external = valid.find((a) => {
    const domain = extractDomainFromEmail(a.email ?? "");
    return domain !== null && !internalDomains.has(domain);
  });
  return external ?? valid[0];
}

export function normalizeCalWebhook(
  input: CalWebhookPayload
): NormalizedCalBooking | null {
  const event = input.triggerEvent;
  if (!event || !SUPPORTED_EVENTS.has(event)) return null;

  const p = input.payload;
  const bookingUid = p?.uid?.trim();
  const organizerEmail = p?.organizer?.email?.trim().toLowerCase();
  const attendee = organizerEmail
    ? selectProspectAttendee(p?.attendees, organizerEmail)
    : p?.attendees?.[0];
  const attendeeEmail = attendee?.email?.trim().toLowerCase();

  if (!bookingUid || !organizerEmail || !attendeeEmail) {
    throw new Error("Cal webhook missing uid, organizer email, or attendee email");
  }

  const rawLeadUuid = p?.metadata?.lead_uuid;
  const rawBookedBy =
    p?.responses?.["booked-by"]?.value ?? p?.metadata?.booked_by;
  const originalBookingUid = p?.rescheduleUid?.trim() || bookingUid;

  return {
    event: event as NormalizedCalBooking["event"],
    bookingUid,
    originalBookingUid,
    title: p?.title ?? "Sales meeting",
    startTime: p?.startTime ?? "",
    organizerEmail,
    attendeeEmail,
    attendeeName: attendee?.name ?? null,
    leadUuid: typeof rawLeadUuid === "string" ? rawLeadUuid : null,
    bookedBy:
      typeof rawBookedBy === "string" && rawBookedBy.trim()
        ? rawBookedBy.trim()
        : null,
  };
}
