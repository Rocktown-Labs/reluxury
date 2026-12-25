import { Button } from "@reluxury/ui/components/button";
import { cn } from "@reluxury/ui/lib/utils";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { ArrowLeft, ArrowRight, Check } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";

import { getWorkshopOffers } from "@/functions/memberships";
import { getEventBySlug } from "@/functions/store";
import { authClient } from "@/lib/auth-client";
import { myMembershipQueryOptions } from "@/lib/queries";
import {
  bookWithCredits,
  errorMessage,
  reserveBundle,
  reserveSeats,
  useBookingNavigation,
} from "@/lib/workshop-booking";
import {
  datesLabel,
  displayLocation,
  money,
  parseWorkshopDescription,
  shortDate,
  whenLabel,
} from "@/lib/workshop-display";
import { isUpcomingWorkshop } from "@/lib/workshops";

export const Route = createFileRoute("/events/$slug")({
  component: EventDetailComponent,
  loader: async ({ params }) => {
    const [event, offers] = await Promise.all([
      getEventBySlug({ data: params.slug }),
      getWorkshopOffers(),
    ]);
    const bundle = event
      ? (offers.bundles.find((candidate) =>
          candidate.items.some((item) => item.eventId === event.id)
        ) ?? null)
      : null;
    return { bundle, event };
  },
});

type Choice = "bundle" | "credit" | "single";

function OptionRow({
  checked,
  detail,
  disabled,
  label,
  onSelect,
  price,
}: {
  checked: boolean;
  detail: string;
  disabled?: boolean;
  label: string;
  onSelect: () => void;
  price: string;
}) {
  return (
    // oxlint-disable-next-line jsx-a11y/label-has-associated-control -- the label wraps its radio and visible text
    <label
      className={cn(
        "flex cursor-pointer items-start gap-3 rounded-xl border p-4 transition-colors",
        checked ? "border-gold/60 bg-gold/[0.06]" : "border-border",
        disabled && "cursor-not-allowed opacity-50"
      )}
    >
      <input
        checked={checked}
        className="mt-1 h-4 w-4 accent-[var(--gold)]"
        disabled={disabled}
        name="registration-option"
        onChange={onSelect}
        type="radio"
      />
      <span className="min-w-0 flex-1">
        <span className="flex items-baseline justify-between gap-3">
          <span className="font-medium text-foreground">{label}</span>
          <span className="shrink-0 font-semibold text-gold">{price}</span>
        </span>
        <span className="mt-1 block text-sm text-muted-foreground">
          {detail}
        </span>
      </span>
    </label>
  );
}

