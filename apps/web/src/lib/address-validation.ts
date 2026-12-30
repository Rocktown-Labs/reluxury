export const RADAR_VALIDATE_URL = "https://api.radar.io/v1/addresses/validate";

export interface AddressInput {
  city: string;
  state: string;
  street: string;
  zip: string;
}

export interface AddressValidationResult {
  configured: boolean;
  message: string;
  standardizedAddress: string | null;
  success: boolean;
  /** True when the outside check could not run, so the address was accepted unchecked. */
  unverified?: boolean;
}

/** Radar's validate endpoint is GET with query parameters, not a JSON POST. */
export function buildRadarValidateUrl(address: AddressInput): string {
  const params = new URLSearchParams({
    addressLabel: address.street,
    city: address.city,
    countryCode: "US",
    postalCode: address.zip,
    stateCode: address.state,
  });
  return `${RADAR_VALIDATE_URL}?${params.toString()}`;
}

/**
 * When the outside check is down, off our plan, or misconfigured, we accept the
 * address instead of blocking the order. Shipping rates still need a real address.
 */
export const VALIDATION_UNAVAILABLE: AddressValidationResult = {
  configured: true,
  message: "Address saved.",
  standardizedAddress: null,
  success: true,
  unverified: true,
};

interface RadarValidateResponse {
  address?: { formattedAddress?: string };
  result?: { verificationStatus?: string };
}

export function interpretRadarValidation(
  body: RadarValidateResponse
): AddressValidationResult {
  const status = (body.result?.verificationStatus ?? "unverified")
    .toLowerCase()
    .replaceAll(" ", "_");
  const standardizedAddress = body.address?.formattedAddress ?? null;
  if (status === "verified") {
    return {
      configured: true,
      message: "Address confirmed. Eligible for prepaid shipping label.",
      standardizedAddress,
      success: true,
    };
  }
  if (status === "partially_verified" || status === "ambiguous") {
    return {
      configured: true,
      message:
        "Address is missing details. Please check the unit, apartment, or suite number.",
      standardizedAddress,
      success: false,
    };
  }
  return {
    configured: true,
    message:
      "We could not verify this address. Please ensure it is a valid delivery location.",
    standardizedAddress: null,
    success: false,
  };
}
