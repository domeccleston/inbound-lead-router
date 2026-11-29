import { REP_BOOKING_URLS } from "../config/routing";
import type { AccountOwner } from "../domain/routing";

const ATTIO_API_BASE = "https://api.attio.com/v2";
const MAX_RETRIES = 4;

let workspaceMembersCache: Record<string, string> | null = null;

export function resetWorkspaceMembersCache(): void {
  workspaceMembersCache = null;
}

async function getWorkspaceMembersMap(): Promise<Record<string, string>> {
  if (!workspaceMembersCache) {
    const data = await attioJson<{
      data?: Array<{ id?: { workspace_member_id?: string }; email_address?: string }>;
    }>("/workspace_members");
    workspaceMembersCache = {};
    for (const member of data?.data ?? []) {
      if (member.id?.workspace_member_id && member.email_address) {
        workspaceMembersCache[member.id.workspace_member_id] = member.email_address;
      }
    }
  }
  return workspaceMembersCache;
}

async function attioFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const apiKey = process.env.ATTIO_API_KEY;
  if (!apiKey) throw new Error("ATTIO_API_KEY is not set");

  const url = path.startsWith("http") ? path : `${ATTIO_API_BASE}${path}`;
  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    const res = await fetch(url, {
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
  init: RequestInit = {}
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

  const res = await attioFetch(path, init);
  if (!res.ok) {
    throw new Error(`Attio ${method} ${path} failed (${res.status}): ${await res.text()}`);
  }
  return (await res.json()) as T;
}

async function getWorkspaceMemberEmail(memberId: string): Promise<string | undefined> {
  const members = await getWorkspaceMembersMap();
  return members[memberId];
}

async function getWorkspaceMemberIdByEmail(email: string): Promise<string | undefined> {
  const members = await getWorkspaceMembersMap();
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
 * When `ATTIO_API_KEY` is unset and `ENRICHMENT_PROVIDER=mock`, falls back to
 * `MOCK_OWNERS` so the local demo can exercise existing-owner stickiness.
 */
export async function lookupCompanyAccountOwner(
  domain: string
): Promise<AccountOwner | null> {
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
    }>("/objects/companies/records/query", {
      method: "POST",
      body: JSON.stringify({ filter: { domains: domain } }),
    });

    const memberId = data?.data?.[0]?.values?.account_owner?.[0]?.referenced_actor_id;
    if (!memberId) return null;

    const email = await getWorkspaceMemberEmail(memberId);
    if (!email) return null;

    const bookingUrl = REP_BOOKING_URLS[email.toLowerCase()];
    return bookingUrl ? { email, bookingUrl } : null;
  } catch (err) {
    console.error("[attio] account owner lookup failed:", err);
    return null;
  }
}

export async function upsertInboundLeadRecords(input: {
  leadUuid: string;
  email: string;
  firstName?: string;
  lastName?: string;
  domain: string;
  companyName?: string | null;
  tierLabel: string;
  segment: string | null;
}): Promise<{ personId: string | null; companyId: string | null }> {
  if (!process.env.ATTIO_API_KEY) return { personId: null, companyId: null };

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
    }
  );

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
          },
        },
      }),
    }
  );

  return {
    companyId: company?.data?.id?.record_id ?? null,
    personId: person?.data?.id?.record_id ?? null,
  };
}

export type OwnerAssignmentOutcome =
  | "assigned"
  | "already-owned"
  | "owner-not-found"
  | "skipped";

/**
 * Non-clobbering ownership assignment: sets `account_owner` on a company ONLY
 * when it is currently empty. Prevents a rep covering a call (or a second
 * inbound booking) from overwriting an existing AE's account ownership.
 */
export async function assignCompanyOwnerIfEmpty(
  companyId: string,
  organizerEmail: string
): Promise<OwnerAssignmentOutcome> {
  if (!process.env.ATTIO_API_KEY) return "skipped";

  const existing = await attioJson<{
    data?: {
      values?: { account_owner?: Array<{ referenced_actor_id?: string }> };
    };
  }>(`/objects/companies/records/${companyId}`);

  const currentOwner =
    existing?.data?.values?.account_owner?.[0]?.referenced_actor_id;
  if (currentOwner) return "already-owned";

  const memberId = await getWorkspaceMemberIdByEmail(organizerEmail);
  if (!memberId) return "owner-not-found";

  const updated = await attioJson(`/objects/companies/records/${companyId}`, {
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
  });

  return updated ? "assigned" : "skipped";
}
