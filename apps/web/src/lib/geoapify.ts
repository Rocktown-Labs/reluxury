/**
 * Pure helpers for Geoapify address autocomplete and the advisory map check.
 *
 * Geoapify uses OpenStreetMap data. A match means the address exists on the
 * map. It does not prove USPS deliverability and never checks unit numbers,
 * so nothing here may block an order. Shippo's rate lookup stays the gate.
 */

export const GEOAPIFY_AUTOCOMPLETE_URL =
  "https://api.geoapify.com/v1/geocode/autocomplete";
export const GEOAPIFY_SEARCH_URL = "https://api.geoapify.com/v1/geocode/search";

export interface AddressSuggestion {
  city: string;
  label: string;
  state: string;
  street: string;
  zip: string;
}

export interface AddressFields {
  city: string;
  state: string;
  street: string;
  zip: string;
}

export type AddressMatchStatus =
  | "matched"
  | "partial"
  | "no_match"
  | "unavailable"
  | "unconfigured";

export interface AddressMatch {
  message: string | null;
  status: AddressMatchStatus;
}

export const MATCH_MESSAGES = {
  matched:
    "We found this address on the map. Unit numbers aren't checked, so include yours if you have one.",
  no_match:
    "We couldn't find this address on the map. Please double-check it. You can still continue.",
  partial:
    "We found the street but not this exact house number. Please double-check it. You can still continue.",
} as const;

/** Building confidence at or above this counts as a map match. */
export const BUILDING_CONFIDENCE_THRESHOLD = 0.9;

