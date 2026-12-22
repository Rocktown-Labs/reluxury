import { Button } from "@reluxury/ui/components/button";
import { Input } from "@reluxury/ui/components/input";
import { Label } from "@reluxury/ui/components/label";
import { Textarea } from "@reluxury/ui/components/textarea";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { CheckCircle, Clock, MapPin, Phone, Scissors } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";

import RequiredMark from "@/components/required-mark";
import {
  createAlterationBooking,
  getMyAlterationBookings,
} from "@/functions/alterations";
import { authClient } from "@/lib/auth-client";
import { footerContactQueryOptions } from "@/lib/queries";

const BOOKING_STATUS_COPY: Record<
  string,
  { className: string; description: string; label: string }
> = {
  approved: {
    className: "border-gold/40 bg-gold/15 text-gold",
    description:
      "Your appointment is approved. We look forward to seeing you at the studio.",
    label: "Approved",
  },
  cancelled: {
    className: "border-destructive/40 bg-destructive/10 text-destructive",
    description:
      "This request was cancelled. Contact us if you would like to rebook.",
    label: "Cancelled",
  },
  completed: {
    className: "border-emerald-500/40 bg-emerald-500/10 text-emerald-400",
    description:
      "Your alteration is complete and ready for pickup at the studio.",
    label: "Completed",
  },
  in_progress: {
    className: "border-sky-500/40 bg-sky-500/10 text-sky-400",
    description: "Your garment is currently being altered by our tailor.",
    label: "In Progress",
  },
  pending: {
    className: "border-gold/20 bg-gold/5 text-muted-foreground",
    description:
      "We received your request and will contact you to confirm the appointment.",
    label: "Pending Approval",
  },
};

const SERVICE_TYPES = [
  "Hemming",
  "Resizing",
  "Repairs",
  "Custom Tailoring",
  "Zipper Replacement",
  "Button Replacement",
  "Dress Alterations",
  "Suit Alterations",
  "Other",
] as const;

const TIME_SLOTS = [
  "10:00 AM",
  "11:00 AM",
  "12:00 PM",
  "1:00 PM",
  "2:00 PM",
  "3:00 PM",
  "4:00 PM",
  "5:00 PM",
] as const;

export const Route = createFileRoute("/alterations")({
  component: AlterationsComponent,
});

