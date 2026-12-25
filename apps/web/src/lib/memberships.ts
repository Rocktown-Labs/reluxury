import {
  memberSubscriptions,
  membershipCreditLedger,
  membershipPlans,
} from "@reluxury/db/schema";
import { and, desc, eq, inArray, sql } from "drizzle-orm";

import type { AppDb } from "@/lib/db";

// ── Pure helpers ───────────────────────────────────────────────────────────

export const MEMBERSHIP_PERKS = [
  { key: "fabric", label: "Fabric & equipment included" },
  { key: "open_studio", label: "Open studio access" },
  { key: "priority", label: "Priority booking" },
] as const;

export type MembershipPerk = (typeof MEMBERSHIP_PERKS)[number]["key"];

const PERK_KEYS = new Set<string>(MEMBERSHIP_PERKS.map((perk) => perk.key));

export const ACTIVE_MEMBERSHIP_STATUSES = ["active", "trialing"] as const;

export function isActiveMembershipStatus(status: string | null | undefined) {
  return status === "active" || status === "trialing";
}

export function parsePerks(json: string | null | undefined): MembershipPerk[] {
  if (!json) {
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(json);
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed.filter(
      (value): value is MembershipPerk =>
        typeof value === "string" && PERK_KEYS.has(value)
    );
  } catch {
    return [];
  }
}

export function perkLabel(perk: MembershipPerk): string {
  return MEMBERSHIP_PERKS.find((entry) => entry.key === perk)?.label ?? perk;
}

/**
 * Splits a bundle price across its workshops in whole cents so the order
 * items always add up to exactly the bundle total (Stripe amount checks use
 * cents). The last workshop absorbs the rounding remainder.
 */
export function apportionCents(totalCents: number, parts: number): number[] {
  if (!Number.isSafeInteger(totalCents) || totalCents < 0) {
    throw new Error("Invalid total");
  }
  if (!Number.isSafeInteger(parts) || parts < 1) {
    throw new Error("Invalid part count");
  }
  const base = Math.floor(totalCents / parts);
  const shares = Array.from({ length: parts }, () => base);
  shares[parts - 1] = totalCents - base * (parts - 1);
  return shares;
}

/**
 * A bundle reserves one seat in every included workshop, so its available
 * spots are the smallest remaining capacity. `null` means unlimited.
 */
export function bundleSpots(remaining: (number | null)[]): number | null {
  const limited = remaining.filter(
    (value): value is number => typeof value === "number"
  );
  if (limited.length === 0) {
    return remaining.length === 0 ? 0 : null;
  }
  return Math.max(0, Math.min(...limited));
}

export function slugify(value: string): string {
  return value
    .toLowerCase()
    .trim()
    .replaceAll(/[^a-z0-9]+/g, "-")
    .replaceAll(/^-+|-+$/g, "")
    .slice(0, 60);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object"
    ? (value as Record<string, unknown>)
    : null;
}

function idOf(value: unknown): string | null {
  if (typeof value === "string" && value) {
    return value;
  }
  const record = asRecord(value);
  return typeof record?.id === "string" && record.id ? record.id : null;
}

function stringMetadata(value: unknown): Record<string, string> {
  const record = asRecord(value);
  const out: Record<string, string> = {};
  if (!record) {
    return out;
  }
  for (const [key, entry] of Object.entries(record)) {
    if (typeof entry === "string") {
      out[key] = entry;
    }
  }
  return out;
}

function secondsToDate(value: unknown): Date | null {
  return typeof value === "number" && Number.isFinite(value)
    ? new Date(value * 1000)
    : null;
}

/**
 * Invoice → subscription id across Stripe API versions: older versions put it
 * on `invoice.subscription`; 2025+ versions move it under
 * `invoice.parent.subscription_details.subscription`.
 */
export function invoiceSubscriptionId(
  invoice: Record<string, unknown>
): string | null {
  const direct = idOf(invoice.subscription);
  if (direct) {
    return direct;
  }
  const details = asRecord(asRecord(invoice.parent)?.subscription_details);
  return idOf(details?.subscription);
}

