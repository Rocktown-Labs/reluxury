/* oxlint-disable complexity */
import type { AuthDb } from "@reluxury/auth/otp";
import {
  clearStripeCustomerForUser,
  resolveStripeCustomerForCheckout,
} from "@reluxury/auth/stripe";
import { createDb } from "@reluxury/db";
import {
  orders,
  orderItems,
  cartItems,
  products,
  eventRegistrations,
  consignmentItems,
  events,
  workshopBundleItems,
  workshopBundles,
} from "@reluxury/db/schema";
import { createServerFn } from "@tanstack/react-start";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";

import { consignmentSaleBlockForItem } from "@/lib/consignment-store";
import { requireDb, runBatch } from "@/lib/db";
import type { AppDb } from "@/lib/db";
import { isNewlyLowStock, readLowStockThreshold } from "@/lib/inventory";
import { MIN_BUNDLE_WORKSHOPS, apportionCents } from "@/lib/memberships";
import {
  captureLowStockNotifications,
  markOrderPaid,
  releaseExpiredOrderReservations,
  releaseOrderReservation,
} from "@/lib/payments";
import {
  normalizePhoneToMasked,
  optionalFlexiblePhoneSchema,
} from "@/lib/phone";
import { shippo } from "@/lib/shippo";
import type { ShippoRate } from "@/lib/shippo";
import {
  buildStripeCheckoutLineItems,
  createStripeCheckoutSession,
  getStripeAppUrl,
  isStripeConfigured,
  StripeRequestError,
} from "@/lib/stripe";
import type { StripeCheckoutSession } from "@/lib/stripe";
import { WORKSHOP_PRODUCT_CATEGORY_ID } from "@/lib/workshops";
import { authMiddleware } from "@/middleware/auth";

const orderInputSchema = z.object({
  checkoutKey: z.uuid(),
  deliveryMethod: z.enum(["pickup", "shipping"]),
  email: z.email("Enter a valid email address"),
  guestItems: z
    .array(
      z.object({
        productId: z.string(),
        quantity: z.number().int().min(1),
        size: z.string().nullable().optional(),
      })
    )
    .optional(),
  name: z.string().trim().min(1, "Full name is required"),
  phone: optionalFlexiblePhoneSchema,
  selectedShippingRate: z
    .object({
      amount: z.string(),
      objectId: z.string(),
      provider: z.string(),
      servicelevelName: z.string(),
      shipmentObjectId: z.string().optional(),
    })
    .optional(),
  shippingAddress: z
    .object({
      address: z.string().trim().min(1, "Street address is required"),
      city: z.string().trim().min(1, "City is required"),
      email: z.email("Enter a valid email address"),
      name: z.string().trim().min(1, "Full name is required"),
      phone: optionalFlexiblePhoneSchema,
      state: z.string().trim().min(1, "State is required"),
      zip: z.string().trim().min(3, "Enter a valid ZIP code"),
    })
    .optional(),
});

const shippingRateInputSchema = z.object({
  guestItems: orderInputSchema.shape.guestItems,
  shippingAddress: orderInputSchema.shape.shippingAddress.unwrap(),
});

const DEFAULT_PACKAGE_DIMENSIONS = {
  height: 4,
  length: 14,
  width: 10,
} as const;
const DEFAULT_ITEM_WEIGHT_OZ = 16;

async function getCheckoutCart(
  db: AppDb | ReturnType<typeof createDb>,
  userId: string | null,
  guestItems?: z.infer<typeof orderInputSchema>["guestItems"]
) {
  const database: AppDb = db as AppDb;
  const cart: {
    cartId?: string;
    productId: string;
    quantity: number;
    size: string | null;
    product: typeof products.$inferSelect;
  }[] = [];

  if (userId) {
    const dbCart = await database.query.cartItems.findMany({
      where: eq(cartItems.userId, userId),
      with: { product: true },
    });
    return dbCart.map((item) => ({
      cartId: item.id,
      product: item.product,
      productId: item.productId,
      quantity: item.quantity,
      size: item.size,
    }));
  }

  if (!guestItems || guestItems.length === 0) {
    return cart;
  }

  for (const guestItem of guestItems) {
    const product = await database.query.products.findFirst({
      where: and(
        eq(products.id, guestItem.productId),
        eq(products.isActive, true)
      ),
    });
    if (!product) {
      continue;
    }
    cart.push({
      product,
      productId: guestItem.productId,
      quantity: guestItem.quantity,
      size: guestItem.size ?? null,
    });
  }

  return cart;
}

