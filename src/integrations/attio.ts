import { REP_BOOKING_URLS } from "../config/routing";
import { isFreeEmailDomain, isUniversityDomain } from "../domain/email";
import type { CompanyEnrichment } from "../domain/qualification";
import type { AccountOwner } from "../domain/routing";
import type { NormalizedCalBooking } from "./cal";
import { abortableSleep, type FetchLike } from "./enrichment";

const ATTIO_API_BASE = "https://api.attio.com/v2";
const MAX_RETRIES = 4;
const NOTES_PAGE_LIMIT = 50;
const NOTES_MAX_PAGES = 10;
const WORKSPACE_MEMBERS_TTL_MS = 15 * 60 * 1000;

/**
 * Expected Attio workspace-member attribute slug on the `companies` object.
 * Change this constant if your Attio workspace uses a different attribute slug.
 */
export const ACCOUNT_OWNER_ATTRIBUTE_SLUG = "account_owner";

let workspaceMembersCache: {
  members: Record<string, string>;
  expiresAt: number;
} | null = null;

export function resetWorkspaceMembersCache(): void {
  workspaceMembersCache = null;
}

export function isNonCompanyEmailDomain(domain: string): boolean {
  const normalized = domain.trim().toLowerCase();
  if (!normalized || normalized === "unknown" || !normalized.includes(".")) {
    return true;
  }
  return isFreeEmailDomain(normalized) || isUniversityDomain(normalized);
}

async function getWorkspaceMembersMap(
  fetchFn: FetchLike = fetch,
  signal?: AbortSignal
): Promise<Record<string, string>> {
  if (workspaceMembersCache && workspaceMembersCache.expiresAt > Date.now()) {
    return workspaceMembersCache.members;
  }

  const data = await attioJson<{
    data?: Array<{ id?: { workspace_member_id?: string }; email_address?: string }>;
  }>("/workspace_members", { signal }, fetchFn);

  const members: Record<string, string> = {};
  for (const member of data?.data ?? []) {
    if (member.id?.workspace_member_id && member.email_address) {
      members[member.id.workspace_member_id] = member.email_address;
    }
  }

  workspaceMembersCache = {
    members,
    expiresAt: Date.now() + WORKSPACE_MEMBERS_TTL_MS,
  };
  return members;
}

async function attioFetch(
  path: string,
  init: RequestInit = {},
  fetchFn: FetchLike = fetch
): Promise<Response> {
  const apiKey = process.env.ATTIO_API_KEY;
  if (!apiKey) throw new Error("ATTIO_API_KEY is not set");

  const url = path.startsWith("http") ? path : `${ATTIO_API_BASE}${path}`;
  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    if (init.signal?.aborted) {
      throw init.signal.reason ?? new Error("Aborted");
    }
    const res = await fetchFn(url, {
      ...init,
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        ...init.headers,
      },
    });
    if (res.status !== 429 && res.status < 500) return res;
    if (attempt === MAX_RETRIES) break;

    const retryAfter = Number.parseFloat(res.headers.get("Retry-After") ?? "");
    const delayMs =
      Number.isFinite(retryAfter) && retryAfter > 0
        ? retryAfter * 1000
        : 500 * 2 ** (attempt - 1);
    await abortableSleep(delayMs, init.signal ?? undefined);
  }
  throw new Error(`Attio exceeded ${MAX_RETRIES} retries for ${path}`);
}

/**
 * Safety-guarded Attio JSON helper: non-GET mutations (except `/query`) are
 * logged and skipped unless `ENVIRONMENT=production`.
 */
export async function attioJson<T>(
  path: string,
  init: RequestInit = {},
  fetchFn: FetchLike = fetch
): Promise<T | null> {
  const method = (init.method ?? "GET").toUpperCase();
  if (
    method !== "GET" &&
    !path.endsWith("/query") &&
    process.env.ENVIRONMENT !== "production"
  ) {
    console.log(
      `[attio:skip] ${method} ${path} ENVIRONMENT=${process.env.ENVIRONMENT ?? "unset"}`
    );
    return null;
  }

  const res = await attioFetch(path, init, fetchFn);
  if (!res.ok) {
    throw new Error(`Attio ${method} ${path} failed (${res.status}): ${await res.text()}`);
  }
  if (res.status === 204) return null;
  const text = await res.text();
  return text ? (JSON.parse(text) as T) : null;
}

