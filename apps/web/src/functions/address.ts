import { env } from "@reluxury/env/server";
import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";

import {
  VALIDATION_UNAVAILABLE,
  buildRadarValidateUrl,
  interpretRadarValidation,
} from "@/lib/address-validation";
import type { AddressValidationResult } from "@/lib/address-validation";

export interface AddressSuggestion {
  city: string;
  label: string;
  state: string;
  street: string;
  zip: string;
}

const RADAR_AUTOCOMPLETE_URL = "https://api.radar.io/v1/search/autocomplete";

function radarKey(): string {
  try {
    const record = env as unknown as Record<string, string | undefined>;
    return record.RADAR_SECRET_KEY ?? "";
  } catch {
    return "";
  }
}

interface RadarAutocompleteResult {
  addressLabel?: string;
  city?: string;
  countryCode?: string;
  formattedAddress?: string;
  postalCode?: string;
  stateCode?: string;
  street?: string;
}

export const searchAddresses = createServerFn({ method: "POST" })
  .inputValidator(
    z.object({
      query: z.string().trim().min(3).max(100),
    })
  )
  .handler(async ({ data }) => {
    const key = radarKey();
    if (!key) {
      return { configured: false, suggestions: [] as AddressSuggestion[] };
    }
    try {
      const url = `${RADAR_AUTOCOMPLETE_URL}?${new URLSearchParams({
        country: "US",
        limit: "5",
        query: data.query,
      }).toString()}`;
      const response = await fetch(url, {
        headers: { Authorization: key },
      });
      if (!response.ok) {
        throw new Error(`Radar returned ${response.status}`);
      }
      const json = (await response.json()) as {
        addresses?: RadarAutocompleteResult[];
      };
      const suggestions: AddressSuggestion[] = (json.addresses ?? [])
        .map((item) => ({
          city: item.city ?? "",
          label:
            item.formattedAddress ??
            [
              item.addressLabel ?? item.street,
              item.city,
              item.stateCode,
              item.postalCode,
            ]
              .filter(Boolean)
              .join(", "),
          state: item.stateCode ?? "",
          street: item.addressLabel ?? item.street ?? "",
          zip: item.postalCode ?? "",
        }))
        .filter((item) => item.street && item.label);
      return { configured: true, suggestions };
    } catch (error) {
      console.error("Radar autocomplete failed", error);
      return { configured: true, suggestions: [] as AddressSuggestion[] };
    }
  });

export const validateConsignmentAddress = createServerFn({ method: "POST" })
  .inputValidator(
    z.object({
      city: z.string().trim().min(1).max(100),
      state: z.string().trim().min(1).max(50),
      street: z.string().trim().min(1).max(200),
      zip: z.string().trim().min(3).max(20),
    })
  )
  .handler(async ({ data }): Promise<AddressValidationResult> => {
    const key = radarKey();
    if (!key) {
      return {
        configured: false,
        message: "Address saved.",
        standardizedAddress: null,
        success: true,
      };
    }
    try {
      const response = await fetch(buildRadarValidateUrl(data), {
        headers: { Authorization: key },
      });
      if (!response.ok) {
        console.error(
          `Address validation unavailable: Radar returned status ${response.status}`
        );
        return VALIDATION_UNAVAILABLE;
      }
      return interpretRadarValidation(await response.json());
    } catch (error) {
      console.error("Address validation unavailable", error);
      return VALIDATION_UNAVAILABLE;
    }
  });
