import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  assignCompanyOwnerIfEmpty,
  resetWorkspaceMembersCache,
  upsertCalBookingRecord,
  upsertInboundLeadRecords,
} from "./attio";
import {
  enrichCompanyDeep,
  enrichCompanyRealtime,
  enrichWithParallel,
  isDisallowedRedirectHost,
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
    "INBOUND_LIVE_ENABLED",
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
        // First poll returns 202 (still running), second poll returns completed payload.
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

describe("enrichment caching & canonical domain hardening", () => {
  test("rejects private IPs and SSO/SaaS/parking redirect hosts", async () => {
    expect(isDisallowedRedirectHost("127.0.0.1")).toBe(true);
    expect(isDisallowedRedirectHost("login.microsoftonline.com")).toBe(true);
    expect(isDisallowedRedirectHost("shop.myshopify.com")).toBe(true);
    expect(isDisallowedRedirectHost("stripe.com")).toBe(false);

    const redirectToSso = (async () =>
      ({ url: "https://login.microsoftonline.com/common" }) as Response) as FetchLike;
    expect(await resolveCanonicalDomain("corp.example", 500, redirectToSso)).toBe(
      "corp.example"
    );

    const redirectToBrand = (async () =>
      ({ url: "https://www.newbrand.com/welcome" }) as Response) as FetchLike;
    expect(await resolveCanonicalDomain("oldbrand.com", 500, redirectToBrand)).toBe(
      "newbrand.com"
    );
  });

  test("does not cache transient PDL 500 errors and skips HEAD on cached domains", async () => {
    process.env.ENRICHMENT_PROVIDER = "pdl";
    process.env.PDL_API_KEY = "pdl_test_key";

    let pdlCalls = 0;
    let headCalls = 0;

    const mockFetch = (async () => {
      pdlCalls++;
      if (pdlCalls === 1) {
        return new Response("upstream error", { status: 500 });
      }
      return new Response(
        JSON.stringify({
          name: "Recovered Corp",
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
    });
    expect(first.name).toBeNull();

    // Second call must retry because the 500 error was NOT cached.
    const second = await enrichCompanyRealtime("flaky.io", {
      fetchFn: mockFetch,
      resolveDomainFn,
    });
    expect(second.name).toBe("Recovered Corp");
    expect(pdlCalls).toBe(2);
    expect(headCalls).toBe(2);

    // Third call hits cache directly and skips HEAD redirect check.
    const third = await enrichCompanyRealtime("flaky.io", {
      fetchFn: mockFetch,
      resolveDomainFn,
    });
    expect(third.name).toBe("Recovered Corp");
    expect(pdlCalls).toBe(2);
    expect(headCalls).toBe(2);
  });
});

describe("Attio CRM sync safety & idempotency", () => {
  test("never creates a Company record or assigns owner for free-mail domains", async () => {
    process.env.ATTIO_API_KEY = "attio_test_key";
    process.env.ENVIRONMENT = "production";

    const requests: Array<{ method: string; path: string; body?: unknown }> = [];
    const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      requests.push({ method, path: `${url.pathname}${url.search}`, body });

      if (url.pathname === "/v2/objects/people/records") {
        return new Response(
          JSON.stringify({ data: { id: { record_id: "person_1" } } }),
          { status: 200 }
        );
      }
      if (url.pathname === "/v2/notes" && method === "GET") {
        return new Response(JSON.stringify({ data: [] }), { status: 200 });
      }
      if (url.pathname === "/v2/notes" && method === "POST") {
        return new Response(
          JSON.stringify({ data: { id: { note_id: "note_1" } } }),
          { status: 200 }
        );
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

    const ownerResult = await assignCompanyOwnerIfEmpty(
      "comp_1",
      "rep@acme.example",
      "gmail.com",
      mockFetch
    );
    expect(ownerResult).toBe("skipped");
  });

  test("links Person to Company and persists routing metadata in an idempotent Attio note", async () => {
    process.env.ATTIO_API_KEY = "attio_test_key";
    process.env.ENVIRONMENT = "production";

    const requests: Array<{ method: string; path: string; body?: Record<string, unknown> }> = [];
    const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      requests.push({ method, path: `${url.pathname}${url.search}`, body });

      if (url.pathname === "/v2/objects/companies/records") {
        return new Response(
          JSON.stringify({ data: { id: { record_id: "comp_stripe" } } }),
          { status: 200 }
        );
      }
      if (url.pathname === "/v2/objects/people/records") {
        return new Response(
          JSON.stringify({ data: { id: { record_id: "person_ada" } } }),
          { status: 200 }
        );
      }
      if (url.pathname === "/v2/notes" && method === "GET") {
        return new Response(JSON.stringify({ data: [] }), { status: 200 });
      }
      if (url.pathname === "/v2/notes" && method === "POST") {
        return new Response(
          JSON.stringify({ data: { id: { note_id: "note_lead_1" } } }),
          { status: 200 }
        );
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
        companyName: "Stripe",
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

    const personReq = requests.find((r) => r.path.includes("/objects/people/"));
    expect(JSON.stringify(personReq?.body)).toContain('"target_record_id":"comp_stripe"');

    const noteReq = requests.find((r) => r.method === "POST" && r.path === "/v2/notes");
    expect(JSON.stringify(noteReq?.body)).toContain("lead-stripe-1");
    expect(JSON.stringify(noteReq?.body)).toContain("US Enterprise");
    expect(JSON.stringify(noteReq?.body)).toContain("Need SSO");
  });

  test("upsertCalBookingRecord updates existing booking note keyed on originalBookingUid across reschedules", async () => {
    process.env.ATTIO_API_KEY = "attio_test_key";
    process.env.ENVIRONMENT = "production";

    const storedNotes: Array<{ id: { note_id: string }; title: string; content_plaintext: string }> =
      [];
    let seq = 0;

    const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";

      if (url.pathname === "/v2/notes" && method === "GET") {
        return new Response(JSON.stringify({ data: storedNotes }), { status: 200 });
      }
      if (url.pathname === "/v2/notes" && method === "POST") {
        const body = JSON.parse(String(init?.body)) as {
          data: { title: string; content: string };
        };
        const id = `note_${++seq}`;
        storedNotes.push({
          id: { note_id: id },
          title: body.data.title,
          content_plaintext: body.data.content,
        });
        return new Response(JSON.stringify({ data: { id: { note_id: id } } }), {
          status: 200,
        });
      }
      if (url.pathname.startsWith("/v2/notes/") && method === "DELETE") {
        const id = url.pathname.split("/").pop();
        const idx = storedNotes.findIndex((n) => n.id.note_id === id);
        if (idx >= 0) storedNotes.splice(idx, 1);
        return new Response(null, { status: 204 });
      }
      return new Response("unexpected", { status: 500 });
    }) as FetchLike;

    const created = await upsertCalBookingRecord(
      {
        parentObject: "people",
        parentRecordId: "person_ada",
        booking: {
          event: "BOOKING_CREATED",
          bookingUid: "uid_1",
          originalBookingUid: "uid_1",
          title: "Acme Demo",
          startTime: "2026-12-01T15:00:00Z",
          organizerEmail: "alex@acme.example",
          attendeeEmail: "ada@stripe.com",
          attendeeName: "Ada",
          leadUuid: "lead-1",
          bookedBy: null,
        },
      },
      mockFetch
    );
    expect(created.action).toBe("created");
    expect(storedNotes.length).toBe(1);

    // Duplicate delivery is a no-op.
    const duplicate = await upsertCalBookingRecord(
      {
        parentObject: "people",
        parentRecordId: "person_ada",
        booking: {
          event: "BOOKING_CREATED",
          bookingUid: "uid_1",
          originalBookingUid: "uid_1",
          title: "Acme Demo",
          startTime: "2026-12-01T15:00:00Z",
          organizerEmail: "alex@acme.example",
          attendeeEmail: "ada@stripe.com",
          attendeeName: "Ada",
          leadUuid: "lead-1",
          bookedBy: null,
        },
      },
      mockFetch
    );
    expect(duplicate.action).toBe("unchanged");
    expect(storedNotes.length).toBe(1);

    // Reschedule replaces the single note keyed on originalBookingUid.
    const rescheduled = await upsertCalBookingRecord(
      {
        parentObject: "people",
        parentRecordId: "person_ada",
        booking: {
          event: "BOOKING_RESCHEDULED",
          bookingUid: "uid_2",
          originalBookingUid: "uid_1",
          title: "Acme Demo",
          startTime: "2026-12-03T16:00:00Z",
          organizerEmail: "alex@acme.example",
          attendeeEmail: "ada@stripe.com",
          attendeeName: "Ada",
          leadUuid: "lead-1",
          bookedBy: null,
        },
      },
      mockFetch
    );
    expect(rescheduled.action).toBe("updated");
    expect(storedNotes.length).toBe(1);
    expect(storedNotes[0]?.title).toContain("rescheduled");
    expect(storedNotes[0]?.content_plaintext).toContain("uid_2");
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
    process.env.INBOUND_LIVE_ENABLED = "false";
    process.env.SLACK_BOT_TOKEN = "xoxb-test";

    let sentCount = 0;
    const mockFetch = (async () => {
      sentCount++;
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as FetchLike;

    // Non-shadow post is still skipped in staging.
    expect(await postSlackMessage("C_PROD", "prod msg", { fetchFn: mockFetch })).toBe(
      "skipped"
    );
    expect(sentCount).toBe(0);

    // Shadow post succeeds in staging without unlocking ENVIRONMENT=production.
    expect(
      await postSlackMessage("C_SHADOW", "shadow msg", {
        shadow: true,
        fetchFn: mockFetch,
      })
    ).toBe("sent");
    expect(sentCount).toBe(1);
  });
});
