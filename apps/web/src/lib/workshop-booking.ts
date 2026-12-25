// Client-side booking actions shared by /events and /events/$slug. Each one
// returns where the browser should go next so the route decides navigation.

import { useNavigate } from "@tanstack/react-router";
import { toast } from "sonner";

import { addToCart } from "@/functions/cart";
import {
  bookWorkshopWithCredit,
  openMembershipBillingPortal,
  startMembershipCheckout,
} from "@/functions/memberships";
import { startBundleCheckout } from "@/functions/orders";
import { addToGuestCart, getGuestCart } from "@/lib/guest-cart";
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
    for (const productId of eventIds) {
      await addToCart({ data: { productId, quantity: 1, size: null } });
    }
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

export async function bookWithCredits(eventIds: string[]) {
  for (const eventId of eventIds) {
    await bookWorkshopWithCredit({ data: { eventId } });
  }
  await queryClient.invalidateQueries({ queryKey: ["my-membership"] });
  await queryClient.invalidateQueries({ queryKey: ["workshop-offers"] });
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