function getCartWeightOz(
  cart: Awaited<ReturnType<typeof getCheckoutCart>>
): number {
  let totalWeight = 0;
  for (const item of cart) {
    totalWeight +=
      (item.product.weight ?? DEFAULT_ITEM_WEIGHT_OZ) * item.quantity;
  }
  return Math.max(totalWeight, DEFAULT_ITEM_WEIGHT_OZ);
}

async function releaseConsignmentClaims(db: AppDb, itemIds: string[]) {
  if (itemIds.length === 0) {
    return;
  }
  await db
    .update(consignmentItems)
    .set({ status: "listed" })
    .where(
      and(
        inArray(consignmentItems.id, itemIds),
        eq(consignmentItems.status, "sold_online")
      )
    );
}

export const getCheckoutShippingRates = createServerFn({ method: "POST" })
  .inputValidator(shippingRateInputSchema)
  .middleware([authMiddleware])
  .handler(async ({ context, data }) => {
    const db = createDb();
    const userId = context.session?.user.id ?? null;
    const cart = await getCheckoutCart(db, userId, data.guestItems);

    if (cart.length === 0) {
      throw new Error("Cart is empty");
    }

    const address = {
      city: data.shippingAddress.city,
      country: "US",
      email: data.shippingAddress.email,
      name: data.shippingAddress.name,
      phone: data.shippingAddress.phone,
      state: data.shippingAddress.state,
      street1: data.shippingAddress.address,
      zip: data.shippingAddress.zip,
    };

    const validation = await shippo.validateAddress(address);

    if (!validation.isValid) {
      return {
        messages: validation.messages,
        rates: [] as ShippoRate[],
        success: false,
      };
    }

    const rates = await shippo.getRates(address, {
      ...DEFAULT_PACKAGE_DIMENSIONS,
      weight: getCartWeightOz(cart),
    });

    return { messages: [], rates, success: true };
  });

// Stripe requires expires_at to be at least 30 minutes in the future; keep a
// small buffer so request latency cannot push the session under the minimum.
const STRIPE_CHECKOUT_TTL_MS = 32 * 60 * 1000;

async function resolveServerShippingCost(
  cart: Awaited<ReturnType<typeof getCheckoutCart>>,
  data: z.infer<typeof orderInputSchema>
): Promise<number> {
  if (data.deliveryMethod !== "shipping") {
    return 0;
  }
  if (!data.shippingAddress || !data.selectedShippingRate) {
    throw new Error("Shipping address and rate are required");
  }
  const address = {
    city: data.shippingAddress.city,
    country: "US",
    email: data.shippingAddress.email,
    name: data.shippingAddress.name,
    phone: data.shippingAddress.phone,
    state: data.shippingAddress.state,
    street1: data.shippingAddress.address,
    zip: data.shippingAddress.zip,
  };
  const rates = await shippo.getRates(address, {
    ...DEFAULT_PACKAGE_DIMENSIONS,
    weight: getCartWeightOz(cart),
  });
  const matched = rates.find(
    (rate) =>
      rate.provider === data.selectedShippingRate?.provider &&
      rate.servicelevel.name === data.selectedShippingRate?.servicelevelName
  );
  if (!matched) {
    throw new Error("Selected shipping rate is no longer available");
  }
  const amount = Number(matched.amount);
  if (!Number.isFinite(amount) || amount < 0) {
    throw new Error("Invalid shipping rate");
  }
  return amount;
}