async function getWorkspaceMemberEmail(
  memberId: string,
  fetchFn: FetchLike = fetch,
  signal?: AbortSignal
): Promise<string | undefined> {
  const members = await getWorkspaceMembersMap(fetchFn, signal);
  return members[memberId];
}

async function getWorkspaceMemberIdByEmail(
  email: string,
  fetchFn: FetchLike = fetch
): Promise<string | undefined> {
  const members = await getWorkspaceMembersMap(fetchFn);
  const target = email.trim().toLowerCase();
  return Object.entries(members).find(
    ([, memberEmail]) => memberEmail.trim().toLowerCase() === target
  )?.[0];
}

const MOCK_OWNERS: Record<string, string> = {
  "acme-customer.com": "alex@acme.example",
};

/**
 * Checks if a company domain already has an `account_owner` in Attio.
 * Returns the owner's direct Cal.com booking URL when mapped in `REP_BOOKING_URLS`.
 *
 * Skips free/academic email domains. When `ATTIO_API_KEY` is unset and
 * `ENRICHMENT_PROVIDER=mock`, falls back to `MOCK_OWNERS` for local demos.
 */
export async function lookupCompanyAccountOwner(
  domain: string,
  fetchFn: FetchLike = fetch,
  signal?: AbortSignal
): Promise<AccountOwner | null> {
  if (isNonCompanyEmailDomain(domain)) return null;

  if (!process.env.ATTIO_API_KEY) {
    if ((process.env.ENRICHMENT_PROVIDER ?? "mock").toLowerCase() === "mock") {
      const mockEmail = MOCK_OWNERS[domain.trim().toLowerCase()];
      const bookingUrl = mockEmail ? REP_BOOKING_URLS[mockEmail] : undefined;
      return mockEmail && bookingUrl ? { email: mockEmail, bookingUrl } : null;
    }
    return null;
  }

  try {
    const data = await attioJson<{
      data?: Array<{
        values?: Record<string, Array<{ referenced_actor_id?: string }>>;
      }>;
    }>(
      "/objects/companies/records/query",
      {
        method: "POST",
        body: JSON.stringify({ filter: { domains: domain } }),
        signal,
      },
      fetchFn
    );

    const memberId =
      data?.data?.[0]?.values?.[ACCOUNT_OWNER_ATTRIBUTE_SLUG]?.[0]?.referenced_actor_id;
    if (!memberId) return null;

    const email = await getWorkspaceMemberEmail(memberId, fetchFn, signal);
    if (!email) return null;

    const bookingUrl = REP_BOOKING_URLS[email.toLowerCase()];
    return bookingUrl ? { email, bookingUrl } : null;
  } catch (err) {
    if (!signal?.aborted) {
      console.error("[attio] account owner lookup failed:", err);
    }
    return null;
  }
}

interface AttioNote {
  id?: { note_id?: string };
  title?: string;
  content_plaintext?: string;
}

function normalizeNoteText(text: string | undefined): string {
  return (text ?? "").replace(/\r\n/g, "\n").trim();
}

async function listNotes(
  parentObject: "people" | "companies",
  parentRecordId: string,
  fetchFn: FetchLike = fetch
): Promise<AttioNote[]> {
  const all: AttioNote[] = [];
  for (let page = 0; page < NOTES_MAX_PAGES; page++) {
    const query = new URLSearchParams({
      parent_object: parentObject,
      parent_record_id: parentRecordId,
      limit: String(NOTES_PAGE_LIMIT),
      offset: String(page * NOTES_PAGE_LIMIT),
    });
    const res = await attioJson<{ data?: AttioNote[] }>(
      `/notes?${query.toString()}`,
      { method: "GET" },
      fetchFn
    );
    const batch = res?.data ?? [];
    all.push(...batch);
    if (batch.length < NOTES_PAGE_LIMIT) break;
  }
  return all;
}

