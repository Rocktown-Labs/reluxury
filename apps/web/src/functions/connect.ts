/* oxlint-disable complexity */
import { createDb } from "@reluxury/db";
import { connectPayouts, connectSellers } from "@reluxury/db/schema";
import { createServerFn } from "@tanstack/react-start";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";

import { auditAction } from "@/lib/audit";
import {
  findSellerForPayout,
  normalizeSellerEmail,
  sellerPayoutsReady,
  syncSellerAccountFromStripe,
  upsertSellerFromStripeAccount,
} from "@/lib/connect";
import {
  CONNECT_MANUAL_REVIEW_MARKER,
  payoutNeedsManualReview,
} from "@/lib/connect-shared";
import { requireDb } from "@/lib/db";
import type { AppDb } from "@/lib/db";
import { requireStaffPermission } from "@/lib/staff-auth";
import {
  assertConnectTestMode,
  createStripeAccountLink,
  createStripeConnectAccount,
  createStripeTransfer,
  getStripeAppUrl,
  getStripeMode,
  isConnectTestMode,
  isDefinitiveStripeRejection,
  retrieveStripeConnectAccount,
} from "@/lib/stripe";
import { authMiddleware } from "@/middleware/auth";

function connectUrl(path: string): string {
  return `${getStripeAppUrl().replace(/\/+$/, "")}${path}`;
}

async function createSellerOnboardingLink(
  db: AppDb,
  input: { email: string; name: string }
) {
  const email = normalizeSellerEmail(input.email);
  if (!email) {
    throw new Error("Seller email is required");
  }
  const name = input.name.trim() || email;
  const existing = await db.query.connectSellers.findFirst({
    where: eq(connectSellers.email, email),
  });
  const account = existing?.stripeAccountId
    ? await retrieveStripeConnectAccount(existing.stripeAccountId)
    : await createStripeConnectAccount({
        email,
        idempotencyKey: `connect-account-${email}`,
        name,
      });
  const seller = await upsertSellerFromStripeAccount(db, {
    account,
    email,
    name,
  });
  const link = await createStripeAccountLink({
    account: account.id,
    refreshUrl: connectUrl("/seller?refresh=1"),
    returnUrl: connectUrl("/seller?returned=1"),
  });
  return { linkUrl: link.url, seller };
}

/** Return Connect sellers and payout ledger for staff with payouts.manage. */
export const adminGetConnectOverview = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .handler(async ({ context }) => {
    requireStaffPermission(context, "payouts.manage");
    const db = requireDb(createDb());
    const [sellers, payouts] = await Promise.all([
      db.query.connectSellers.findMany({
        orderBy: [desc(connectSellers.createdAt)],
      }),
      db.query.connectPayouts.findMany({
        orderBy: [desc(connectPayouts.createdAt)],
      }),
    ]);
    return {
      connectEnabled: isConnectTestMode(),
      mode: getStripeMode(),
      payouts,
      sellers,
    };
  });

export const adminStartSellerOnboarding = createServerFn({ method: "POST" })
  .inputValidator(
    z.object({
      email: z.string().trim().email(),
      name: z.string().trim().min(1).max(120),
    })
  )
  .middleware([authMiddleware])
  .handler(async ({ context, data }) => {
    requireStaffPermission(context, "payouts.manage");
    assertConnectTestMode();
    const db = requireDb(createDb());
    const result = await createSellerOnboardingLink(db, {
      email: data.email,
      name: data.name,
    });
    await auditAction({
      action: "connect.seller_onboarding_started",
      actorUserId: context.session?.user.id ?? null,
      details: {
        onboardingStatus: result.seller.onboardingStatus,
        sellerId: result.seller.id,
      },
      entityId: result.seller.id,
      entityType: "connect_seller",
    });
    return result;
  });

export const adminRefreshSellerStatus = createServerFn({ method: "POST" })
  .inputValidator(z.object({ sellerId: z.string().min(1) }))
  .middleware([authMiddleware])
  .handler(async ({ context, data }) => {
    requireStaffPermission(context, "payouts.manage");
    assertConnectTestMode();
    const db = requireDb(createDb());
    const seller = await db.query.connectSellers.findFirst({
      where: eq(connectSellers.id, data.sellerId),
    });
    if (!seller) {
      throw new Error("Seller not found");
    }
    if (!seller.stripeAccountId) {
      throw new Error("Seller has not started Stripe onboarding");
    }
    const account = await retrieveStripeConnectAccount(seller.stripeAccountId);
    const updated = await syncSellerAccountFromStripe(db, account);
    if (!updated) {
      throw new Error("Seller could not be synced");
    }
    return { seller: updated };
  });