export function invoiceMetadata(
  invoice: Record<string, unknown>
): Record<string, string> {
  const parentDetails = asRecord(
    asRecord(invoice.parent)?.subscription_details
  );
  const legacyDetails = asRecord(invoice.subscription_details);
  const line = asRecord(
    (asRecord(invoice.lines)?.data as unknown[] | undefined)?.[0]
  );
  return {
    ...stringMetadata(line?.metadata),
    ...stringMetadata(legacyDetails?.metadata),
    ...stringMetadata(parentDetails?.metadata),
  };
}

export function invoicePeriod(invoice: Record<string, unknown>): {
  end: Date | null;
  start: Date | null;
} {
  const line = asRecord(
    (asRecord(invoice.lines)?.data as unknown[] | undefined)?.[0]
  );
  const period = asRecord(line?.period);
  return {
    end: secondsToDate(period?.end) ?? secondsToDate(invoice.period_end),
    start: secondsToDate(period?.start) ?? secondsToDate(invoice.period_start),
  };
}

/** Only real billing cycles grant credits; prorations and manual invoices don't. */
export function invoiceGrantsCredits(
  invoice: Record<string, unknown>
): boolean {
  return (
    invoice.billing_reason === "subscription_create" ||
    invoice.billing_reason === "subscription_cycle"
  );
}

export function subscriptionSnapshot(subscription: Record<string, unknown>): {
  end: Date | null;
  metadata: Record<string, string>;
  priceId: string | null;
  start: Date | null;
  status: string;
} {
  const item = asRecord(
    (asRecord(subscription.items)?.data as unknown[] | undefined)?.[0]
  );
  return {
    // Stripe 2025+ moved current_period_* from the subscription to its items.
    end:
      secondsToDate(subscription.current_period_end) ??
      secondsToDate(item?.current_period_end),
    metadata: stringMetadata(subscription.metadata),
    priceId: idOf(asRecord(item?.price)?.id ?? item?.price),
    start:
      secondsToDate(subscription.current_period_start) ??
      secondsToDate(item?.current_period_start),
    status: typeof subscription.status === "string" ? subscription.status : "",
  };
}

// ── Database helpers ───────────────────────────────────────────────────────

export async function creditBalance(db: AppDb, userId: string) {
  const [row] = await db
    .select({
      balance: sql<number>`coalesce(sum(${membershipCreditLedger.delta}), 0)`,
    })
    .from(membershipCreditLedger)
    .where(eq(membershipCreditLedger.userId, userId));
  return Number(row?.balance ?? 0);
}

export async function activeMembershipForUser(db: AppDb, userId: string) {
  const [row] = await db
    .select({
      currentPeriodEnd: memberSubscriptions.currentPeriodEnd,
      id: memberSubscriptions.id,
      planId: memberSubscriptions.planId,
      planName: membershipPlans.name,
      status: memberSubscriptions.status,
    })
    .from(memberSubscriptions)
    .leftJoin(
      membershipPlans,
      eq(memberSubscriptions.planId, membershipPlans.id)
    )
    .where(
      and(
        eq(memberSubscriptions.userId, userId),
        inArray(memberSubscriptions.status, [...ACTIVE_MEMBERSHIP_STATUSES])
      )
    )
    .orderBy(desc(memberSubscriptions.createdAt))
    .limit(1);
  return row ?? null;
}

async function ensureSubscriptionRow(
  db: AppDb,
  input: {
    metadata: Record<string, string>;
    status?: string;
    stripeSubscriptionId: string;
  }
) {
  const existing = await db.query.memberSubscriptions.findFirst({
    where: eq(
      memberSubscriptions.stripeSubscriptionId,
      input.stripeSubscriptionId
    ),
  });
  if (existing) {
    return existing;
  }
  const { planId, userId } = input.metadata;
  if (input.metadata.kind !== "membership" || !userId) {
    return null;
  }
  const plan = planId
    ? await db.query.membershipPlans.findFirst({
        where: eq(membershipPlans.id, planId),
      })
    : null;
  await db
    .insert(memberSubscriptions)
    .values({
      id: crypto.randomUUID(),
      planId: plan?.id ?? null,
      status: input.status ?? "incomplete",
      stripeSubscriptionId: input.stripeSubscriptionId,
      userId,
    })
    .onConflictDoNothing();
  return (
    (await db.query.memberSubscriptions.findFirst({
      where: eq(
        memberSubscriptions.stripeSubscriptionId,
        input.stripeSubscriptionId
      ),
    })) ?? null
  );
}

