/**
 * Country normalization and coarse sales-region mapping.
 *
 * Enrichment providers like PDL return lowercase full names ("united states",
 * "united kingdom") while edge headers like `x-vercel-ip-country` return ISO-2
 * codes ("US", "GB"). Normalizing both to uppercase ISO-2 keeps territory rules
 * and country exclusions consistent.
 */

export type SalesRegion = "US" | "EMEA" | "APAC";

const AMERICAS_ISO2 = new Set([
  "US",
  "CA",
  "MX",
  "BR",
  "AR",
  "CL",
  "CO",
  "PE",
  "UY",
  "CR",
  "PA",
  "EC",
  "VE",
  "GT",
  "DO",
  "PR",
  "BO",
  "PY",
  "HN",
  "SV",
  "NI",
  "JM",
  "TT",
  "BS",
  "BB",
  "CU",
]);

const APAC_ISO2 = new Set([
  "AU",
  "NZ",
  "JP",
  "SG",
  "KR",
  "IN",
  "CN",
  "HK",
  "TW",
  "ID",
  "MY",
  "PH",
  "TH",
  "VN",
  "PK",
  "BD",
  "LK",
  "NP",
  "KH",
  "MM",
  "MN",
  "FJ",
  "KP",
]);

const EMEA_ISO2 = new Set([
  "GB",
  "IE",
  "DE",
  "FR",
  "NL",
  "ES",
  "IT",
  "PT",
  "BE",
  "CH",
  "AT",
  "SE",
  "NO",
  "DK",
  "FI",
  "IS",
  "PL",
  "CZ",
  "HU",
  "RO",
  "BG",
  "GR",
  "HR",
  "SK",
  "SI",
  "RS",
  "UA",
  "EE",
  "LV",
  "LT",
  "LU",
  "MT",
  "CY",
  "IL",
  "AE",
  "SA",
  "QA",
  "KW",
  "BH",
  "OM",
  "JO",
  "LB",
  "TR",
  "EG",
  "MA",
  "TN",
  "ZA",
  "NG",
  "KE",
  "GH",
  "RU",
  "BY",
  "IR",
  "SY",
]);

export const ALL_REGION_ISO2: readonly string[] = [
  ...AMERICAS_ISO2,
  ...APAC_ISO2,
  ...EMEA_ISO2,
];

/** Common aliases / alternate spellings beyond standard Intl.DisplayNames English names. */
const COUNTRY_ALIASES: Record<string, string> = {
  "united states of america": "US",
  usa: "US",
  "u.s.": "US",
  "u.s.a.": "US",
  "great britain": "GB",
  england: "GB",
  scotland: "GB",
  wales: "GB",
  uk: "GB",
  "the netherlands": "NL",
  "czech republic": "CZ",
  uae: "AE",
  turkey: "TR",
  turkiye: "TR",
  "russian federation": "RU",
  "republic of korea": "KR",
  korea: "KR",
  myanmar: "MM",
  burma: "MM",
  "hong kong sar china": "HK",
  "viet nam": "VN",
};

function buildCountryNameMap(): Record<string, string> {
  const map: Record<string, string> = { ...COUNTRY_ALIASES };
  const displayNames = new Intl.DisplayNames(["en"], { type: "region" });
  for (const code of ALL_REGION_ISO2) {
    const name = displayNames.of(code);
    if (name) {
      map[name.toLowerCase()] = code;
    }
  }
  return map;
}

const COUNTRY_NAME_TO_ISO2: Record<string, string> = buildCountryNameMap();

export function normalizeCountryCode(input?: string | null): string | null {
  const cleaned = input?.trim().toLowerCase().replace(/\s+/g, " ") ?? "";
  if (!cleaned) return null;

  const mapped = COUNTRY_NAME_TO_ISO2[cleaned];
  if (mapped) return mapped;

  if (/^[a-z]{2}$/.test(cleaned)) {
    const upper = cleaned.toUpperCase();
    return upper === "UK" ? "GB" : upper;
  }

  return null;
}

export function resolveSalesRegion(
  country?: string | null,
  defaultRegion: SalesRegion = "US"
): SalesRegion {
  const code = normalizeCountryCode(country);
  if (!code) return defaultRegion;
  if (AMERICAS_ISO2.has(code)) return "US";
  if (APAC_ISO2.has(code)) return "APAC";
  if (EMEA_ISO2.has(code)) return "EMEA";
  return defaultRegion;
}
