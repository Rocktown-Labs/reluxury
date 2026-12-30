import { z } from "zod";

import {
  adminAddProductImages,
  adminAddProductImagesInput,
  adminCreateAlteration,
  adminCreateAlterationInput,
  adminCreateCategory,
  adminCreateCategoryInput,
  adminCreateEvent,
  adminCreateEventInput,
  adminCreateProduct,
  adminCreateProductInput,
  adminCreatePromotion,
  adminCreatePromotionInput,
  adminDeleteCategory,
  adminDeleteEvent,
  adminDeleteProduct,
  adminDeleteProductImage,
  adminDeletePromotion,
  adminGetAlterationById,
  adminGetAlterations,
  adminGetCustomers,
  adminGetEventById,
  adminGetEvents,
  adminGetOrderById,
  adminGetOrders,
  adminGetProducts,
  adminGetPromotions,
  adminGetStats,
  adminSetPrimaryImage,
  adminSetPrimaryImageInput,
  adminUpdateAlteration,
  adminUpdateAlterationInput,
  adminUpdateCategory,
  adminUpdateCategoryInput,
  adminUpdateEvent,
  adminUpdateEventInput,
  adminUpdateFooterContact,
  adminUpdateFooterContactInput,
  adminUpdateOrderStatus,
  adminUpdateOrderStatusInput,
  adminUpdateProduct,
  adminUpdateProductInput,
  adminUpdatePromotion,
  adminUpdatePromotionInput,
} from "@/functions/admin";
import {
  adminDeleteWorkshopBundle,
  adminDeleteWorkshopBundleInput,
  adminGetMembershipPlans,
  adminGetWorkshopBundles,
  adminSaveWorkshopBundle,
  adminSaveWorkshopBundleInput,
} from "@/functions/memberships";
import { getCategories, getFooterContact } from "@/functions/store";
import { defineTool } from "@/lib/mcp/protocol";
import type { McpServerInfo } from "@/lib/mcp/protocol";

/**
 * The agent's allowlist. Every tool calls the same server function the admin
 * UI uses, so validation, permission checks, audit logging and side effects
 * (slug conflicts, archiving sold products, workshop cart sync) stay in one
 * place. Money movement and access control are deliberately absent: refunds,
 * shipping labels, payment and Shippo settings, membership pricing, staff
 * and bans, and order deletion stay in the admin screen.
 */

export const ADMIN_MCP_INFO: McpServerInfo = {
  instructions:
    "Admin tools for the ReLuxury store (reluxury.shop). You act as the owner " +
    "who approved this connection. Prices are in US dollars. Look items up " +
    "with the list_ tools before changing them, and confirm destructive " +
    "changes with the owner first. Deleting a product that has order " +
    "history archives it instead. Refunds, shipping labels, payment " +
    "settings, membership pricing and staff access are not available here.",
  name: "reluxury-admin",
  version: "1.0.0",
};

const idInput = z.object({ id: z.string().min(1) });

const listInput = z.object({
  limit: z.number().int().min(1).max(500).default(50),
  search: z
    .string()
    .optional()
    .describe("Case-insensitive text to match. Leave empty for everything."),
});

const READ = { readOnlyHint: true } as const;
const WRITE = { destructiveHint: false, readOnlyHint: false } as const;
const DESTRUCTIVE = { destructiveHint: true, readOnlyHint: false } as const;

/**
 * Narrows a list by a case-insensitive text match and caps its length,
 * keeping the order the server function returned.
 */
export function filterList<T>(
  items: T[],
  { limit, search }: z.output<typeof listInput>,
  text: (item: T) => (string | null | undefined)[]
): { items: T[]; returned: number; total: number } {
  const needle = search?.trim().toLowerCase();
  const matched = needle
    ? items.filter((item) =>
        text(item).some((value) => value?.toLowerCase().includes(needle))
      )
    : items;
  const page = matched.slice(0, limit);
  return { items: page, returned: page.length, total: matched.length };
}

