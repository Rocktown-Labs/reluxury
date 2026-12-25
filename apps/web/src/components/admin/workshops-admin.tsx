import { Button } from "@reluxury/ui/components/button";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@reluxury/ui/components/dialog";
import { Input } from "@reluxury/ui/components/input";
import { Label } from "@reluxury/ui/components/label";
import { Textarea } from "@reluxury/ui/components/textarea";
import { cn } from "@reluxury/ui/lib/utils";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { ArrowRight, Check, Loader2, Plus } from "lucide-react";
import { useState } from "react";
import type { ReactNode } from "react";
import { toast } from "sonner";

import RequiredMark from "@/components/required-mark";
import {
  adminCreateEvent,
  adminDeleteEvent,
  adminUpdateEvent,
} from "@/functions/admin";
import type { adminGetEvents } from "@/functions/admin";
import {
  adminDeleteMembershipPlan,
  adminDeleteWorkshopBundle,
  adminSaveMembershipPlan,
  adminSaveWorkshopBundle,
} from "@/functions/memberships";
import type {
  AdminMembershipPlan,
  WorkshopBundleView,
} from "@/functions/memberships";
import {
  adminBundlesQueryOptions,
  adminEventsQueryOptions,
  adminMembershipPlansQueryOptions,
  workshopOffersQueryOptions,
} from "@/lib/queries";
import { queryClient } from "@/lib/query-client";
import { errorMessage } from "@/lib/workshop-booking";
import {
  datesLabel,
  money,
  perksSummary,
  shortDate,
  MIN_BUNDLE_WORKSHOPS,
  fromStudioInput,
  studioDateInput,
  studioTimeInput,
  timeRange,
} from "@/lib/workshop-display";
import { reservedSeats } from "@/lib/workshops";

type AdminEvent = Awaited<ReturnType<typeof adminGetEvents>>[number];

type PerkKey = AdminMembershipPlan["perks"][number];

// Short pill labels for the plan form; keys match MEMBERSHIP_PERKS on the server.
const PERK_OPTIONS: { key: PerkKey; label: string }[] = [
  { key: "fabric", label: "Fabric & equipment" },
  { key: "open_studio", label: "Open studio" },
  { key: "priority", label: "Priority booking" },
];

// events.slug is unique: date + start time keeps two sessions of the same
// class on one day apart.
const slugFrom = (title: string, date: string, time: string) => {
  const base = title
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, "-")
    .replaceAll(/^-+|-+$/g, "")
    .slice(0, 60);
  return `${base || "workshop"}-${date}-${time.replace(":", "")}`;
};

const sum = (values: number[]) => values.reduce((total, n) => total + n, 0);

async function refreshMemberships() {
  await Promise.all([
    queryClient.invalidateQueries({
      queryKey: adminMembershipPlansQueryOptions().queryKey,
    }),
    queryClient.invalidateQueries({
      queryKey: workshopOffersQueryOptions().queryKey,
    }),
  ]);
}

async function refreshWorkshops() {
  await Promise.all([
    queryClient.invalidateQueries({
      queryKey: adminEventsQueryOptions().queryKey,
    }),
    queryClient.invalidateQueries({
      queryKey: adminBundlesQueryOptions().queryKey,
    }),
    queryClient.invalidateQueries({
      queryKey: workshopOffersQueryOptions().queryKey,
    }),
  ]);
}

function Card({
  action,
  children,
  subtitle,
  title,
}: {
  action?: ReactNode;
  children: ReactNode;
  subtitle: string;
  title: string;
}) {
  return (
    <section className="rounded-2xl border border-gold/10 bg-card p-5 sm:p-7">
      <div className="mb-5 flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="font-display text-3xl text-foreground">{title}</h2>
          <p className="text-sm text-muted-foreground">{subtitle}</p>
        </div>
        {action}
      </div>
      {children}
    </section>
  );
}

const goldButton =
  "h-10 bg-gold px-4 text-sm text-primary-foreground hover:bg-gold-dark";
const outlineButton =
  "h-10 border-gold/50 bg-transparent px-4 text-sm text-gold hover:bg-gold/10";
