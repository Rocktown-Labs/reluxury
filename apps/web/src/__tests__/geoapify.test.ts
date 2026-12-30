import { afterEach, describe, expect, it, vi } from "vitest";

import {
  MATCH_MESSAGES,
  buildAutocompleteUrl,
  buildSearchUrl,
  extractUnit,
  interpretMatch,
  isCompleteAddress,
  lookupMatch,
  lookupSuggestions,
  mapSuggestions,
  mergeUnit,
  stripUnit,
} from "@/lib/geoapify";

const jsonResponse = (body: unknown, status = 200) =>
  Response.json(body, { status });

const address = {
  city: "Maumelle",
  state: "AR",
  street: "14217 Corvallis Rd Ste F",
  zip: "72113",
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe("unit handling", () => {
  it.each([
    ["100 Main St Apt 4B", "Apt 4B"],
    ["100 Main St, Suite 200", "Suite 200"],
    ["100 Main St #12", "#12"],
    ["14217 Corvallis Rd Ste F", "Ste F"],
    ["100 Main St Unit 3-A", "Unit 3-A"],
  ])("finds the unit in %s", (typed, unit) => {
    expect(extractUnit(typed)).toBe(unit);
  });

  it("finds no unit in a plain street", () => {
    expect(extractUnit("100 Main St")).toBeNull();
  });

  it("strips the unit before the map search", () => {
    expect(stripUnit("100 Main St Apt 4B")).toBe("100 Main St");
    expect(stripUnit("100 Main St, Suite 200, Mobile")).toBe(
      "100 Main St, Mobile"
    );
  });

  it("keeps the typed unit when a suggestion is picked", () => {
    expect(mergeUnit("100 Main Street", "100 main st apt 4b")).toBe(
      "100 Main Street apt 4b"
    );
  });

  it("does not add the unit twice", () => {
    expect(mergeUnit("100 Main St Apt 4B", "100 Main St Apt 4B")).toBe(
      "100 Main St Apt 4B"
    );
  });
});

describe("request URLs", () => {
  it("limits autocomplete to five US results and drops the unit", () => {
    const url = new URL(buildAutocompleteUrl("100 Main St Apt 4", "k"));
    expect(url.origin + url.pathname).toBe(
      "https://api.geoapify.com/v1/geocode/autocomplete"
    );
    expect(url.searchParams.get("text")).toBe("100 Main St");
    expect(url.searchParams.get("filter")).toBe("countrycode:us");
    expect(url.searchParams.get("limit")).toBe("5");
    expect(url.searchParams.get("format")).toBe("json");
  });

  it("searches the full address once for the map check", () => {
    const url = new URL(buildSearchUrl(address, "k"));
    expect(url.pathname).toBe("/v1/geocode/search");
    expect(url.searchParams.get("text")).toBe(
      "14217 Corvallis Rd, Maumelle, AR, 72113"
    );
    expect(url.searchParams.get("limit")).toBe("1");
  });
});

describe("mapSuggestions", () => {
  it("builds suggestions and keeps a typed house number the map lacks", () => {
    const suggestions = mapSuggestions(
      {
        results: [
          {
            city: "Mobile",
            country_code: "us",
            housenumber: "100",
            postcode: "36602",
            state_code: "AL",
            street: "Main Street",
          },
          {
            city: "Mobile",
            country_code: "us",
            postcode: "36603",
            state_code: "al",
            street: "Oak Avenue",
          },
          { city: "Toronto", country_code: "ca", street: "Queen St" },
          { city: "Mobile", country_code: "us" },
        ],
      },
      "250 Oak"
    );
    expect(suggestions).toEqual([
      {
        city: "Mobile",
        label: "100 Main Street, Mobile, AL 36602",
        state: "AL",
        street: "100 Main Street",
        zip: "36602",
      },
      {
        city: "Mobile",
        label: "250 Oak Avenue, Mobile, AL 36603",
        state: "AL",
        street: "250 Oak Avenue",
        zip: "36603",
      },
    ]);
  });
});

describe("interpretMatch", () => {
  it("reports a building match without claiming delivery or unit checks", () => {
    const match = interpretMatch({
      results: [
        {
          housenumber: "14217",
          rank: { confidence_building_level: 0.95 },
          street: "Corvallis Road",
        },
      ],
    });
    expect(match.status).toBe("matched");
    expect(match.message).toBe(MATCH_MESSAGES.matched);
    expect(match.message).toMatch(/Unit numbers aren't checked/);
  });

  it("reports a street-only match as partial", () => {
    expect(
      interpretMatch({
        results: [
          {
            rank: { confidence_building_level: 0.2 },
            street: "Corvallis Road",
          },
        ],
      }).status
    ).toBe("partial");
  });

  it("reports no match", () => {
    expect(interpretMatch({ results: [] }).status).toBe("no_match");
  });
});

describe("isCompleteAddress", () => {
  it("waits for all four fields before spending a check", () => {
    expect(isCompleteAddress(address)).toBe(true);
    expect(isCompleteAddress({ ...address, zip: "721" })).toBe(false);
    expect(isCompleteAddress({ ...address, state: "A" })).toBe(false);
    expect(isCompleteAddress({ ...address, street: "Corvallis Rd" })).toBe(
      false
    );
  });
});

describe("provider calls with a mocked Geoapify", () => {
  it("returns suggestions from a working provider", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({
        results: [
          {
            city: "Maumelle",
            country_code: "us",
            housenumber: "14217",
            postcode: "72113",
            state_code: "AR",
            street: "Corvallis Road",
          },
        ],
      })
    );
    const result = await lookupSuggestions(
      "14217 Corvallis Rd Ste F",
      "secret-key",
      fetchImpl
    );
    expect(result.configured).toBe(true);
    expect(result.suggestions[0]?.street).toBe("14217 Corvallis Road");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("makes no call and reports unconfigured without a key", async () => {
    const fetchImpl = vi.fn();
    expect(await lookupSuggestions("100 Main", "", fetchImpl)).toEqual({
      configured: false,
      suggestions: [],
    });
    expect(await lookupMatch(address, "", fetchImpl)).toEqual({
      message: null,
      status: "unconfigured",
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([
    ["invalid key or daily quota", 401],
    ["rate limit", 429],
    ["outage", 503],
  ])("falls back quietly on %s (HTTP %i)", async (_label, status) => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const fetchImpl = vi.fn(async () => jsonResponse({ error: "x" }, status));
    expect(await lookupSuggestions("100 Main", "k", fetchImpl)).toEqual({
      configured: true,
      suggestions: [],
      unavailable: true,
    });
    expect(await lookupMatch(address, "k", fetchImpl)).toEqual({
      message: null,
      status: "unavailable",
    });
  });

  it("falls back quietly on a network error or timeout", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const fetchImpl = vi.fn(async () => {
      throw new DOMException("timed out", "TimeoutError");
    });
    const match = await lookupMatch(address, "k", fetchImpl);
    expect(match.status).toBe("unavailable");
  });

  it("reports no match when the provider finds nothing", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ results: [] }));
    const match = await lookupMatch(address, "k", fetchImpl);
    expect(match.status).toBe("no_match");
  });
});
