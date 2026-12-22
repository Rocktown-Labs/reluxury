import {
  getConfiguredAdminEmails,
  getMailTransportMode,
} from "@reluxury/auth/mail";
import { createDb, readBusinessContact } from "@reluxury/db";
import {
  categories,
  consignmentSettings,
  events,
  productImages,
  products,
  staffMembers,
  storeSettings,
} from "@reluxury/db/schema";
import { env } from "@reluxury/env/server";
import { createServerFn } from "@tanstack/react-start";
import { setResponseHeader } from "@tanstack/react-start/server";
import { and, eq, exists, gt, gte, inArray, sql } from "drizzle-orm";
import { z } from "zod";

import { requireDb } from "@/lib/db";
import type { AppDb } from "@/lib/db";
import {
  onboardingKey,
  onboardingProgress,
  onboardingStepId,
  parseOnboardingProgress,
  requireOnboardingAccess,
} from "@/lib/onboarding";
import type { OnboardingProgress, OnboardingStepId } from "@/lib/onboarding";
import { onboardingClips } from "@/lib/onboarding-clips";
import type { OnboardingClip } from "@/lib/onboarding-clips";
import {
  getStripeMode,
  getStripeWebhookSecret,
  isStripeConfigured,
} from "@/lib/stripe";
import { authMiddleware } from "@/middleware/auth";

async function readOwnerProgress(db: AppDb, staffIds: string[]) {
  const keys = staffIds.flatMap((id) =>
    onboardingStepId.options.map((step) => onboardingKey(id, step))
  );
  const rows = [];
  // D1 limits bind parameters per statement.
  for (let offset = 0; offset < keys.length; offset += 90) {
    rows.push(
      ...(await db
        .select({ key: storeSettings.key, value: storeSettings.value })
        .from(storeSettings)
        .where(inArray(storeSettings.key, keys.slice(offset, offset + 90))))
    );
  }
  return new Map(
    rows.map((row) => [row.key, parseOnboardingProgress(row.value)])
  );
}

async function readStoreSnapshot(db: AppDb) {
  const [contact, consignment, category, product, workshop, staff, shippo] =
    await Promise.all([
      readBusinessContact(createDb()),
      db.query.consignmentSettings.findFirst({
        columns: { commissionPercent: true, payoutTiming: true },
        where: eq(consignmentSettings.id, "default"),
      }),
      db.query.categories.findFirst({
        columns: { name: true },
        where: eq(categories.isActive, true),
      }),
      db
        .select({
          price: products.price,
          sizes: products.sizes,
          title: products.title,
        })
        .from(products)
        .innerJoin(categories, eq(products.categoryId, categories.id))
        .where(
          and(
            eq(products.isActive, true),
            eq(categories.isActive, true),
            gt(products.quantity, 0),
            gt(products.price, 0),
            exists(
              db
                .select({ id: productImages.id })
                .from(productImages)
                .where(eq(productImages.productId, products.id))
            )
          )
        )
        .orderBy(products.createdAt)
        .limit(1),
      db.query.events.findFirst({
        columns: { capacity: true, title: true },
        orderBy: events.startDate,
        where: and(
          eq(events.isActive, true),
          gte(events.startDate, new Date())
        ),
      }),
      db
        .select({ count: sql<number>`count(*)` })
        .from(staffMembers)
        .where(eq(staffMembers.isActive, true)),
      db.query.storeSettings.findFirst({
        columns: { id: true },
        where: and(
          eq(storeSettings.key, "shippo_api_key"),
          gt(sql<number>`length(${storeSettings.value})`, 0)
        ),
      }),
    ]);
  return {
    alertInbox: getConfiguredAdminEmails()[0] ?? null,
    category: category?.name ?? null,
    consignment: consignment ?? null,
    contact,
    mailMode: getMailTransportMode(),
    product: product[0] ?? null,
    shippoConfigured: Boolean(shippo),
    staffCount: staff[0]?.count ?? 0,
    stripeConfigured: isStripeConfigured() && Boolean(getStripeWebhookSecret()),
    stripeMode: getStripeMode(),
    workshop: workshop ?? null,
  };
}

interface OwnerProgress {
  id: string;
  name: string;
  email: string;
  steps: Record<OnboardingStepId, OnboardingProgress>;
}

export interface Onboarding {
  snapshot: Awaited<ReturnType<typeof readStoreSnapshot>>;
  clips: OnboardingClip[];
  ownStaffId: string;
  owners: OwnerProgress[];
}

export const getOnboarding = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .handler(async ({ context }): Promise<Onboarding> => {
    setResponseHeader("Cache-Control", "private, no-store");
    requireOnboardingAccess(context.session);
    const db = requireDb(createDb());
    const owners = await db.query.staffMembers.findMany({
      columns: { id: true },
      where: and(
        eq(staffMembers.isActive, true),
        eq(staffMembers.role, "owner")
      ),
      with: { user: { columns: { banned: true, email: true, name: true } } },
    });
    const activeOwners = owners.filter((owner) => owner.user.banned !== true);
    const [progress, snapshot, clips] = await Promise.all([
      readOwnerProgress(
        db,
        activeOwners.map((owner) => owner.id)
      ),
      readStoreSnapshot(db),
      env.ONBOARDING_MEDIA?.list().catch(() => null),
    ]);
    const availableKeys = new Set(
      clips?.objects.map((object: { key: string }) => object.key)
    );
    return {
      clips: onboardingClips.filter((item) =>
        availableKeys.has(`${item.key}.mp4`)
      ),
      ownStaffId: context.session?.staff?.id ?? "",
      owners: activeOwners.map((owner) => ({
        email: owner.user.email,
        id: owner.id,
        name: owner.user.name,
        steps: Object.fromEntries(
          onboardingStepId.options.map((step) => [
            step,
            progress.get(onboardingKey(owner.id, step)) ?? {},
          ])
        ) as Record<OnboardingStepId, OnboardingProgress>,
      })),
      snapshot,
    };
  });

export const saveOnboardingStep = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .inputValidator(
    z.object({ patch: onboardingProgress, step: onboardingStepId })
  )
  .handler(async ({ context, data }) => {
    setResponseHeader("Cache-Control", "private, no-store");
    requireOnboardingAccess(context.session, true);
    const staffId = context.session?.staff?.id;
    if (!staffId) {
      throw new Error("Forbidden");
    }
    const db = requireDb(createDb());
    const key = onboardingKey(staffId, data.step);
    const value = JSON.stringify(data.patch);
    const [row] = await db
      .insert(storeSettings)
      .values({ id: key, key, updatedAt: new Date(), value })
      .onConflictDoUpdate({
        set: {
          updatedAt: new Date(),
          value: sql`json_patch(${storeSettings.value}, ${value})`,
        },
        target: storeSettings.key,
      })
      .returning({ value: storeSettings.value });
    return parseOnboardingProgress(row.value);
  });