async function startCheckoutSessionForOrder(
  db: AppDb,
  order: typeof orders.$inferSelect,
  input: { checkoutKey: string; userId: string | null }
): Promise<{ checkoutUrl: string; orderId: string; orderNumber: string }> {
  if (!isStripeConfigured()) {
    throw new Error("Stripe Checkout is not configured for this environment");
  }
  const items = await db.query.orderItems.findMany({
    where: eq(orderItems.orderId, order.id),
  });
  const storedExpiryMs = order.stripeCheckoutExpiresAt?.getTime() ?? 0;
  // Stripe rejects expires_at under 30 minutes, so a lapsed session must be
  // extended instead of replaying the stale stored timestamp.
  const expiresAtSeconds = Math.floor(
    Math.max(storedExpiryMs, Date.now() + STRIPE_CHECKOUT_TTL_MS) / 1000
  );
  // AppDb and AuthDb wrap the same D1 drizzle database; auth exports the
  // union type its adapter accepts so the shared helpers can take either.
  const authDb = db as unknown as AuthDb;
  const stripeCustomerId = input.userId
    ? await resolveStripeCustomerForCheckout(authDb, input.userId)
    : null;
  const sessionInput = (customerId: string | null) => ({
    appUrl: getStripeAppUrl(),
    customerEmail: order.email,
    customerId,
    expiresAtSeconds,
    idempotencyKey: `checkout-session:${order.id}:${expiresAtSeconds}`,
    lineItems: buildStripeCheckoutLineItems({
      items: items.map((item) => ({
        price: item.price,
        quantity: item.quantity,
        title: item.title,
      })),
      shippingCost: order.shippingCost,
    }),
    metadata: {
      checkoutKey: input.checkoutKey,
      userId: input.userId ?? "",
    },
    orderId: order.id,
    orderNumber: order.orderNumber,
  });
  let session: StripeCheckoutSession;
  try {
    session = await createStripeCheckoutSession(sessionInput(stripeCustomerId));
  } catch (error) {
    if (
      !(
        stripeCustomerId &&
        input.userId &&
        error instanceof StripeRequestError &&
        error.code === "resource_missing"
      )
    ) {
      throw error;
    }
    // The stored Stripe customer was deleted or belongs to another account
    // (for example after a test-mode reset). Forget it and retry once with the
    // checkout email so a stale link never blocks a shopper.
    await clearStripeCustomerForUser(authDb, input.userId, stripeCustomerId);
    const retryInput = sessionInput(null);
    // Stripe caches one response per idempotency key and rejects a replay
    // with different parameters, so the email-only fallback needs its own key.
    session = await createStripeCheckoutSession({
      ...retryInput,
      idempotencyKey: `${retryInput.idempotencyKey}:no-customer`,
    });
  }
  if (!session.url) {
    throw new Error("Stripe Checkout did not return a payment URL");
  }
  const [updated] = await db
    .update(orders)
    .set({
      stripeCheckoutExpiresAt: new Date(session.expires_at * 1000),
      stripeCheckoutSessionId: session.id,
      stripeCheckoutUrl: session.url,
    })
    .where(
      and(
        eq(orders.id, order.id),
        eq(orders.reservationStatus, "reserved"),
        inArray(orders.paymentStatus, ["unpaid", "failed", "cancelled"])
      )
    )
    .returning();
  const latest = await db.query.orders.findFirst({
    where: eq(orders.id, order.id),
  });
  if (
    latest &&
    (latest.paymentStatus === "paid" ||
      latest.paymentStatus === "partially_refunded" ||
      latest.paymentStatus === "refunded")
  ) {
    return {
      checkoutUrl: "",
      orderId: order.id,
      orderNumber: order.orderNumber,
    };
  }
  if (!updated) {
    throw new Error(
      "Checkout session expired. Refresh checkout to start a new order."
    );
  }
  return {
    checkoutUrl: session.url,
    orderId: order.id,
    orderNumber: order.orderNumber,
  };
}

type CheckoutResolution =
  | { error: string }
  | { checkoutUrl?: string; orderId: string; orderNumber: string };

async function tryCaptureLowStock(
  db: AppDb,
  orderId: string,
  alerts: { quantity: number; title: string }[] | undefined
) {
  if (!alerts || alerts.length === 0) {
    return;
  }
  try {
    await captureLowStockNotifications(db, orderId, alerts);
  } catch (error) {
    console.error("Failed to capture low stock notification", error);
  }
}

