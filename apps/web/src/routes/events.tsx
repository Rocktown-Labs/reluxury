import { Button } from "@reluxury/ui/components/button";
import { cn } from "@reluxury/ui/lib/utils";
import { useQuery } from "@tanstack/react-query";
import {
  Link,
  Outlet,
  createFileRoute,
  useNavigate,
  useRouterState,
} from "@tanstack/react-router";
import { Calendar, Check } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { toast } from "sonner";

import { getWorkshopOffers } from "@/functions/memberships";
import { getEvents } from "@/functions/store";
import { authClient } from "@/lib/auth-client";
import {
  myMembershipQueryOptions,
  workshopOffersQueryOptions,
} from "@/lib/queries";
import {
  bookWithCredits,
  errorMessage,
  manageMembership,
  refreshMembership,
  reserveBundle,
  reserveSeats,
  subscribeToPlan,
  useBookingNavigation,
} from "@/lib/workshop-booking";
import {
  datesLabel,
  money,
  perksSummary,
  spotsLabel,
  whenLabel,
  workshopSummary,
} from "@/lib/workshop-display";
import { getDateValue, isUpcomingWorkshop } from "@/lib/workshops";

export const Route = createFileRoute("/events")({
  component: EventsComponent,
  loader: async () => {
    const [events, offers] = await Promise.all([
      getEvents(),
      getWorkshopOffers(),
    ]);
    return { events, offers };
  },
});

type Offers = Awaited<ReturnType<typeof getWorkshopOffers>>;
type Bundle = Offers["bundles"][number];

const sameSet = (a: string[], b: string[]) =>
  a.length === b.length && a.every((id) => b.includes(id));

function EventsComponent() {
  const pathname = useRouterState({
    select: (state) => state.location.pathname,
  });
  if (pathname !== "/events" && pathname !== "/events/") {
    return <Outlet />;
  }
  return <Storefront />;
}

