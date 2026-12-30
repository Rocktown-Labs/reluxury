import { describe, expect, it } from "vitest";

import {
  VALIDATION_UNAVAILABLE,
  buildRadarValidateUrl,
  interpretRadarValidation,
} from "@/lib/address-validation";

describe("buildRadarValidateUrl", () => {
  it("sends the address as GET query parameters", () => {
    const url = new URL(
      buildRadarValidateUrl({
        city: "Mobile",
        state: "AL",
        street: "100 Main St Apt 2",
        zip: "36602",
      })
    );
    expect(url.origin + url.pathname).toBe(
      "https://api.radar.io/v1/addresses/validate"
    );
    expect(Object.fromEntries(url.searchParams)).toEqual({
      addressLabel: "100 Main St Apt 2",
      city: "Mobile",
      countryCode: "US",
      postalCode: "36602",
      stateCode: "AL",
    });
  });
});

describe("interpretRadarValidation", () => {
  it("accepts a verified address and returns the standardized form", () => {
    const result = interpretRadarValidation({
      address: { formattedAddress: "100 Main St, Mobile, AL 36602" },
      result: { verificationStatus: "verified" },
    });
    expect(result.success).toBe(true);
    expect(result.standardizedAddress).toBe("100 Main St, Mobile, AL 36602");
  });

  it.each(["partially verified", "partially_verified", "ambiguous"])(
    "asks for unit details when Radar says %s",
    (status) => {
      const result = interpretRadarValidation({
        result: { verificationStatus: status },
      });
      expect(result.success).toBe(false);
      expect(result.message).toMatch(/unit/);
    }
  );

  it("rejects an unverified address", () => {
    expect(
      interpretRadarValidation({ result: { verificationStatus: "unverified" } })
        .success
    ).toBe(false);
    expect(interpretRadarValidation({}).success).toBe(false);
  });
});

describe("VALIDATION_UNAVAILABLE", () => {
  it("lets checkout continue when the outside check cannot run", () => {
    expect(VALIDATION_UNAVAILABLE.success).toBe(true);
    expect(VALIDATION_UNAVAILABLE.unverified).toBe(true);
  });
});