async function resolveExistingOrderCheckout(
  db: AppDb,
  order: typeof orders.$inferSelect,
  input: {
    checkoutKey: string;
    lowStockAlerts?: { quantity: number; title: string }[];
    userId: string | null;
  }
): Promise<CheckoutResolution> {
  if (
    order.paymentStatus === "paid" ||
    order.paymentStatus === "partially_refunded" ||
    order.paymentStatus === "refunded"
  ) {
    return { orderId: order.id, orderNumber: order.orderNumber };
  }
  if (order.total <= 0) {
    const paid = await markOrderPaid(db, {
      amountTotalCents: 0,
      orderId: order.id,
    });
    await tryCaptureLowStock(db, order.id, input.lowStockAlerts);
    return {
      orderId: order.id,
      orderNumber: paid?.orderNumber ?? order.orderNumber,
    };
  }
  if (
    order.reservationStatus === "reserved" &&
    (order.paymentStatus === "unpaid" ||
      order.paymentStatus === "failed" ||
      order.paymentStatus === "cancelled")
  ) {
    if (
      order.stripeCheckoutUrl &&
      order.stripeCheckoutExpiresAt &&
      order.stripeCheckoutExpiresAt.getTime() > Date.now()
    ) {
      return {
        checkoutUrl: order.stripeCheckoutUrl,
        orderId: order.id,
        orderNumber: order.orderNumber,
      };
    }
    try {
      const started = await startCheckoutSessionForOrder(db, order, input);
      await tryCaptureLowStock(db, order.id, input.lowStockAlerts);
      if (started.checkoutUrl) {
        return started;
      }
      return { orderId: order.id, orderNumber: order.orderNumber };
    } catch (error) {
      await releaseOrderReservation(db, order.id, {
        failureReason: "Could not start Stripe Checkout",
        paymentStatus: "cancelled",
      });
      throw error instanceof Error
        ? error
        : new Error("Could not start Stripe Checkout");
    }
  }
  throw new Error(
    "Checkout session expired. Refresh checkout to start a new order."
  );
}

