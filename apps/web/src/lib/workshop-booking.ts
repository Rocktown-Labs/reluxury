// Client-side booking actions shared by /events and /events/$slug. Each one
// returns a BookingStep; useBookingNavigation() follows it.

import { useNavigate } from "@tanstack/react-router";
import { toast } from "sonner";

import { addToCart, getCart } from "@/functions/cart";
import {
  bookWorkshopWithCredit,
  openMembershipBillingPortal,
  startMembershipCheckout,
} from "@/functions/memberships";
import { startBundleCheckout } from "@/functions/orders";
import { addToGuestCart, getGuestCart } from "@/lib/guest-cart";
import { storeKeys } from "@/lib/queries";
import { queryClient } from "@/lib/query-client";

export type BookingStep =
  | { kind: "external"; url: string }
  | { kind: "internal"; to: "/checkout" | "/dashboard" | "/login" };

export function errorMessage(error: unknown, fallback: string) {
  return error instanceof Error && error.message ? error.message : fallback;
}

async function refreshCart() {
  await queryClient.invalidateQueries({ queryKey: ["cart"] });
  await queryClient.invalidateQueries({ queryKey: ["cart-count"] });
}

/** Drop-in seats go through the normal cart so checkout stays one flow. */
export async function reserveSeats(
  eventIds: string[],
  signedIn: boolean
): Promise<BookingStep> {
  if (signedIn) {
    // addToCart adds to an existing line, so skip seats already in the cart.
    const cart: { productId: string }[] = await getCart();
    const inCart = new Set(cart.map((item) => item.productId));
    await Promise.all(
      eventIds
        .filter((productId) => !inCart.has(productId))
        .map((productId) =>
          addToCart({ data: { productId, quantity: 1, size: null } })
        )
    );
    await refreshCart();
  } else {
    const inCart = new Set(getGuestCart().map((item) => item.productId));
    for (const productId of eventIds) {
      if (!inCart.has(productId)) {
        addToGuestCart({ productId, quantity: 1, size: null });
      }
    }
  }
  return { kind: "internal", to: "/checkout" };
}

/** Bundles hold every seat at once, so they skip the cart. */
export async function reserveBundle(
  bundleId: string,
  signedIn: boolean
): Promise<BookingStep> {
  if (!signedIn) {
    return { kind: "internal", to: "/login" };
  }
  const result = await startBundleCheckout({
    data: { bundleId, checkoutKey: crypto.randomUUID() },
  });
  if (result.checkoutUrl) {
    return { kind: "external", url: result.checkoutUrl };
  }
  return { kind: "internal", to: "/dashboard" };
}

export async function refreshMembership() {
  await Promise.all([
    queryClient.invalidateQueries({ queryKey: storeKeys.myMembership() }),
    queryClient.invalidateQueries({ queryKey: storeKeys.workshopOffers() }),
  ]);
}

/**
 * Books each workshop with one credit. Every booking is its own atomic
 * server call, so on a partial failure the message says what went through.
 */
export async function bookWithCredits(eventIds: string[]) {
  let booked = 0;
  let failed = false;
  let failure: unknown = null;
  for (const eventId of eventIds) {
    try {
      await bookWorkshopWithCredit({ data: { eventId } });
      booked += 1;
    } catch (error) {
      failed = true;
      failure = error;
      break;
    }
  }
  await refreshMembership();
  if (failed) {
    const reason = errorMessage(failure, "Could not book with credits");
    throw new Error(
      booked > 0
        ? `${booked} of ${eventIds.length} workshops booked. ${reason}`
        : reason,
      { cause: failure }
    );
  }
}

export async function subscribeToPlan(
  planId: string,
  signedIn: boolean
): Promise<BookingStep> {
  if (!signedIn) {
    return { kind: "internal", to: "/login" };
  }
  const { url } = await startMembershipCheckout({
    data: { checkoutKey: crypto.randomUUID(), planId },
  });
  return { kind: "external", url };
}

export async function manageMembership(): Promise<BookingStep> {
  const { url } = await openMembershipBillingPortal();
  return { kind: "external", url };
}

/** Follows a BookingStep; sign-in steps return the visitor to `redirect`. */
export function useBookingNavigation() {
  const navigate = useNavigate();
  return async (step: BookingStep, redirect: string) => {
    if (step.kind === "external") {
      window.location.assign(step.url);
      return;
    }
    if (step.to === "/login") {
      toast.message("Sign in to continue");
      await navigate({ search: { redirect }, to: "/login" });
      return;
    }
    await navigate({ to: step.to });
  };
}
