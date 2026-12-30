import { env } from "@reluxury/env/server";
import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";

import { lookupMatch, lookupSuggestions } from "@/lib/geoapify";

export type { AddressMatch, AddressSuggestion } from "@/lib/geoapify";

/** The Geoapify key stays on the server; the browser only sees results. */
function geoapifyKey(): string {
  try {
    const record = env as unknown as Record<string, string | undefined>;
    return record.GEOAPIFY_API_KEY ?? "";
  } catch {
    return "";
  }
}

export const searchAddresses = createServerFn({ method: "POST" })
  .inputValidator(
    z.object({
      query: z.string().trim().min(3).max(100),
    })
  )
  .handler(({ data }) => lookupSuggestions(data.query, geoapifyKey()));

/**
 * Advisory map check for a finished address. It never blocks checkout or
 * mail-in intake: a map match is not proof of delivery and units are not
 * checked. Shippo still has to return a rate before a shipping order can pay.
 */
export const checkAddressMatch = createServerFn({ method: "POST" })
  .inputValidator(
    z.object({
      city: z.string().trim().min(1).max(100),
      state: z.string().trim().min(1).max(50),
      street: z.string().trim().min(1).max(200),
      zip: z.string().trim().min(3).max(20),
    })
  )
  .handler(({ data }) => lookupMatch(data, geoapifyKey()));