/**
 * Idempotently upserts an Attio Note keyed by a stable `[tag:id]` marker.
 * Uses `format: "plaintext"` so `content_plaintext` comparisons are exact,
 * paginates `/notes`, and creates the replacement note BEFORE deleting the old
 * one so a transient POST failure never loses existing history.
 */
async function upsertTaggedNote(
  input: {
    parentObject: "people" | "companies";
    parentRecordId: string;
    existingNote?: AttioNote | null;
    keyTag: string;
    title: string;
    content: string;
  },
  fetchFn: FetchLike = fetch
): Promise<{ noteId: string | null; action: "created" | "updated" | "unchanged" | "skipped" }> {
  if (!process.env.ATTIO_API_KEY || process.env.ENVIRONMENT !== "production") {
    return { noteId: null, action: "skipped" };
  }

  let existing: AttioNote | null | undefined = input.existingNote;
  if (existing === undefined) {
    const notes = await listNotes(input.parentObject, input.parentRecordId, fetchFn);
    existing = notes.find((n) => (n.title ?? "").includes(input.keyTag)) ?? null;
  }
  const existingId = existing?.id?.note_id ?? null;

  if (
    existing &&
    existingId &&
    existing.title === input.title &&
    normalizeNoteText(existing.content_plaintext) === normalizeNoteText(input.content)
  ) {
    return { noteId: existingId, action: "unchanged" };
  }

  // Create before delete so a failed POST never deletes the existing note.
  const created = await attioJson<{ data?: { id?: { note_id?: string } } }>(
    "/notes",
    {
      method: "POST",
      body: JSON.stringify({
        data: {
          parent_object: input.parentObject,
          parent_record_id: input.parentRecordId,
          title: input.title,
          format: "plaintext",
          content: input.content,
        },
      }),
    },
    fetchFn
  );

  const newNoteId = created?.data?.id?.note_id ?? null;
  if (existingId && newNoteId) {
    try {
      await attioJson(`/notes/${existingId}`, { method: "DELETE" }, fetchFn);
    } catch (err) {
      console.warn(`[attio] created note ${newNoteId} but failed to delete old note ${existingId}:`, err);
    }
  }

  return {
    noteId: newNoteId,
    action: existingId ? "updated" : "created",
  };
}