// oxlint-disable-next-line eslint/complexity -- guest and member registration states share one card
function EventDetailComponent() {
  const { bundle, event } = Route.useLoaderData();
  const { data: session } = authClient.useSession();
  const signedIn = Boolean(session);
  const { data: membership } = useQuery({
    ...myMembershipQueryOptions(),
    enabled: signedIn,
  });
  const go = useBookingNavigation();
  const [picked, setPicked] = useState<Choice | null>(null);
  const [busy, setBusy] = useState(false);

  if (!event) {
    return (
      <div className="container mx-auto max-w-6xl px-4 py-20 text-center">
        <h1 className="mb-4 font-display text-2xl text-foreground">
          Workshop Not Found
        </h1>
        <Link
          className="inline-flex items-center gap-2 text-gold hover:underline"
          to="/events"
        >
          <ArrowLeft className="h-4 w-4" />
          Workshops
        </Link>
      </div>
    );
  }

  const member = membership?.signedIn && membership.active ? membership : null;
  const credits = member?.credits ?? 0;
  const alreadyBooked =
    membership?.signedIn === true &&
    membership.registeredEventIds.includes(event.id);
  const isUpcoming = isUpcomingWorkshop(event.startDate);
  const isFull = event.remaining === 0;
  const { learn, paragraphs } = parseWorkshopDescription(event.description);

  const defaultChoice: Choice = member && credits > 0 ? "credit" : "single";
  const choice = picked ?? defaultChoice;

  const meta = [
    event.instructor || "Tim Camper",
    displayLocation(event.location),
    event.remaining === null
      ? null
      : `${event.remaining} ${event.remaining === 1 ? "spot" : "spots"} left`,
  ].filter(Boolean);

  const onReserve = async () => {
    setBusy(true);
    try {
      const redirect = `/events/${event.slug}`;
      if (choice === "credit") {
        await bookWithCredits([event.id]);
        toast.success("You're booked! 1 credit used.");
        return;
      }
      if (choice === "bundle" && bundle) {
        await go(await reserveBundle(bundle.id, signedIn), redirect);
        return;
      }
      await go(await reserveSeats([event.id], signedIn), redirect);
    } catch (error) {
      toast.error(errorMessage(error, "Could not reserve your seat"));
    } finally {
      setBusy(false);
    }
  };

  let cta = `Reserve Seat · ${money(event.price, { cents: true })}`;
  if (choice === "credit") {
    cta = credits > 0 ? "Book with 1 Credit" : "No credits left";
  } else if (choice === "bundle" && bundle) {
    cta = `Reserve Bundle · ${money(bundle.price)}`;
  }
  let blocked = "";
  if (!isUpcoming) {
    blocked = "Workshop Has Passed";
  } else if (alreadyBooked) {
    blocked = "You're Booked";
  } else if (isFull) {
    blocked = "Sold Out";
  }

  return (
    <div className="container mx-auto max-w-6xl px-4 py-8 lg:px-8 lg:py-12">
      <Link
        className="mb-8 inline-flex items-center gap-2 text-sm text-muted-foreground transition-colors hover:text-gold"
        to="/events"
      >
        <ArrowLeft className="h-4 w-4" />
        Workshops
      </Link>

      <div className="grid gap-10 lg:grid-cols-[minmax(0,1fr)_400px] lg:gap-16">
        <div className="min-w-0">
          <h1 className="font-display text-4xl font-light leading-tight text-foreground lg:text-6xl">
            {event.title}
          </h1>
          <p className="mt-5 text-gold">
            {whenLabel(event.startDate, event.endDate, true)}
          </p>
          <p className="mt-1 text-muted-foreground">{meta.join(" · ")}</p>

          <div className="my-8 border-t border-dashed border-gold/20" />

          {paragraphs.length > 0 && (
            <section className="space-y-4">
              <h2 className="font-display text-3xl text-foreground">About</h2>
              {paragraphs.map((paragraph) => (
                <p
                  className="leading-relaxed text-muted-foreground"
                  key={paragraph}
                >
                  {paragraph}
                </p>
              ))}
            </section>
          )}

          {learn.length > 0 && (
            <section className="mt-10 space-y-4">
              <h2 className="font-display text-3xl text-foreground">
                What You&apos;ll Learn
              </h2>
              <ul className="grid gap-3 sm:grid-cols-2">
                {learn.map((item) => (
                  <li className="flex items-start gap-2" key={item}>
                    <Check className="mt-1 h-4 w-4 shrink-0 text-gold" />
                    <span className="text-foreground">{item}</span>
                  </li>
                ))}
              </ul>
            </section>
          )}
        </div>

        <aside className="lg:sticky lg:top-24 lg:self-start">
          <div className="rounded-2xl border border-gold/30 bg-card p-6 lg:p-8">
            <p className="text-xs font-medium uppercase tracking-[0.2em] text-gold">
              Registration
            </p>
            <h2 className="mt-1 font-display text-3xl text-foreground">
              Reserve Your Seat
            </h2>

            <fieldset className="mt-6 space-y-3" disabled={Boolean(blocked)}>
              <legend className="sr-only">Registration option</legend>
              {member ? (
                <>
                  <OptionRow
                    checked={choice === "credit"}
                    detail={
                      credits === 1
                        ? "1 credit available this month"
                        : `${credits} credits available this month`
                    }
                    disabled={credits === 0}
                    label="Use 1 Credit"
                    onSelect={() => setPicked("credit")}
                    price="$0"
                  />
                  <OptionRow
                    checked={choice === "single"}
                    detail="Save your credit for another date"
                    label="Drop-In Seat"
                    onSelect={() => setPicked("single")}
                    price={money(event.price, { cents: true })}
                  />
                </>
              ) : (
                <>
                  <OptionRow
                    checked={choice === "single"}
                    detail={`${shortDate(event.startDate)} · 1 seat`}
                    label="This Workshop"
                    onSelect={() => setPicked("single")}
                    price={money(event.price, { cents: true })}
                  />
                  {bundle && (
                    <OptionRow
                      checked={choice === "bundle"}
                      detail={`${datesLabel(
                        bundle.items.map((item) => item.startDate)
                      )} · One-time, no subscription`}
                      disabled={bundle.spots === 0}
                      label={bundle.title}
                      onSelect={() => setPicked("bundle")}
                      price={money(bundle.price)}
                    />
                  )}
                </>
              )}
            </fieldset>

            <Button
              className="mt-6 h-12 w-full bg-gold text-sm text-primary-foreground hover:bg-gold-dark"
              disabled={
                busy ||
                Boolean(blocked) ||
                (choice === "credit" && credits === 0)
              }
              onClick={onReserve}
              type="button"
            >
              {blocked || cta}
            </Button>

            {!member && (
              <div className="mt-6 border-t border-gold/10 pt-5 text-sm">
                <p className="text-muted-foreground">
                  Want monthly credits + fabric included?
                </p>
                <Link
                  className="mt-1 inline-flex items-center gap-1 text-gold hover:underline"
                  hash="memberships"
                  to="/events"
                >
                  View Monthly Memberships
                  <ArrowRight className="h-4 w-4" />
                </Link>
              </div>
            )}
          </div>
        </aside>
      </div>
    </div>
  );
}
