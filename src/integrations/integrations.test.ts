import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  assignCompanyOwnerIfEmpty,
  resetWorkspaceMembersCache,
  upsertCalBookingRecord,
  upsertInboundLeadRecords,
} from "./attio";
import { normalizeCalWebhook } from "./cal";
import {
  enrichCompanyDeep,
  enrichCompanyRealtime,
  enrichWithParallel,
  getEnrichmentCacheSize,
  isPrivateOrReservedIp,
  resetEnrichmentCache,
  resolveCanonicalDomain,
  type FetchLike,
} from "./enrichment";
import { postSlackMessage } from "./slack";

const ORIGINAL_ENV = { ...process.env };

beforeEach(() => {
  resetEnrichmentCache();
  resetWorkspaceMembersCache();
});

afterEach(() => {
  for (const key of [
    "ENVIRONMENT",
    "ENRICHMENT_PROVIDER",
    "PDL_API_KEY",
    "PARALLEL_API_KEY",
    "ATTIO_API_KEY",
    "SLACK_BOT_TOKEN",
    "INBOUND_MODE",
  ]) {
    if (ORIGINAL_ENV[key] === undefined) delete process.env[key];
    else process.env[key] = ORIGINAL_ENV[key];
  }
});

describe("Parallel Tasks API async polling", () => {
  test("enrichWithParallel polls GET /v1/tasks/runs/{run_id}/result until completed", async () => {
    process.env.PARALLEL_API_KEY = "par_test_key";
    const calls: string[] = [];

    const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push(`${init?.method ?? "GET"} ${url}`);

      if (url.endsWith("/v1/tasks/runs")) {
        return new Response(
          JSON.stringify({ run_id: "run_abc_123", status: "queued" }),
          { status: 200 }
        );
      }
      if (url.endsWith("/v1/tasks/runs/run_abc_123/result")) {
        if (calls.filter((c) => c.includes("/result")).length === 1) {
          return new Response(JSON.stringify({ status: "running" }), { status: 202 });
        }
        return new Response(
          JSON.stringify({
            run_id: "run_abc_123",
            status: "completed",
            result: {
              output: {
                content: {
                  name: "Linear",
                  employee_count: 140,
                  funding_usd: 52_000_000,
                  industry: "Software",
                  country: "US",
                },
              },
            },
          }),
          { status: 200 }
        );
      }
      return new Response("Not found", { status: 404 });
    }) as FetchLike;

    const outcome = await enrichWithParallel("linear.app", {
      timeoutMs: 2_000,
      pollIntervalMs: 5,
      fetchFn: mockFetch,
    });

    expect(outcome.cacheable).toBe(true);
    expect(outcome.enrichment.name).toBe("Linear");
    expect(outcome.enrichment.employees).toBe(140);
    expect(calls).toEqual([
      "POST https://api.parallel.ai/v1/tasks/runs",
      "GET https://api.parallel.ai/v1/tasks/runs/run_abc_123/result",
      "GET https://api.parallel.ai/v1/tasks/runs/run_abc_123/result",
    ]);
  });

  test("enrichCompanyDeep polls async result and resolves canonicalDomain", async () => {
    process.env.PARALLEL_API_KEY = "par_test_key";
    const mockFetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/v1/tasks/runs")) {
        return new Response(JSON.stringify({ run_id: "run_deep_1", status: "queued" }), {
          status: 200,
        });
      }
      return new Response(
        JSON.stringify({
          run_id: "run_deep_1",
          status: "completed",
          output: {
            content: {
              company_domain: "globalfinancial.com",
              name: "Global Financial",
              employee_count: 12_000,
              country: "United States",
            },
          },
        }),
        { status: 200 }
      );
    }) as FetchLike;

    const deep = await enrichCompanyDeep("mail-alias.example", {
      timeoutMs: 2_000,
      pollIntervalMs: 5,
      fetchFn: mockFetch,
    });
    expect(deep?.name).toBe("Global Financial");
    expect(deep?.employees).toBe(12_000);
    expect(deep?.canonicalDomain).toBe("globalfinancial.com");
  });
});

