import { afterEach, describe, expect, test } from "bun:test";
import { evaluateLeadRoute } from "../src/domain/routing";
import { handleProcessCalBooking } from "./process-cal-booking";
import { handleProcessInboundLead } from "./process-lead";

const ORIGINAL_ENV = { ...process.env };

afterEach(() => {
  process.env.SLACK_SHADOW_LEADS_CHANNEL_ID = ORIGINAL_ENV.SLACK_SHADOW_LEADS_CHANNEL_ID;
  process.env.SLACK_SHADOW_MEETINGS_CHANNEL_ID =
    ORIGINAL_ENV.SLACK_SHADOW_MEETINGS_CHANNEL_ID;
});

describe("handleProcessInboundLead", () => {
  test("does NOT run deep enrichment for already-enriched Tier 2/3 SMBs", async () => {
    let deepCalls = 0;
    let slackShadowFlag: boolean | undefined;

    const decision = evaluateLeadRoute({
      leadUuid: "lead-smb-1",
      email: "owner@smallshop.io",
      domain: "smallshop.io",
      enrichment: {
        name: "Small Shop",
        employees: 12,
        funding: 0,
        industry: "Retail",
        country: "US",
        canonicalDomain: null,
      },
      accountOwner: null,
    });
    expect(decision.tier).toBe(3);

    const res = await handleProcessInboundLead(
      {
        mode: "shadow",
        leadUuid: "lead-smb-1",
        email: "owner@smallshop.io",
        firstName: "Ben",
        lastName: "Owner",
        companyName: "Small Shop",
        domain: "smallshop.io",
        decision,
        enrichment: {
          name: "Small Shop",
          employees: 12,
          funding: 0,
          industry: "Retail",
          country: "US",
          canonicalDomain: null,
        },
        answers: { help: "Book a demo", notes: "" },
      },
      {
        enrichCompanyDeep: async () => {
          deepCalls++;
          return null;
        },
        postSlackMessage: async (_ch, _text, opts) => {
          slackShadowFlag = opts?.shadow;
          return "sent";
        },
        logInfo: () => {},
      }
    );

    expect(deepCalls).toBe(0);
    expect(slackShadowFlag).toBe(true);
    expect(res.mode).toBe("shadow");
  });

  test("runs deep enrichment for unresolved misses and posts prefilled recovery booking link", async () => {
    let deepCalls = 0;
    let slackText = "";

    const decision = evaluateLeadRoute({
      leadUuid: "lead-unresolved-1",
      email: "vp@alias-corp.io",
      domain: "alias-corp.io",
      enrichment: {
        name: null,
        employees: null,
        funding: null,
        industry: null,
        country: null,
        canonicalDomain: null,
      },
      accountOwner: null,
    });
    expect(decision.tier).toBe("unresolved");

    const res = await handleProcessInboundLead(
      {
        mode: "shadow",
        leadUuid: "lead-unresolved-1",
        email: "vp@alias-corp.io",
        firstName: "Pat",
        lastName: "VP",
        companyName: "",
        domain: "alias-corp.io",
        decision,
        enrichment: {
          name: null,
          employees: null,
          funding: null,
          industry: null,
          country: null,
          canonicalDomain: null,
        },
        answers: { help: "Book a demo", notes: "" },
      },
      {
        enrichCompanyDeep: async () => {
          deepCalls++;
          return {
            name: "Alias Enterprise",
            employees: 2_500,
            funding: null,
            industry: "SaaS",
            country: "US",
            canonicalDomain: "aliasenterprise.com",
          };
        },
        lookupCompanyAccountOwner: async () => null,
        postSlackMessage: async (_ch, text) => {
          slackText = text;
          return "sent";
        },
        logInfo: () => {},
      }
    );

    expect(deepCalls).toBe(1);
    expect(res.needsBookingOutreach).toBe(true);
    expect(slackText).toContain("name=Pat+VP");
    expect(slackText).toContain("email=vp%40alias-corp.io");
    expect(slackText).toContain("metadata%5Blead_uuid%5D=lead-unresolved-1");
  });
});

describe("handleProcessCalBooking", () => {
  test("upserts booking record keyed on originalBookingUid and skips owner assignment for gmail attendees", async () => {
    const bookingUpserts: string[] = [];
    let ownerCalls = 0;

    const res = await handleProcessCalBooking(
      {
        mode: "live",
        booking: {
          event: "BOOKING_CREATED",
          bookingUid: "uid_gmail_1",
          originalBookingUid: "uid_gmail_1",
          title: "Acme Demo",
          startTime: "2026-12-01T15:00:00Z",
          organizerEmail: "alex@acme.example",
          attendeeEmail: "person@gmail.com",
          attendeeName: "Personal User",
          leadUuid: "lead-gmail",
          bookedBy: null,
        },
      },
      {
        upsertInboundLeadRecords: async () => ({
          companyId: null,
          personId: "person_gmail",
          noteId: null,
        }),
        upsertCalBookingRecord: async (input) => {
          bookingUpserts.push(input.booking.originalBookingUid);
          return { noteId: "note_booking_1", action: "created" };
        },
        assignCompanyOwnerIfEmpty: async () => {
          ownerCalls++;
          return "assigned";
        },
        postSlackMessage: async () => "sent",
        logInfo: () => {},
      }
    );

    expect(bookingUpserts).toEqual(["uid_gmail_1"]);
    expect(ownerCalls).toBe(0);
    expect(res.mode).toBe("live");
    if (res.mode === "live") {
      expect(res.ownerOutcome).toBe("skipped");
      expect(res.bookingRecord.action).toBe("created");
    }
  });
});
