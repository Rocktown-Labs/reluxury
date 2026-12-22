import { z } from "zod";

const optionalSearchString = z.preprocess(
  (value) =>
    value === undefined || value === null ? undefined : String(value),
  z.string().optional()
);

export const checkoutSearchSchema = z.object({
  canceled: optionalSearchString,
  orderId: optionalSearchString,
  session_id: optionalSearchString,
  success: optionalSearchString,
});

export type CheckoutSearch = z.infer<typeof checkoutSearchSchema>;

/**
 * TanStack Router's default search parser turns numeric-looking values such as
 * `?success=1` into numbers. Coerce values back to strings before validating
 * so Stripe's return URLs never fail SSR with a validation error.
 */
export function parseCheckoutSearch(
  search: Record<string, unknown>
): CheckoutSearch {
  return checkoutSearchSchema.parse(search);
}