export const adminTools = [
  // ── Overview ────────────────────────────────────────────────────────────
  defineTool({
    annotations: READ,
    description: "Store dashboard numbers: sales, orders, products and more.",
    inputSchema: z.object({}),
    name: "get_dashboard_stats",
    run: () => adminGetStats(),
  }),

  // ── Products ────────────────────────────────────────────────────────────
  defineTool({
    annotations: READ,
    description:
      "List catalog products (newest first) with category and main image. " +
      "Search matches title, brand, SKU or slug.",
    inputSchema: listInput,
    name: "list_products",
    run: async (input) =>
      filterList(await adminGetProducts(), input, (product) => [
        product.title,
        product.brand,
        product.sku,
        product.slug,
      ]),
  }),
  defineTool({
    annotations: WRITE,
    description:
      "Create a product. slug must be unique, lowercase-with-dashes. " +
      "imageUrls are public image links; the first becomes the main image.",
    inputSchema: adminCreateProductInput,
    name: "create_product",
    run: (data) => adminCreateProduct({ data }),
  }),
  defineTool({
    annotations: WRITE,
    description:
      "Update a product by id. Send only the fields to change. Set " +
      "isActive false to hide it from the shop.",
    inputSchema: adminUpdateProductInput,
    name: "update_product",
    run: (data) => adminUpdateProduct({ data }),
  }),
  defineTool({
    annotations: DESTRUCTIVE,
    description:
      "Remove a product by id. Products with order history are archived " +
      "(hidden) rather than deleted.",
    inputSchema: idInput,
    name: "delete_product",
    run: ({ id }) => adminDeleteProduct({ data: id }),
  }),
  defineTool({
    annotations: WRITE,
    description: "Add images to a product from public image URLs.",
    inputSchema: adminAddProductImagesInput,
    name: "add_product_images",
    run: (data) => adminAddProductImages({ data }),
  }),
  defineTool({
    annotations: WRITE,
    description: "Make one of a product's images its main image.",
    inputSchema: adminSetPrimaryImageInput,
    name: "set_primary_product_image",
    run: (data) => adminSetPrimaryImage({ data }),
  }),
  defineTool({
    annotations: DESTRUCTIVE,
    description: "Delete one product image by image id.",
    inputSchema: z.object({ imageId: z.string().min(1) }),
    name: "delete_product_image",
    run: ({ imageId }) => adminDeleteProductImage({ data: imageId }),
  }),

  // ── Categories ──────────────────────────────────────────────────────────
  defineTool({
    annotations: READ,
    description: "List shop categories.",
    inputSchema: z.object({}),
    name: "list_categories",
    run: () => getCategories(),
  }),
  defineTool({
    annotations: WRITE,
    description: "Create a shop category.",
    inputSchema: adminCreateCategoryInput,
    name: "create_category",
    run: (data) => adminCreateCategory({ data }),
  }),
  defineTool({
    annotations: WRITE,
    description: "Update a shop category by id.",
    inputSchema: adminUpdateCategoryInput,
    name: "update_category",
    run: (data) => adminUpdateCategory({ data }),
  }),
  defineTool({
    annotations: DESTRUCTIVE,
    description: "Delete a shop category by id.",
    inputSchema: idInput,
    name: "delete_category",
    run: ({ id }) => adminDeleteCategory({ data: id }),
  }),

  // ── Orders ──────────────────────────────────────────────────────────────
  defineTool({
    annotations: READ,
    description:
      "List orders, newest first. Search matches order number, status, " +
      "customer name or email.",
    inputSchema: listInput,
    name: "list_orders",
    run: async (input) =>
      filterList(await adminGetOrders(), input, (order) => [
        order.orderNumber,
        order.status,
        order.name,
        order.email,
        order.user?.name,
        order.user?.email,
      ]),
  }),
  defineTool({
    annotations: READ,
    description: "Get one order with its items by id.",
    inputSchema: idInput,
    name: "get_order",
    run: ({ id }) => adminGetOrderById({ data: id }),
  }),
  defineTool({
    annotations: WRITE,
    description:
      "Change an order's status, with optional internal notes. This can " +
      "email the customer.",
    inputSchema: adminUpdateOrderStatusInput,
    name: "update_order_status",
    run: (data) => adminUpdateOrderStatus({ data }),
  }),

  // ── Workshops ───────────────────────────────────────────────────────────
  defineTool({
    annotations: READ,
    description: "List workshops and classes, including inactive ones.",
    inputSchema: listInput,
    name: "list_workshops",
    run: async (input) =>
      filterList(await adminGetEvents(), input, (event) => [
        event.title,
        event.slug,
        event.instructor,
        event.location,
      ]),
  }),
  defineTool({
    annotations: READ,
    description: "Get one workshop with its registrations by id.",
    inputSchema: idInput,
    name: "get_workshop",
    run: ({ id }) => adminGetEventById({ data: id }),
  }),
  defineTool({
    annotations: WRITE,
    description:
      "Create a workshop. startDate and endDate are ISO date-times with a " +
      "timezone, for example 2027-01-09T16:00:00.000Z. price is per seat.",
    inputSchema: adminCreateEventInput,
    name: "create_workshop",
    run: (data) => adminCreateEvent({ data }),
  }),
  defineTool({
    annotations: WRITE,
    description:
      "Update a workshop by id. Send only the fields to change. Set " +
      "isActive false to unpublish it.",
    inputSchema: adminUpdateEventInput,
    name: "update_workshop",
    run: (data) => adminUpdateEvent({ data }),
  }),
  defineTool({
    annotations: DESTRUCTIVE,
    description: "Delete a workshop by id.",
    inputSchema: idInput,
    name: "delete_workshop",
    run: ({ id }) => adminDeleteEvent({ data: id }),
  }),
  defineTool({
    annotations: READ,
    description: "List workshop bundles (multi-class deals), active or not.",
    inputSchema: z.object({}),
    name: "list_workshop_bundles",
    run: () => adminGetWorkshopBundles(),
  }),
  defineTool({
    annotations: WRITE,
    description:
      "Create a workshop bundle, or update one by passing its id. eventIds " +
      "are workshop ids; price is the bundle total.",
    inputSchema: adminSaveWorkshopBundleInput,
    name: "save_workshop_bundle",
    run: (data) => adminSaveWorkshopBundle({ data }),
  }),
  defineTool({
    annotations: DESTRUCTIVE,
    description: "Delete a workshop bundle by id.",
    inputSchema: adminDeleteWorkshopBundleInput,
    name: "delete_workshop_bundle",
    run: (data) => adminDeleteWorkshopBundle({ data }),
  }),
  defineTool({
    annotations: READ,
    description:
      "List membership plans and active member counts (read-only here).",
    inputSchema: z.object({}),
    name: "list_membership_plans",
    run: () => adminGetMembershipPlans(),
  }),

  // ── Alterations ─────────────────────────────────────────────────────────
  defineTool({
    annotations: READ,
    description:
      "List alteration and tailoring bookings. Search matches service, " +
      "item, status or customer.",
    inputSchema: listInput,
    name: "list_alterations",
    run: async (input) =>
      filterList(await adminGetAlterations(), input, (booking) => [
        booking.serviceType,
        booking.itemDescription,
        booking.status,
        booking.user?.name,
        booking.user?.email,
      ]),
  }),
  defineTool({
    annotations: READ,
    description: "Get one alteration booking by id.",
    inputSchema: idInput,
    name: "get_alteration",
    run: ({ id }) => adminGetAlterationById({ data: id }),
  }),
  defineTool({
    annotations: WRITE,
    description:
      "Book an alteration for an existing customer (userId from " +
      "list_customers). preferredDate is an ISO date-time.",
    inputSchema: adminCreateAlterationInput,
    name: "create_alteration",
    run: (data) => adminCreateAlteration({ data }),
  }),
  defineTool({
    annotations: WRITE,
    description:
      "Update an alteration's status, price or notes. Status changes can " +
      "email the customer.",
    inputSchema: adminUpdateAlterationInput,
    name: "update_alteration",
    run: (data) => adminUpdateAlteration({ data }),
  }),

  // ── Customers ───────────────────────────────────────────────────────────
  defineTool({
    annotations: READ,
    description: "List customers. Search matches name, email or phone.",
    inputSchema: listInput,
    name: "list_customers",
    run: async (input) => {
      const customers = await adminGetCustomers();
      const summaries = customers.map((customer) => ({
        alterationCount: customer.alterationBookings.length,
        cartItemCount: customer.cartItems.length,
        createdAt: customer.createdAt,
        email: customer.email,
        id: customer.id,
        name: customer.name,
        orderCount: customer.orders.length,
        phone: customer.phone,
        role: customer.role,
        workshopCount: customer.eventRegistrations.length,
      }));
      return filterList(summaries, input, (customer) => [
        customer.name,
        customer.email,
        customer.phone,
      ]);
    },
  }),

  // ── Marketing and store info ────────────────────────────────────────────
  defineTool({
    annotations: READ,
    description: "List homepage and shop promotion banners.",
    inputSchema: z.object({}),
    name: "list_promotions",
    run: () => adminGetPromotions(),
  }),
  defineTool({
    annotations: WRITE,
    description: "Create a promotion banner.",
    inputSchema: adminCreatePromotionInput,
    name: "create_promotion",
    run: (data) => adminCreatePromotion({ data }),
  }),
  defineTool({
    annotations: WRITE,
    description: "Update a promotion banner by id.",
    inputSchema: adminUpdatePromotionInput,
    name: "update_promotion",
    run: (data) => adminUpdatePromotion({ data }),
  }),
  defineTool({
    annotations: DESTRUCTIVE,
    description: "Delete a promotion banner by id.",
    inputSchema: idInput,
    name: "delete_promotion",
    run: ({ id }) => adminDeletePromotion({ data: id }),
  }),
  defineTool({
    annotations: READ,
    description: "Get the store contact details shown in the site footer.",
    inputSchema: z.object({}),
    name: "get_store_contact",
    run: () => getFooterContact(),
  }),
  defineTool({
    annotations: WRITE,
    description:
      "Update the store contact details shown in the site footer: address, " +
      "phone, email and opening hours.",
    inputSchema: adminUpdateFooterContactInput,
    name: "update_store_contact",
    run: (data) => adminUpdateFooterContact({ data }),
  }),
];