const smallButton = "h-9 px-3 text-sm";
const deleteButton =
  "h-9 border-destructive/40 bg-destructive/10 px-3 text-sm text-red-400 hover:bg-destructive/20";

// ── Workshop modal ─────────────────────────────────────────────────────────

interface WorkshopForm {
  capacity: string;
  date: string;
  description: string;
  end: string;
  price: string;
  start: string;
  title: string;
}

const emptyWorkshop: WorkshopForm = {
  capacity: "10",
  date: "",
  description: "",
  end: "12:00",
  price: "37.50",
  start: "10:00",
  title: "",
};

function WorkshopDialog({
  editing,
  onClose,
}: {
  editing: AdminEvent | "new" | null;
  onClose: () => void;
}) {
  const existing = editing && editing !== "new" ? editing : null;
  const [form, setForm] = useState<WorkshopForm>(() => {
    if (!existing) {
      return emptyWorkshop;
    }
    return {
      capacity: existing.capacity ? String(existing.capacity) : "",
      date: studioDateInput(existing.startDate),
      description: existing.description ?? "",
      end: studioTimeInput(existing.endDate),
      price: String(existing.price),
      start: studioTimeInput(existing.startDate),
      title: existing.title,
    };
  });
  const [saving, setSaving] = useState(false);
  const set = (patch: Partial<WorkshopForm>) =>
    setForm((current) => ({ ...current, ...patch }));

  const save = async () => {
    if (!form.title.trim() || !form.date || !form.start) {
      toast.error("Title, date and start time are required");
      return;
    }
    // Inputs are studio (Central) time, matching how the table shows them.
    const startDate = fromStudioInput(form.date, form.start);
    const endDate = form.end ? fromStudioInput(form.date, form.end) : null;
    if (
      Number.isNaN(startDate.getTime()) ||
      (endDate && Number.isNaN(endDate.getTime()))
    ) {
      toast.error("Enter a valid date and time");
      return;
    }
    if (endDate && endDate <= startDate) {
      toast.error("End time must be after the start time");
      return;
    }
    const payload = {
      capacity: form.capacity ? Number.parseInt(form.capacity, 10) : undefined,
      description: form.description.trim() || undefined,
      price: form.price ? Number.parseFloat(form.price) : 0,
      startDate: startDate.toISOString(),
      title: form.title.trim(),
    };
    setSaving(true);
    try {
      if (existing) {
        await adminUpdateEvent({
          data: {
            ...payload,
            capacity: payload.capacity ?? null,
            description: payload.description ?? null,
            endDate: endDate?.toISOString() ?? null,
            id: existing.id,
            // adminUpdateEvent swaps a blank instructor for the shift default.
            instructor: existing.instructor,
          },
        });
        toast.success("Workshop updated");
      } else {
        await adminCreateEvent({
          data: {
            ...payload,
            endDate: endDate?.toISOString(),
            slug: slugFrom(payload.title, form.date, form.start),
          },
        });
        toast.success("Workshop created");
      }
      await refreshWorkshops();
      onClose();
    } catch (error) {
      toast.error(errorMessage(error, "Could not save the workshop"));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog onOpenChange={(open) => !open && onClose()} open={editing !== null}>
      <DialogContent className="max-w-lg border border-gold/25 bg-card p-6">
        <DialogHeader>
          <DialogTitle className="font-display text-2xl font-light text-gold">
            {existing ? "Edit Workshop" : "New Workshop"}
          </DialogTitle>
        </DialogHeader>
        <div className="space-y-4">
          <div className="space-y-2">
            <Label htmlFor="workshop-title">
              Title <RequiredMark />
            </Label>
            <Input
              id="workshop-title"
              onChange={(e) => set({ title: e.target.value })}
              placeholder="Tote Bag Sewing Class"
              value={form.title}
            />
          </div>
          <div className="grid gap-4 sm:grid-cols-3">
            <div className="space-y-2">
              <Label htmlFor="workshop-date">
                Date <RequiredMark />
              </Label>
              <Input
                id="workshop-date"
                onChange={(e) => set({ date: e.target.value })}
                type="date"
                value={form.date}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="workshop-start">
                Starts <RequiredMark />
              </Label>
              <Input
                id="workshop-start"
                onChange={(e) => set({ start: e.target.value })}
                type="time"
                value={form.start}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="workshop-end">Ends</Label>
              <Input
                id="workshop-end"
                onChange={(e) => set({ end: e.target.value })}
                type="time"
                value={form.end}
              />
            </div>
          </div>
          <div className="grid grid-cols-2 gap-4">
            <div className="space-y-2">
              <Label htmlFor="workshop-price">Price ($)</Label>
              <Input
                id="workshop-price"
                inputMode="decimal"
                min="0"
                onChange={(e) => set({ price: e.target.value })}
                step="0.01"
                type="number"
                value={form.price}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="workshop-capacity">Max Spots</Label>
              <Input
                id="workshop-capacity"
                inputMode="numeric"
                min="1"
                onChange={(e) => set({ capacity: e.target.value })}
                type="number"
                value={form.capacity}
              />
            </div>
          </div>
          <div className="space-y-2">
            <Label htmlFor="workshop-description">
              Description{" "}
              <span className="text-muted-foreground">(optional)</span>
            </Label>
            <Textarea
              id="workshop-description"
              onChange={(e) => set({ description: e.target.value })}
              placeholder={
                "A short intro.\n- Start a line with - to add a “What You'll Learn” point"
              }
              rows={4}
              value={form.description}
            />
          </div>
        </div>
        <DialogFooter>
          <Button className={smallButton} onClick={onClose} variant="ghost">
            Cancel
          </Button>
          <Button className={goldButton} disabled={saving} onClick={save}>
            {saving && <Loader2 className="animate-spin" />}
            {existing ? "Save Workshop" : "Create Workshop"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ── Bundle modal ───────────────────────────────────────────────────────────

interface BundleDraft {
  eventIds: string[];
  id?: string;
  price: string;
  title: string;
}

function BundleDialog({
  draft,
  events,
  onClose,
}: {
  draft: BundleDraft | null;
  events: AdminEvent[];
  onClose: () => void;
}) {
  const [form, setForm] = useState<BundleDraft | null>(draft);
  const [saving, setSaving] = useState(false);
  if (!form) {
    return null;
  }
  const picked = events.filter((event) => form.eventIds.includes(event.id));
  const toggle = (id: string) =>
    setForm({
      ...form,
      eventIds: form.eventIds.includes(id)
        ? form.eventIds.filter((value) => value !== id)
        : [...form.eventIds, id],
    });

  const save = async () => {
    if (form.eventIds.length < MIN_BUNDLE_WORKSHOPS) {
      toast.error(`Pick at least ${MIN_BUNDLE_WORKSHOPS} workshops`);
      return;
    }
    if (!form.title.trim()) {
      toast.error("Give the bundle a name");
      return;
    }
    const price = Number.parseFloat(form.price);
    if (!(price >= 0)) {
      toast.error("Enter a bundle price (0 for free)");
      return;
    }
    setSaving(true);
    try {
      await adminSaveWorkshopBundle({
        data: {
          eventIds: form.eventIds,
          id: form.id,
          price,
          title: form.title.trim(),
        },
      });
      toast.success(form.id ? "Bundle updated" : "Bundle created");
      await refreshWorkshops();
      onClose();
    } catch (error) {
      toast.error(errorMessage(error, "Could not save the bundle"));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog onOpenChange={(open) => !open && onClose()} open>
      <DialogContent className="max-w-lg border border-gold/25 bg-card p-6">
        <DialogHeader>
          <DialogTitle className="font-display text-2xl font-light text-gold">
            {form.id ? "Edit Bundle" : "New Bundle"}
          </DialogTitle>
        </DialogHeader>
        <div className="space-y-4">
          <div className="rounded-lg border border-gold/15 bg-gold/[0.04] p-3 text-sm">
            <p className="mb-2 text-xs font-medium uppercase tracking-[0.15em] text-gold">
              Included workshops
            </p>
            <div className="space-y-1.5">
              {events.map((event) => (
                <label
                  className="flex cursor-pointer items-center gap-2"
                  key={event.id}
                >
                  <input
                    checked={form.eventIds.includes(event.id)}
                    className="h-4 w-4 accent-[var(--gold)]"
                    onChange={() => toggle(event.id)}
                    type="checkbox"
                  />
                  <span className="text-foreground">{event.title}</span>
                  <span className="text-muted-foreground">
                    · {shortDate(event.startDate)}
                  </span>
                </label>
              ))}
            </div>
          </div>
          <div className="space-y-2">
            <Label htmlFor="bundle-title">
              Bundle Name <RequiredMark />
            </Label>
            <Input
              id="bundle-title"
              onChange={(e) => setForm({ ...form, title: e.target.value })}
              value={form.title}
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="bundle-price">Bundle Price ($)</Label>
            <Input
              id="bundle-price"
              inputMode="decimal"
              min="0"
              onChange={(e) => setForm({ ...form, price: e.target.value })}
              step="0.01"
              type="number"
              value={form.price}
            />
            <p className="text-xs text-muted-foreground">
              Separately{" "}
              {money(sum(picked.map((event) => event.price)), { cents: true })}.
              One-time payment, no subscription.
            </p>
          </div>
        </div>
        <DialogFooter>
          <Button className={smallButton} onClick={onClose} variant="ghost">
            Cancel
          </Button>
          <Button className={goldButton} disabled={saving} onClick={save}>
            {saving && <Loader2 className="animate-spin" />}
            {form.id ? "Save Bundle" : "Create Bundle"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ── Plan modal ─────────────────────────────────────────────────────────────

interface PlanDraft {
  creditsPerMonth: string;
  featured: boolean;
  id?: string;
  monthlyPrice: string;
  name: string;
  perks: PerkKey[];
}

function PlanDialog({
  draft,
  onClose,
}: {
  draft: PlanDraft | null;
  onClose: () => void;
}) {
  const [form, setForm] = useState<PlanDraft | null>(draft);
  const [saving, setSaving] = useState(false);
  if (!form) {
    return null;
  }
  const togglePerk = (key: PerkKey) =>
    setForm({
      ...form,
      perks: form.perks.includes(key)
        ? form.perks.filter((perk) => perk !== key)
        : [...form.perks, key],
    });

  const save = async () => {
    const monthlyPrice = Number.parseFloat(form.monthlyPrice);
    const creditsPerMonth = Number.parseInt(form.creditsPerMonth, 10);
    if (!form.name.trim() || !(monthlyPrice >= 1) || !(creditsPerMonth >= 0)) {
      toast.error("Name, monthly price and credits are required");
      return;
    }
    setSaving(true);
    try {
      const result = await adminSaveMembershipPlan({
        data: {
          creditsPerMonth,
          featured: form.featured,
          id: form.id,
          monthlyPrice,
          name: form.name.trim(),
          perks: form.perks,
        },
      });
      if (result.stripeError) {
        toast.warning(
          `Plan saved, but Stripe sync failed: ${result.stripeError}`
        );
      } else if (result.stripeConfigured) {
        toast.success("Plan saved and synced to Stripe");
      } else {
        toast.success("Plan saved (Stripe syncs when payments are enabled)");
      }
      await refreshMemberships();
      onClose();
    } catch (error) {
      toast.error(errorMessage(error, "Could not save the plan"));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog onOpenChange={(open) => !open && onClose()} open>
      <DialogContent className="max-w-lg border border-gold/25 bg-card p-6">
        <DialogHeader>
          <DialogTitle className="font-display text-2xl font-light text-gold">
            {form.id ? "Edit Plan" : "New Plan"}
          </DialogTitle>
        </DialogHeader>
        <div className="space-y-4">
          <div className="space-y-2">
            <Label htmlFor="plan-name">
              Plan Name <RequiredMark />
            </Label>
            <Input
              id="plan-name"
              onChange={(e) => setForm({ ...form, name: e.target.value })}
              placeholder="Basic"
              value={form.name}
            />
          </div>
          <div className="grid grid-cols-2 gap-4">
            <div className="space-y-2">
              <Label htmlFor="plan-price">
                Monthly Price ($) <RequiredMark />
              </Label>
              <Input
                id="plan-price"
                inputMode="decimal"
                min="1"
                onChange={(e) =>
                  setForm({ ...form, monthlyPrice: e.target.value })
                }
                step="0.01"
                type="number"
                value={form.monthlyPrice}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="plan-credits">
                Credits / Month <RequiredMark />
              </Label>
              <Input
                id="plan-credits"
                inputMode="numeric"
                min="0"
                onChange={(e) =>
                  setForm({ ...form, creditsPerMonth: e.target.value })
                }
                type="number"
                value={form.creditsPerMonth}
              />
            </div>
          </div>
          <div className="space-y-2">
            <Label>Perks</Label>
            <div className="flex flex-wrap gap-2">
              {PERK_OPTIONS.map((perk) => {
                const on = form.perks.includes(perk.key);
                return (
                  <button
                    aria-pressed={on}
                    className={cn(
                      "inline-flex h-9 items-center gap-1.5 rounded-full border px-4 text-sm transition-colors",
                      on
                        ? "border-gold bg-gold/15 text-gold"
                        : "border-border text-muted-foreground hover:border-gold/40"
                    )}
                    key={perk.key}
                    onClick={() => togglePerk(perk.key)}
                    type="button"
                  >
                    {on && <Check className="h-3.5 w-3.5" />}
                    {perk.label}
                  </button>
                );
              })}
            </div>
          </div>
          <label className="flex cursor-pointer items-center gap-2 text-sm text-muted-foreground">
            <input
              checked={form.featured}
              className="h-4 w-4 accent-[var(--gold)]"
              onChange={(e) => setForm({ ...form, featured: e.target.checked })}
              type="checkbox"
            />
            Highlight as “Best Value” on the storefront
          </label>
          <p className="text-xs text-muted-foreground">
            Billed monthly through Stripe. Saving creates or updates the Stripe
            price; current members keep their existing price.
          </p>
        </div>
        <DialogFooter>
          <Button className={smallButton} onClick={onClose} variant="ghost">
            Cancel
          </Button>
          <Button className={goldButton} disabled={saving} onClick={save}>
            {saving && <Loader2 className="animate-spin" />}
            {form.id ? "Save Plan" : "Create Plan"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ── Page ───────────────────────────────────────────────────────────────────

export default function WorkshopsAdmin({ events }: { events: AdminEvent[] }) {
  const [tab, setTab] = useState<"memberships" | "workshops">("workshops");
  const [selected, setSelected] = useState<string[]>([]);
  const [workshopModal, setWorkshopModal] = useState<AdminEvent | "new" | null>(
    null
  );
  const [bundleDraft, setBundleDraft] = useState<BundleDraft | null>(null);
  const [planDraft, setPlanDraft] = useState<PlanDraft | null>(null);
  const { data: bundleData } = useQuery(adminBundlesQueryOptions());
  const { data: planData } = useQuery(adminMembershipPlansQueryOptions());
  const bundles: WorkshopBundleView[] = bundleData ?? [];
  const plans: AdminMembershipPlan[] = planData?.plans ?? [];

  const sorted = [...events]
    // Older Safari versions do not support toSorted().
    // oxlint-disable-next-line unicorn/no-array-sort
    .sort(
      (a, b) =>
        new Date(a.startDate).getTime() - new Date(b.startDate).getTime()
    );
  const selectedEvents = sorted.filter((event) => selected.includes(event.id));
  const combined = sum(selectedEvents.map((event) => event.price));

  const toggle = (id: string) =>
    setSelected((current) =>
      current.includes(id)
        ? current.filter((value) => value !== id)
        : [...current, id]
    );

  const deleteWorkshop = async (event: AdminEvent) => {
    // oxlint-disable-next-line no-alert
    if (!confirm(`Delete “${event.title}”? This cannot be undone.`)) {
      return;
    }
    try {
      await adminDeleteEvent({ data: event.id });
      setSelected((current) => current.filter((id) => id !== event.id));
      await refreshWorkshops();
      toast.success("Workshop deleted");
    } catch (error) {
      toast.error(errorMessage(error, "Could not delete the workshop"));
    }
  };

  const deleteBundle = async (bundle: WorkshopBundleView) => {
    // oxlint-disable-next-line no-alert
    if (!confirm(`Delete “${bundle.title}”? Existing bookings stay.`)) {
      return;
    }
    try {
      await adminDeleteWorkshopBundle({ data: { id: bundle.id } });
      await refreshWorkshops();
      toast.success("Bundle deleted");
    } catch (error) {
      toast.error(errorMessage(error, "Could not delete the bundle"));
    }
  };

  const deletePlan = async (plan: AdminMembershipPlan) => {
    const message =
      plan.activeMembers > 0
        ? `“${plan.name}” has ${plan.activeMembers} active member(s). It will be hidden from the storefront, and current members keep billing until they cancel.`
        : `Delete “${plan.name}”?`;
    // oxlint-disable-next-line no-alert
    if (!confirm(message)) {
      return;
    }
    try {
      const result = await adminDeleteMembershipPlan({ data: { id: plan.id } });
      toast.success(result.archived ? "Plan hidden" : "Plan deleted");
      await refreshMemberships();
    } catch (error) {
      toast.error(errorMessage(error, "Could not delete the plan"));
    }
  };

  const tabButton = (value: typeof tab, label: string) => (
    <button
      aria-selected={tab === value}
      className={cn(
        "h-10 rounded-lg px-4 text-sm font-medium transition-colors",
        tab === value
          ? "bg-gold text-primary-foreground"
          : "text-muted-foreground hover:text-foreground"
      )}
      onClick={() => setTab(value)}
      role="tab"
      type="button"
    >
      {label}
    </button>
  );

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <p className="text-xs font-medium uppercase tracking-[0.2em] text-gold">
            ReLuxury Admin
          </p>
          <h1 className="font-display text-4xl font-light text-foreground">
            Workshops &amp; Memberships
          </h1>
        </div>
        <Link
          className="inline-flex h-10 items-center gap-1.5 rounded-lg border border-gold/50 px-4 text-sm text-gold hover:bg-gold/10"
          target="_blank"
          to="/events"
        >
          View Storefront <ArrowRight className="h-4 w-4" />
        </Link>
      </div>

      <div
        className="inline-flex gap-1 rounded-xl border border-gold/15 p-1"
        role="tablist"
      >
        {tabButton("workshops", `Workshops & Bundles (${events.length})`)}
        {tabButton("memberships", `Memberships (${plans.length})`)}
      </div>

      {tab === "workshops" ? (
        <>
          <Card
            action={
              <Button
                className={goldButton}
                onClick={() => setWorkshopModal("new")}
              >
                <Plus /> New Workshop
              </Button>
            }
            subtitle="Create workshops first, then check two or more to bundle them."
            title="Workshops"
          >
            {selected.length >= MIN_BUNDLE_WORKSHOPS && (
              <div className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-gold/40 bg-gold/[0.06] px-4 py-3">
                <p className="text-sm text-foreground">
                  <span className="font-semibold text-gold">
                    {selected.length} selected
                  </span>{" "}
                  · {money(combined, { cents: true })} combined
                </p>
                <div className="flex gap-2">
                  <Button
                    className={goldButton}
                    onClick={() =>
                      setBundleDraft({
                        eventIds: selectedEvents.map((event) => event.id),
                        price: String(combined),
                        title: "",
                      })
                    }
                  >
                    Bundle Selected
                  </Button>
                  <Button
                    className={smallButton}
                    onClick={() => setSelected([])}
                    variant="outline"
                  >
                    Clear
                  </Button>
                </div>
              </div>
            )}

            {sorted.length === 0 ? (
              <p className="rounded-xl border border-dashed border-gold/15 py-10 text-center text-sm text-muted-foreground">
                No workshops yet. Click New Workshop to add the first one.
              </p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full min-w-[720px] text-sm">
                  <thead>
                    <tr className="text-left text-xs uppercase tracking-[0.15em] text-muted-foreground">
                      <th className="w-10 pb-3" />
                      <th className="pb-3 font-medium">Workshop</th>
                      <th className="pb-3 font-medium">Date &amp; Time</th>
                      <th className="pb-3 font-medium">Price</th>
                      <th className="pb-3 font-medium">Spots</th>
                      <th className="pb-3 text-right font-medium">Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {sorted.map((event) => {
                      const isSelected = selected.includes(event.id);
                      const taken = reservedSeats(event.registrations);
                      return (
                        <tr
                          className={cn(
                            "border-t border-gold/10",
                            isSelected && "bg-gold/[0.04]",
                            !event.isActive && "opacity-60"
                          )}
                          key={event.id}
                        >
                          <td className="py-3 pl-1">
                            <input
                              aria-label={`Select ${event.title}`}
                              checked={isSelected}
                              className="h-4 w-4 accent-[var(--gold)]"
                              onChange={() => toggle(event.id)}
                              type="checkbox"
                            />
                          </td>
                          <td className="py-3 pr-4 font-medium">
                            <Link
                              className="text-foreground hover:text-gold"
                              params={{ workshopId: event.id }}
                              to="/admin/workshops/$workshopId"
                            >
                              {event.title}
                            </Link>
                            {!event.isActive && (
                              <span className="ml-2 text-xs text-muted-foreground">
                                Hidden
                              </span>
                            )}
                          </td>
                          <td className="py-3 pr-4 text-muted-foreground">
                            {shortDate(event.startDate)} ·{" "}
                            {timeRange(event.startDate, event.endDate)}
                          </td>
                          <td className="py-3 pr-4">
                            {money(event.price, { cents: true })}
                          </td>
                          <td className="py-3 pr-4">
                            {event.capacity
                              ? `${Math.max(0, event.capacity - taken)} / ${event.capacity}`
                              : `${taken} booked`}
                          </td>
                          <td className="py-3 text-right">
                            <div className="inline-flex gap-2">
                              <Button
                                className={smallButton}
                                onClick={() => setWorkshopModal(event)}
                                variant="outline"
                              >
                                Edit
                              </Button>
                              <Button
                                className={deleteButton}
                                onClick={() => deleteWorkshop(event)}
                                variant="outline"
                              >
                                Delete
                              </Button>
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </Card>

          <Card
            action={
              <Button
                className={outlineButton}
                onClick={() =>
                  setBundleDraft({ eventIds: [], price: "", title: "" })
                }
                variant="outline"
              >
                <Plus /> New Bundle
              </Button>
            }
            subtitle="One-time multi-class passes built from existing workshops."
            title="Bundles"
          >
            {bundles.length === 0 ? (
              <p className="rounded-xl border border-dashed border-gold/15 py-10 text-center text-sm text-muted-foreground">
                No bundles yet. Check two workshops above and click Bundle
                Selected.
              </p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full min-w-[640px] text-sm">
                  <thead>
                    <tr className="text-left text-xs uppercase tracking-[0.15em] text-muted-foreground">
                      <th className="pb-3 font-medium">Bundle</th>
                      <th className="pb-3 font-medium">Included Dates</th>
                      <th className="pb-3 font-medium">Price</th>
                      <th className="pb-3 font-medium">Spots</th>
                      <th className="pb-3 text-right font-medium">Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {bundles.map((bundle) => (
                      <tr className="border-t border-gold/10" key={bundle.id}>
                        <td className="py-3 pr-4 font-medium text-foreground">
                          {bundle.title}
                          {!bundle.bookable && (
                            <span className="ml-2 text-xs text-muted-foreground">
                              Not on sale
                            </span>
                          )}
                        </td>
                        <td className="py-3 pr-4 text-muted-foreground">
                          {datesLabel(
                            bundle.items.map((item) => item.startDate)
                          )}
                        </td>
                        <td className="py-3 pr-4">{money(bundle.price)}</td>
                        <td className="py-3 pr-4">{bundle.spots ?? "Open"}</td>
                        <td className="py-3 text-right">
                          <div className="inline-flex gap-2">
                            <Button
                              className={smallButton}
                              onClick={() =>
                                setBundleDraft({
                                  eventIds: bundle.items.map(
                                    (item) => item.eventId
                                  ),
                                  id: bundle.id,
                                  price: String(bundle.price),
                                  title: bundle.title,
                                })
                              }
                              variant="outline"
                            >
                              Edit
                            </Button>
                            <Button
                              className={deleteButton}
                              onClick={() => deleteBundle(bundle)}
                              variant="outline"
                            >
                              Delete
                            </Button>
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Card>
        </>
      ) : (
        <Card
          action={
            <Button
              className={goldButton}
              onClick={() =>
                setPlanDraft({
                  creditsPerMonth: "2",
                  featured: false,
                  monthlyPrice: "",
                  name: "",
                  perks: ["fabric"],
                })
              }
            >
              <Plus /> New Plan
            </Button>
          }
          subtitle="Simple monthly credit plans billed automatically each month."
          title="Monthly Memberships"
        >
          {planData && !planData.stripeConfigured && (
            <p className="mb-4 rounded-lg border border-gold/15 bg-gold/[0.04] px-4 py-2 text-sm text-muted-foreground">
              Stripe is not connected in this environment. Plans save here and
              sync to Stripe once payments are enabled.
            </p>
          )}
          {plans.length === 0 ? (
            <p className="rounded-xl border border-dashed border-gold/15 py-10 text-center text-sm text-muted-foreground">
              No plans yet. Click New Plan to add one.
            </p>
          ) : (
            <div className="grid gap-4 md:grid-cols-2">
              {plans.map((plan) => {
                const perks = perksSummary(plan.perks);
                let status = "Active monthly plan";
                if (!plan.isActive) {
                  status = "Hidden from storefront";
                } else if (plan.featured) {
                  status = "Highlighted on storefront";
                }
                return (
                  <article
                    className="rounded-xl border border-gold/15 bg-gold/[0.03] p-5"
                    key={plan.id}
                  >
                    <div className="flex items-baseline justify-between gap-3">
                      <h3 className="font-display text-3xl text-foreground">
                        {plan.name}
                      </h3>
                      <p className="font-semibold text-gold">
                        {money(plan.monthlyPriceCents / 100)} / mo
                      </p>
                    </div>
                    <p className="mt-3 text-sm text-muted-foreground">
                      {plan.creditsPerMonth}{" "}
                      {plan.creditsPerMonth === 1 ? "credit" : "credits"} /
                      month{perks ? ` · ${perks}` : ""}
                    </p>
                    <div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-gold/10 pt-4">
                      <p className="text-sm text-muted-foreground">
                        {status}
                        {plan.activeMembers > 0 &&
                          ` · ${plan.activeMembers} member${plan.activeMembers === 1 ? "" : "s"}`}
                      </p>
                      <div className="flex gap-2">
                        <Button
                          className={smallButton}
                          onClick={() =>
                            setPlanDraft({
                              creditsPerMonth: String(plan.creditsPerMonth),
                              featured: plan.featured,
                              id: plan.id,
                              monthlyPrice: String(
                                plan.monthlyPriceCents / 100
                              ),
                              name: plan.name,
                              perks: plan.perks,
                            })
                          }
                          variant="outline"
                        >
                          Edit
                        </Button>
                        <Button
                          className={deleteButton}
                          onClick={() => deletePlan(plan)}
                          variant="outline"
                        >
                          Delete
                        </Button>
                      </div>
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </Card>
      )}

      {workshopModal !== null && (
        <WorkshopDialog
          editing={workshopModal}
          key={workshopModal === "new" ? "new" : workshopModal.id}
          onClose={() => setWorkshopModal(null)}
        />
      )}
      {bundleDraft && (
        <BundleDialog
          draft={bundleDraft}
          events={sorted}
          key={bundleDraft.id ?? "new-bundle"}
          onClose={() => {
            setBundleDraft(null);
            setSelected([]);
          }}
        />
      )}
      {planDraft && (
        <PlanDialog
          draft={planDraft}
          key={planDraft.id ?? "new-plan"}
          onClose={() => setPlanDraft(null)}
        />
      )}
    </div>
  );
}