export const createOrder = createServerFn({ method: "POST" })
  .inputValidator(orderInputSchema)
  .middleware([authMiddleware])
  .handler(async ({ context, data }) => {
    const database = createDb();
    if (!database) {
      throw new Error("Database unavailable");
    }
    const db = requireDb(database);
    const userId = context.session?.user.id ?? null;

    const digest = await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(
        JSON.stringify([userId, data.email, data.checkoutKey])
      )
    );
    const orderId = Array.from(new Uint8Array(digest), (n) =>
      n.toString(16).padStart(2, "0")
    ).join("");

    await releaseExpiredOrderReservations(db);

    const prior = await db.query.orders.findFirst({
      where: eq(orders.id, orderId),
    });
    if (prior) {
      return resolveExistingOrderCheckout(db, prior, {
        checkoutKey: data.checkoutKey,
        userId,
      });
    }

    const cart = await getCheckoutCart(db, userId, data.guestItems);
    if (cart.length === 0) {
      throw new Error("Cart is empty");
    }

    // Workshop seats are tied to an account — no guest workshop checkout
    if (
      !userId &&
      cart.some(
        (item) => item.product.categoryId === WORKSHOP_PRODUCT_CATEGORY_ID
      )
    ) {
      throw new Error("Sign in to register for workshops");
    }

    // Consigned items stay unsellable until terms are agreed, and items sold
    // in store (or withdrawn) are removed from online availability.
    const productIds = [...new Set(cart.map((item) => item.productId))];
    const linkedItems = productIds.length
      ? await db.query.consignmentItems.findMany({
          where: inArray(consignmentItems.productId, productIds),
        })
      : [];
    const linkedByProduct = new Map<string, typeof linkedItems>();
    for (const linkedItem of linkedItems) {
      if (!linkedItem.productId) {
        continue;
      }
      const group = linkedByProduct.get(linkedItem.productId) ?? [];
      group.push(linkedItem);
      linkedByProduct.set(linkedItem.productId, group);
    }
    for (const item of cart) {
      if (!item.product.isActive) {
        throw new Error(`${item.product.title}: This item is not available`);
      }
      for (const linkedItem of linkedByProduct.get(item.productId) ?? []) {
        const block = consignmentSaleBlockForItem(linkedItem);
        if (block) {
          throw new Error(`${item.product.title}: ${block}`);
        }
      }
    }

    // Claim each linked listed consignment item atomically before the order is
    // committed so concurrent orders or in-store sales cannot double-sell it.
    const claimedConsignmentIds: string[] = [];
    for (const linkedItem of linkedItems) {
      if (linkedItem.status !== "listed") {
        continue;
      }
      const claimed = await db
        .update(consignmentItems)
        .set({ status: "sold_online" })
        .where(
          and(
            eq(consignmentItems.id, linkedItem.id),
            eq(consignmentItems.status, "listed")
          )
        )
        .returning({ id: consignmentItems.id });
      if (claimed.length === 0) {
        await releaseConsignmentClaims(db, claimedConsignmentIds);
        const title =
          cart.find((line) => line.productId === linkedItem.productId)?.product
            .title ?? "Item";
        throw new Error(`${title}: This item is no longer available`);
      }
      claimedConsignmentIds.push(linkedItem.id);
    }

    let subtotal = 0;
    for (const item of cart) {
      const price = item.product.salePrice ?? item.product.price;
      subtotal += price * item.quantity;
    }

    let shippingCost = 0;
    try {
      shippingCost = await resolveServerShippingCost(cart, data);
    } catch (error) {
      await releaseConsignmentClaims(db, claimedConsignmentIds);
      throw error;
    }
    const total = subtotal + shippingCost;
    const orderNumber = `RLX-${orderId.slice(0, 16).toUpperCase()}`;
    const checkoutExpiresAt = new Date(Date.now() + STRIPE_CHECKOUT_TTL_MS);
    const lowStockThreshold = await readLowStockThreshold(db);
    const lowStockAlerts: { quantity: number; title: string }[] = [];

    const insertOrder = db.insert(orders).values({
      carrier: data.selectedShippingRate?.provider ?? null,
      deliveryMethod: data.deliveryMethod,
      email: data.email,
      id: orderId,
      name: data.name,
      notes: data.selectedShippingRate
        ? `Selected shipping: ${data.selectedShippingRate.provider} ${data.selectedShippingRate.servicelevelName} (${data.selectedShippingRate.objectId})`
        : null,
      orderNumber,
      paymentStatus: "unpaid",
      phone: normalizePhoneToMasked(data.phone) ?? null,
      reservationStatus: "reserved",
      shippingAddress: data.shippingAddress
        ? JSON.stringify({
            ...data.shippingAddress,
            phone: normalizePhoneToMasked(data.shippingAddress.phone),
          })
        : null,
      shippingCost,
      shippoShipmentId: data.selectedShippingRate?.shipmentObjectId ?? null,
      status: "pending",
      stripeCheckoutExpiresAt: total > 0 ? checkoutExpiresAt : null,
      subtotal,
      tax: 0,
      total,
      userId,
    });

    const writes = [];
    for (const item of cart) {
      if (!Number.isSafeInteger(item.quantity) || item.quantity < 1) {
        throw new Error("Invalid quantity");
      }
      const price = item.product.salePrice ?? item.product.price;
      writes.push(
        db.insert(orderItems).values({
          id: crypto.randomUUID(),
          orderId,
          price,
          productId: item.productId,
          quantity: item.quantity,
          size: item.size,
          title: item.product.title,
        })
      );

      const remaining = item.product.quantity - item.quantity;
      // Registrations (and their triggers) maintain workshop product stock.
      if (item.product.categoryId !== WORKSHOP_PRODUCT_CATEGORY_ID) {
        writes.push(
          db
            .update(products)
            .set({ quantity: sql`${products.quantity} - ${item.quantity}` })
            .where(eq(products.id, item.productId))
        );
      }
      if (
        isNewlyLowStock(item.product.quantity, remaining, lowStockThreshold)
      ) {
        lowStockAlerts.push({
          quantity: remaining,
          title: item.product.title,
        });
      }

      // Workshop seats are held as pending_payment until Stripe confirms.
      if (item.product.categoryId === WORKSHOP_PRODUCT_CATEGORY_ID && userId) {
        writes.push(
          db.insert(eventRegistrations).values({
            eventId: item.productId,
            id: crypto.randomUUID(),
            orderId,
            paymentStatus: "pending",
            seats: item.quantity,
            status: "pending_payment",
            userId,
          })
        );
      }
    }
    for (const consignmentId of claimedConsignmentIds) {
      writes.push(
        db
          .update(consignmentItems)
          .set({ soldOrderId: orderId })
          .where(
            and(
              eq(consignmentItems.id, consignmentId),
              eq(consignmentItems.status, "sold_online")
            )
          )
      );
    }

    try {
      await database.batch([insertOrder, ...writes]);
    } catch (error) {
      const committed = await db.query.orders.findFirst({
        where: eq(orders.id, orderId),
      });
      if (committed) {
        return resolveExistingOrderCheckout(db, committed, {
          checkoutKey: data.checkoutKey,
          userId,
        });
      }
      await releaseConsignmentClaims(db, claimedConsignmentIds);
      if (
        error instanceof Error &&
        error.message.toLowerCase().includes("insufficient stock")
      ) {
        return {
          error:
            "Your cart includes items that no longer have enough stock. Review your cart and try again.",
        };
      }
      throw error;
    }

    const createdOrder = await db.query.orders.findFirst({
      where: eq(orders.id, orderId),
    });
    if (!createdOrder) {
      throw new Error("Order could not be created");
    }
    return resolveExistingOrderCheckout(db, createdOrder, {
      checkoutKey: data.checkoutKey,
      lowStockAlerts,
      userId,
    });
  });

