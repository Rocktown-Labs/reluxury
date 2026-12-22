import { Badge } from "@reluxury/ui/components/badge";
import { Button } from "@reluxury/ui/components/button";
import {
  Sheet,
  SheetContent,
  SheetTrigger,
} from "@reluxury/ui/components/sheet";
import { useQuery } from "@tanstack/react-query";
import { Link, useRouter } from "@tanstack/react-router";
import { ShoppingBag, Menu, ArrowRight } from "lucide-react";
import { useEffect, useState } from "react";

import { getCart } from "@/functions/cart";
import { authClient } from "@/lib/auth-client";
import { getGuestCartCount } from "@/lib/guest-cart";
import { mergeGuestCartAfterSignIn } from "@/lib/post-auth";
import { queryClient } from "@/lib/query-client";

import UserMenu from "./user-menu";

const NAV_LINKS = [
  { label: "Home", to: "/" },
  { label: "Shop", to: "/shop" },
  { label: "Sell", to: "/sell" },
  { label: "Workshops", to: "/events" },
  { label: "Alterations", to: "/alterations" },
  { label: "About", to: "/about" },
] as const;

export default function Header() {
  const router = useRouter();
  const [mobileOpen, setMobileOpen] = useState(false);
  const { data: session } = authClient.useSession();
  const [guestCount, setGuestCount] = useState(0);

  const { data: serverCart } = useQuery({
    enabled: !!session,
    queryFn: () => getCart(),
    queryKey: ["cart-count"],
  });

  useEffect(() => {
    if (session) {
      setGuestCount(0);
      const syncGuestCart = async () => {
        const merged = await mergeGuestCartAfterSignIn();
        if (merged) {
          await Promise.all([
            queryClient.invalidateQueries({ queryKey: ["cart"] }),
            queryClient.invalidateQueries({ queryKey: ["cart-count"] }),
          ]);
          // Loader-backed pages (e.g. /checkout) already rendered before the
          // merge completed, so re-run their loaders to show the merged cart.
          try {
            await router.invalidate({ sync: true });
          } catch {
            // Best-effort refresh: the cart query is already invalidated.
          }
        }
      };
      void syncGuestCart();
      return;
    }
    const update = () => setGuestCount(getGuestCartCount());
    update();
    window.addEventListener("focus", update);
    window.addEventListener("reluxury-cart-changed", update);
    return () => {
      window.removeEventListener("focus", update);
      window.removeEventListener("reluxury-cart-changed", update);
    };
  }, [router, session]);

  let serverCount = 0;
  if (serverCart) {
    for (const item of serverCart) {
      serverCount += item.quantity;
    }
  }
  const cartCount = session ? serverCount : guestCount;

  return (
    <header className="sticky top-0 z-50 w-full border-b border-gold/10 bg-background/80 backdrop-blur-md">
      <div className="container mx-auto flex h-16 max-w-7xl items-center justify-between px-4 lg:px-8">
        {/* Mobile Menu */}
        <Sheet open={mobileOpen} onOpenChange={setMobileOpen}>
          <SheetTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label="Open menu"
              aria-controls="mobile-navigation"
              className="lg:hidden -ml-2 h-11 w-11 text-foreground hover:text-gold"
            >
              <Menu className="h-5 w-5" aria-hidden="true" />
            </Button>
          </SheetTrigger>
          <SheetContent
            side="left"
            id="mobile-navigation"
            ariaLabel="Mobile navigation"
            className="h-dvh min-h-dvh w-[min(20rem,85vw)] max-w-[20rem] overflow-y-auto overscroll-contain border-r border-gold/15 bg-background p-0 text-foreground shadow-2xl shadow-black/80 sm:max-w-[20rem]"
          >
            <div className="flex min-h-full flex-col">
              <div className="flex min-h-16 items-center border-b border-gold/10 px-6">
                <Link
                  to="/"
                  className="flex min-h-11 items-center"
                  onClick={() => setMobileOpen(false)}
                >
                  <span className="font-display text-2xl font-semibold tracking-[0.15em] text-gold">
                    ReLUXURY
                  </span>
                </Link>
              </div>

              <nav
                aria-label="Mobile primary"
                className="flex flex-col gap-1 px-3 py-4"
              >
                {NAV_LINKS.map(({ to, label }) => (
                  <Link
                    key={to}
                    to={to}
                    onClick={() => setMobileOpen(false)}
                    className="flex min-h-12 items-center rounded-lg px-3 text-lg font-medium text-foreground/85 transition-colors hover:bg-gold/10 hover:text-gold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-gold"
                    activeProps={{
                      className: "bg-gold/10 text-gold",
                    }}
                  >
                    {label}
                  </Link>
                ))}
              </nav>

              <div className="mt-auto space-y-3 border-t border-gold/10 px-6 py-6">
                <Link
                  to="/shop"
                  onClick={() => setMobileOpen(false)}
                  className="flex min-h-11 items-center justify-between gap-2 text-sm font-medium text-gold transition-colors hover:text-gold-light"
                >
                  Shop the Collection
                  <ArrowRight className="h-4 w-4" />
                </Link>
                <Link
                  to="/cart"
                  onClick={() => setMobileOpen(false)}
                  className="flex min-h-11 items-center gap-2 text-sm text-muted-foreground transition-colors hover:text-gold"
                >
                  <ShoppingBag className="h-4 w-4" />
                  View Cart{cartCount > 0 ? ` (${cartCount})` : ""}
                </Link>
                <p className="text-xs leading-relaxed text-muted-foreground/80">
                  Curated pre-loved luxury, expert alterations, and hands-on
                  workshops.
                </p>
              </div>
            </div>
          </SheetContent>
        </Sheet>

        {/* Logo */}
        <Link to="/" className="flex items-center">
          <span className="font-display text-2xl font-semibold tracking-[0.15em] text-gold">
            ReLUXURY
          </span>
        </Link>

        {/* Desktop Nav */}
        <nav className="hidden lg:flex items-center gap-8">
          {NAV_LINKS.map(({ to, label }) => (
            <Link
              key={to}
              to={to}
              className="text-sm font-medium uppercase tracking-[0.1em] text-foreground/70 hover:text-gold transition-colors duration-300"
              activeProps={{ className: "text-gold" }}
            >
              {label}
            </Link>
          ))}
        </nav>

        {/* Actions */}
        <div className="flex items-center gap-3">
          <Link to="/cart">
            <Button
              variant="ghost"
              size="icon"
              className="relative text-foreground hover:text-gold"
            >
              <ShoppingBag className="h-5 w-5" />
              <span className="sr-only">Cart</span>
              {cartCount > 0 && (
                <Badge className="absolute -top-1 -right-1 h-5 w-5 flex items-center justify-center p-0 text-[10px] bg-gold text-primary-foreground border-0">
                  {cartCount > 99 ? "99+" : cartCount}
                </Badge>
              )}
            </Button>
          </Link>
          <UserMenu />
        </div>
      </div>
    </header>
  );
}