const UNIT_PATTERN =
  /(?:\b(?:apt|apartment|unit|ste|suite|bldg|building|fl|floor|rm|room|lot|trlr|spc|space)\b\.?\s*#?\s*[a-z0-9][a-z0-9-]*|#\s*[a-z0-9][a-z0-9-]*)/i;

/** Finds a unit like "Apt 4B", "Suite 200" or "#12" in what the person typed. */
export function extractUnit(text: string): string | null {
  // A unit word at the very start ("Suite Rd") is part of the street name.
  const match = UNIT_PATTERN.exec(text);
  if (!match || match.index === 0) {
    return null;
  }
  return match[0].replaceAll(/\s+/g, " ").trim();
}

/** Removes a unit so the map search looks for the building only. */
export function stripUnit(text: string): string {
  const match = UNIT_PATTERN.exec(text);
  if (!match || match.index === 0) {
    return text.trim();
  }
  const rest = text.slice(match.index + match[0].length);
  return `${text.slice(0, match.index).replace(/[\s,]+$/, "")}${rest}`
    .replaceAll(/\s*,\s*,/g, ",")
    .replace(/[\s,]+$/, "")
    .trim();
}

function normalize(value: string): string {
  return value.toLowerCase().replaceAll(/[^a-z0-9]/g, "");
}

/** Adds the typed unit back to a picked suggestion when it is missing. */
export function mergeUnit(street: string, typed: string): string {
  const unit = extractUnit(typed);
  if (!unit) {
    return street;
  }
  if (normalize(street).includes(normalize(unit))) {
    return street;
  }
  return `${street} ${unit}`;
}

function leadingHouseNumber(text: string): string | null {
  const match = /^\s*(\d+[a-z]?(?:-\d+)?)\s+\S/i.exec(text);
  return match?.[1] ?? null;
}

export function buildAutocompleteUrl(query: string, apiKey: string): string {
  const params = new URLSearchParams({
    apiKey,
    filter: "countrycode:us",
    format: "json",
    lang: "en",
    limit: "5",
    text: stripUnit(query),
  });
  return `${GEOAPIFY_AUTOCOMPLETE_URL}?${params.toString()}`;
}

export function buildSearchUrl(address: AddressFields, apiKey: string): string {
  const params = new URLSearchParams({
    apiKey,
    filter: "countrycode:us",
    format: "json",
    lang: "en",
    limit: "1",
    text: [stripUnit(address.street), address.city, address.state, address.zip]
      .map((part) => part.trim())
      .filter(Boolean)
      .join(", "),
  });
  return `${GEOAPIFY_SEARCH_URL}?${params.toString()}`;
}

interface GeoapifyResult {
  address_line1?: string;
  city?: string;
  country_code?: string;
  formatted?: string;
  housenumber?: string;
  postcode?: string;
  rank?: {
    confidence?: number;
    confidence_building_level?: number;
    confidence_street_level?: number;
    match_type?: string;
  };
  result_type?: string;
  state_code?: string;
  street?: string;
  town?: string;
  village?: string;
}

export interface GeoapifyResponse {
  results?: GeoapifyResult[];
}

/**
 * Turns autocomplete results into suggestions. When the map has the street
 * but not the house, the house number the person typed is kept.
 */
export function mapSuggestions(
  body: GeoapifyResponse,
  query: string
): AddressSuggestion[] {
  const typedNumber = leadingHouseNumber(query);
  const seen = new Set<string>();
  const suggestions: AddressSuggestion[] = [];
  for (const item of body.results ?? []) {
    if (item.country_code && item.country_code !== "us") {
      continue;
    }
    if (!item.street) {
      continue;
    }
    const number = item.housenumber ?? typedNumber;
    const street = number ? `${number} ${item.street}` : item.street;
    const city = item.city ?? item.town ?? item.village ?? "";
    const state = item.state_code?.toUpperCase() ?? "";
    const zip = item.postcode ?? "";
    const label = [street, city, [state, zip].filter(Boolean).join(" ")]
      .filter(Boolean)
      .join(", ");
    if (seen.has(label)) {
      continue;
    }
    seen.add(label);
    suggestions.push({ city, label, state, street, zip });
  }
  return suggestions;
}

/** Reads the map search result as advisory feedback only. */
export function interpretMatch(body: GeoapifyResponse): AddressMatch {
  const [best] = body.results ?? [];
  if (!best?.street) {
    return { message: MATCH_MESSAGES.no_match, status: "no_match" };
  }
  const building = best.rank?.confidence_building_level ?? 0;
  if (best.housenumber && building >= BUILDING_CONFIDENCE_THRESHOLD) {
    return { message: MATCH_MESSAGES.matched, status: "matched" };
  }
  return { message: MATCH_MESSAGES.partial, status: "partial" };
}

/** True once the four fields look complete enough to spend a map check. */
export function isCompleteAddress(address: AddressFields): boolean {
  return (
    /\d/.test(address.street) &&
    /[a-z]{2,}/i.test(address.street) &&
    address.city.trim().length > 1 &&
    /^[A-Z]{2}$/.test(address.state.trim().toUpperCase()) &&
    /^\d{5}(?:-\d{4})?$/.test(address.zip.trim())
  );
}

const PROVIDER_TIMEOUT_MS = 4000;

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/**
 * One Geoapify call. Any failure (bad key, daily quota, rate limit, outage,
 * timeout, bad JSON) returns null so the caller falls back to manual entry.
 */
export async function requestGeoapify(
  url: string,
  fetchImpl: FetchLike = fetch
): Promise<GeoapifyResponse | null> {
  try {
    const response = await fetchImpl(url, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
    });
    if (!response.ok) {
      console.warn(`Geoapify unavailable: status ${response.status}`);
      return null;
    }
    return (await response.json()) as GeoapifyResponse;
  } catch (error) {
    console.warn("Geoapify unavailable", error);
    return null;
  }
}

export interface SuggestionLookup {
  configured: boolean;
  suggestions: AddressSuggestion[];
  unavailable?: boolean;
}

export async function lookupSuggestions(
  query: string,
  apiKey: string,
  fetchImpl: FetchLike = fetch
): Promise<SuggestionLookup> {
  if (!apiKey) {
    return { configured: false, suggestions: [] };
  }
  const body = await requestGeoapify(
    buildAutocompleteUrl(query, apiKey),
    fetchImpl
  );
  if (!body) {
    return { configured: true, suggestions: [], unavailable: true };
  }
  return { configured: true, suggestions: mapSuggestions(body, query) };
}

export async function lookupMatch(
  address: AddressFields,
  apiKey: string,
  fetchImpl: FetchLike = fetch
): Promise<AddressMatch> {
  if (!apiKey) {
    return { message: null, status: "unconfigured" };
  }
  const body = await requestGeoapify(
    buildSearchUrl(address, apiKey),
    fetchImpl
  );
  if (!body) {
    return { message: null, status: "unavailable" };
  }
  return interpretMatch(body);
}
