import { describe, expect, test } from "bun:test";
import { parseBacktestCsv, parseCsv, parseOptionalNumber } from "./backtest-routing";

describe("backtest CSV parsing", () => {
  test("parses RFC-4180 quoted commas, escaped quotes, and CRLF", () => {
    const csv = [
      "email,employees,funding,country,help",
      '"vp@stripe.com",8000,8700000000,"United States","Book a demo, enterprise ""SSO"""',
      'founder@stealth.io,"N/A","",CA,"Pricing, security"',
    ].join("\r\n");

    const raw = parseCsv(csv);
    expect(raw.length).toBe(3);
    expect(raw[1]?.[4]).toBe('Book a demo, enterprise "SSO"');

    const rows = parseBacktestCsv(csv);
    expect(rows.length).toBe(2);
    expect(rows[0]).toEqual({
      email: "vp@stripe.com",
      employees: 8000,
      funding: 8_700_000_000,
      country: "United States",
      help: 'Book a demo, enterprise "SSO"',
    });
    expect(rows[1]).toEqual({
      email: "founder@stealth.io",
      employees: null,
      funding: null,
      country: "CA",
      help: "Pricing, security",
    });
  });

  test("parseOptionalNumber converts empty and non-numeric strings to null instead of NaN", () => {
    expect(parseOptionalNumber("250")).toBe(250);
    expect(parseOptionalNumber("0")).toBe(0);
    expect(parseOptionalNumber("")).toBeNull();
    expect(parseOptionalNumber("N/A")).toBeNull();
    expect(parseOptionalNumber("100+")).toBeNull();
  });
});