export const getOrders = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .handler(async ({ context }) => {
    if (!context.session) {
      throw new Error("Unauthorized");
    }
    const db = createDb();
    return db.query.orders.findMany({
      orderBy: [desc(orders.createdAt)],
      where: eq(orders.userId, context.session.user.id),
      with: {
        items: true,
      },
    });
  });

export const getOrderById = createServerFn({ method: "GET" })
  .inputValidator(z.string())
  .middleware([authMiddleware])
  .handler(async ({ context, data: orderId }) => {
    if (!context.session) {
      throw new Error("Unauthorized");
    }
    const db = createDb();
    return db.query.orders.findFirst({
      where: and(
        eq(orders.id, orderId),
        eq(orders.userId, context.session.user.id)
      ),
      with: {
        items: true,
      },
    });
  });

/**
 * One-time workshop bundle purchase. Creates one reserved order with a
 * pending seat in every included workshop in a single D1 batch: the
 * reserve_seats trigger aborts the whole batch if any workshop is full, so a
 * bundle can never hold only some of its seats. Stripe confirmation then
 * flips every seat to registered through the normal markOrderPaid path.
 */
export const startBundleCheckout = createServerFn({ method: "POST" })
  .inputValidator(
    z.object({ bundleId: z.string().min(1), checkoutKey: z.uuid() })
  )
  .middleware([authMiddleware])
  .handler(async ({ context, data }) => {
    const sessionUser = context.session?.user;
    if (!sessionUser) {
      throw new Error("Sign in to reserve a bundle");
    }
    const db = requireDb(createDb());
    const userId = sessionUser.id;

    const digest = await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(
        JSON.stringify([userId, "bundle", data.bundleId, data.checkoutKey])
      )
    );
    const orderId = Array.from(new Uint8Array(digest), (n) =>
      n.toString(16).padStart(2, "0")
    ).join("");

    await releaseExpiredOrderReservations(db);
    const prior = await db.query.orders.findFirst({
      where: eq(orders.id, orderId),
    });
    if (prior) {
      return resolveExistingOrderCheckout(db, prior, {
        checkoutKey: data.checkoutKey,
        userId,
      });
    }

    const bundle = await db.query.workshopBundles.findFirst({
      where: and(
        eq(workshopBundles.id, data.bundleId),
        eq(workshopBundles.isActive, true)
      ),
    });
    if (!bundle) {
      throw new Error("This bundle is no longer available");
    }
    const included = await db
      .select({
        id: events.id,
        isActive: events.isActive,
        startDate: events.startDate,
        title: events.title,
      })
      .from(workshopBundleItems)
      .innerJoin(events, eq(workshopBundleItems.eventId, events.id))
      .where(eq(workshopBundleItems.bundleId, bundle.id))
      .orderBy(workshopBundleItems.sortOrder, events.startDate);
    if (included.length < MIN_BUNDLE_WORKSHOPS) {
      throw new Error("This bundle is no longer available");
    }
    const now = Date.now();
    if (included.some((e) => !e.isActive || e.startDate.getTime() <= now)) {
      throw new Error("A workshop in this bundle has already started");
    }
    // A shopper who backed out of Stripe and clicks again resumes the seats
    // they already hold instead of being blocked by them.
    const heldOrder = await db.query.orders.findFirst({
      orderBy: [desc(orders.createdAt)],
      where: and(
        eq(orders.userId, userId),
        eq(orders.bundleId, bundle.id),
        eq(orders.reservationStatus, "reserved"),
        inArray(orders.paymentStatus, ["unpaid", "failed", "cancelled"])
      ),
    });
    if (heldOrder) {
      const heldSeats = await db
        .select({ eventId: eventRegistrations.eventId })
        .from(eventRegistrations)
        .where(eq(eventRegistrations.orderId, heldOrder.id));
      const heldIds = new Set<string>(heldSeats.map((seat) => seat.eventId));
      const sameWorkshops =
        heldIds.size === included.length &&
        included.every((workshop) => heldIds.has(workshop.id));
      if (sameWorkshops) {
        return resolveExistingOrderCheckout(db, heldOrder, {
          checkoutKey: data.checkoutKey,
          userId,
        });
      }
      // The bundle changed since the hold: free those seats and start over.
      await releaseOrderReservation(db, heldOrder.id, {
        failureReason: "Bundle changed before checkout",
        paymentStatus: "cancelled",
      });
    }
    const existingSeats = await db
      .select({ eventId: eventRegistrations.eventId })
      .from(eventRegistrations)
      .where(
        and(
          eq(eventRegistrations.userId, userId),
          inArray(
            eventRegistrations.eventId,
            included.map((e) => e.id)
          ),
          inArray(eventRegistrations.status, ["pending_payment", "registered"])
        )
      );
    if (existingSeats.length > 0) {
      throw new Error(
        "You already have a seat in one of these workshops. Book the others individually."
      );
    }

    const totalCents = Math.round(bundle.price * 100);
    const shares = apportionCents(totalCents, included.length);
    const total = totalCents / 100;
    const orderNumber = `RLX-${orderId.slice(0, 16).toUpperCase()}`;
    const writes = [];
    for (const [index, workshop] of included.entries()) {
      writes.push(
        db.insert(orderItems).values({
          id: crypto.randomUUID(),
          orderId,
          price: (shares[index] ?? 0) / 100,
          productId: workshop.id,
          quantity: 1,
          title: `${bundle.title}: ${workshop.title}`,
        }),
        db.insert(eventRegistrations).values({
          eventId: workshop.id,
          id: crypto.randomUUID(),
          orderId,
          paymentStatus: "pending",
          seats: 1,
          status: "pending_payment",
          userId,
        })
      );
    }
    const insertOrder = db.insert(orders).values({
      bundleId: bundle.id,
      deliveryMethod: "pickup",
      email: sessionUser.email,
      id: orderId,
      name: sessionUser.name || sessionUser.email,
      notes: `Workshop bundle: ${bundle.title}`,
      orderNumber,
      paymentStatus: "unpaid",
      reservationStatus: "reserved",
      shippingCost: 0,
      status: "pending",
      stripeCheckoutExpiresAt:
        total > 0 ? new Date(now + STRIPE_CHECKOUT_TTL_MS) : null,
      subtotal: total,
      tax: 0,
      total,
      userId,
    });

    try {
      await runBatch(db, [insertOrder, ...writes]);
    } catch (error) {
      const committed = await db.query.orders.findFirst({
        where: eq(orders.id, orderId),
      });
      if (committed) {
        return resolveExistingOrderCheckout(db, committed, {
          checkoutKey: data.checkoutKey,
          userId,
        });
      }
      const message = error instanceof Error ? error.message : "";
      throw new Error(
        message.includes("Workshop unavailable")
          ? "One of the workshops in this bundle is full"
          : "Could not reserve this bundle",
        { cause: error }
      );
    }
    const created = await db.query.orders.findFirst({
      where: eq(orders.id, orderId),
    });
    if (!created) {
      throw new Error("Order could not be created");
    }
    return resolveExistingOrderCheckout(db, created, {
      checkoutKey: data.checkoutKey,
      userId,
    });
  });
