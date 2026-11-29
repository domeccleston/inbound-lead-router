import { REP_BOOKING_URLS } from "../config/routing";
import { isFreeEmailDomain, isUniversityDomain } from "../domain/email";
import type { CompanyEnrichment } from "../domain/qualification";
import type { AccountOwner } from "../domain/routing";
import type { NormalizedCalBooking } from "./cal";
import type { FetchLike } from "./enrichment";

const ATTIO_API_BASE = "https://api.attio.com/v2";
const MAX_RETRIES = 4;
const WORKSPACE_MEMBERS_TTL_MS = 15 * 60 * 1000;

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
  fetchFn: FetchLike = fetch
): Promise<Record<string, string>> {
  if (workspaceMembersCache && workspaceMembersCache.expiresAt > Date.now()) {
    return workspaceMembersCache.members;
  }

  const data = await attioJson<{
    data?: Array<{ id?: { workspace_member_id?: string }; email_address?: string }>;
  }>("/workspace_members", {}, fetchFn);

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
    const res = await fetchFn(url, {
      ...init,
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        ...init.headers,
      },
    });
    if (res.status !== 429 && res.status < 500) return res;
    const retryAfter = Number.parseFloat(res.headers.get("Retry-After") ?? "");
    const delayMs =
      Number.isFinite(retryAfter) && retryAfter > 0
        ? retryAfter * 1000
        : 500 * 2 ** (attempt - 1);
    await new Promise((r) => setTimeout(r, delayMs));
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
  fetchFn: FetchLike = fetch
): Promise<string | undefined> {
  const members = await getWorkspaceMembersMap(fetchFn);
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
  fetchFn: FetchLike = fetch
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
        values?: { account_owner?: Array<{ referenced_actor_id?: string }> };
      }>;
    }>(
      "/objects/companies/records/query",
      {
        method: "POST",
        body: JSON.stringify({ filter: { domains: domain } }),
      },
      fetchFn
    );

    const memberId = data?.data?.[0]?.values?.account_owner?.[0]?.referenced_actor_id;
    if (!memberId) return null;

    const email = await getWorkspaceMemberEmail(memberId, fetchFn);
    if (!email) return null;

    const bookingUrl = REP_BOOKING_URLS[email.toLowerCase()];
    return bookingUrl ? { email, bookingUrl } : null;
  } catch (err) {
    console.error("[attio] account owner lookup failed:", err);
    return null;
  }
}

interface AttioNote {
  id?: { note_id?: string };
  title?: string;
  content_plaintext?: string;
}

/**
 * Idempotently upserts an Attio Note keyed by a stable `[tag:id]` marker in the
 * note title. Uses standard `/notes` endpoints so no custom CRM attributes are
 * required out of the box.
 */
async function upsertTaggedNote(
  input: {
    parentObject: "people" | "companies";
    parentRecordId: string;
    keyTag: string;
    title: string;
    content: string;
  },
  fetchFn: FetchLike = fetch
): Promise<{ noteId: string | null; action: "created" | "updated" | "unchanged" | "skipped" }> {
  if (!process.env.ATTIO_API_KEY || process.env.ENVIRONMENT !== "production") {
    return { noteId: null, action: "skipped" };
  }

  const query = new URLSearchParams({
    parent_object: input.parentObject,
    parent_record_id: input.parentRecordId,
    limit: "50",
  });
  const list = await attioJson<{ data?: AttioNote[] }>(
    `/notes?${query.toString()}`,
    { method: "GET" },
    fetchFn
  );

  const existing = (list?.data ?? []).find((n) =>
    (n.title ?? "").includes(input.keyTag)
  );
  const existingId = existing?.id?.note_id ?? null;

  if (
    existing &&
    existingId &&
    existing.title === input.title &&
    (existing.content_plaintext ?? "").trim() === input.content.trim()
  ) {
    return { noteId: existingId, action: "unchanged" };
  }

  if (existingId) {
    await attioJson(`/notes/${existingId}`, { method: "DELETE" }, fetchFn);
  }

  const created = await attioJson<{ data?: { id?: { note_id?: string } } }>(
    "/notes",
    {
      method: "POST",
      body: JSON.stringify({
        data: {
          parent_object: input.parentObject,
          parent_record_id: input.parentRecordId,
          title: input.title,
          format: "markdown",
          content: input.content,
        },
      }),
    },
    fetchFn
  );

  return {
    noteId: created?.data?.id?.note_id ?? null,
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

/**
 * Idempotently records/updates a Cal.com booking in Attio keyed by
 * `originalBookingUid` so reschedules and cancellations update the same
 * meeting entry rather than creating duplicates.
 */
export async function upsertCalBookingRecord(
  input: {
    parentObject: "people" | "companies";
    parentRecordId: string;
    booking: NormalizedCalBooking;
  },
  fetchFn: FetchLike = fetch
): Promise<{ noteId: string | null; action: "created" | "updated" | "unchanged" | "skipped" }> {
  const status = input.booking.event.replace("BOOKING_", "").toLowerCase();
  const keyTag = `[cal:${input.booking.originalBookingUid}]`;
  const content = [
    `- Status: ${status}`,
    `- Event: ${input.booking.event}`,
    `- Title: ${input.booking.title}`,
    `- Host: ${input.booking.organizerEmail}`,
    `- Attendee: ${input.booking.attendeeName ? `${input.booking.attendeeName} (${input.booking.attendeeEmail})` : input.booking.attendeeEmail}`,
    input.booking.startTime ? `- Start: ${input.booking.startTime}` : null,
    `- Original Booking UID: ${input.booking.originalBookingUid}`,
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
      values?: { account_owner?: Array<{ referenced_actor_id?: string }> };
    };
  }>(`/objects/companies/records/${companyId}`, {}, fetchFn);

  const currentOwner =
    existing?.data?.values?.account_owner?.[0]?.referenced_actor_id;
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
            account_owner: [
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