/**
 * Handles membership Stripe events. Returns true when the event belonged to
 * the membership flow, so the caller skips order processing.
 */
// oxlint-disable-next-line eslint/complexity -- one switch over the Stripe membership event types
export async function processMembershipEvent(
  db: AppDb,
  event: { data: { object: Record<string, unknown> }; type: string }
): Promise<boolean> {
  const { object } = event.data;
  switch (event.type) {
    case "checkout.session.completed": {
      const metadata = stringMetadata(object.metadata);
      if (object.mode !== "subscription" || metadata.kind !== "membership") {
        return false;
      }
      const subscriptionId = idOf(object.subscription);
      if (subscriptionId) {
        const row = await ensureSubscriptionRow(db, {
          metadata,
          status: object.payment_status === "paid" ? "active" : "incomplete",
          stripeSubscriptionId: subscriptionId,
        });
        if (
          row &&
          object.payment_status === "paid" &&
          row.status === "incomplete"
        ) {
          await db
            .update(memberSubscriptions)
            .set({ status: "active" })
            .where(eq(memberSubscriptions.id, row.id));
        }
      }
      return true;
    }
    case "invoice.paid": {
      const subscriptionId = invoiceSubscriptionId(object);
      const invoiceId = idOf(object.id);
      if (!subscriptionId || !invoiceId) {
        return false;
      }
      const row = await ensureSubscriptionRow(db, {
        metadata: invoiceMetadata(object),
        status: "active",
        stripeSubscriptionId: subscriptionId,
      });
      if (!row) {
        return false;
      }
      const period = invoicePeriod(object);
      await db
        .update(memberSubscriptions)
        .set({
          currentPeriodEnd: period.end ?? row.currentPeriodEnd,
          currentPeriodStart: period.start ?? row.currentPeriodStart,
          // A late invoice.paid must never revive a canceled subscription.
          status: row.status === "canceled" ? row.status : "active",
        })
        .where(eq(memberSubscriptions.id, row.id));
      if (
        !invoiceGrantsCredits(object) ||
        !row.planId ||
        row.status === "canceled"
      ) {
        return true;
      }
      const plan = await db.query.membershipPlans.findFirst({
        where: eq(membershipPlans.id, row.planId),
      });
      if (!plan || plan.creditsPerMonth <= 0) {
        return true;
      }
      // The unique stripe_invoice_id index makes webhook retries a no-op.
      await db
        .insert(membershipCreditLedger)
        .values({
          delta: plan.creditsPerMonth,
          id: crypto.randomUUID(),
          stripeInvoiceId: invoiceId,
          subscriptionId: row.id,
          userId: row.userId,
        })
        .onConflictDoNothing();
      return true;
    }
    case "customer.subscription.created":
    case "customer.subscription.updated":
    case "customer.subscription.deleted": {
      const subscriptionId = idOf(object.id);
      if (!subscriptionId) {
        return false;
      }
      const snapshot = subscriptionSnapshot(object);
      const row = await ensureSubscriptionRow(db, {
        metadata: snapshot.metadata,
        status: snapshot.status,
        stripeSubscriptionId: subscriptionId,
      });
      if (!row) {
        return false;
      }
      const plan = snapshot.priceId
        ? await db.query.membershipPlans.findFirst({
            where: eq(membershipPlans.stripePriceId, snapshot.priceId),
          })
        : null;
      await db
        .update(memberSubscriptions)
        .set({
          currentPeriodEnd: snapshot.end ?? row.currentPeriodEnd,
          currentPeriodStart: snapshot.start ?? row.currentPeriodStart,
          planId: plan?.id ?? row.planId,
          status:
            event.type === "customer.subscription.deleted"
              ? "canceled"
              : snapshot.status || row.status,
        })
        .where(eq(memberSubscriptions.id, row.id));
      return true;
    }
    default: {
      return false;
    }
  }
}