describe("enrichment SSRF protection & bounded caching", () => {
  test("validates redirect hops manually before issuing requests (blocks metadata IP, private DNS, SSO)", async () => {
    expect(isPrivateOrReservedIp("169.254.169.254")).toBe(true);
    expect(isPrivateOrReservedIp("10.0.0.5")).toBe(true);
    expect(isPrivateOrReservedIp("::ffff:127.0.0.1")).toBe(true);
    expect(isPrivateOrReservedIp("93.184.216.34")).toBe(false);

    // 1. Safe redirect succeeds across manual hops.
    const safeFetched: string[] = [];
    const safeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(init?.redirect).toBe("manual");
      const url = String(input);
      safeFetched.push(url);
      if (url === "https://oldbrand.com/") {
        return new Response(null, {
          status: 301,
          headers: { location: "https://www.newbrand.com/welcome" },
        });
      }
      return new Response(null, { status: 200 });
    }) as FetchLike;

    expect(
      await resolveCanonicalDomain("oldbrand.com", {
        fetchFn: safeFetch,
        lookupHostFn: async () => ["93.184.216.34"],
      })
    ).toBe("newbrand.com");
    expect(safeFetched).toEqual([
      "https://oldbrand.com/",
      "https://www.newbrand.com/welcome",
    ]);

    // 2. Blocked redirects (metadata IP, RFC1918 DNS target, SSO login) never call fetch on target.
    for (const [domain, location, ips] of [
      ["evil.com", "http://169.254.169.254/latest/meta-data/", undefined],
      ["rebind.com", "https://private-target.com/admin", { "private-target.com": ["10.0.0.5"] }],
      ["corp.example", "https://login.microsoftonline.com/common", undefined],
    ] as const) {
      const fetched: string[] = [];
      const res = await resolveCanonicalDomain(domain, {
        fetchFn: (async (input: RequestInfo | URL) => {
          fetched.push(String(input));
          return new Response(null, { status: 302, headers: { location } });
        }) as FetchLike,
        lookupHostFn: async (host) =>
          (ips as Record<string, string[]> | undefined)?.[host] ?? ["93.184.216.34"],
      });
      expect(res).toBe(domain);
      expect(fetched).toEqual([`https://${domain}/`]);
    }
  });

  test("does not cache transient PDL 500 errors, skips HEAD on cache hit, and bounds cache size", async () => {
    process.env.ENRICHMENT_PROVIDER = "pdl";
    process.env.PDL_API_KEY = "pdl_test_key";

    let pdlCalls = 0;
    let headCalls = 0;

    const mockFetch = (async (input: RequestInfo | URL) => {
      const domain = new URL(String(input)).searchParams.get("website") ?? "";
      pdlCalls++;
      if (domain === "flaky.io" && pdlCalls === 1) {
        return new Response("upstream error", { status: 500 });
      }
      return new Response(
        JSON.stringify({
          name: `Corp ${domain}`,
          employee_count: 350,
          location: { country: "united states" },
        }),
        { status: 200 }
      );
    }) as FetchLike;

    const resolveDomainFn = async (d: string) => {
      headCalls++;
      return d;
    };

    const first = await enrichCompanyRealtime("flaky.io", {
      fetchFn: mockFetch,
      resolveDomainFn,
      maxCacheEntries: 2,
    });
    expect(first.name).toBeNull();

    // Retries because the 500 error was NOT cached.
    const second = await enrichCompanyRealtime("flaky.io", {
      fetchFn: mockFetch,
      resolveDomainFn,
      maxCacheEntries: 2,
    });
    expect(second.name).toBe("Corp flaky.io");
    expect(pdlCalls).toBe(2);

    // Cache hit skips HEAD and PDL.
    const third = await enrichCompanyRealtime("flaky.io", {
      fetchFn: mockFetch,
      resolveDomainFn,
      maxCacheEntries: 2,
    });
    expect(third.name).toBe("Corp flaky.io");
    expect(pdlCalls).toBe(2);
    expect(headCalls).toBe(2);

    // Adding 2 more domains evicts the oldest entry, keeping cache bounded at maxCacheEntries.
    await enrichCompanyRealtime("two.io", { fetchFn: mockFetch, resolveDomainFn, maxCacheEntries: 2 });
    await enrichCompanyRealtime("three.io", { fetchFn: mockFetch, resolveDomainFn, maxCacheEntries: 2 });
    expect(getEnrichmentCacheSize()).toBe(2);
  });
});

