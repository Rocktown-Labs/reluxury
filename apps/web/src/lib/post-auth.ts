import { mergeGuestCartIntoUserCart } from "@/functions/cart";
import {
  clearGuestCart,
  getGuestCart,
  getGuestCartMergeToken,
} from "@/lib/guest-cart";

let pendingMerge: Promise<boolean> | null = null;

/**
 * Merges any local guest cart into the signed-in user's server cart.
 * Runs after every successful sign-in (email code or Google OAuth) so the
 * cart survives whichever method the shopper chose. Best-effort only.
 */
export function mergeGuestCartAfterSignIn(): Promise<boolean> {
  if (typeof window === "undefined") {
    return Promise.resolve(false);
  }
  if (pendingMerge) {
    return pendingMerge;
  }
  const guestCart = getGuestCart();
  if (guestCart.length === 0) {
    return Promise.resolve(false);
  }
  pendingMerge = (async () => {
    try {
      await mergeGuestCartIntoUserCart({
        data: { items: guestCart, mergeToken: getGuestCartMergeToken() },
      });
      try {
        clearGuestCart();
      } catch {
        // Storage unavailable, but the server already merged the cart.
      }
      return true;
    } catch {
      // Keep the local cart so a later sign-in or page load can retry.
      return false;
    } finally {
      pendingMerge = null;
    }
  })();
  return pendingMerge;
}
