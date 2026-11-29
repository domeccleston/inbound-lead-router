import { describe, expect, test } from "bun:test";
import { deterministicLeadUuid, extractDomainFromEmail } from "./email";
import { evaluateLeadRoute, reconcileDeepEnrichment } from "./routing";

describe("email utilities", () => {
  test("extracts normalized domain from email", () => {
    expect(extractDomainFromEmail(" Ada@Stripe.COM ")).toBe("stripe.com");
    expect(extractDomainFromEmail("not-an-email")).toBeNull();
  });

  test("generates deterministic UUIDv8 for repeated submission IDs", () => {
    const a = deterministicLeadUuid("tally", "sub_123");
    const b = deterministicLeadUuid("tally", "sub_123");
    const c = deterministicLeadUuid("tally", "sub_456");
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/);
  });
});

describe("evaluateLeadRoute", () => {
  test("routes qualified US enterprise lead to US Enterprise booking link", () => {
    const decision = evaluateLeadRoute({
      leadUuid: "lead-1",
      email: "ada@stripe.com",
      domain: "stripe.com",
      enrichment: {
        name: "Stripe",
        employees: 8_000,
        funding: 8_700_000_000,
        industry: "Fintech",
        country: "US",
        canonicalDomain: null,
      },
      accountOwner: null,
    });

    expect(decision.qualified).toBe(true);
    expect(decision.tier).toBe(1);
    expect(decision.segment).toBe("US Enterprise");
    expect(decision.showBooking).toBe(true);
    expect(decision.bookingUrl).toContain("us-enterprise");
  });

  test("prefers existing CRM account owner over territory round-robin", () => {
    const decision = evaluateLeadRoute({
      leadUuid: "lead-2",
      email: "ada@stripe.com",
      domain: "stripe.com",
      enrichment: {
        name: "Stripe",
        employees: 8_000,
        funding: null,
        industry: "Fintech",
        country: "US",
        canonicalDomain: null,
      },
      accountOwner: {
        email: "alex@acme.example",
        bookingUrl: "https://cal.com/team/acme-sales/alex",
      },
    });

    expect(decision.accountOwnerEmail).toBe("alex@acme.example");
    expect(decision.segment).toBeNull();
    expect(decision.bookingUrl).toBe("https://cal.com/team/acme-sales/alex");
    expect(decision.showBooking).toBe(true);
  });

  test("distinguishes free-mail (Tier 3) from corporate enrichment misses (unresolved)", () => {
    const freeMail = evaluateLeadRoute({
      leadUuid: "lead-3",
      email: "someone@gmail.com",
      domain: "gmail.com",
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

    const corporateMiss = evaluateLeadRoute({
      leadUuid: "lead-4",
      email: "buyer@stealth-enterprise.io",
      domain: "stealth-enterprise.io",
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

    expect(freeMail.enrichmentRan).toBe(false);
    expect(freeMail.tier).toBe(3);
    expect(freeMail.showBooking).toBe(false);

    expect(corporateMiss.enrichmentRan).toBe(true);
    expect(corporateMiss.tier).toBe("unresolved");
    expect(corporateMiss.showBooking).toBe(false);
  });

  test("excludes product support requests from booking and CRM sales pipeline", () => {
    const decision = evaluateLeadRoute({
      leadUuid: "lead-5",
      email: "user@stripe.com",
      domain: "stripe.com",
      enrichment: {
        name: "Stripe",
        employees: 8_000,
        funding: null,
        industry: "Fintech",
        country: "US",
        canonicalDomain: null,
      },
      accountOwner: null,
      help: "I need help using the product",
    });

    expect(decision.showBooking).toBe(false);
    expect(decision.sendToCrm).toBe(false);
  });

  test("qualifies smaller companies that clear the funding threshold", () => {
    const decision = evaluateLeadRoute({
      leadUuid: "lead-6",
      email: "cto@fundedstartup.ai",
      domain: "fundedstartup.ai",
      enrichment: {
        name: "Funded Startup",
        employees: 22,
        funding: 25_000_000,
        industry: "AI",
        country: "GB",
        canonicalDomain: null,
      },
      accountOwner: null,
    });

    expect(decision.qualified).toBe(true);
    expect(decision.qualificationReason).toBe("funding");
    expect(decision.tier).toBe(1);
    expect(decision.segment).toBe("EMEA SMB");
    expect(decision.showBooking).toBe(true);
  });
});

describe("reconcileDeepEnrichment", () => {
  test("flags needsBookingOutreach when async enrichment recovers an unresolved enterprise lead", () => {
    const reconciled = reconcileDeepEnrichment({
      leadUuid: "lead-7",
      email: "vp@email-only-alias.com",
      submittedDomain: "email-only-alias.com",
      browserBookingOffered: false,
      deepEnrichment: {
        name: "Global Financial Group",
        employees: 12_000,
        funding: null,
        industry: "Financial Services",
        country: "US",
        canonicalDomain: "globalfinancial.com",
      },
      accountOwner: null,
    });

    expect(reconciled.resolvedDomain).toBe("globalfinancial.com");
    expect(reconciled.decision.qualified).toBe(true);
    expect(reconciled.decision.segment).toBe("US Enterprise");
    expect(reconciled.needsBookingOutreach).toBe(true);
  });

  test("does not flag needsBookingOutreach if browser already offered a booking link", () => {
    const reconciled = reconcileDeepEnrichment({
      leadUuid: "lead-8",
      email: "ada@stripe.com",
      submittedDomain: "stripe.com",
      browserBookingOffered: true,
      deepEnrichment: {
        name: "Stripe",
        employees: 8_000,
        funding: 8_700_000_000,
        industry: "Fintech",
        country: "US",
        canonicalDomain: null,
      },
      accountOwner: null,
    });

    expect(reconciled.needsBookingOutreach).toBe(false);
  });
});
