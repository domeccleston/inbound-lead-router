import { describe, expect, test } from "bun:test";
import { parseBacktestCsv, parseCsv } from "./backtest-routing";

describe("backtest CSV parsing", () => {
  test("parses RFC-4180 quoted commas, escaped quotes, CRLF, and non-numeric numbers cleanly", () => {
    const csv = [
      "email,employees,funding,country,help",
      '"vp@stripe.com",8000,8700000000,"United States","Book a demo, enterprise ""SSO"""',
      'founder@stealth.io,"N/A","",CA,"Pricing, security"',
      'zero@tiny.io,0,100+,GB,"Book a demo"',
    ].join("\r\n");

    expect(parseCsv(csv)[1]?.[4]).toBe('Book a demo, enterprise "SSO"');

    const rows = parseBacktestCsv(csv);
    expect(rows).toEqual([
      {
        email: "vp@stripe.com",
        employees: 8000,
        funding: 8_700_000_000,
        country: "United States",
        help: 'Book a demo, enterprise "SSO"',
      },
      {
        email: "founder@stealth.io",
        employees: null,
        funding: null,
        country: "CA",
        help: "Pricing, security",
      },
      {
        email: "zero@tiny.io",
        employees: 0,
        funding: null,
        country: "GB",
        help: "Book a demo",
      },
    ]);
  });
});
