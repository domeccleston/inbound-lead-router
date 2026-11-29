/**
 * Country normalization and coarse sales-region mapping.
 *
 * Enrichment providers like PDL return lowercase full names ("united states",
 * "united kingdom") while edge headers like `x-vercel-ip-country` return ISO-2
 * codes ("US", "GB"). Normalizing both to uppercase ISO-2 keeps territory rules
 * and country exclusions consistent.
 */

export type SalesRegion = "US" | "EMEA" | "APAC";

const COUNTRY_NAME_TO_ISO2: Record<string, string> = {
  // Americas
  "united states": "US",
  "united states of america": "US",
  usa: "US",
  "u.s.": "US",
  "u.s.a.": "US",
  canada: "CA",
  mexico: "MX",
  brazil: "BR",
  argentina: "AR",
  chile: "CL",
  colombia: "CO",
  peru: "PE",
  uruguay: "UY",
  "costa rica": "CR",
  panama: "PA",
  ecuador: "EC",
  cuba: "CU",

  // EMEA
  "united kingdom": "GB",
  "great britain": "GB",
  england: "GB",
  scotland: "GB",
  wales: "GB",
  uk: "GB",
  ireland: "IE",
  germany: "DE",
  france: "FR",
  netherlands: "NL",
  "the netherlands": "NL",
  spain: "ES",
  italy: "IT",
  portugal: "PT",
  belgium: "BE",
  switzerland: "CH",
  austria: "AT",
  sweden: "SE",
  norway: "NO",
  denmark: "DK",
  finland: "FI",
  iceland: "IS",
  poland: "PL",
  czechia: "CZ",
  "czech republic": "CZ",
  hungary: "HU",
  romania: "RO",
  greece: "GR",
  ukraine: "UA",
  estonia: "EE",
  latvia: "LV",
  lithuania: "LT",
  luxembourg: "LU",
  israel: "IL",
  "united arab emirates": "AE",
  uae: "AE",
  "saudi arabia": "SA",
  qatar: "QA",
  turkey: "TR",
  turkiye: "TR",
  egypt: "EG",
  "south africa": "ZA",
  nigeria: "NG",
  kenya: "KE",
  russia: "RU",
  "russian federation": "RU",
  belarus: "BY",
  iran: "IR",
  syria: "SY",

  // APAC
  australia: "AU",
  "new zealand": "NZ",
  japan: "JP",
  singapore: "SG",
  "south korea": "KR",
  "republic of korea": "KR",
  korea: "KR",
  india: "IN",
  china: "CN",
  "hong kong": "HK",
  taiwan: "TW",
  indonesia: "ID",
  malaysia: "MY",
  philippines: "PH",
  thailand: "TH",
  vietnam: "VN",
  pakistan: "PK",
  bangladesh: "BD",
  "north korea": "KP",
};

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
