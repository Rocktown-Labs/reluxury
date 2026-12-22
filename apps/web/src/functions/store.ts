import { createDb, readBusinessContact } from "@reluxury/db";
import {
  eventRegistrations,
  categories,
  events,
  productImages,
  products,
  promotions,
} from "@reluxury/db/schema";
import { createServerFn } from "@tanstack/react-start";
import {
  getTableColumns,
  eq,
  desc,
  and,
  asc,
  like,
  sql,
  isNotNull,
  count,
  gte,
  lte,
  inArray,
  isNull,
  ne,
  or,
} from "drizzle-orm";
import { z } from "zod";

import { consignmentOnlineFilter } from "@/lib/consignment-store";
import { requireDb } from "@/lib/db";
import { WORKSHOP_PRODUCT_CATEGORY_ID } from "@/lib/workshops";

export { WORKSHOP_PRODUCT_CATEGORY_ID };

const catalogProductFilter = or(
  isNull(products.categoryId),
  ne(products.categoryId, WORKSHOP_PRODUCT_CATEGORY_ID)
);

export const getProductsByIds = createServerFn({ method: "POST" })
  .inputValidator(z.array(z.string()))
  .handler(async ({ data: ids }) => {
    const db = createDb();
    if (ids.length === 0) {
      return [];
    }
    return db.query.products.findMany({
      where: and(
        eq(products.isActive, true),
        consignmentOnlineFilter,
        inArray(products.id, ids)
      ),
      with: {
        category: true,
        images: {
          orderBy: [asc(productImages.sortOrder)],
        },
      },
    });
  });

export const getCategories = createServerFn({ method: "GET" }).handler(
  async () => {
    const db = createDb();
    return db
      .select()
      .from(categories)
      .where(
        and(
          eq(categories.isActive, true),
          sql`${categories.id} != ${WORKSHOP_PRODUCT_CATEGORY_ID}`
        )
      )
      .orderBy(asc(categories.sortOrder));
  }
);

export const getFeaturedProducts = createServerFn({ method: "GET" }).handler(
  async () => {
    const db = createDb();
    return db.query.products.findMany({
      limit: 8,
      orderBy: [desc(products.createdAt)],
      where: and(
        eq(products.featured, true),
        eq(products.isActive, true),
        isNotNull(products.categoryId),
        catalogProductFilter,
        consignmentOnlineFilter
      ),
      with: {
        category: true,
        images: {
          limit: 1,
          orderBy: [asc(productImages.sortOrder)],
        },
      },
    });
  }
);

export const getNewArrivals = createServerFn({ method: "GET" }).handler(
  async () => {
    const db = createDb();
    return db.query.products.findMany({
      limit: 8,
      orderBy: [desc(products.createdAt)],
      where: and(
        eq(products.isActive, true),
        catalogProductFilter,
        consignmentOnlineFilter
      ),
      with: {
        category: true,
        images: {
          limit: 1,
          orderBy: [asc(productImages.sortOrder)],
        },
      },
    });
  }
);

export const getProducts = createServerFn({ method: "GET" })
  .inputValidator(
    z.object({
      brand: z.string().optional(),
      category: z.string().optional(),
      condition: z.string().optional(),
      gender: z.string().optional(),
      limit: z.number().default(12),
      maxPrice: z.number().optional(),
      minPrice: z.number().optional(),
      page: z.number().default(1),
      search: z.string().optional(),
      size: z.string().optional(),
      sort: z.enum(["newest", "price_asc", "price_desc", "name"]).optional(),
    })
  )
  .handler(async ({ data }) => {
    const db = createDb();
    const conditions = [
      eq(products.isActive, true),
      catalogProductFilter,
      consignmentOnlineFilter,
    ];

    if (data.category) {
      conditions.push(eq(products.categoryId, data.category));
    }
    if (data.gender) {
      conditions.push(eq(products.gender, data.gender));
    }
    if (data.condition) {
      conditions.push(eq(products.condition, data.condition));
    }
    if (data.brand) {
      conditions.push(eq(products.brand, data.brand));
    }
    if (data.minPrice !== undefined) {
      conditions.push(gte(products.price, data.minPrice));
    }
    if (data.maxPrice !== undefined) {
      conditions.push(lte(products.price, data.maxPrice));
    }
    if (data.search) {
      conditions.push(like(products.title, `%${data.search}%`));
    }
    if (data.size) {
      conditions.push(like(products.sizes, `%"${data.size}"%`));
    }

    const whereClause = and(...conditions);

    const orderBy = (() => {
      switch (data.sort) {
        case "price_asc": {
          return [asc(products.price)];
        }
        case "price_desc": {
          return [desc(products.price)];
        }
        case "name": {
          return [asc(products.title)];
        }
        default: {
          return [desc(products.createdAt)];
        }
      }
    })();

    const offset = (data.page - 1) * data.limit;

    const [items, totalResult] = await Promise.all([
      db.query.products.findMany({
        limit: data.limit,
        offset,
        orderBy,
        where: whereClause,
        with: {
          category: true,
          images: {
            limit: 1,
            orderBy: [asc(productImages.sortOrder)],
          },
        },
      }),
      db.select({ count: count() }).from(products).where(whereClause),
    ]);

    return {
      items,
      limit: data.limit,
      page: data.page,
      total: totalResult[0]?.count ?? 0,
      totalPages: Math.ceil((totalResult[0]?.count ?? 0) / data.limit),
    };
  });