describe("Cal.com webhook normalization", () => {
  test("preserves originalBookingUid, extracts booked-by, and skips internal attendees before prospect", () => {
    const booking = normalizeCalWebhook({
      triggerEvent: "BOOKING_RESCHEDULED",
      payload: {
        uid: "cal_uid_rescheduled_2",
        rescheduleUid: "cal_uid_original_1",
        title: "Acme Demo",
        startTime: "2026-12-03T16:00:00Z",
        organizer: { email: "alex@acme.example" },
        attendees: [
          { email: "sdr@acme.example", name: "Internal SDR" },
          { email: "ada@stripe.com", name: "Ada Lovelace" },
        ],
        responses: { "booked-by": { value: "sdr-jordan" } },
      },
    });

    expect(booking?.bookingUid).toBe("cal_uid_rescheduled_2");
    expect(booking?.originalBookingUid).toBe("cal_uid_original_1");
    expect(booking?.attendeeEmail).toBe("ada@stripe.com");
    expect(booking?.bookedBy).toBe("sdr-jordan");
  });
});

describe("Attio CRM sync safety & idempotency", () => {
  test("never creates a Company record or assigns owner for free-mail domains", async () => {
    process.env.ATTIO_API_KEY = "attio_test_key";
    process.env.ENVIRONMENT = "production";

    const requests: Array<{ method: string; path: string }> = [];
    const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      requests.push({ method, path: `${url.pathname}${url.search}` });

      if (url.pathname === "/v2/objects/people/records") {
        return new Response(JSON.stringify({ data: { id: { record_id: "person_1" } } }));
      }
      if (url.pathname === "/v2/notes" && method === "GET") {
        return new Response(JSON.stringify({ data: [] }));
      }
      if (url.pathname === "/v2/notes" && method === "POST") {
        return new Response(JSON.stringify({ data: { id: { note_id: "note_1" } } }));
      }
      return new Response("unexpected", { status: 500 });
    }) as FetchLike;

    const result = await upsertInboundLeadRecords(
      {
        leadUuid: "lead-gmail-1",
        email: "alex@gmail.com",
        firstName: "Alex",
        domain: "gmail.com",
        tierLabel: "Inbound Tier 3",
        segment: "US SMB",
      },
      mockFetch
    );

    expect(result.companyId).toBeNull();
    expect(result.personId).toBe("person_1");
    expect(requests.some((r) => r.path.includes("/objects/companies/"))).toBe(false);

    expect(
      await assignCompanyOwnerIfEmpty("comp_1", "rep@acme.example", "gmail.com", mockFetch)
    ).toBe("skipped");
  });

  test("preserves curated Company name on existing records and links Person to Company with plaintext note", async () => {
    process.env.ATTIO_API_KEY = "attio_test_key";
    process.env.ENVIRONMENT = "production";

    const requests: Array<{ method: string; path: string; body?: Record<string, unknown> }> = [];
    const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      requests.push({ method, path: `${url.pathname}${url.search}`, body });

      if (url.pathname === "/v2/objects/companies/records/query") {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: { record_id: "comp_stripe" },
                values: { name: [{ value: "Stripe, Inc. (Curated)" }] },
              },
            ],
          })
        );
      }
      if (url.pathname === "/v2/objects/people/records") {
        return new Response(JSON.stringify({ data: { id: { record_id: "person_ada" } } }));
      }
      if (url.pathname === "/v2/notes" && method === "GET") {
        return new Response(JSON.stringify({ data: [] }));
      }
      if (url.pathname === "/v2/notes" && method === "POST") {
        return new Response(JSON.stringify({ data: { id: { note_id: "note_lead_1" } } }));
      }
      return new Response("unexpected", { status: 500 });
    }) as FetchLike;

    const result = await upsertInboundLeadRecords(
      {
        leadUuid: "lead-stripe-1",
        email: "ada@stripe.com",
        firstName: "Ada",
        lastName: "Lovelace",
        domain: "stripe.com",
        companyName: "Noisy Enriched Stripe",
        tierLabel: "Inbound Tier 1",
        segment: "US Enterprise",
        enrichment: { employees: 8_000, funding: 8_700_000_000, country: "US" },
        answers: { help: "Book a demo", notes: "Need SSO" },
      },
      mockFetch
    );

    expect(result).toEqual({
      companyId: "comp_stripe",
      personId: "person_ada",
      noteId: "note_lead_1",
    });

    // Existing company with a curated name must NOT be overwritten via PUT/PATCH.
    expect(
      requests.some(
        (r) =>
          (r.method === "PUT" || r.method === "PATCH") &&
          r.path.includes("/objects/companies/")
      )
    ).toBe(false);

    const personReq = requests.find((r) => r.path.includes("/objects/people/"));
    expect(JSON.stringify(personReq?.body)).toContain('"target_record_id":"comp_stripe"');

    const noteReq = requests.find((r) => r.method === "POST" && r.path === "/v2/notes");
    expect((noteReq?.body as { data?: { format?: string } })?.data?.format).toBe("plaintext");
    expect(JSON.stringify(noteReq?.body)).toContain("Need SSO");
  });

  test("upsertCalBookingRecord creates before deleting and tracks A -> B -> C reschedules & post-reschedule cancels", async () => {
    process.env.ATTIO_API_KEY = "attio_test_key";
    process.env.ENVIRONMENT = "production";

    const storedNotes: Array<{ id: { note_id: string }; title: string; content_plaintext: string }> =
      [];
    const ops: string[] = [];
    let seq = 0;
    let failNextPost = false;

    const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      ops.push(`${method} ${url.pathname}`);

      if (url.pathname === "/v2/notes" && method === "GET") {
        const offset = Number(url.searchParams.get("offset") ?? "0");
        const limit = Number(url.searchParams.get("limit") ?? "50");
        return new Response(
          JSON.stringify({ data: storedNotes.slice(offset, offset + limit) })
        );
      }
      if (url.pathname === "/v2/notes" && method === "POST") {
        if (failNextPost) {
          failNextPost = false;
          return new Response("bad request", { status: 400 });
        }
        const body = JSON.parse(String(init?.body)) as {
          data: { title: string; content: string };
        };
        const id = `note_${++seq}`;
        storedNotes.push({
          id: { note_id: id },
          title: body.data.title,
          content_plaintext: body.data.content,
        });
        return new Response(JSON.stringify({ data: { id: { note_id: id } } }));
      }
      if (url.pathname.startsWith("/v2/notes/") && method === "DELETE") {
        const id = url.pathname.split("/").pop();
        const idx = storedNotes.findIndex((n) => n.id.note_id === id);
        if (idx >= 0) storedNotes.splice(idx, 1);
        return new Response(null, { status: 204 });
      }
      return new Response("unexpected", { status: 500 });
    }) as FetchLike;

    const baseBooking = {
      title: "Acme Demo",
      organizerEmail: "alex@acme.example",
      attendeeEmail: "ada@stripe.com",
      attendeeName: "Ada",
      leadUuid: "lead-1",
      bookedBy: null,
    };

    // 1. Initial booking A
    const created = await upsertCalBookingRecord(
      {
        parentObject: "people",
        parentRecordId: "person_ada",
        booking: {
          ...baseBooking,
          event: "BOOKING_CREATED",
          bookingUid: "uid_A",
          originalBookingUid: "uid_A",
          startTime: "2026-12-01T15:00:00Z",
        },
      },
      mockFetch
    );
    expect(created.action).toBe("created");
    expect(storedNotes.length).toBe(1);

    // 2. Duplicate delivery is unchanged.
    const dup = await upsertCalBookingRecord(
      {
        parentObject: "people",
        parentRecordId: "person_ada",
        booking: {
          ...baseBooking,
          event: "BOOKING_CREATED",
          bookingUid: "uid_A",
          originalBookingUid: "uid_A",
          startTime: "2026-12-01T15:00:00Z",
        },
      },
      mockFetch
    );
    expect(dup.action).toBe("unchanged");

    // 3. Failed POST during update must NOT delete the existing note.
    failNextPost = true;
    await expect(
      upsertCalBookingRecord(
        {
          parentObject: "people",
          parentRecordId: "person_ada",
          booking: {
            ...baseBooking,
            event: "BOOKING_RESCHEDULED",
            bookingUid: "uid_B",
            originalBookingUid: "uid_A",
            startTime: "2026-12-02T15:00:00Z",
          },
        },
        mockFetch
      )
    ).rejects.toThrow();
    expect(storedNotes.length).toBe(1);

    // 4. First reschedule A -> B succeeds (POST before DELETE).
    ops.length = 0;
    const reschedB = await upsertCalBookingRecord(
      {
        parentObject: "people",
        parentRecordId: "person_ada",
        booking: {
          ...baseBooking,
          event: "BOOKING_RESCHEDULED",
          bookingUid: "uid_B",
          originalBookingUid: "uid_A",
          startTime: "2026-12-02T15:00:00Z",
        },
      },
      mockFetch
    );
    expect(reschedB.action).toBe("updated");
    expect(ops.indexOf("POST /v2/notes")).toBeLessThan(ops.indexOf("DELETE /v2/notes/note_1"));
    expect(storedNotes.length).toBe(1);

    // 5. Second reschedule B -> C (Cal.com sends rescheduleUid = uid_B) still updates the [cal:uid_A] note.
    const reschedC = await upsertCalBookingRecord(
      {
        parentObject: "people",
        parentRecordId: "person_ada",
        booking: {
          ...baseBooking,
          event: "BOOKING_RESCHEDULED",
          bookingUid: "uid_C",
          originalBookingUid: "uid_B",
          startTime: "2026-12-04T15:00:00Z",
        },
      },
      mockFetch
    );
    expect(reschedC.action).toBe("updated");
    expect(storedNotes.length).toBe(1);
    expect(storedNotes[0]?.title).toContain("[cal:uid_A]");
    expect(storedNotes[0]?.content_plaintext).toContain("Current Booking UID: uid_C");

    // 6. Cancellation of C (Cal.com omits rescheduleUid) still updates the same [cal:uid_A] note.
    const cancelledC = await upsertCalBookingRecord(
      {
        parentObject: "people",
        parentRecordId: "person_ada",
        booking: {
          ...baseBooking,
          event: "BOOKING_CANCELLED",
          bookingUid: "uid_C",
          originalBookingUid: "uid_C",
          startTime: "2026-12-04T15:00:00Z",
        },
      },
      mockFetch
    );
    expect(cancelledC.action).toBe("updated");
    expect(storedNotes.length).toBe(1);
    expect(storedNotes[0]?.title).toContain("cancelled");
    expect(storedNotes[0]?.title).toContain("[cal:uid_A]");
  });
});

