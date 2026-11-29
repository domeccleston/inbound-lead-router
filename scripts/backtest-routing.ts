/**
 * Replay a CSV of historical inbound leads against `src/config/routing.ts`
 * to preview territory splits, qualification rate, and unresolved rate before
 * shipping a routing change.
 *
 * Expected CSV headers: email,employees,funding,country,help
 * Usage: bun run backtest path/to/leads.csv
 */

import { readFileSync } from "node:fs";
import { deterministicLeadUuid, extractDomainFromEmail } from "../src/domain/email";
import { evaluateLeadRoute } from "../src/domain/routing";

export interface BacktestRow {
  email: string;
  employees: number | null;
  funding: number | null;
  country: string | null;
  help: string | null;
}

const SAMPLE_ROWS: BacktestRow[] = [
  { email: "vp@stripe.com", employees: 8000, funding: 8_700_000_000, country: "US", help: "Book a demo" },
  { email: "eng@linear.app", employees: 120, funding: 52_000_000, country: "US", help: "Book a demo" },
  { email: "ops@monzo.com", employees: 3500, funding: 1_500_000_000, country: "GB", help: "Enterprise" },
  { email: "founder@seedco.ai", employees: 18, funding: 15_000_000, country: "US", help: "Book a demo" },
  { email: "owner@localcafe.com", employees: 12, funding: 0, country: "US", help: "Book a demo" },
  { email: "user@gmail.com", employees: null, funding: null, country: null, help: "Book a demo" },
  { email: "mystery@unlisted-corp.io", employees: null, funding: null, country: "GB", help: "Book a demo" },
  { email: "help@stripe.com", employees: 8000, funding: 8_700_000_000, country: "US", help: "I need help using the product" },
];

/**
 * RFC-4180 compliant CSV parser handling quoted fields, embedded commas,
 * escaped quotes (`""`), and CRLF/LF newlines.
 */
export function parseCsv(content: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < content.length; i++) {
    const ch = content[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (content[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"' && field.length === 0) {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(field.trim());
      field = "";
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && content[i + 1] === "\n") i++;
      row.push(field.trim());
      if (row.some((c) => c.length > 0)) rows.push(row);
      row = [];
      field = "";
    } else {
      field += ch;
    }
  }

  row.push(field.trim());
  if (row.some((c) => c.length > 0)) rows.push(row);
  return rows;
}

export function parseOptionalNumber(raw?: string): number | null {
  const cleaned = raw?.trim() ?? "";
  if (!cleaned) return null;
  const num = Number(cleaned);
  return Number.isFinite(num) ? num : null;
}

export function parseBacktestCsv(content: string): BacktestRow[] {
  const parsed = parseCsv(content);
  if (parsed.length <= 1) return [];
  const headers = parsed[0]!.map((h) => h.trim().toLowerCase());
  return parsed.slice(1).map((cols) => {
    const rec = Object.fromEntries(headers.map((h, i) => [h, cols[i] ?? ""]));
    return {
      email: rec.email ?? "",
      employees: parseOptionalNumber(rec.employees),
      funding: parseOptionalNumber(rec.funding),
      country: rec.country || null,
      help: rec.help || null,
    };
  });
}

function loadRows(csvPath?: string): BacktestRow[] {
  if (!csvPath) return SAMPLE_ROWS;
  return parseBacktestCsv(readFileSync(csvPath, "utf8"));
}

if (import.meta.main) {
  const rows = loadRows(process.argv[2]);
  const bySegment = new Map<string, number>();
  const byTier = new Map<string, number>();
  let bookingShown = 0;

  for (const row of rows) {
    const domain = extractDomainFromEmail(row.email);
    if (!domain) continue;
    const decision = evaluateLeadRoute({
      leadUuid: deterministicLeadUuid("backtest", row.email),
      email: row.email,
      domain,
      enrichment: {
        name: null,
        employees: row.employees,
        funding: row.funding,
        industry: null,
        country: row.country,
        canonicalDomain: null,
      },
      accountOwner: null,
      help: row.help,
    });

    const bucket = decision.showBooking ? (decision.segment ?? "Owner") : "No booking (fallback)";
    bySegment.set(bucket, (bySegment.get(bucket) ?? 0) + 1);
    byTier.set(String(decision.tier), (byTier.get(String(decision.tier)) ?? 0) + 1);
    if (decision.showBooking) bookingShown++;
  }

  console.log(`Backtested ${rows.length} leads (${bookingShown} shown instant booking — ${Math.round((bookingShown / Math.max(rows.length, 1)) * 100)}%)\n`);
  console.log("By route:");
  for (const [k, v] of bySegment) console.log(`  ${k}: ${v}`);
  console.log("\nBy tier:");
  for (const [k, v] of byTier) console.log(`  Tier ${k}: ${v}`);
}