export const getProductBySlug = createServerFn({ method: "GET" })
  .inputValidator(z.string())
  .handler(async ({ data: slug }) => {
    const db = createDb();
    return db.query.products.findFirst({
      where: and(
        eq(products.slug, slug),
        eq(products.isActive, true),
        catalogProductFilter,
        consignmentOnlineFilter
      ),
      with: {
        category: true,
        images: {
          orderBy: [asc(productImages.sortOrder)],
        },
      },
    });
  });

export const getProductBrands = createServerFn({ method: "GET" }).handler(
  async () => {
    const db = createDb();
    const results = await db
      .select({ brand: products.brand })
      .from(products)
      .where(
        and(
          eq(products.isActive, true),
          catalogProductFilter,
          consignmentOnlineFilter
        )
      )
      .groupBy(products.brand);
    return results
      .map((r: { brand: string | null }) => r.brand)
      .filter((brand): brand is string => typeof brand === "string");
  }
);

export const getAvailableSizes = createServerFn({ method: "GET" }).handler(
  async () => {
    const db = createDb();
    const rows = await db
      .select({ sizes: products.sizes })
      .from(products)
      .where(
        and(
          eq(products.isActive, true),
          catalogProductFilter,
          consignmentOnlineFilter
        )
      );
    const seen = new Set<string>();
    for (const row of rows) {
      if (!row.sizes) {
        continue;
      }
      try {
        const parsed: unknown = JSON.parse(row.sizes);
        if (Array.isArray(parsed)) {
          for (const size of parsed) {
            if (typeof size === "string" && size.trim()) {
              seen.add(size.trim());
            }
          }
        }
      } catch {
        // Ignore non-JSON legacy values
      }
    }
    return [...seen].toSorted((a, b) => {
      const numA = Number.parseFloat(a);
      const numB = Number.parseFloat(b);
      if (!Number.isNaN(numA) && !Number.isNaN(numB)) {
        return numA - numB;
      }
      return a.localeCompare(b);
    });
  }
);

const publicEvents = () =>
  requireDb(createDb())
    .select({
      ...getTableColumns(events),
      remaining: sql<
        number | null
      >`case when ${events.capacity} is null then null else max(0, ${events.capacity} - (select coalesce(sum(${eventRegistrations.seats}),0) from ${eventRegistrations} where ${eventRegistrations.eventId}="events"."id" and ${eventRegistrations.status}<>'cancelled')) end`,
    })
    .from(events);
export const getEvents = createServerFn({ method: "GET" }).handler(async () =>
  publicEvents().where(eq(events.isActive, true)).orderBy(asc(events.startDate))
);
export const getEventBySlug = createServerFn({ method: "GET" })
  .inputValidator(z.string())
  .handler(async ({ data: slug }) => {
    const [event] = await publicEvents()
      .where(and(eq(events.slug, slug), eq(events.isActive, true)))
      .limit(1);
    return event;
  });

export const getPromotions = createServerFn({ method: "GET" })
  .inputValidator(z.enum(["homepage", "shop", "both"]).optional())
  .handler(async ({ data: location }) => {
    const db = createDb();
    const conditions = [eq(promotions.isActive, true)];

    if (location) {
      conditions.push(
        sql`${promotions.displayLocation} = ${location} OR ${promotions.displayLocation} = 'both'`
      );
    }

    return db.query.promotions.findMany({
      orderBy: [asc(promotions.sortOrder)],
      where: and(...conditions),
    });
  });

export type { BusinessContact } from "@reluxury/db";

export const getFooterContact = createServerFn({ method: "GET" }).handler(
  async () => {
    const db = createDb();
    return readBusinessContact(db);
  }
);
