import { describe, expect, test } from "bun:test";
import { normalizeCountryCode } from "./country";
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

describe("country normalization and territory mapping", () => {
  test("normalizes PDL full country names and ISO-2 codes consistently", () => {
    expect(normalizeCountryCode("united states")).toBe("US");
    expect(normalizeCountryCode("United Kingdom")).toBe("GB");
    expect(normalizeCountryCode("UK")).toBe("GB");
    expect(normalizeCountryCode("canada")).toBe("CA");
    expect(normalizeCountryCode("Australia")).toBe("AU");
    expect(normalizeCountryCode("russia")).toBe("RU");
    expect(normalizeCountryCode("de")).toBe("DE");
    expect(normalizeCountryCode("")).toBeNull();
    expect(normalizeCountryCode(null)).toBeNull();
  });

  test("routes Canada to US segments, APAC to APAC, and unknown country to default region", () => {
    const canada = evaluateLeadRoute({
      leadUuid: "lead-ca",
      email: "vp@shopify-clone.ca",
      domain: "shopify-clone.ca",
      enrichment: {
        name: "Maple Corp",
        employees: 600,
        funding: null,
        industry: "Software",
        country: "canada",
        canonicalDomain: null,
      },
      accountOwner: null,
    });
    expect(canada.countryUsed).toBe("CA");
    expect(canada.segment).toBe("US Enterprise");

    const australia = evaluateLeadRoute({
      leadUuid: "lead-au",
      email: "vp@atlassian-clone.com.au",
      domain: "atlassian-clone.com.au",
      enrichment: {
        name: "Aussie Tech",
        employees: 800,
        funding: null,
        industry: "Software",
        country: "australia",
        canonicalDomain: null,
      },
      accountOwner: null,
    });
    expect(australia.countryUsed).toBe("AU");
    expect(australia.segment).toBe("APAC");
    expect(australia.bookingUrl).toContain("/apac");

    const unknownDefaultUs = evaluateLeadRoute({
      leadUuid: "lead-null",
      email: "vp@global-stealth.io",
      domain: "global-stealth.io",
      enrichment: {
        name: "Global Stealth",
        employees: 500,
        funding: null,
        industry: "Software",
        country: null,
        canonicalDomain: null,
      },
      accountOwner: null,
    });
    expect(unknownDefaultUs.segment).toBe("US Enterprise");

    const unknownDefaultEmea = evaluateLeadRoute({
      leadUuid: "lead-null-emea",
      email: "vp@global-stealth.io",
      domain: "global-stealth.io",
      enrichment: {
        name: "Global Stealth",
        employees: 500,
        funding: null,
        industry: "Software",
        country: null,
        canonicalDomain: null,
      },
      accountOwner: null,
      defaultRegion: "EMEA",
    });
    expect(unknownDefaultEmea.segment).toBe("EMEA Enterprise");
  });

  test("matches EXCLUDED_AUTOBOOK_COUNTRIES regardless of ISO-2 vs full country name", () => {
    const decision = evaluateLeadRoute({
      leadUuid: "lead-ru",
      email: "vp@example-ru.com",
      domain: "example-ru.com",
      enrichment: {
        name: "Big Corp",
        employees: 1_000,
        funding: null,
        industry: "Software",
        country: "russia",
        canonicalDomain: null,
      },
      accountOwner: null,
      excludedCountries: new Set(["RU"]),
    });
    expect(decision.qualified).toBe(true);
    expect(decision.showBooking).toBe(false);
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

  test("respects custom QUALIFICATION_CRITERIA.minEmployees > 100 without Tier 1 bypass", () => {
    const decision = evaluateLeadRoute({
      leadUuid: "lead-custom-threshold",
      email: "buyer@midsize.io",
      domain: "midsize.io",
      enrichment: {
        name: "Midsize Inc",
        employees: 150,
        funding: 2_000_000,
        industry: "SaaS",
        country: "US",
        canonicalDomain: null,
      },
      accountOwner: null,
      criteria: {
        minEmployees: 250,
        minFundingUsd: 10_000_000,
        tier2MinEmployees: 30,
      },
    });

    expect(decision.qualified).toBe(false);
    expect(decision.qualificationReason).toBe("below_threshold");
    expect(decision.tier).toBe(2);
    expect(decision.showBooking).toBe(false);
  });

  test("prefers existing CRM account owner over territory round-robin and honors owner even on small/unresolved accounts", () => {
    const ownedQualified = evaluateLeadRoute({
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

    expect(ownedQualified.accountOwnerEmail).toBe("alex@acme.example");
    expect(ownedQualified.segment).toBeNull();
    expect(ownedQualified.bookingUrl).toBe("https://cal.com/team/acme-sales/alex");
    expect(ownedQualified.showBooking).toBe(true);

    // Owned account that missed enrichment still routes directly to its AE.
    const ownedUnresolved = evaluateLeadRoute({
      leadUuid: "lead-2b",
      email: "buyer@owned-stealth.io",
      domain: "owned-stealth.io",
      enrichment: {
        name: null,
        employees: null,
        funding: null,
        industry: null,
        country: null,
        canonicalDomain: null,
      },
      accountOwner: {
        email: "alex@acme.example",
        bookingUrl: "https://cal.com/team/acme-sales/alex",
      },
    });
    expect(ownedUnresolved.showBooking).toBe(true);
    expect(ownedUnresolved.bookingUrl).toBe("https://cal.com/team/acme-sales/alex");

    // Owned account asking for product support is still excluded from sales booking.
    const ownedSupport = evaluateLeadRoute({
      leadUuid: "lead-2c",
      email: "buyer@owned-stealth.io",
      domain: "owned-stealth.io",
      enrichment: {
        name: "Owned",
        employees: 50,
        funding: null,
        industry: null,
        country: "US",
        canonicalDomain: null,
      },
      accountOwner: {
        email: "alex@acme.example",
        bookingUrl: "https://cal.com/team/acme-sales/alex",
      },
      help: "I need help using the product",
    });
    expect(ownedSupport.showBooking).toBe(false);
    expect(ownedSupport.sendToCrm).toBe(false);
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