export async function upsertInboundLeadRecords(
  input: {
    leadUuid: string;
    email: string;
    firstName?: string;
    lastName?: string;
    domain: string;
    companyName?: string | null;
    tierLabel: string;
    segment: string | null;
    enrichment?: Partial<CompanyEnrichment>;
    answers?: { help?: string; notes?: string };
    skipNote?: boolean;
  },
  fetchFn: FetchLike = fetch
): Promise<{ personId: string | null; companyId: string | null; noteId: string | null }> {
  if (!process.env.ATTIO_API_KEY) {
    return { personId: null, companyId: null, noteId: null };
  }

  // Never create Company records for personal/academic email domains (e.g. gmail.com).
  let companyId: string | null = null;
  if (!isNonCompanyEmailDomain(input.domain)) {
    const existingQuery = await attioJson<{
      data?: Array<{
        id?: { record_id?: string };
        values?: { name?: Array<{ value?: string }> };
      }>;
    }>(
      "/objects/companies/records/query",
      {
        method: "POST",
        body: JSON.stringify({ filter: { domains: input.domain } }),
      },
      fetchFn
    );
    const existingCompany = existingQuery?.data?.[0];
    const existingCompanyId = existingCompany?.id?.record_id ?? null;

    if (existingCompanyId) {
      companyId = existingCompanyId;
      const existingName = existingCompany?.values?.name?.[0]?.value?.trim();
      // Only fill `name` when empty so curated CRM company names are never clobbered.
      if (!existingName && input.companyName) {
        await attioJson(
          `/objects/companies/records/${existingCompanyId}`,
          {
            method: "PATCH",
            body: JSON.stringify({
              data: { values: { name: [{ value: input.companyName }] } },
            }),
          },
          fetchFn
        );
      }
    } else {
      const company = await attioJson<{ data?: { id?: { record_id?: string } } }>(
        "/objects/companies/records?matching_attribute=domains",
        {
          method: "PUT",
          body: JSON.stringify({
            data: {
              values: {
                domains: [{ domain: input.domain }],
                ...(input.companyName ? { name: [{ value: input.companyName }] } : {}),
              },
            },
          }),
        },
        fetchFn
      );
      companyId = company?.data?.id?.record_id ?? null;
    }
  }

  const person = await attioJson<{ data?: { id?: { record_id?: string } } }>(
    "/objects/people/records?matching_attribute=email_addresses",
    {
      method: "PUT",
      body: JSON.stringify({
        data: {
          values: {
            email_addresses: [{ email_address: input.email }],
            ...(input.firstName || input.lastName
              ? {
                  name: [
                    {
                      first_name: input.firstName ?? "",
                      last_name: input.lastName ?? "",
                      full_name: [input.firstName, input.lastName]
                        .filter(Boolean)
                        .join(" "),
                    },
                  ],
                }
              : {}),
            ...(companyId
              ? {
                  company: [
                    {
                      target_object: "companies",
                      target_record_id: companyId,
                    },
                  ],
                }
              : {}),
          },
        },
      }),
    },
    fetchFn
  );

  const personId = person?.data?.id?.record_id ?? null;
  let noteId: string | null = null;

  if (!input.skipNote && (personId || companyId)) {
    const keyTag = `[lead:${input.leadUuid}]`;
    const noteLines = [
      `- Lead UUID: ${input.leadUuid}`,
      `- Tier: ${input.tierLabel}`,
      `- Segment: ${input.segment ?? "Direct Owner / Fallback"}`,
      `- Domain: ${input.domain}`,
      input.enrichment?.employees != null
        ? `- Employees: ${input.enrichment.employees}`
        : null,
      input.enrichment?.funding != null
        ? `- Funding (USD): ${input.enrichment.funding}`
        : null,
      input.enrichment?.industry
        ? `- Industry: ${input.enrichment.industry}`
        : null,
      input.enrichment?.country ? `- Country: ${input.enrichment.country}` : null,
      input.answers?.help ? `- Help: ${input.answers.help}` : null,
      input.answers?.notes ? `- Notes: ${input.answers.notes}` : null,
    ].filter(Boolean);

    const noteRes = await upsertTaggedNote(
      {
        parentObject: personId ? "people" : "companies",
        parentRecordId: (personId ?? companyId)!,
        keyTag,
        title: `Inbound Lead ${keyTag}`,
        content: noteLines.join("\n"),
      },
      fetchFn
    );
    noteId = noteRes.noteId;
  }

  return { companyId, personId, noteId };
}

function findMatchingCalNote(
  notes: AttioNote[],
  booking: NormalizedCalBooking
): AttioNote | undefined {
  const directTag = `[cal:${booking.originalBookingUid}]`;
  const direct = notes.find((n) => (n.title ?? "").includes(directTag));
  if (direct) return direct;

  // Fallback for chained reschedules (A -> B -> C where rescheduleUid = B)
  // and post-reschedule cancellations (cancel B/C where rescheduleUid is omitted).
  const calNotes = notes.filter((n) => (n.title ?? "").includes("[cal:"));
  const byCurrentUid = calNotes.find((n) => {
    const body = n.content_plaintext ?? "";
    return (
      body.includes(`Current Booking UID: ${booking.originalBookingUid}`) ||
      body.includes(`Current Booking UID: ${booking.bookingUid}`)
    );
  });
  if (byCurrentUid) return byCurrentUid;

  if (booking.leadUuid) {
    return calNotes.find((n) =>
      (n.content_plaintext ?? "").includes(`Lead UUID: ${booking.leadUuid}`)
    );
  }
  return undefined;
}

/**
 * Idempotently records/updates a Cal.com booking in Attio keyed by
 * `originalBookingUid` (with `Current Booking UID` / `leadUuid` fallbacks so
 * multi-reschedule chains A -> B -> C and post-reschedule cancellations update
 * the same meeting note).
 */
