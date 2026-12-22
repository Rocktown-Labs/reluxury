import type { events } from "@reluxury/db/schema";
import { Link } from "@tanstack/react-router";
import { Calendar, MapPin, Users } from "lucide-react";

import { isUpcomingWorkshop } from "@/lib/workshops";

interface EventCardProps {
  event: typeof events.$inferSelect & { remaining: number | null };
}

export default function EventCard({ event }: EventCardProps) {
  const startDate = event.startDate ? new Date(event.startDate) : null;
  const isUpcoming = isUpcomingWorkshop(event.startDate);
  const isSoldOut = event.remaining === 0;

  let availabilityLabel = "Seats available";
  if (isSoldOut) {
    availabilityLabel = "Sold out";
  } else if (event.remaining !== null) {
    availabilityLabel = `${event.remaining} ${
      event.remaining === 1 ? "spot" : "spots"
    } left`;
  }

  return (
    <Link
      to="/events/$slug"
      params={{ slug: event.slug }}
      className="group block h-full rounded-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-gold focus-visible:ring-offset-2 focus-visible:ring-offset-background"
    >
      <div className="flex h-full flex-col overflow-hidden rounded-xl border border-gold/10 bg-card transition-colors hover:border-gold/30">
        <div className="relative aspect-[16/9] overflow-hidden">
          {event.imageUrl ? (
            <img
              src={event.imageUrl}
              alt={event.title}
              className="h-full w-full object-cover transition-transform duration-700 group-hover:scale-105"
              loading="lazy"
            />
          ) : (
            <div className="h-full w-full flex items-center justify-center bg-muted">
              <Calendar className="h-8 w-8 text-gold/30" />
            </div>
          )}
          <div className="absolute top-3 left-3 flex flex-wrap gap-2">
            {isUpcoming && !isSoldOut && (
              <span className="inline-flex items-center rounded bg-gold/90 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-primary-foreground">
                Upcoming
              </span>
            )}
            {isSoldOut && (
              <span className="inline-flex items-center rounded bg-destructive px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-destructive-foreground">
                Sold Out
              </span>
            )}
          </div>
        </div>

        <div className="flex flex-1 flex-col gap-3 p-5">
          <div className="space-y-1">
            {startDate && (
              <p className="text-xs text-gold font-medium uppercase tracking-wider">
                {startDate.toLocaleDateString("en-US", {
                  day: "numeric",
                  month: "long",
                  weekday: "long",
                  year: "numeric",
                })}
              </p>
            )}
            <h3 className="font-display text-lg text-foreground transition-colors group-hover:text-gold">
              {event.title}
            </h3>
          </div>

          <p className="text-sm text-muted-foreground line-clamp-2">
            {event.description}
          </p>

          <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-xs text-muted-foreground">
            {event.location && (
              <div className="flex items-center gap-1">
                <MapPin className="h-3 w-3 shrink-0" />
                <span>{event.location}</span>
              </div>
            )}
            {event.remaining !== null && (
              <div
                className={`flex items-center gap-1 ${
                  isSoldOut ? "text-destructive" : ""
                }`}
              >
                <Users className="h-3 w-3 shrink-0" />
                <span>{availabilityLabel}</span>
              </div>
            )}
          </div>

          <div className="mt-auto flex items-center justify-between gap-3 pt-2">
            <span className="text-sm font-semibold text-foreground">
              {event.price > 0 ? `$${event.price.toFixed(2)}` : "Free"}
            </span>
            <span className="inline-flex min-h-9 items-center rounded-md border border-gold/20 px-3 text-xs font-medium text-gold transition-colors group-hover:bg-gold/10">
              {isSoldOut || !isUpcoming ? "View Details" : "Details & Register"}
            </span>
          </div>
        </div>
      </div>
    </Link>
  );
}