function Storefront() {
  const loaderData = Route.useLoaderData();
  const { data: session } = authClient.useSession();
  const signedIn = Boolean(session);
  const { data: offers } = useQuery({
    ...workshopOffersQueryOptions(),
    initialData: loaderData.offers,
  });
  const { data: membership } = useQuery({
    ...myMembershipQueryOptions(),
    enabled: signedIn,
  });
  const go = useBookingNavigation();

  const member = membership?.signedIn && membership.active ? membership : null;
  const credits = member?.credits ?? 0;
  const booked = new Set(
    membership?.signedIn ? membership.registeredEventIds : []
  );

  const upcoming = useMemo(
    () =>
      [...loaderData.events]
        // Older Safari versions do not support toSorted().
        // oxlint-disable-next-line unicorn/no-array-sort
        .sort(
          (a, b) =>
            (getDateValue(a.startDate) ?? 0) - (getDateValue(b.startDate) ?? 0)
        )
        .filter((event) => isUpcomingWorkshop(event.startDate)),
    [loaderData.events]
  );

  const [selected, setSelected] = useState<string[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const navigate = useNavigate();

  useEffect(() => {
    const url = new URL(window.location.href);
    const status = url.searchParams.get("membership");
    if (!status) {
      return;
    }
    // Drop the flag through the router so a refresh or later navigation
    // does not replay the toast.
    navigate({
      hash: url.hash.slice(1) || undefined,
      replace: true,
      search: {},
      to: "/events",
    });
    if (status === "success") {
      toast.success("Welcome to the studio! Your credits will appear shortly.");
      // Credits land when Stripe's webhook arrives, usually within seconds,
      // so check a few times.
      const refresh = async () => {
        try {
          await refreshMembership();
        } catch {
          // A failed refetch just waits for the next try.
        }
      };
      refresh();
      const timers = [3000, 8000, 15_000].map((ms) =>
        window.setTimeout(refresh, ms)
      );
      return () => {
        for (const timer of timers) {
          window.clearTimeout(timer);
        }
      };
    }
    if (status === "canceled") {
      toast.message("Membership checkout canceled");
    }
  }, [navigate]);

  const toggle = (id: string) =>
    setSelected((current) =>
      current.includes(id)
        ? current.filter((value) => value !== id)
        : [...current, id]
    );

  const selectedEvents = upcoming.filter((event) =>
    selected.includes(event.id)
  );
  const matchingBundle = offers.bundles.find((bundle) =>
    sameSet(
      bundle.items.map((item) => item.eventId),
      selected
    )
  );
  const selectionTotal = matchingBundle
    ? matchingBundle.price
    : selectedEvents.reduce((sum, event) => sum + event.price, 0);
  const useCredits = Boolean(member) && selected.length <= credits;

  const run = async (key: string, action: () => Promise<void>) => {
    setBusy(key);
    try {
      await action();
    } catch (error) {
      toast.error(errorMessage(error, "Something went wrong"));
    } finally {
      setBusy(null);
    }
  };

  const onReserveBundle = (bundle: Bundle) =>
    run(`bundle:${bundle.id}`, async () => {
      await go(await reserveBundle(bundle.id, signedIn), "/events");
    });

  const onReserveSelection = () =>
    run("selection", async () => {
      if (useCredits) {
        await bookWithCredits(selected);
        toast.success(
          selected.length === 1
            ? "Booked with 1 credit"
            : `Booked with ${selected.length} credits`
        );
        setSelected([]);
        return;
      }
      if (matchingBundle) {
        await go(await reserveBundle(matchingBundle.id, signedIn), "/events");
        return;
      }
      await go(await reserveSeats(selected, signedIn), "/events");
    });

  const onSubscribe = (planId: string) =>
    run(`plan:${planId}`, async () => {
      await go(await subscribeToPlan(planId, signedIn), "/events#memberships");
    });

  const onManage = () =>
    run("manage", async () => {
      await go(await manageMembership(), "/events");
    });

  let selectionCta = `Reserve · ${money(selectionTotal, { cents: true })}`;
  if (useCredits) {
    selectionCta =
      selected.length === 1
        ? "Book with 1 Credit"
        : `Book with ${selected.length} Credits`;
  } else if (matchingBundle) {
    selectionCta = `Reserve Bundle · ${money(matchingBundle.price)}`;
  }

  return (
    <div className="flex flex-col pb-28">
      {member && (
        <div className="border-b border-gold/15 bg-gold/[0.06]">
          <div className="container mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-3 px-4 py-3 text-sm lg:px-8">
            <p className="text-foreground">
              <span className="text-gold">{member.planName} Member</span>
              {" · "}
              {credits === 1
                ? "1 class credit"
                : `${credits} class credits`}{" "}
              available this month
            </p>
            <button
              className="text-muted-foreground underline-offset-4 hover:text-gold hover:underline"
              disabled={busy === "manage"}
              onClick={onManage}
              type="button"
            >
              Manage membership
            </button>
          </div>
        </div>
      )}

      {/* Hero */}
      <section className="relative border-b border-dashed border-gold/20 py-14 lg:py-20">
        <div className="absolute inset-0 bg-[radial-gradient(ellipse_at_top,_var(--gold)_0%,_transparent_60%)] opacity-[0.05]" />
        <div className="container relative mx-auto max-w-6xl space-y-3 px-4 text-center lg:px-8">
          <p className="text-xs font-medium uppercase tracking-[0.2em] text-gold">
            ReLuxury Studio
          </p>
          <h1 className="font-display text-4xl font-light text-foreground lg:text-6xl">
            Sewing Workshops
          </h1>
          <p className="mx-auto max-w-xl text-muted-foreground">
            Small-group sessions with Tim Camper at ReLuxury Studio.
          </p>
        </div>
      </section>

      {/* Schedule */}
      <section className="py-12 lg:py-16">
        <div className="container mx-auto max-w-6xl space-y-6 px-4 lg:px-8">
          <div className="space-y-1">
            <p className="text-xs font-medium uppercase tracking-[0.2em] text-gold">
              Schedule
            </p>
            <h2 className="font-display text-3xl text-foreground">
              Upcoming Workshops
            </h2>
          </div>

          {upcoming.length > 0 ? (
            <div className="grid gap-5 md:grid-cols-2">
              {upcoming.map((event) => {
                const isSelected = selected.includes(event.id);
                const isFull = event.remaining === 0;
                const isBooked = booked.has(event.id);
                const summary = workshopSummary(event.description);
                let selectLabel = "Select";
                if (isBooked) {
                  selectLabel = "Booked";
                } else if (isFull) {
                  selectLabel = "Full";
                } else if (isSelected) {
                  selectLabel = "Selected";
                }
                return (
                  <article
                    className={cn(
                      "flex flex-col rounded-2xl border bg-card p-6 transition-colors",
                      isSelected ? "border-gold/60" : "border-gold/10"
                    )}
                    key={event.id}
                  >
                    <div className="flex items-start justify-between gap-3 text-sm">
                      <p className="text-gold">
                        {whenLabel(event.startDate, event.endDate)}
                      </p>
                      <p className="shrink-0 text-muted-foreground">
                        {spotsLabel(event.remaining)}
                      </p>
                    </div>
                    <h3 className="mt-4 font-display text-2xl leading-snug text-foreground">
                      {event.title}
                    </h3>
                    {summary && (
                      <p className="mt-3 line-clamp-2 text-sm text-muted-foreground">
                        {summary}
                      </p>
                    )}
                    <div className="mt-auto pt-5">
                      <div className="flex items-center justify-between gap-3 border-t border-gold/10 pt-5">
                        <p className="font-display text-3xl text-foreground">
                          {member && credits > 0
                            ? "1 credit"
                            : money(event.price, { cents: true })}
                        </p>
                        <div className="flex gap-2">
                          <Link
                            className="inline-flex h-9 items-center rounded-lg border border-border px-4 text-sm text-muted-foreground transition-colors hover:border-gold/40 hover:text-foreground"
                            params={{ slug: event.slug }}
                            to="/events/$slug"
                          >
                            Details
                          </Link>
                          <Button
                            aria-pressed={isSelected}
                            className={cn(
                              "h-9 px-4 text-sm",
                              isSelected
                                ? "bg-gold text-primary-foreground hover:bg-gold-dark"
                                : "border-gold/60 bg-transparent text-gold hover:bg-gold/10"
                            )}
                            disabled={isFull || isBooked}
                            onClick={() => toggle(event.id)}
                            type="button"
                          >
                            {isSelected && <Check />}
                            {selectLabel}
                          </Button>
                        </div>
                      </div>
                    </div>
                  </article>
                );
              })}
            </div>
          ) : (
            <div className="rounded-xl border border-dashed border-gold/15 py-16 text-center">
              <Calendar className="mx-auto mb-3 h-8 w-8 text-gold/30" />
              <p className="text-muted-foreground">
                No upcoming workshops at the moment.
              </p>
              <p className="text-sm text-muted-foreground/60">
                Check back soon or follow us on Instagram for updates.
              </p>
            </div>
          )}

          {offers.bundles.map((bundle) => (
            <div
              className="flex flex-col gap-4 rounded-2xl border border-gold/40 bg-gold/[0.05] p-5 sm:flex-row sm:items-center sm:justify-between sm:px-7"
              key={bundle.id}
            >
              <div className="flex flex-col gap-1 sm:flex-row sm:items-baseline sm:gap-4">
                <h3 className="font-display text-2xl text-foreground">
                  {bundle.title}
                </h3>
                <p className="text-sm text-muted-foreground">
                  {datesLabel(bundle.items.map((item) => item.startDate))}
                  {" · "}
                  <strong className="font-semibold text-gold">
                    {money(bundle.price)} one-time
                  </strong>{" "}
                  (no subscription)
                </p>
              </div>
              <Button
                className="h-10 bg-gold px-5 text-sm text-primary-foreground hover:bg-gold-dark"
                disabled={
                  busy === `bundle:${bundle.id}` ||
                  bundle.spots === 0 ||
                  bundle.items.some((item) => booked.has(item.eventId))
                }
                onClick={() => onReserveBundle(bundle)}
                type="button"
              >
                {bundle.spots === 0 ? "Bundle Full" : "Reserve Bundle"}
              </Button>
            </div>
          ))}
        </div>
      </section>

      {/* Memberships */}
      {offers.plans.length > 0 && (
        <section className="scroll-mt-24" id="memberships">
          <div className="container mx-auto max-w-6xl px-4 lg:px-8">
            <div className="space-y-6 border-t border-dashed border-gold/20 pt-12 lg:pt-16">
              <div className="space-y-1">
                <p className="text-xs font-medium uppercase tracking-[0.2em] text-gold">
                  Monthly Credits
                </p>
                <h2 className="font-display text-3xl text-foreground">
                  Studio Memberships
                </h2>
                <p className="text-muted-foreground">
                  Monthly billing with class credits. Cancel anytime.
                </p>
              </div>
              <div className="grid gap-5 md:grid-cols-2">
                {offers.plans.map((plan) => {
                  const dollars = plan.monthlyPriceCents / 100;
                  const isCurrent = member?.planId === plan.id;
                  const perks = perksSummary(plan.perks);
                  return (
                    <article
                      className={cn(
                        "flex flex-col rounded-2xl border p-7",
                        plan.featured
                          ? "border-gold/50 bg-gold/[0.04]"
                          : "border-gold/10 bg-card"
                      )}
                      key={plan.id}
                    >
                      <div className="flex items-start justify-between gap-3">
                        <h3 className="font-display text-3xl text-foreground">
                          {plan.name}
                        </h3>
                        {plan.featured && (
                          <span className="rounded-full border border-gold/40 px-3 py-1 text-[11px] font-semibold uppercase tracking-[0.15em] text-gold">
                            Best Value
                          </span>
                        )}
                      </div>
                      <p className="mt-4 font-display text-6xl text-foreground">
                        {money(dollars)}
                        <span className="ml-2 font-sans text-base text-muted-foreground">
                          / mo
                        </span>
                      </p>
                      <ul className="mt-5 space-y-2 text-muted-foreground">
                        <li className="flex items-center gap-2">
                          <Check className="h-4 w-4 shrink-0 text-gold" />
                          {plan.creditsPerMonth} class{" "}
                          {plan.creditsPerMonth === 1 ? "credit" : "credits"} /
                          month
                        </li>
                        {perks && (
                          <li className="flex items-center gap-2">
                            <Check className="h-4 w-4 shrink-0 text-gold" />
                            {perks}
                          </li>
                        )}
                      </ul>
                      <Button
                        className={cn(
                          "mt-6 h-12 w-full text-sm",
                          plan.featured
                            ? "bg-gold text-primary-foreground hover:bg-gold-dark"
                            : "border-gold/50 bg-transparent text-foreground hover:bg-gold/10"
                        )}
                        disabled={Boolean(member) || busy === `plan:${plan.id}`}
                        onClick={() => onSubscribe(plan.id)}
                        type="button"
                      >
                        {isCurrent
                          ? "Current Plan"
                          : `Subscribe · ${money(dollars)}/mo`}
                      </Button>
                    </article>
                  );
                })}
              </div>
              {member && (
                <p className="text-sm text-muted-foreground">
                  Want to switch plans or cancel?{" "}
                  <button
                    className="text-gold underline-offset-4 hover:underline"
                    onClick={onManage}
                    type="button"
                  >
                    Manage membership
                  </button>
                </p>
              )}
            </div>
          </div>
        </section>
      )}

      {/* Selection bar */}
      {selected.length > 0 && (
        <div className="fixed inset-x-0 bottom-0 z-40 border-t border-gold/25 bg-background/95 pb-[env(safe-area-inset-bottom)] backdrop-blur">
          <div className="container mx-auto flex max-w-6xl items-center justify-between gap-3 px-4 py-3 lg:px-8">
            <p className="flex min-w-0 flex-col text-sm leading-tight text-foreground sm:flex-row sm:gap-1.5">
              <span>{selected.length} selected</span>
              <span aria-hidden className="hidden sm:inline">
                ·
              </span>
              <span className="text-gold">
                {useCredits
                  ? `${selected.length} of ${credits} credits`
                  : money(selectionTotal, { cents: true })}
              </span>
            </p>
            <div className="flex shrink-0 gap-2">
              <Button
                className="h-10 bg-gold px-4 text-sm text-primary-foreground hover:bg-gold-dark"
                disabled={busy === "selection"}
                onClick={onReserveSelection}
                type="button"
              >
                {selectionCta}
              </Button>
              <Button
                className="h-10 px-3 text-sm text-muted-foreground"
                onClick={() => setSelected([])}
                type="button"
                variant="ghost"
              >
                Clear
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