function AlterationsComponent() {
  const { data: session } = authClient.useSession();
  const navigate = useNavigate({ from: "/alterations" });
  const { data: contact } = useQuery(footerContactQueryOptions());
  const address =
    contact?.address ?? "14217 Corvallis Rd, Ste F\nMaumelle, AR 72113";
  const phone = contact?.phone ?? "(501) 404-8696";
  const hours = contact?.hours ?? "Tue–Fri: 10am–6pm\nSat: 10am–5pm";
  const { data: myBookings = [], refetch: refetchMyBookings } = useQuery({
    enabled: Boolean(session?.user),
    queryFn: () => getMyAlterationBookings(),
    queryKey: ["alterations", "mine"],
  });
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [formData, setFormData] = useState({
    itemDescription: "",
    notes: "",
    preferredDate: "",
    preferredTime: "",
    serviceType: "",
  });

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!session) {
      toast.error("Please sign in to book an alteration");
      await navigate({ search: { redirect: "/alterations" }, to: "/login" });
      return;
    }
    if (
      !formData.serviceType ||
      !formData.itemDescription ||
      !formData.preferredDate
    ) {
      toast.error("Please fill in all required fields");
      return;
    }

    setIsSubmitting(true);
    try {
      await createAlterationBooking({
        data: {
          itemDescription: formData.itemDescription,
          notes: formData.notes || undefined,
          preferredDate: new Date(formData.preferredDate).toISOString(),
          preferredTime: formData.preferredTime || undefined,
          serviceType: formData.serviceType,
        },
      });
      toast.success("Booking request submitted! We'll contact you to confirm.");
      setFormData({
        itemDescription: "",
        notes: "",
        preferredDate: "",
        preferredTime: "",
        serviceType: "",
      });
      await refetchMyBookings();
    } catch {
      toast.error("Failed to submit booking");
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div className="flex flex-col">
      {/* Hero */}
      <section className="relative py-20 bg-card border-b border-gold/10">
        <div className="absolute inset-0 bg-[radial-gradient(ellipse_at_center,_var(--gold)_0%,_transparent_60%)] opacity-[0.05]" />
        <div className="container mx-auto max-w-7xl px-4 lg:px-8 relative text-center space-y-4">
          <p className="text-xs font-medium uppercase tracking-[0.2em] text-gold">
            Expert Craftsmanship
          </p>
          <h1 className="font-display text-4xl lg:text-5xl font-light text-foreground">
            Alterations & Tailoring
          </h1>
          <p className="text-muted-foreground max-w-2xl mx-auto">
            From simple hems to complete restyling, our experienced team ensures
            every garment fits you perfectly.
          </p>
        </div>
      </section>

      <div className="container mx-auto max-w-7xl px-4 lg:px-8 py-16">
        <div className="grid lg:grid-cols-2 gap-16">
          {/* Info */}
          <div className="space-y-8">
            <div className="space-y-4">
              <h2 className="font-display text-2xl text-foreground">
                Our Services
              </h2>
              <div className="grid grid-cols-2 gap-3">
                {SERVICE_TYPES.map((service) => (
                  <div
                    key={service}
                    className="flex items-center gap-2 text-sm text-muted-foreground"
                  >
                    <CheckCircle className="h-3.5 w-3.5 text-gold shrink-0" />
                    {service}
                  </div>
                ))}
              </div>
            </div>

            <div className="p-6 rounded-xl border border-gold/10 bg-card space-y-4">
              <h3 className="font-display text-lg text-foreground">
                Visit Our Studio
              </h3>
              <div className="space-y-3">
                <div className="flex items-start gap-3 text-sm">
                  <MapPin className="h-4 w-4 text-gold mt-0.5 shrink-0" />
                  <span className="text-muted-foreground whitespace-pre-line">
                    {address}
                  </span>
                </div>
                <div className="flex items-start gap-3 text-sm">
                  <Clock className="h-4 w-4 text-gold mt-0.5 shrink-0" />
                  <span className="text-muted-foreground whitespace-pre-line">
                    {hours}
                  </span>
                </div>
                <div className="flex items-center gap-3 text-sm">
                  <Phone className="h-4 w-4 text-gold shrink-0" />
                  <a
                    href={`tel:${phone.replaceAll(/\D/g, "")}`}
                    className="text-muted-foreground hover:text-gold transition-colors"
                  >
                    {phone}
                  </a>
                </div>
              </div>
            </div>

            <div className="p-6 rounded-xl border border-gold/10 bg-card space-y-3">
              <h3 className="font-display text-lg text-foreground">Pricing</h3>
              <p className="text-sm text-muted-foreground">
                Pricing varies based on the complexity of the alteration. We
                provide estimates after evaluating your garment. Simple hems
                start at $15.
              </p>
            </div>
          </div>

          {/* Form */}
          <div className="space-y-6">
            {session && myBookings.length > 0 && (
              <div className="space-y-3" data-testid="my-alteration-status">
                <h2 className="font-display text-2xl text-foreground">
                  Your Alteration Requests
                </h2>
                <div className="space-y-3">
                  {myBookings.map(
                    (booking: {
                      id: string;
                      itemDescription: string;
                      preferredDate: Date | number | string;
                      preferredTime: string | null;
                      price: number | null;
                      serviceType: string;
                      status: string;
                    }) => {
                      const status =
                        BOOKING_STATUS_COPY[booking.status] ??
                        BOOKING_STATUS_COPY.pending;
                      return (
                        <div
                          key={booking.id}
                          className="p-4 rounded-xl border border-gold/10 bg-card space-y-2"
                        >
                          <div className="flex items-start justify-between gap-3">
                            <div>
                              <p className="text-sm font-medium text-foreground">
                                {booking.serviceType}
                              </p>
                              <p className="text-xs text-muted-foreground">
                                {new Date(
                                  booking.preferredDate
                                ).toLocaleDateString("en-US", {
                                  day: "numeric",
                                  month: "long",
                                  year: "numeric",
                                })}
                                {booking.preferredTime
                                  ? ` · ${booking.preferredTime}`
                                  : ""}
                              </p>
                            </div>
                            <span
                              className={`shrink-0 rounded-full border px-2.5 py-0.5 text-[11px] font-medium uppercase tracking-wide ${status.className}`}
                            >
                              {status.label}
                            </span>
                          </div>
                          <p className="text-sm text-muted-foreground">
                            {booking.itemDescription}
                          </p>
                          <p className="text-xs text-muted-foreground">
                            {status.description}
                          </p>
                          {booking.price !== null &&
                            booking.price !== undefined && (
                              <p className="text-xs text-gold">
                                Quoted price: ${booking.price.toFixed(2)}
                              </p>
                            )}
                        </div>
                      );
                    }
                  )}
                </div>
              </div>
            )}
            <div className="space-y-2">
              <h2 className="font-display text-2xl text-foreground">
                Book an Appointment
              </h2>
              <p className="text-muted-foreground text-sm">
                Fill out the form below and we'll contact you to confirm your
                appointment.
              </p>
            </div>

            {!session && (
              <div className="p-4 rounded-lg border border-gold/10 bg-gold/5 text-sm text-muted-foreground">
                Please{" "}
                <Link
                  search={{ redirect: "/alterations" }}
                  to="/login"
                  className="text-gold hover:underline"
                >
                  sign in
                </Link>{" "}
                to book an alteration.
              </div>
            )}

            <form onSubmit={handleSubmit} className="space-y-5">
              <div className="space-y-2">
                <Label htmlFor="serviceType">
                  Service Type <RequiredMark />
                </Label>
                <select
                  id="serviceType"
                  value={formData.serviceType}
                  onChange={(e) =>
                    setFormData({ ...formData, serviceType: e.target.value })
                  }
                  className="flex h-10 w-full rounded-xl border border-gold/10 bg-background px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-gold/20"
                  required
                >
                  <option value="">Select a service</option>
                  {SERVICE_TYPES.map((s) => (
                    <option key={s} value={s}>
                      {s}
                    </option>
                  ))}
                </select>
              </div>

              <div className="space-y-2">
                <Label htmlFor="itemDescription">
                  Item Description <RequiredMark />
                </Label>
                <Textarea
                  id="itemDescription"
                  value={formData.itemDescription}
                  onChange={(e) =>
                    setFormData({
                      ...formData,
                      itemDescription: e.target.value,
                    })
                  }
                  placeholder="Describe the item(s) and what alterations you need..."
                  className="min-h-[100px] border-gold/10 bg-background"
                  required
                />
              </div>

              <div className="grid sm:grid-cols-2 gap-4">
                <div className="space-y-2">
                  <Label htmlFor="preferredDate">
                    Preferred Date <RequiredMark />
                  </Label>
                  <Input
                    id="preferredDate"
                    type="date"
                    value={formData.preferredDate}
                    onChange={(e) =>
                      setFormData({
                        ...formData,
                        preferredDate: e.target.value,
                      })
                    }
                    className="border-gold/10 bg-background"
                    required
                  />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="preferredTime">Preferred Time</Label>
                  <select
                    id="preferredTime"
                    value={formData.preferredTime}
                    onChange={(e) =>
                      setFormData({
                        ...formData,
                        preferredTime: e.target.value,
                      })
                    }
                    className="flex h-10 w-full rounded-xl border border-gold/10 bg-background px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-gold/20"
                  >
                    <option value="">Select time</option>
                    {TIME_SLOTS.map((t) => (
                      <option key={t} value={t}>
                        {t}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div className="space-y-2">
                <Label htmlFor="notes">Additional Notes</Label>
                <Textarea
                  id="notes"
                  value={formData.notes}
                  onChange={(e) =>
                    setFormData({ ...formData, notes: e.target.value })
                  }
                  placeholder="Any special requests or details..."
                  className="border-gold/10 bg-background"
                />
              </div>

              <Button
                type="submit"
                className="w-full bg-gold text-primary-foreground hover:bg-gold-dark gap-2"
                disabled={isSubmitting || !session}
              >
                <Scissors className="h-4 w-4" />
                {isSubmitting ? "Submitting..." : "Request Appointment"}
              </Button>
            </form>
          </div>
        </div>
      </div>
    </div>
  );
}
