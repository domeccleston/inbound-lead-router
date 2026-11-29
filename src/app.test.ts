import { createHmac } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { createInboundApp } from "./app";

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
});