export const adminPaySellerPayout = createServerFn({ method: "POST" })
  .inputValidator(z.object({ payoutId: z.string().min(1) }))
  .middleware([authMiddleware])
  .handler(async ({ context, data }) => {
    requireStaffPermission(context, "payouts.manage");
    assertConnectTestMode();
    const db = requireDb(createDb());
    const payout = await db.query.connectPayouts.findFirst({
      where: eq(connectPayouts.id, data.payoutId),
    });
    if (!payout) {
      throw new Error("Payout not found");
    }
    if (payout.status === "paid") {
      return { alreadyPaid: true, payout };
    }
    if (payout.status !== "eligible" && payout.status !== "processing") {
      throw new Error(
        `Payout is not eligible for payment (status: ${payout.status})`
      );
    }
    if (payout.amountCents <= 0) {
      throw new Error("Payout amount must be greater than zero");
    }
    if (payoutNeedsManualReview(payout.statusReason)) {
      throw new Error("Payout requires manual review before retrying");
    }
    const seller = await findSellerForPayout(db, payout);
    if (!seller?.stripeAccountId || !sellerPayoutsReady(seller)) {
      throw new Error("Seller is not eligible for payouts");
    }

    const claimed = await db
      .update(connectPayouts)
      .set({
        attempts: sql`${connectPayouts.attempts} + 1`,
        lastError: null,
        status: "processing",
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(connectPayouts.id, payout.id),
          inArray(connectPayouts.status, ["eligible", "processing"])
        )
      )
      .returning();
    if (claimed.length === 0) {
      const latest = await db.query.connectPayouts.findFirst({
        where: eq(connectPayouts.id, payout.id),
      });
      if (latest?.status === "paid") {
        return { alreadyPaid: true, payout: latest };
      }
      throw new Error("Payout is not eligible for payment");
    }

    let transfer: Awaited<ReturnType<typeof createStripeTransfer>>;
    try {
      transfer = await createStripeTransfer({
        amountCents: payout.amountCents,
        destination: seller.stripeAccountId,
        idempotencyKey: payout.idempotencyKey,
        metadata: {
          consignmentItemId: payout.consignmentItemId ?? "",
          orderId: payout.orderId ?? "",
          payoutId: payout.id,
          sellerId: seller.id,
        },
        transferGroup: payout.orderId ? `order:${payout.orderId}` : undefined,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (isDefinitiveStripeRejection(error)) {
        await db
          .update(connectPayouts)
          .set({
            lastError: message,
            status: "eligible",
            updatedAt: new Date(),
          })
          .where(eq(connectPayouts.id, payout.id));
      } else {
        // Ambiguous outcome: keep processing; a retry reuses the same Stripe
        // idempotency key so a transfer that did succeed is not sent twice.
        await db
          .update(connectPayouts)
          .set({
            lastError: `Transfer outcome unknown — retry is idempotent: ${message}`,
            updatedAt: new Date(),
          })
          .where(eq(connectPayouts.id, payout.id));
      }
      throw error;
    }
    // If a post-transfer write fails, the payout stays retryable: Stripe's
    // idempotency key returns the same transfer on the next attempt. Guard
    // status/reason in SQL so a concurrent refund reversal or manual-review
    // flag is not overwritten by this local success write.
    await db
      .update(connectPayouts)
      .set({
        lastError: null,
        paidAt: new Date(),
        status: sql`CASE WHEN ${connectPayouts.status} = 'reversed' OR lower(COALESCE(${connectPayouts.statusReason}, '')) LIKE ${`%${CONNECT_MANUAL_REVIEW_MARKER}%`} THEN ${connectPayouts.status} ELSE 'paid' END`,
        statusReason: sql`CASE WHEN ${connectPayouts.status} = 'reversed' OR lower(COALESCE(${connectPayouts.statusReason}, '')) LIKE ${`%${CONNECT_MANUAL_REVIEW_MARKER}%`} THEN ${connectPayouts.statusReason} ELSE 'Paid in Stripe test mode' END`,
        stripeTransferId: transfer.id,
        updatedAt: new Date(),
      })
      .where(eq(connectPayouts.id, payout.id));
    await auditAction({
      action: "connect.payout_paid",
      actorUserId: context.session?.user.id ?? null,
      details: {
        amountCents: payout.amountCents,
        transferId: transfer.id,
      },
      entityId: payout.id,
      entityType: "connect_payout",
    });
    const updated = await db.query.connectPayouts.findFirst({
      where: eq(connectPayouts.id, payout.id),
    });
    return {
      alreadyPaid: false,
      payout: updated ?? payout,
      transferId: transfer.id,
    };
  });

export const getMySellerStatus = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .handler(async ({ context }) => {
    const user = context.session?.user;
    if (!user) {
      return { payouts: [], seller: null };
    }
    const email = normalizeSellerEmail(user.email);
    if (!email) {
      return { payouts: [], seller: null };
    }
    const db = requireDb(createDb());
    const seller = await db.query.connectSellers.findFirst({
      where: eq(connectSellers.email, email),
    });
    const payouts = await db.query.connectPayouts.findMany({
      orderBy: [desc(connectPayouts.createdAt)],
      where: eq(connectPayouts.sellerEmail, email),
    });
    return { payouts, seller: seller ?? null };
  });

export const startMySellerOnboarding = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .handler(async ({ context }) => {
    const user = context.session?.user;
    if (!user) {
      throw new Error("Unauthorized");
    }
    assertConnectTestMode();
    const db = requireDb(createDb());
    const result = await createSellerOnboardingLink(db, {
      email: user.email,
      name: user.name ?? user.email,
    });
    await auditAction({
      action: "connect.seller_onboarding_started",
      actorUserId: user.id,
      details: { sellerId: result.seller.id },
      entityId: result.seller.id,
      entityType: "connect_seller",
    });
    return { linkUrl: result.linkUrl, seller: result.seller };
  });

export const refreshMySellerStatus = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .handler(async ({ context }) => {
    const user = context.session?.user;
    if (!user) {
      throw new Error("Unauthorized");
    }
    assertConnectTestMode();
    const db = requireDb(createDb());
    const email = normalizeSellerEmail(user.email);
    if (!email) {
      throw new Error("Seller email is required");
    }
    const seller = await db.query.connectSellers.findFirst({
      where: eq(connectSellers.email, email),
    });
    if (!seller) {
      return { seller: null };
    }
    if (!seller.stripeAccountId) {
      return { seller };
    }
    const account = await retrieveStripeConnectAccount(seller.stripeAccountId);
    const updated = await syncSellerAccountFromStripe(db, account);
    return { seller: updated ?? seller };
  });
