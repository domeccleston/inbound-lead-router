import { createHmac } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { createInboundApp } from "./app";
import { normalizeCalWebhook } from "./integrations/cal";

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
