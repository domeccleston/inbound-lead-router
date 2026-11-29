import { createHmac } from "node:crypto";
import { afterEach, describe, expect, test } from "bun:test";
import { createInboundApp } from "./app";
import { normalizeCalWebhook } from "./integrations/cal";

const ORIGINAL_ENV = { ...process.env };

afterEach(() => {
  process.env.ENVIRONMENT = ORIGINAL_ENV.ENVIRONMENT;
  process.env.ROUTER_TEST_TOKEN = ORIGINAL_ENV.ROUTER_TEST_TOKEN;
  process.env.CAL_WEBHOOK_SECRET = ORIGINAL_ENV.CAL_WEBHOOK_SECRET;
  process.env.TRIGGER_SECRET_KEY = ORIGINAL_ENV.TRIGGER_SECRET_KEY;
});

function createTestApp() {
  const dispatched: Array<{ taskId: string; idempotencyKey: string }> = [];
  const app = createInboundApp({
    lookupAccountOwner: async () => null,
    dispatchTask: async (taskId, _payload, idempotencyKey) => {
      dispatched.push({ taskId, idempotencyKey });
      return { queued: true, runId: "run_test_1" };
    },
    postSlack: async () => "skipped",
  });
  return { app, dispatched };
}

describe("HTTP router", () => {
  test("GET /r?is_test=1 returns JSON decision without dispatching side effects", async () => {
    const { app, dispatched } = createTestApp();
    const res = await app.request("/r?email=ada@stripe.com&first_name=Ada&is_test=1");
    expect(res.status).toBe(200);

    const body = (await res.json()) as {
      decision: { qualified: boolean; segment: string; showBooking: boolean };
      wouldRedirectTo: string;
    };
    expect(body.decision.qualified).toBe(true);
    expect(body.decision.segment).toBe("US Enterprise");
    expect(body.decision.showBooking).toBe(true);
    expect(body.wouldRedirectTo).toContain("cal.com/team/acme-sales/us-enterprise");
    expect(body.wouldRedirectTo).toContain("email=ada%40stripe.com");
    expect(dispatched.length).toBe(0);
  });

  test("gates ?is_test=1 and / demo page behind ROUTER_TEST_TOKEN in production", async () => {
    process.env.ENVIRONMENT = "production";
    delete process.env.ROUTER_TEST_TOKEN;

    let enrichCalls = 0;
    const app = createInboundApp({
      enrichCompany: async () => {
        enrichCalls++;
        return {
          name: "Stripe",
          employees: 8_000,
          funding: 8_700_000_000,
          industry: "Fintech",
          country: "US",
          canonicalDomain: null,
        };
      },
      lookupAccountOwner: async () => null,
      dispatchTask: async () => ({ queued: true, runId: "run_1" }),
      postSlack: async () => "skipped",
    });

    // Disabled completely in production when ROUTER_TEST_TOKEN is unset.
    const blockedRoot = await app.request("/");
    expect(blockedRoot.status).toBe(404);

    const blockedTest = await app.request("/r?email=ada@stripe.com&is_test=1");
    expect(blockedTest.status).toBe(403);
    expect(enrichCalls).toBe(0);

    // Allowed with matching header or query token when configured.
    process.env.ROUTER_TEST_TOKEN = "secret-qa-token";

    const wrongToken = await app.request("/r?email=ada@stripe.com&is_test=1", {
      headers: { "x-router-test-token": "wrong" },
    });
    expect(wrongToken.status).toBe(403);
    expect(enrichCalls).toBe(0);

    const headerOk = await app.request("/r?email=ada@stripe.com&is_test=1", {
      headers: { "x-router-test-token": "secret-qa-token" },
    });
    expect(headerOk.status).toBe(200);
    expect(enrichCalls).toBe(1);

    const queryOk = await app.request(
      "/r?email=ada@stripe.com&is_test=1&test_token=secret-qa-token"
    );
    expect(queryOk.status).toBe(200);
    const queryBody = (await queryOk.json()) as { wouldRedirectTo: string };
    expect(queryBody.wouldRedirectTo).not.toContain("test_token");

    const rootOk = await app.request("/", {
      headers: { "x-router-test-token": "secret-qa-token" },
    });
    expect(rootOk.status).toBe(200);
  });

  test("enforces sync latency budget while preserving fast CRM owner lookup", async () => {
    const app = createInboundApp({
      syncBudgetMs: 40,
      enrichCompany: async () => {
        await new Promise((r) => setTimeout(r, 200));
        return {
          name: "Slow Corp",
          employees: 500,
          funding: null,
          industry: null,
          country: "US",
          canonicalDomain: null,
        };
      },
      lookupAccountOwner: async () => ({
        email: "alex@acme.example",
        bookingUrl: "https://cal.com/team/acme-sales/alex",
      }),
      dispatchTask: async () => ({ queued: true, runId: "run_1" }),
      postSlack: async () => "skipped",
    });

    const res = await app.request("/r?email=pat@slow-owned.com&is_test=1");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      decision: {
        tier: string | number;
        accountOwnerEmail: string | null;
        showBooking: boolean;
      };
      meta: { timedOut: boolean; durationMs: number };
    };
    expect(body.meta.timedOut).toBe(true);
    expect(body.meta.durationMs).toBeLessThan(150);
    expect(body.decision.tier).toBe("unresolved");
    expect(body.decision.accountOwnerEmail).toBe("alex@acme.example");
    expect(body.decision.showBooking).toBe(true);
  });

  test("GET /r issues 303 redirect to Cal.com for qualified leads and dispatches background job", async () => {
    const { app, dispatched } = createTestApp();
    const res = await app.request("/r?email=ops@monzo.com&id=sub_999");
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toContain("emea-enterprise");
    expect(dispatched.length).toBe(1);
    expect(dispatched[0]?.taskId).toBe("process-inbound-lead");
  });

  test("GET /r redirects free-mail submissions to fallback thank-you page", async () => {
    const { app } = createTestApp();
    const res = await app.request("/r?email=personal@gmail.com");
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toContain("thanks.html");
  });

  test("GET /r?is_test=1 exercises mock CRM owner override, unresolved miss, academic, and internal QA", async () => {
    const app = createInboundApp({
      dispatchTask: async () => ({ queued: false, runId: null }),
      postSlack: async () => "skipped",
    });

    const ownerRes = await app.request("/r?email=pat@acme-customer.com&is_test=1");
    const ownerBody = (await ownerRes.json()) as {
      decision: { accountOwnerEmail: string | null; bookingUrl: string; showBooking: boolean };
    };
    expect(ownerBody.decision.accountOwnerEmail).toBe("alex@acme.example");
    expect(ownerBody.decision.bookingUrl).toBe("https://cal.com/team/acme-sales/alex");
    expect(ownerBody.decision.showBooking).toBe(true);

    const missRes = await app.request("/r?email=chris@stealth-corp.io&is_test=1");
    const missBody = (await missRes.json()) as {
      decision: { tier: string | number; showBooking: boolean };
    };
    expect(missBody.decision.tier).toBe("unresolved");
    expect(missBody.decision.showBooking).toBe(false);

    const eduRes = await app.request("/r?email=smith@stanford.edu&is_test=1");
    const eduBody = (await eduRes.json()) as {
      decision: { enrichmentRan: boolean; tier: number; showBooking: boolean };
    };
    expect(eduBody.decision.enrichmentRan).toBe(false);
    expect(eduBody.decision.tier).toBe(3);
    expect(eduBody.decision.showBooking).toBe(false);

    const qaRes = await app.request("/r?email=dom@acme.example&is_test=1");
    const qaBody = (await qaRes.json()) as {
      decision: { showBooking: boolean };
    };
    expect(qaBody.decision.showBooking).toBe(true);
  });

  test("POST /api/webhooks/cal verifies HMAC signature and queues booking task", async () => {
    process.env.CAL_WEBHOOK_SECRET = "test-cal-secret";
    const { app, dispatched } = createTestApp();
    const raw = JSON.stringify({
      triggerEvent: "BOOKING_CREATED",
      payload: {
        uid: "cal_uid_123",
        title: "Acme Demo",
        startTime: "2026-12-01T15:00:00Z",
        organizer: { email: "alex@acme.example" },
        attendees: [{ email: "ada@stripe.com", name: "Ada Lovelace" }],
        metadata: { lead_uuid: "lead-abc" },
      },
    });
    const sig = createHmac("sha256", "test-cal-secret").update(raw).digest("hex");

    const bad = await app.request("/api/webhooks/cal", {
      method: "POST",
      headers: { "x-cal-signature-256": "deadbeef" },
      body: raw,
    });
    expect(bad.status).toBe(401);

    const ok = await app.request("/api/webhooks/cal", {
      method: "POST",
      headers: { "x-cal-signature-256": sig },
      body: raw,
    });
    expect(ok.status).toBe(202);
    expect(dispatched.some((d) => d.idempotencyKey === "cal:BOOKING_CREATED:cal_uid_123")).toBe(
      true
    );
  });

  test("POST /api/webhooks/cal returns 503 when Trigger.dev is unconfigured instead of silently dropping", async () => {
    process.env.CAL_WEBHOOK_SECRET = "test-cal-secret";
    delete process.env.TRIGGER_SECRET_KEY;

    const app = createInboundApp();
    const raw = JSON.stringify({
      triggerEvent: "BOOKING_CREATED",
      payload: {
        uid: "cal_uid_unconfigured",
        title: "Acme Demo",
        startTime: "2026-12-01T15:00:00Z",
        organizer: { email: "alex@acme.example" },
        attendees: [{ email: "ada@stripe.com", name: "Ada Lovelace" }],
      },
    });
    const sig = createHmac("sha256", "test-cal-secret").update(raw).digest("hex");

    const res = await app.request("/api/webhooks/cal", {
      method: "POST",
      headers: { "x-cal-signature-256": sig },
      body: raw,
    });
    expect(res.status).toBe(503);
  });

  test("normalizeCalWebhook preserves originalBookingUid across reschedules and extracts booked-by SDR credit", () => {
    const booking = normalizeCalWebhook({
      triggerEvent: "BOOKING_RESCHEDULED",
      payload: {
        uid: "cal_uid_rescheduled_2",
        rescheduleUid: "cal_uid_original_1",
        title: "Acme Demo",
        startTime: "2026-12-03T16:00:00Z",
        organizer: { email: "alex@acme.example" },
        attendees: [{ email: "ada@stripe.com", name: "Ada Lovelace" }],
        responses: { "booked-by": { value: "sdr-jordan" } },
      },
    });

    expect(booking?.bookingUid).toBe("cal_uid_rescheduled_2");
    expect(booking?.originalBookingUid).toBe("cal_uid_original_1");
    expect(booking?.bookedBy).toBe("sdr-jordan");
  });
});
