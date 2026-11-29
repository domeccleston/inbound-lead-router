import { createHash, randomUUID } from "node:crypto";

const FREE_EMAIL_DOMAINS = new Set([
  "gmail.com",
  "googlemail.com",
  "outlook.com",
  "hotmail.com",
  "live.com",
  "msn.com",
  "yahoo.com",
  "yahoo.co.uk",
  "ymail.com",
  "aol.com",
  "icloud.com",
  "me.com",
  "mac.com",
  "protonmail.com",
  "proton.me",
  "pm.me",
  "zoho.com",
  "mail.com",
  "gmx.com",
  "fastmail.com",
  "hey.com",
  "comcast.net",
  "att.net",
  "verizon.net",
]);

const ACADEMIC_TLDS = [".edu", ".ac.uk", ".edu.au", ".edu.ca", ".ac.jp", ".edu.sg"];

export function extractDomainFromEmail(email: string): string | null {
  const trimmed = email.trim().toLowerCase();
  const atIndex = trimmed.lastIndexOf("@");
  if (atIndex <= 0 || atIndex === trimmed.length - 1) return null;
  const domain = trimmed.slice(atIndex + 1);
  if (!domain.includes(".") || /\s/.test(domain)) return null;
  return domain;
}

export function isFreeEmailDomain(domain: string): boolean {
  return FREE_EMAIL_DOMAINS.has(domain.trim().toLowerCase());
}

export function isUniversityDomain(domain: string): boolean {
  const normalized = domain.trim().toLowerCase();
  return ACADEMIC_TLDS.some((suffix) => normalized.endsWith(suffix));
}

export function hasOrgDomain(domain: string): boolean {
  return domain.trim().toLowerCase().endsWith(".org");
}

/**
 * Generates a deterministic UUIDv8 from an external form submission ID (e.g. Tally/Typeform).
 *
 * If the prospect refreshes or re-follows the redirect URL, every downstream system
 * (CRM, Cal.com booking metadata, background worker) stays pinned to the exact same lead ID.
 */
export function deterministicLeadUuid(
  source: string,
  submissionId?: string | null
): string {
  const cleanId = submissionId?.trim();
  if (!cleanId) return randomUUID();

  const hash = createHash("sha256")
    .update(JSON.stringify([source, cleanId]))
    .digest("hex");

  return [
    hash.slice(0, 8),
    hash.slice(8, 12),
    `8${hash.slice(13, 16)}`,
    `8${hash.slice(17, 20)}`,
    hash.slice(20, 32),
  ].join("-");
}
