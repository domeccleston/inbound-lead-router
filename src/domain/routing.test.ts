import { describe, expect, test } from "bun:test";
import { ALL_REGION_ISO2, normalizeCountryCode } from "./country";
import { deterministicLeadUuid } from "./email";
import { evaluateLeadRoute, reconcileDeepEnrichment } from "./routing";

describe("lead identity & country normalization", () => {
  test("generates deterministic UUIDv8 for repeated submission IDs", () => {
    const a = deterministicLeadUuid("tally", "sub_123");
    const b = deterministicLeadUuid("tally", "sub_123");
    const c = deterministicLeadUuid("tally", "sub_456");
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  test("normalizes every ISO-2 code in region sets from its English name plus common aliases", () => {
    const displayNames = new Intl.DisplayNames(["en"], { type: "region" });
    for (const code of ALL_REGION_ISO2) {
      const name = displayNames.of(code)!;
      expect(normalizeCountryCode(name)).toBe(code);
    }

    expect(normalizeCountryCode("united states of america")).toBe("US");
    expect(normalizeCountryCode("UK")).toBe("GB");
    expect(normalizeCountryCode("bulgaria")).toBe("BG");
    expect(normalizeCountryCode("morocco")).toBe("MA");
    expect(normalizeCountryCode("venezuela")).toBe("VE");
    expect(normalizeCountryCode("sri lanka")).toBe("LK");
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
    expect(canada.showBooking).toBe(true);

    const australia = evaluateLeadRoute({
      leadUuid: "lead-au",
      email: "vp@canva.com",
      domain: "canva.com",
      enrichment: {
        name: "Canva",
        employees: 4_500,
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

describe("evaluateLeadRoute & deep enrichment reconciliation", () => {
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

  test("honors sticky CRM account owner even on unresolved misses, while excluding product support", () => {
    const owner = {
      email: "alex@acme.example",
      bookingUrl: "https://cal.com/team/acme-sales/alex",
    };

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
      accountOwner: owner,
    });
    expect(ownedUnresolved.segment).toBeNull();
    expect(ownedUnresolved.accountOwnerEmail).toBe("alex@acme.example");
    expect(ownedUnresolved.bookingUrl).toBe(owner.bookingUrl);
    expect(ownedUnresolved.showBooking).toBe(true);

    const ownedSupport = evaluateLeadRoute({
      leadUuid: "lead-2c",
      email: "buyer@owned-stealth.io",
      domain: "owned-stealth.io",
      enrichment: {
        name: "Owned",
        employees: 500,
        funding: null,
        industry: null,
        country: "US",
        canonicalDomain: null,
      },
      accountOwner: owner,
      help: "I need help using the product",
    });
    expect(ownedSupport.showBooking).toBe(false);
    expect(ownedSupport.sendToCrm).toBe(false);
  });

  test("distinguishes free-mail (Tier 3) from corporate enrichment misses (unresolved)", () => {
    const empty = {
      name: null,
      employees: null,
      funding: null,
      industry: null,
      country: null,
      canonicalDomain: null,
    };

    const freeMail = evaluateLeadRoute({
      leadUuid: "lead-3",
      email: "someone@gmail.com",
      domain: "gmail.com",
      enrichment: empty,
      accountOwner: null,
    });
    const corporateMiss = evaluateLeadRoute({
      leadUuid: "lead-4",
      email: "buyer@stealth-enterprise.io",
      domain: "stealth-enterprise.io",
      enrichment: empty,
      accountOwner: null,
    });

    expect(freeMail.enrichmentRan).toBe(false);
    expect(freeMail.tier).toBe(3);
    expect(freeMail.showBooking).toBe(false);

    expect(corporateMiss.enrichmentRan).toBe(true);
    expect(corporateMiss.tier).toBe("unresolved");
    expect(corporateMiss.showBooking).toBe(false);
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

  test("reconcileDeepEnrichment flags outreach only when browser did not offer a booking link", () => {
    const recovered = reconcileDeepEnrichment({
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
    expect(recovered.resolvedDomain).toBe("globalfinancial.com");
    expect(recovered.decision.segment).toBe("US Enterprise");
    expect(recovered.needsBookingOutreach).toBe(true);

    const alreadyBooked = reconcileDeepEnrichment({
      leadUuid: "lead-8",
      email: "vp@email-only-alias.com",
      submittedDomain: "email-only-alias.com",
      browserBookingOffered: true,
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
    expect(alreadyBooked.needsBookingOutreach).toBe(false);
  });
});