describe("Slack error checking and shadow-mode gating", () => {
  test("throws when Slack returns HTTP 200 with ok: false", async () => {
    process.env.ENVIRONMENT = "production";
    process.env.SLACK_BOT_TOKEN = "xoxb-test";

    const mockFetch = (async () =>
      new Response(JSON.stringify({ ok: false, error: "channel_not_found" }), {
        status: 200,
      })) as FetchLike;

    await expect(
      postSlackMessage("C_BAD", "hello", { fetchFn: mockFetch })
    ).rejects.toThrow("channel_not_found");
  });

  test("allows shadow channel posts in staging when INBOUND_MODE=shadow without requiring ENVIRONMENT=production", async () => {
    process.env.ENVIRONMENT = "staging";
    process.env.INBOUND_MODE = "shadow";
    process.env.SLACK_BOT_TOKEN = "xoxb-test";

    let sentCount = 0;
    const mockFetch = (async () => {
      sentCount++;
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as FetchLike;

    expect(await postSlackMessage("C_PROD", "prod msg", { fetchFn: mockFetch })).toBe(
      "skipped"
    );
    expect(sentCount).toBe(0);

    expect(
      await postSlackMessage("C_SHADOW", "shadow msg", {
        shadow: true,
        fetchFn: mockFetch,
      })
    ).toBe("sent");
    expect(sentCount).toBe(1);
  });
});
