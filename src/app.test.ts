import { createHmac } from "node:crypto";
import { afterEach, describe, expect, test } from "bun:test";
import { createInboundApp } from "./app";

const ORIGINAL_ENV = { ...process.env };

afterEach(() => {
  process.env.ENVIRONMENT = ORIGINAL_ENV.ENVIRONMENT;
  process.env.ROUTER_TEST_TOKEN = ORIGINAL_ENV.ROUTER_TEST_TOKEN;
  process.env.CAL_WEBHOOK_SECRET = ORIGINAL_ENV.CAL_WEBHOOK_SECRET;
  process.env.TRIGGER_SECRET_KEY = ORIGINAL_ENV.TRIGGER_SECRET_KEY;
});

function createTestApp() {
  const dispatched: Array<{ taskId: string; idempotencyKey: string }> = [];
  const pending: Promise<unknown>[] = [];
  const app = createInboundApp({
    lookupAccountOwner: async () => null,
    dispatchTask: async (taskId, _payload, idempotencyKey) => {
      dispatched.push({ taskId, idempotencyKey });
      return { queued: true, runId: "run_test_1" };
    },
    postSlack: async () => "skipped",
    waitUntil: (p) => pending.push(p),
  });
  return { app, dispatched, pending };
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
    expect((await app.request("/")).status).toBe(404);
    expect((await app.request("/thanks.html")).status).toBe(200);
    expect((await app.request("/r?email=ada@stripe.com&is_test=1")).status).toBe(403);
    expect(enrichCalls).toBe(0);

    // Allowed with matching header or query token when configured.
    process.env.ROUTER_TEST_TOKEN = "secret-qa-token";

    expect(
      (
        await app.request("/r?email=ada@stripe.com&is_test=1", {
          headers: { "x-router-test-token": "wrong" },
        })
      ).status
    ).toBe(403);
    expect(enrichCalls).toBe(0);

    expect(
      (
        await app.request("/r?email=ada@stripe.com&is_test=1", {
          headers: { "x-router-test-token": "secret-qa-token" },
        })
      ).status
    ).toBe(200);
    expect(enrichCalls).toBe(1);

    const queryOk = await app.request(
      "/r?email=ada@stripe.com&is_test=1&test_token=secret-qa-token"
    );
    expect(queryOk.status).toBe(200);
    const queryBody = (await queryOk.json()) as { wouldRedirectTo: string };
    expect(queryBody.wouldRedirectTo).not.toContain("test_token");

    const rootOk = await app.request("/?test_token=secret-qa-token");
    expect(rootOk.status).toBe(200);
    const html = await rootOk.text();
    expect(html).toContain("x-router-test-token");
  });

  test("aborts slow enrichment via AbortSignal when sync budget expires while preserving fast CRM owner", async () => {
    let signalAborted = false;

    const app = createInboundApp({
      syncBudgetMs: 40,
      enrichCompany: async (_domain, signal) => {
        signal?.addEventListener("abort", () => {
          signalAborted = true;
        });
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
    expect(signalAborted).toBe(true);
    expect(body.meta.timedOut).toBe(true);
    expect(body.meta.durationMs).toBeLessThan(150);
    expect(body.decision.tier).toBe("unresolved");
    expect(body.decision.accountOwnerEmail).toBe("alex@acme.example");
    expect(body.decision.showBooking).toBe(true);
  });

  test("GET /r returns 303 immediately without blocking on slow background dispatch", async () => {
    const pending: Promise<unknown>[] = [];
    let slackSent = false;

    const app = createInboundApp({
      lookupAccountOwner: async () => null,
      dispatchTask: async () => {
        await new Promise((r) => setTimeout(r, 120));
        return { queued: false, runId: null };
      },
      postSlack: async () => {
        await new Promise((r) => setTimeout(r, 80));
        slackSent = true;
        return "sent";
      },
      waitUntil: (p) => pending.push(p),
    });

    const t0 = performance.now();
    const res = await app.request("/r?email=ops@monzo.com&id=sub_999");
    const elapsed = performance.now() - t0;

    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toContain("emea-enterprise");
    expect(elapsed).toBeLessThan(80);
    expect(pending.length).toBe(1);

    await Promise.all(pending);
    expect(slackSent).toBe(true);
  });

  test("fallback /thanks.html redirect strips PII and forwards only safe attribution params", async () => {
    const { app } = createTestApp();
    const res = await app.request(
      "/r?email=personal@gmail.com&first_name=Alex&notes=secret+project&utm_source=linkedin"
    );
    expect(res.status).toBe(303);
    const location = res.headers.get("location") ?? "";
    expect(location).toContain("/thanks.html?");
    expect(location).toContain("lead_uuid=");
    expect(location).toContain("utm_source=linkedin");
    expect(location).not.toContain("personal%40gmail.com");
    expect(location).not.toContain("email=");
    expect(location).not.toContain("notes=");
    expect(location).not.toContain("first_name=");
  });

  test("POST /api/webhooks/cal verifies HMAC signature, queues booking, and returns 503 if Trigger is unset", async () => {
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

    delete process.env.TRIGGER_SECRET_KEY;
    const unconfiguredApp = createInboundApp();
    const retryable = await unconfiguredApp.request("/api/webhooks/cal", {
      method: "POST",
      headers: { "x-cal-signature-256": sig },
      body: raw,
    });
    expect(retryable.status).toBe(503);
  });
});
