import type { AuthDb } from "@reluxury/auth/otp";
import { resolveStripeCustomerForCheckout } from "@reluxury/auth/stripe";
import { createDb } from "@reluxury/db";
import {
  eventRegistrations,
  events,
  memberSubscriptions,
  membershipCreditLedger,
  membershipPlans,
  workshopBundleItems,
  workshopBundles,
} from "@reluxury/db/schema";
import { createServerFn } from "@tanstack/react-start";
import { and, asc, count, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";

import { auditAction } from "@/lib/audit";
import { requireDb, runBatch } from "@/lib/db";
import type { AppDb } from "@/lib/db";
import {
  ACTIVE_MEMBERSHIP_STATUSES,
  MEMBERSHIP_PERKS,
  MEMBERSHIP_PERK_KEYS,
  MIN_BUNDLE_WORKSHOPS,
  activeMembershipForUser,
  bundleSpots,
  creditBalance,
  parsePerks,
  slugify,
} from "@/lib/memberships";
import { requireStaffPermission } from "@/lib/staff-auth";
import {
  archiveStripeProduct,
  createStripeBillingPortalSession,
  createStripeMonthlyPrice,
  createStripeSubscriptionCheckoutSession,
  deactivateStripePrice,
  getStripeAppUrl,
  isStripeConfigured,
  retrieveStripePrice,
  StripeRequestError,
  upsertStripeMembershipProduct,
} from "@/lib/stripe";
import { authMiddleware } from "@/middleware/auth";

type PlanRow = typeof membershipPlans.$inferSelect;

const remainingSeatsSql = sql<
  number | null
>`case when ${events.capacity} is null then null else max(0, ${events.capacity} - (select coalesce(sum(${eventRegistrations.seats}),0) from ${eventRegistrations} where ${eventRegistrations.eventId}="events"."id" and ${eventRegistrations.status}<>'cancelled')) end`;

function publicPlan(plan: PlanRow) {
  return {
    creditsPerMonth: plan.creditsPerMonth,
    featured: plan.featured,
    id: plan.id,
    isActive: plan.isActive,
    monthlyPriceCents: plan.monthlyPriceCents,
    name: plan.name,
    perks: parsePerks(plan.perksJson),
    slug: plan.slug,
    stripeSynced: Boolean(plan.stripePriceId),
  };
}

export type WorkshopBundleView = Awaited<
  ReturnType<typeof loadBundles>
>[number];
export type AdminMembershipPlan = ReturnType<typeof publicPlan> & {
  activeMembers: number;
};

async function loadBundles(db: AppDb, options: { includeInactive: boolean }) {
  const bundles = await db.query.workshopBundles.findMany({
    orderBy: [asc(workshopBundles.createdAt)],
    where: options.includeInactive
      ? undefined
      : eq(workshopBundles.isActive, true),
  });
  if (bundles.length === 0) {
    return [];
  }
  const items = await db
    .select({
      bundleId: workshopBundleItems.bundleId,
      eventId: events.id,
      isActive: events.isActive,
      price: events.price,
      remaining: remainingSeatsSql,
      slug: events.slug,
      sortOrder: workshopBundleItems.sortOrder,
      startDate: events.startDate,
      title: events.title,
    })
    .from(workshopBundleItems)
    .innerJoin(events, eq(workshopBundleItems.eventId, events.id))
    .where(
      inArray(
        workshopBundleItems.bundleId,
        bundles.map((bundle) => bundle.id)
      )
    )
    .orderBy(asc(workshopBundleItems.sortOrder), asc(events.startDate));
  const now = Date.now();
  return bundles.map((bundle) => {
    const included = items.filter((item) => item.bundleId === bundle.id);
    const bookable =
      bundle.isActive &&
      included.length >= MIN_BUNDLE_WORKSHOPS &&
      included.every((item) => item.isActive && item.startDate.getTime() > now);
    return {
      bookable,
      id: bundle.id,
      isActive: bundle.isActive,
      items: included.map((item) => ({
        eventId: item.eventId,
        price: item.price,
        remaining: item.remaining,
        slug: item.slug,
        startDate: item.startDate,
        title: item.title,
      })),
      price: bundle.price,
      slug: bundle.slug,
      spots: bookable ? bundleSpots(included.map((item) => item.remaining)) : 0,
      title: bundle.title,
    };
  });
}

// ── Public ────────────────────────────────────────────────────────────────

export const getWorkshopOffers = createServerFn({ method: "GET" }).handler(
  async () => {
    const db = requireDb(createDb());
    const [bundles, plans] = await Promise.all([
      loadBundles(db, { includeInactive: false }),
      db.query.membershipPlans.findMany({
        orderBy: [asc(membershipPlans.monthlyPriceCents)],
        where: eq(membershipPlans.isActive, true),
      }),
    ]);
    return {
      bundles: bundles.filter((bundle) => bundle.bookable),
      plans: plans.map(publicPlan),
    };
  }
);

export const getMyMembership = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .handler(async ({ context }) => {
    const userId = context.session?.user.id;
    if (!userId) {
      return { signedIn: false as const };
    }
    const db = requireDb(createDb());
    const [membership, credits, seats] = await Promise.all([
      activeMembershipForUser(db, userId),
      creditBalance(db, userId),
      db
        .select({ eventId: eventRegistrations.eventId })
        .from(eventRegistrations)
        .where(
          and(
            eq(eventRegistrations.userId, userId),
            inArray(eventRegistrations.status, [
              "pending_payment",
              "registered",
              "attended",
            ])
          )
        ),
    ]);
    return {
      active: Boolean(membership),
      credits: membership ? Math.max(0, credits) : 0,
      periodEnd: membership?.currentPeriodEnd ?? null,
      planId: membership?.planId ?? null,
      planName: membership?.planName ?? null,
      registeredEventIds: [...new Set(seats.map((seat) => seat.eventId))],
      signedIn: true as const,
    };
  });

/**
 * Books one seat with one membership credit. The registration and the -1
 * ledger entry run in a single D1 batch: reserve_seats aborts on a full
 * workshop and prevent_negative_credits aborts on an empty balance, so the
 * seat and the credit always move together.
 */
export const bookWorkshopWithCredit = createServerFn({ method: "POST" })
  .inputValidator(z.object({ eventId: z.string().min(1) }))
  .middleware([authMiddleware])
  .handler(async ({ context, data }) => {
    const userId = context.session?.user.id;
    if (!userId) {
      throw new Error("Sign in to book with a credit");
    }
    const db = requireDb(createDb());
    const membership = await activeMembershipForUser(db, userId);
    if (!membership) {
      throw new Error("An active membership is required to use credits");
    }
    const event = await db.query.events.findFirst({
      where: and(eq(events.id, data.eventId), eq(events.isActive, true)),
    });
    if (!event || event.startDate.getTime() <= Date.now()) {
      throw new Error("This workshop is no longer available");
    }
    const existing = await db.query.eventRegistrations.findFirst({
      where: and(
        eq(eventRegistrations.eventId, event.id),
        eq(eventRegistrations.userId, userId),
        inArray(eventRegistrations.status, ["pending_payment", "registered"])
      ),
    });
    if (existing) {
      throw new Error("You already have a seat in this workshop");
    }
    const registrationId = crypto.randomUUID();
    try {
      // insert().select() maps columns by schema order, so the selects
      // below list them alphabetically like the schema does.
      // Both inserts are conditional so a double click or second tab cannot
      // book twice: the seat is only added when the member has no live seat,
      // and the credit is only spent when that seat was actually added.
      await runBatch(db, [
        db.insert(eventRegistrations).select(sql`
          select cast(unixepoch('subsecond') * 1000 as integer) as created_at,
            ${event.id} as event_id, ${registrationId} as id,
            'Booked with membership credit' as notes, null as order_id,
            'waived' as payment_status, 1 as seats, 'registered' as status,
            ${userId} as user_id
          where not exists (
            select 1 from event_registrations
            where event_id = ${event.id} and user_id = ${userId}
              and status in ('pending_payment', 'registered')
          )
        `),
        db.insert(membershipCreditLedger).select(sql`
          select cast(unixepoch('subsecond') * 1000 as integer) as created_at,
            -1 as delta, ${registrationId} as event_registration_id,
            ${crypto.randomUUID()} as id, null as stripe_invoice_id,
            ${membership.id} as subscription_id, ${userId} as user_id
          where exists (
            select 1 from event_registrations where id = ${registrationId}
          )
        `),
      ]);
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      if (message.includes("Not enough credits")) {
        throw new Error("You have no credits left this month", {
          cause: error,
        });
      }
      if (message.includes("Workshop unavailable")) {
        throw new Error("This workshop is full", { cause: error });
      }
      throw new Error("Could not book this workshop", { cause: error });
    }
    const booked = await db.query.eventRegistrations.findFirst({
      where: eq(eventRegistrations.id, registrationId),
    });
    if (!booked) {
      throw new Error("You already have a seat in this workshop");
    }
    return {
      credits: Math.max(0, await creditBalance(db, userId)),
      registrationId,
    };
  });

async function syncPlanWithStripe(db: AppDb, plan: PlanRow): Promise<PlanRow> {
  if (!isStripeConfigured()) {
    return plan;
  }
  const product = await upsertStripeMembershipProduct({
    name: plan.name,
    planId: plan.id,
    productId: plan.stripeProductId,
  });
  let priceId = plan.stripePriceId;
  let oldPriceExists = Boolean(priceId);
  if (priceId) {
    // Only a missing Price means we need a new one; other failures surface
    // as a sync error instead of churning Prices.
    const current = await retrieveStripePrice(priceId).catch((error) => {
      if (error instanceof StripeRequestError && error.status === 404) {
        oldPriceExists = false;
        return null;
      }
      throw error;
    });
    const stale =
      !current ||
      current.product !== product.id ||
      current.unit_amount !== plan.monthlyPriceCents ||
      current.recurring?.interval !== "month";
    if (stale) {
      priceId = null;
    }
  }
  if (!priceId) {
    const price = await createStripeMonthlyPrice({
      amountCents: plan.monthlyPriceCents,
      planId: plan.id,
      previousPriceId: plan.stripePriceId,
      productId: product.id,
    });
    priceId = price.id;
  }
  const [updated] = await db
    .update(membershipPlans)
    .set({ stripePriceId: priceId, stripeProductId: product.id })
    .where(eq(membershipPlans.id, plan.id))
    .returning();
  // Existing subscribers stay on their old Price until they change plans;
  // deactivating it only stops new checkouts. Done after the new id is saved
  // so the plan never points at an inactive Price.
  if (
    updated &&
    oldPriceExists &&
    plan.stripePriceId &&
    plan.stripePriceId !== priceId
  ) {
    await deactivateStripePrice(plan.stripePriceId).catch((error) => {
      console.error("Could not deactivate old membership price", error);
    });
  }
  return updated ?? plan;
}

export const startMembershipCheckout = createServerFn({ method: "POST" })
  .inputValidator(
    z.object({ checkoutKey: z.string().uuid(), planId: z.string().min(1) })
  )
  .middleware([authMiddleware])
  .handler(async ({ context, data }) => {
    const userId = context.session?.user.id;
    if (!userId) {
      throw new Error("Sign in to subscribe");
    }
    if (!isStripeConfigured()) {
      throw new Error("Memberships are not available in this environment yet");
    }
    const db = requireDb(createDb());
    const authDb = db as unknown as AuthDb;
    const customerId = await resolveStripeCustomerForCheckout(authDb, userId);
    if (!customerId) {
      throw new Error("Could not prepare billing for your account");
    }
    if (await activeMembershipForUser(db, userId)) {
      const portal = await createStripeBillingPortalSession({
        customerId,
        returnUrl: `${getStripeAppUrl()}/events#memberships`,
      });
      return { url: portal.url };
    }
    const found = await db.query.membershipPlans.findFirst({
      where: and(
        eq(membershipPlans.id, data.planId),
        eq(membershipPlans.isActive, true)
      ),
    });
    if (!found) {
      throw new Error("This plan is no longer available");
    }
    const plan = found.stripePriceId
      ? found
      : await syncPlanWithStripe(db, found);
    if (!plan.stripePriceId) {
      throw new Error("This plan is not ready for billing yet");
    }
    const session = await createStripeSubscriptionCheckoutSession({
      appUrl: getStripeAppUrl(),
      customerId,
      idempotencyKey: `membership-checkout:${userId}:${plan.id}:${data.checkoutKey}`,
      planId: plan.id,
      priceId: plan.stripePriceId,
      userId,
    });
    if (!session.url) {
      throw new Error("Stripe Checkout did not return a payment URL");
    }
    return { url: session.url };
  });

export const openMembershipBillingPortal = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .handler(async ({ context }) => {
    const userId = context.session?.user.id;
    if (!userId) {
      throw new Error("Sign in to manage your membership");
    }
    if (!isStripeConfigured()) {
      throw new Error("Billing is not available in this environment");
    }
    const db = requireDb(createDb());
    const customerId = await resolveStripeCustomerForCheckout(
      db as unknown as AuthDb,
      userId
    );
    if (!customerId) {
      throw new Error("No billing account found");
    }
    const portal = await createStripeBillingPortalSession({
      customerId,
      returnUrl: `${getStripeAppUrl()}/events#memberships`,
    });
    return { url: portal.url };
  });

// ── Admin: bundles ────────────────────────────────────────────────────────

export const adminGetWorkshopBundles = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .handler(async ({ context }) => {
    requireStaffPermission(context, "workshops.manage");
    return loadBundles(requireDb(createDb()), { includeInactive: true });
  });

export const adminSaveWorkshopBundleInput = z.object({
  eventIds: z.array(z.string().min(1)).min(MIN_BUNDLE_WORKSHOPS).max(20),
  id: z.string().optional(),
  isActive: z.boolean().optional(),
  price: z.number().min(0).max(100_000),
  title: z.string().trim().min(1).max(120),
});

export const adminSaveWorkshopBundle = createServerFn({ method: "POST" })
  .inputValidator(adminSaveWorkshopBundleInput)
  .middleware([authMiddleware])
  .handler(async ({ context, data }) => {
    requireStaffPermission(context, "workshops.manage");
    const db = requireDb(createDb());
    const eventIds = [...new Set<string>(data.eventIds)];
    if (eventIds.length < MIN_BUNDLE_WORKSHOPS) {
      throw new Error(
        `Pick at least ${MIN_BUNDLE_WORKSHOPS} workshops to bundle`
      );
    }
    const found = await db
      .select({ id: events.id })
      .from(events)
      .where(inArray(events.id, eventIds));
    if (found.length !== eventIds.length) {
      throw new Error("One of the selected workshops no longer exists");
    }
    const id = data.id ?? crypto.randomUUID();
    const price = Math.round(data.price * 100) / 100;
    const statements = [];
    if (data.id) {
      const existingBundle = await db.query.workshopBundles.findFirst({
        where: eq(workshopBundles.id, data.id),
      });
      if (!existingBundle) {
        throw new Error("Bundle not found");
      }
      statements.push(
        db
          .update(workshopBundles)
          .set({
            ...(data.isActive === undefined ? {} : { isActive: data.isActive }),
            price,
            title: data.title,
          })
          .where(eq(workshopBundles.id, id)),
        db
          .delete(workshopBundleItems)
          .where(eq(workshopBundleItems.bundleId, id))
      );
    } else {
      statements.push(
        db.insert(workshopBundles).values({
          id,
          isActive: data.isActive ?? true,
          price,
          slug: `${slugify(data.title) || "bundle"}-${id.slice(0, 6)}`,
          title: data.title,
        })
      );
    }
    for (const [sortOrder, eventId] of eventIds.entries()) {
      statements.push(
        db
          .insert(workshopBundleItems)
          .values({ bundleId: id, eventId, sortOrder })
      );
    }
    await runBatch(db, statements);
    await auditAction({
      action: data.id ? "bundle.updated" : "bundle.created",
      actorUserId: context.session?.user.id,
      details: { eventIds, price },
      entityId: id,
      entityType: "workshop_bundle",
    });
    return { id };
  });

export const adminDeleteWorkshopBundleInput = z.object({
  id: z.string().min(1),
});

export const adminDeleteWorkshopBundle = createServerFn({ method: "POST" })
  .inputValidator(adminDeleteWorkshopBundleInput)
  .middleware([authMiddleware])
  .handler(async ({ context, data }) => {
    requireStaffPermission(context, "workshops.manage");
    const db = requireDb(createDb());
    await db.delete(workshopBundles).where(eq(workshopBundles.id, data.id));
    await auditAction({
      action: "bundle.deleted",
      actorUserId: context.session?.user.id,
      entityId: data.id,
      entityType: "workshop_bundle",
    });
    return { success: true };
  });

// ── Admin: membership plans ───────────────────────────────────────────────

export const adminGetMembershipPlans = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .handler(async ({ context }) => {
    requireStaffPermission(context, "workshops.manage");
    const db = requireDb(createDb());
    const [plans, counts] = await Promise.all([
      db.query.membershipPlans.findMany({
        orderBy: [asc(membershipPlans.monthlyPriceCents)],
      }),
      db
        .select({ planId: memberSubscriptions.planId, total: count() })
        .from(memberSubscriptions)
        .where(
          inArray(memberSubscriptions.status, [...ACTIVE_MEMBERSHIP_STATUSES])
        )
        .groupBy(memberSubscriptions.planId),
    ]);
    return {
      perks: MEMBERSHIP_PERKS.map((perk) => ({ ...perk })),
      plans: plans.map((plan) => ({
        ...publicPlan(plan),
        activeMembers:
          counts.find((entry) => entry.planId === plan.id)?.total ?? 0,
      })),
      stripeConfigured: isStripeConfigured(),
    };
  });

export const adminSaveMembershipPlan = createServerFn({ method: "POST" })
  .inputValidator(
    z.object({
      creditsPerMonth: z.number().int().min(0).max(100),
      featured: z.boolean().default(false),
      id: z.string().optional(),
      isActive: z.boolean().optional(),
      monthlyPrice: z.number().min(1).max(10_000),
      name: z.string().trim().min(1).max(60),
      perks: z
        .array(z.enum(MEMBERSHIP_PERK_KEYS))
        .max(MEMBERSHIP_PERK_KEYS.length),
    })
  )
  .middleware([authMiddleware])
  .handler(async ({ context, data }) => {
    requireStaffPermission(context, "workshops.manage");
    const db = requireDb(createDb());
    const id = data.id ?? crypto.randomUUID();
    const values = {
      creditsPerMonth: data.creditsPerMonth,
      featured: data.featured,
      // Editing a hidden plan keeps it hidden unless isActive is sent.
      ...(data.isActive === undefined && data.id
        ? {}
        : { isActive: data.isActive ?? true }),
      monthlyPriceCents: Math.round(data.monthlyPrice * 100),
      name: data.name,
      perksJson: JSON.stringify([...new Set(data.perks)]),
    };
    const [saved] = data.id
      ? await db
          .update(membershipPlans)
          .set(values)
          .where(eq(membershipPlans.id, id))
          .returning()
      : await db
          .insert(membershipPlans)
          .values({
            ...values,
            id,
            slug: `${slugify(data.name) || "plan"}-${id.slice(0, 6)}`,
          })
          .returning();
    if (!saved) {
      throw new Error("Plan not found");
    }
    let stripeError: string | null = null;
    let synced = saved;
    try {
      synced = await syncPlanWithStripe(db, saved);
    } catch (error) {
      console.error("Membership plan Stripe sync failed", error);
      stripeError =
        error instanceof Error ? error.message : "Stripe sync failed";
    }
    await auditAction({
      action: data.id ? "membership_plan.updated" : "membership_plan.created",
      actorUserId: context.session?.user.id,
      details: {
        creditsPerMonth: values.creditsPerMonth,
        monthlyPriceCents: values.monthlyPriceCents,
        stripePriceId: synced.stripePriceId,
      },
      entityId: id,
      entityType: "membership_plan",
    });
    return {
      id,
      stripeConfigured: isStripeConfigured(),
      stripeError,
      stripeSynced: Boolean(synced.stripePriceId) && !stripeError,
    };
  });

export const adminDeleteMembershipPlan = createServerFn({ method: "POST" })
  .inputValidator(z.object({ id: z.string().min(1) }))
  .middleware([authMiddleware])
  .handler(async ({ context, data }) => {
    requireStaffPermission(context, "workshops.manage");
    const db = requireDb(createDb());
    const plan = await db.query.membershipPlans.findFirst({
      where: eq(membershipPlans.id, data.id),
    });
    if (!plan) {
      return { archived: false, deleted: false };
    }
    const [subscribers] = await db
      .select({ total: count() })
      .from(memberSubscriptions)
      .where(eq(memberSubscriptions.planId, plan.id));
    // Plans with subscription history are hidden instead of deleted so
    // renewals keep resolving their credit amount.
    const keep = (subscribers?.total ?? 0) > 0;
    await (keep
      ? db
          .update(membershipPlans)
          .set({ isActive: false })
          .where(eq(membershipPlans.id, plan.id))
      : db.delete(membershipPlans).where(eq(membershipPlans.id, plan.id)));
    if (plan.stripeProductId && isStripeConfigured() && !keep) {
      await archiveStripeProduct(plan.stripeProductId).catch((error) => {
        console.error("Could not archive membership product", error);
      });
    }
    await auditAction({
      action: keep ? "membership_plan.archived" : "membership_plan.deleted",
      actorUserId: context.session?.user.id,
      entityId: plan.id,
      entityType: "membership_plan",
    });
    return { archived: keep, deleted: !keep };
  });
