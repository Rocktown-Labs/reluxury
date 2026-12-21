/* oxlint-disable complexity */
import { createDb, readBusinessContact } from "@reluxury/db";
import {
  orders,
  orderItems,
  cartItems,
  products,
  eventRegistrations,
  consignmentItems,
} from "@reluxury/db/schema";
import { env } from "@reluxury/env/server";
import {
  EMAIL_FROM,
  orderConfirmationHtml,
  sendViaResend,
  workshopConfirmHtml,
} from "@reluxury/transactional";
import { createServerFn } from "@tanstack/react-start";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";

import { notifyAdmin } from "@/lib/admin-notify";
import { consignmentSaleBlockForItem } from "@/lib/consignment-store";
import { requireDb } from "@/lib/db";
import type { AppDb } from "@/lib/db";
import { isNewlyLowStock, readLowStockThreshold } from "@/lib/inventory";
import {
  normalizePhoneToMasked,
  optionalFlexiblePhoneSchema,
} from "@/lib/phone";
import { shippo } from "@/lib/shippo";
import type { ShippoRate } from "@/lib/shippo";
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
    const lookup = () =>
      db.query.orders.findFirst({
        columns: { orderNumber: true },
        where: eq(orders.id, orderId),
      });
    const prior = await lookup();
    if (prior) {
      return { orderId, orderNumber: prior.orderNumber };
    }
    const cart = await getCheckoutCart(db, userId, data.guestItems);

    if (cart.length === 0) {
      const completed = await lookup();
      if (completed) {
        return { orderId, orderNumber: completed.orderNumber };
      }
      throw new Error("Cart is empty");
    }

    // Workshop seats are tied to an account — no guest workshop checkout
    if (
      !userId &&
      cart.some((item) => item.product.categoryId === "cat-workshops")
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
    // The order id is linked later in the same batch as the order insert so the
    // foreign key is satisfied when D1 enforces it immediately.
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

    const shippingCost =
      data.deliveryMethod === "shipping"
        ? Number(data.selectedShippingRate?.amount ?? 9.99)
        : 0;
    const total = subtotal + shippingCost;

    const orderNumber = `RLX-${orderId.slice(0, 16).toUpperCase()}`;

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
      phone: normalizePhoneToMasked(data.phone) ?? null,
      shippingAddress: data.shippingAddress
        ? JSON.stringify({
            ...data.shippingAddress,
            phone: normalizePhoneToMasked(data.shippingAddress.phone),
          })
        : null,
      shippingCost,
      shippoShipmentId: data.selectedShippingRate?.shipmentObjectId ?? null,
      status: "pending",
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
      // The same persisted cart line can only be consumed once across tabs.
      writes.push(
        db.insert(orderItems).values({
          id: item.cartId ?? crypto.randomUUID(),
          orderId,
          price,
          productId: item.productId,
          quantity: item.quantity,
          size: item.size,
          title: item.product.title,
        })
      );

      const remaining = item.product.quantity - item.quantity;
      // Registration triggers maintain the workshop product on every booking path.
      if (item.product.categoryId !== "cat-workshops") {
        writes.push(
          db
            .update(products)
            .set({ quantity: sql`${products.quantity} - ${item.quantity}` })
            .where(eq(products.id, item.productId))
        );
      }
      if (
        isNewlyLowStock(
          item.product.quantity,
          remaining,
          await readLowStockThreshold(db)
        )
      ) {
        lowStockAlerts.push({
          quantity: remaining,
          title: item.product.title,
        });
      }

      // If it is a workshop product, automatically register the user for it
      if (item.product.categoryId === "cat-workshops" && userId) {
        writes.push(
          db.insert(eventRegistrations).values({
            eventId: item.productId,
            id: crypto.randomUUID(),
            paymentStatus: "paid",
            seats: item.quantity,
            status: "registered",
            userId,
          })
        );
      }
      if (userId && item.cartId) {
        writes.push(
          db
            .delete(cartItems)
            .where(
              and(eq(cartItems.userId, userId), eq(cartItems.id, item.cartId))
            )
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
      const committed = await lookup();
      if (committed) {
        return { orderId, orderNumber: committed.orderNumber };
      }
      await releaseConsignmentClaims(db, claimedConsignmentIds);
      throw error;
    }
    const itemsForEmail = cart.map((item) => ({
      price: item.product.salePrice ?? item.product.price,
      quantity: item.quantity,
      title: item.product.title,
    }));
    try {
      const business = await readBusinessContact();
      await sendViaResend({
        apiKey: env.RESEND_API_KEY ?? "",
        from: EMAIL_FROM.orders,
        html: orderConfirmationHtml({
          business,
          customerName: data.name,
          deliveryMethod: data.deliveryMethod,
          items: itemsForEmail,
          orderNumber,
          total,
        }),
        subject: `Order ${orderNumber} confirmed — ReLUXURY`,
        to: data.email,
      });
      // Workshop confirmation for free/paid workshop items (logged-in users)
      if (userId) {
        for (const item of cart) {
          if (item.product.categoryId === "cat-workshops") {
            await sendViaResend({
              apiKey: env.RESEND_API_KEY ?? "",
              from: EMAIL_FROM.workshops,
              html: workshopConfirmHtml({
                attendeeName: data.name,
                business,
                startDate: "See dashboard for date/time",
                title: item.product.title,
              }),
              subject: `You're registered — ${item.product.title}`,
              to: data.email,
            });
          }
        }
      }
    } catch (error) {
      console.error("Transactional email failed", error);
    }

    try {
      await notifyAdmin(
        `New order ${orderNumber} — $${total.toFixed(2)}`,
        `<div style="font-family:sans-serif"><h2>New order ${orderNumber}</h2><p>${data.name} (${data.email}) placed a ${data.deliveryMethod} order totaling $${total.toFixed(2)}.</p><p>${itemsForEmail.map((i) => `${i.quantity} × ${i.title}`).join("<br/>")}</p></div>`
      );

      if (lowStockAlerts.length > 0) {
        await notifyAdmin(
          `Low stock alert — ${lowStockAlerts.length} product(s)`,
          `<div style="font-family:sans-serif"><h2>Low stock after order ${orderNumber}</h2><p>${lowStockAlerts.map((alert) => `${alert.title}: ${alert.quantity} left`).join("<br/>")}</p></div>`
        );
      }
    } catch (error) {
      console.error("Admin notification failed", error);
    }
    return { orderId, orderNumber };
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