export async function upsertCalBookingRecord(
  input: {
    parentObject: "people" | "companies";
    parentRecordId: string;
    booking: NormalizedCalBooking;
  },
  fetchFn: FetchLike = fetch
): Promise<{ noteId: string | null; action: "created" | "updated" | "unchanged" | "skipped" }> {
  if (!process.env.ATTIO_API_KEY || process.env.ENVIRONMENT !== "production") {
    return { noteId: null, action: "skipped" };
  }

  const notes = await listNotes(input.parentObject, input.parentRecordId, fetchFn);
  const existing = findMatchingCalNote(notes, input.booking);

  // Preserve the root booking UID across chained reschedules / cancellations.
  const existingTagMatch = existing?.title?.match(/\[cal:([^\]]+)\]/);
  const rootBookingUid = existingTagMatch?.[1] ?? input.booking.originalBookingUid;

  const status = input.booking.event.replace("BOOKING_", "").toLowerCase();
  const keyTag = `[cal:${rootBookingUid}]`;
  const content = [
    `- Status: ${status}`,
    `- Event: ${input.booking.event}`,
    `- Title: ${input.booking.title}`,
    `- Host: ${input.booking.organizerEmail}`,
    `- Attendee: ${input.booking.attendeeName ? `${input.booking.attendeeName} (${input.booking.attendeeEmail})` : input.booking.attendeeEmail}`,
    input.booking.startTime ? `- Start: ${input.booking.startTime}` : null,
    `- Original Booking UID: ${rootBookingUid}`,
    `- Current Booking UID: ${input.booking.bookingUid}`,
    input.booking.leadUuid ? `- Lead UUID: ${input.booking.leadUuid}` : null,
    input.booking.bookedBy
      ? `- Booked By (SDR): ${input.booking.bookedBy}`
      : null,
  ]
    .filter(Boolean)
    .join("\n");

  return upsertTaggedNote(
    {
      parentObject: input.parentObject,
      parentRecordId: input.parentRecordId,
      existingNote: existing ?? null,
      keyTag,
      title: `Cal.com Meeting (${status}) — ${input.booking.title} ${keyTag}`,
      content,
    },
    fetchFn
  );
}

export type OwnerAssignmentOutcome =
  | "assigned"
  | "already-owned"
  | "owner-not-found"
  | "skipped";

/**
 * Non-clobbering ownership assignment: sets `account_owner` on a company ONLY
 * when it is currently empty. Prevents a rep covering a call (or a second
 * inbound booking) from overwriting an existing AE's account ownership, and
 * refuses to assign ownership on free/academic email domains.
 */
export async function assignCompanyOwnerIfEmpty(
  companyId: string,
  organizerEmail: string,
  domain?: string,
  fetchFn: FetchLike = fetch
): Promise<OwnerAssignmentOutcome> {
  if (!process.env.ATTIO_API_KEY) return "skipped";
  if (domain && isNonCompanyEmailDomain(domain)) return "skipped";

  const existing = await attioJson<{
    data?: {
      values?: Record<string, Array<{ referenced_actor_id?: string }>>;
    };
  }>(`/objects/companies/records/${companyId}`, {}, fetchFn);

  const currentOwner =
    existing?.data?.values?.[ACCOUNT_OWNER_ATTRIBUTE_SLUG]?.[0]?.referenced_actor_id;
  if (currentOwner) return "already-owned";

  const memberId = await getWorkspaceMemberIdByEmail(organizerEmail, fetchFn);
  if (!memberId) return "owner-not-found";

  const updated = await attioJson(
    `/objects/companies/records/${companyId}`,
    {
      method: "PATCH",
      body: JSON.stringify({
        data: {
          values: {
            [ACCOUNT_OWNER_ATTRIBUTE_SLUG]: [
              {
                referenced_actor_type: "workspace-member",
                referenced_actor_id: memberId,
              },
            ],
          },
        },
      }),
    },
    fetchFn
  );

  return updated ? "assigned" : "skipped";
}
