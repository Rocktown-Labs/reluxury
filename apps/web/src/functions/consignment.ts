/* oxlint-disable complexity */
import { createDb } from "@reluxury/db";
import {
  cartItems,
  consignmentItems,
  consignmentSettings,
  consignmentTermsSnapshots,
  intakeSubmissions,
  productImages,
  products,
  quickIntakeDrafts,
} from "@reluxury/db/schema";
import { env } from "@reluxury/env/server";
import { createServerFn } from "@tanstack/react-start";
import { and, desc, eq, isNotNull, ne, notInArray } from "drizzle-orm";
import { z } from "zod";

import { auditAction } from "@/lib/audit";
import {
  buildTermsSnapshot,
  canMarkInStoreSale,
  evaluatePayoutEligibility,
  hasMinimalSellerContact,
  isSaleReady,
  normalizeCommissionPercent,
  parsePhotoUrls,
  QUICK_INTAKE_MAX_PHOTOS,
  QUICK_INTAKE_MAX_UPLOAD_BYTES,
  sanitizePayoutTiming,
} from "@/lib/consignment";
import { requireDb } from "@/lib/db";
import type { AppDb } from "@/lib/db";
import { normalizePhoneToMasked } from "@/lib/phone";
import { requireStaffPermission } from "@/lib/staff-auth";
import { authMiddleware } from "@/middleware/auth";

const SETTINGS_ID = "default";

const QUICK_INTAKE_IMAGE_MIME_TYPES = new Set([
  "image/jpeg",
  "image/jpg",
  "image/png",
  "image/webp",
  "image/gif",
  "image/heic",
  "image/heif",
]);
function decodeBase64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.codePointAt(i) ?? 0;
  }
  return bytes;
}

function toSafeFileName(name: string): string {
  return name.toLowerCase().replaceAll(/[^a-z0-9.\-_]/g, "-");
}

const ownershipModeSchema = z.enum(["consignment", "outright", "store_stock"]);

const photoListSchema = z
  .array(z.string().min(1).max(15_000_000))
  .max(QUICK_INTAKE_MAX_PHOTOS)
  .default([]);

const contactFieldsSchema = z.object({
  sellerEmail: z
    .union([z.email(), z.literal("")])
    .optional()
    .nullable(),
  sellerName: z.string().trim().min(1, "Seller name is required").max(160),
  sellerPhone: z.string().trim().max(40).optional().nullable(),
});

const itemFieldsSchema = contactFieldsSchema.extend({
  brand: z.string().trim().max(120).optional().nullable(),
  category: z.string().trim().max(120).optional().nullable(),
  condition: z.string().trim().max(60).optional().nullable(),
  description: z.string().trim().max(4000).optional().nullable(),
  listingPrice: z.number().positive().max(1_000_000).nullable().optional(),
  notes: z.string().trim().max(2000).optional().nullable(),
  ownershipMode: ownershipModeSchema.default("consignment"),
  photos: photoListSchema,
  size: z.string().trim().max(60).optional().nullable(),
  title: z.string().trim().min(1, "Item title is required").max(200),
});

const quickDraftSchema = itemFieldsSchema.omit({ listingPrice: true }).extend({
  id: z.string().optional(),
  intakeSubmissionId: z.string().nullable().optional(),
});

function cleanText(value: string | null | undefined): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeContact(data: {
  sellerEmail?: string | null;
  sellerName: string;
  sellerPhone?: string | null;
}) {
  if (!hasMinimalSellerContact(data)) {
    throw new Error(
      "Add a seller name and at least a phone number or email for the quick intake draft"
    );
  }
  return {
    sellerEmail: cleanText(data.sellerEmail),
    sellerName: data.sellerName.trim(),
    sellerPhone:
      normalizePhoneToMasked(cleanText(data.sellerPhone) ?? undefined) ??
      cleanText(data.sellerPhone),
  };
}

function initialWorkflowState(
  ownershipMode: "consignment" | "outright" | "store_stock"
) {
  if (ownershipMode === "consignment") {
    return { status: "terms_pending" as const, termsStatus: "unset" as const };
  }
  return {
    status: "ready_to_list" as const,
    termsStatus: "not_required" as const,
  };
}

async function readSettings(db: AppDb) {
  const row = await db.query.consignmentSettings.findFirst({
    where: eq(consignmentSettings.id, SETTINGS_ID),
  });
  return {
    commissionPercent: row?.commissionPercent ?? null,
    payoutTiming: row?.payoutTiming ?? null,
    updatedAt: row?.updatedAt ?? null,
  };
}

async function assertIntakeRecordExists(
  db: AppDb,
  intakeSubmissionId: string | null | undefined
) {
  if (!intakeSubmissionId) {
    return;
  }
  const record = await db.query.intakeSubmissions.findFirst({
    columns: { id: true },
    where: eq(intakeSubmissions.id, intakeSubmissionId),
  });
  if (!record) {
    throw new Error("Linked intake record was not found");
  }
}

function slugifyTitle(value: string): string {
  const slug = value
    .toLowerCase()
    .normalize("NFKD")
    .replaceAll(/[^a-z0-9]+/g, "-")
    .replaceAll(/^-+|-+$/g, "")
    .slice(0, 60);
  return slug.length > 0 ? slug : "consignment-item";
}

async function uniqueProductSlug(db: AppDb, base: string): Promise<string> {
  let candidate = base;
  let suffix = 2;
  while (
    await db.query.products.findFirst({
      columns: { id: true },
      where: eq(products.slug, candidate),
    })
  ) {
    candidate = `${base}-${suffix}`;
    suffix += 1;
  }
  return candidate;
}

const PRODUCT_CONDITIONS = [
  "new",
  "like_new",
  "excellent",
  "good",
  "fair",
] as const;
type ProductCondition = (typeof PRODUCT_CONDITIONS)[number];

function toProductCondition(
  value: string | null | undefined
): ProductCondition {
  const normalized = (value ?? "").toLowerCase().replaceAll(/[\s-]+/g, "_");
  return (PRODUCT_CONDITIONS as readonly string[]).includes(normalized)
    ? (normalized as ProductCondition)
    : "good";
}

export const adminUploadQuickIntakePhoto = createServerFn({ method: "POST" })
  .inputValidator(
    z.object({
      base64: z.string().min(1),
      contentType: z.string().min(1),
      fileName: z.string().min(1),
    })
  )
  .middleware([authMiddleware])
  .handler(async ({ context, data }) => {
    requireStaffPermission(context, "intake.manage");
    if (!QUICK_INTAKE_IMAGE_MIME_TYPES.has(data.contentType)) {
      throw new Error("Unsupported image format");
    }
    const bytes = decodeBase64ToBytes(data.base64);
    if (bytes.byteLength > QUICK_INTAKE_MAX_UPLOAD_BYTES) {
      throw new Error("Image exceeds 10MB upload limit");
    }
    const r2 = env.PRODUCT_IMAGES;
    const publicBase = env.PRODUCT_IMAGES_PUBLIC_URL;
    if (!r2 || !publicBase) {
      return { url: `data:${data.contentType};base64,${data.base64}` };
    }
    const hasExtension = data.fileName.includes(".");
    const uploadName = hasExtension ? data.fileName : `${data.fileName}.jpg`;
    const key = `quick-intake/${context.session?.user.id ?? "staff"}/${Date.now()}-${crypto.randomUUID()}-${toSafeFileName(uploadName)}`;
    await r2.put(key, bytes, {
      httpMetadata: { contentType: data.contentType },
    });
    return { url: `${publicBase.replace(/\/+$/, "")}/${key}` };
  });

export const adminGetConsignmentOverview = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .handler(async ({ context }) => {
    requireStaffPermission(context, "intake.manage");
    const db = requireDb(createDb());
    const [settings, items, drafts, intakes] = await Promise.all([
      readSettings(db),
      db.query.consignmentItems.findMany({
        orderBy: [desc(consignmentItems.createdAt)],
        with: {
          intakeSubmission: {
            columns: {
              contactName: true,
              createdAt: true,
              id: true,
              status: true,
              type: true,
            },
          },
          product: {
            columns: {
              id: true,
              isActive: true,
              price: true,
              slug: true,
              title: true,
            },
          },
          snapshots: {
            orderBy: [desc(consignmentTermsSnapshots.agreedAt)],
          },
        },
      }),
      db.query.quickIntakeDrafts.findMany({
        orderBy: [desc(quickIntakeDrafts.createdAt)],
        with: {
          intakeSubmission: {
            columns: {
              contactName: true,
              createdAt: true,
              id: true,
              status: true,
              type: true,
            },
          },
        },
      }),
      db.query.intakeSubmissions.findMany({
        columns: {
          contactEmail: true,
          contactName: true,
          createdAt: true,
          id: true,
          items: true,
          phone: true,
          status: true,
          type: true,
        },
        limit: 100,
        orderBy: [desc(intakeSubmissions.createdAt)],
      }),
    ]);
    return { drafts, intakes, items, settings };
  });

export const adminGetConsignmentItem = createServerFn({ method: "GET" })
  .inputValidator(z.string())
  .middleware([authMiddleware])
  .handler(async ({ context, data: id }) => {
    requireStaffPermission(context, "intake.manage");
    const db = requireDb(createDb());
    const item = await db.query.consignmentItems.findFirst({
      where: eq(consignmentItems.id, id),
      with: {
        intakeSubmission: true,
        product: {
          with: {
            images: true,
          },
        },
        snapshots: {
          orderBy: [desc(consignmentTermsSnapshots.agreedAt)],
        },
      },
    });
    if (!item) {
      throw new Error("Consignment item not found");
    }
    const settings = await readSettings(db);
    const linkedDraft = await db.query.quickIntakeDrafts.findFirst({
      where: eq(quickIntakeDrafts.consignmentItemId, id),
    });
    return { draft: linkedDraft ?? null, item, settings };
  });

export const adminGetQuickIntakeDraft = createServerFn({ method: "GET" })
  .inputValidator(z.string())
  .middleware([authMiddleware])
  .handler(async ({ context, data: id }) => {
    requireStaffPermission(context, "intake.manage");
    const db = requireDb(createDb());
    const draft = await db.query.quickIntakeDrafts.findFirst({
      where: eq(quickIntakeDrafts.id, id),
      with: {
        consignmentItem: true,
        intakeSubmission: true,
      },
    });
    if (!draft) {
      throw new Error("Quick intake draft not found");
    }
    const intakes = await db.query.intakeSubmissions.findMany({
      columns: {
        contactEmail: true,
        contactName: true,
        createdAt: true,
        id: true,
        phone: true,
        status: true,
        type: true,
      },
      limit: 100,
      orderBy: [desc(intakeSubmissions.createdAt)],
    });
    return { draft, intakes, settings: await readSettings(db) };
  });

export const adminUpdateConsignmentSettings = createServerFn({
  method: "POST",
})
  .inputValidator(
    z.object({
      commissionPercent: z.number().min(0).max(100).nullable(),
      payoutTiming: z.string().trim().max(120).nullable(),
    })
  )
  .middleware([authMiddleware])
  .handler(async ({ context, data }) => {
    requireStaffPermission(context, "settings.manage");
    const db = requireDb(createDb());
    const commissionPercent = normalizeCommissionPercent(
      data.commissionPercent
    );
    if (data.commissionPercent !== null && commissionPercent === null) {
      throw new Error("Commission must be between 0 and 100");
    }
    const payoutTiming = sanitizePayoutTiming(data.payoutTiming);
    const actorUserId = context.session?.user.id ?? null;
    const existing = await db.query.consignmentSettings.findFirst({
      where: eq(consignmentSettings.id, SETTINGS_ID),
    });
    if (existing) {
      await db
        .update(consignmentSettings)
        .set({ commissionPercent, payoutTiming, updatedBy: actorUserId })
        .where(eq(consignmentSettings.id, SETTINGS_ID));
    } else {
      await db.insert(consignmentSettings).values({
        commissionPercent,
        id: SETTINGS_ID,
        payoutTiming,
        updatedBy: actorUserId,
      });
    }
    await auditAction({
      action: "consignment.settings_updated",
      actorUserId,
      details: { commissionPercent, payoutTiming },
      entityId: SETTINGS_ID,
      entityType: "consignment_settings",
    });
    return { commissionPercent, payoutTiming };
  });

export const adminSaveQuickIntakeDraft = createServerFn({ method: "POST" })
  .inputValidator(quickDraftSchema)
  .middleware([authMiddleware])
  .handler(async ({ context, data }) => {
    requireStaffPermission(context, "intake.manage");
    const db = requireDb(createDb());
    const actorUserId = context.session?.user.id ?? null;
    const contact = normalizeContact(data);
    await assertIntakeRecordExists(db, data.intakeSubmissionId);
    const values = {
      ...contact,
      brand: cleanText(data.brand),
      category: cleanText(data.category),
      condition: cleanText(data.condition),
      description: cleanText(data.description),
      intakeSubmissionId: data.intakeSubmissionId || null,
      notes: cleanText(data.notes),
      ownershipMode: data.ownershipMode,
      photos: JSON.stringify(data.photos),
      size: cleanText(data.size),
      title: data.title.trim(),
    };

    if (data.id) {
      const existing = await db.query.quickIntakeDrafts.findFirst({
        where: eq(quickIntakeDrafts.id, data.id),
      });
      if (!existing) {
        throw new Error("Quick intake draft not found");
      }
      if (existing.status === "converted") {
        throw new Error("Converted drafts cannot be edited");
      }
      if (existing.status === "archived") {
        throw new Error("Archived drafts cannot be edited");
      }
      await db
        .update(quickIntakeDrafts)
        .set(values)
        .where(eq(quickIntakeDrafts.id, data.id));
      await auditAction({
        action: "quick_intake.draft_updated",
        actorUserId,
        details: { ownershipMode: data.ownershipMode },
        entityId: data.id,
        entityType: "quick_intake_draft",
      });
      return { id: data.id };
    }

    const id = crypto.randomUUID();
    await db.insert(quickIntakeDrafts).values({
      ...values,
      createdBy: actorUserId,
      id,
      status: "draft",
    });
    await auditAction({
      action: "quick_intake.draft_created",
      actorUserId,
      details: {
        intakeSubmissionId: data.intakeSubmissionId || null,
        ownershipMode: data.ownershipMode,
        photoCount: data.photos.length,
      },
      entityId: id,
      entityType: "quick_intake_draft",
    });
    return { id };
  });

export const adminArchiveQuickIntakeDraft = createServerFn({ method: "POST" })
  .inputValidator(z.string())
  .middleware([authMiddleware])
  .handler(async ({ context, data: id }) => {
    requireStaffPermission(context, "intake.manage");
    const db = requireDb(createDb());
    const draft = await db.query.quickIntakeDrafts.findFirst({
      where: eq(quickIntakeDrafts.id, id),
    });
    if (!draft) {
      throw new Error("Quick intake draft not found");
    }
    if (draft.status === "converted") {
      throw new Error("Converted drafts cannot be archived");
    }
    await db
      .update(quickIntakeDrafts)
      .set({ status: "archived" })
      .where(eq(quickIntakeDrafts.id, id));
    await auditAction({
      action: "quick_intake.draft_archived",
      actorUserId: context.session?.user.id,
      entityId: id,
      entityType: "quick_intake_draft",
    });
    return { success: true };
  });

export const adminConvertQuickIntakeDraftToItem = createServerFn({
  method: "POST",
})
  .inputValidator(z.object({ draftId: z.string() }))
  .middleware([authMiddleware])
  .handler(async ({ context, data }) => {
    requireStaffPermission(context, "intake.manage");
    const db = requireDb(createDb());
    const draft = await db.query.quickIntakeDrafts.findFirst({
      where: eq(quickIntakeDrafts.id, data.draftId),
    });
    if (!draft) {
      throw new Error("Quick intake draft not found");
    }
    if (draft.status === "converted" || draft.consignmentItemId) {
      throw new Error("This quick intake draft was already converted");
    }
    if (draft.status === "archived") {
      throw new Error("Archived drafts cannot be converted");
    }
    await assertIntakeRecordExists(db, draft.intakeSubmissionId);
    const itemId = crypto.randomUUID();
    const actorUserId = context.session?.user.id ?? null;
    const workflow = initialWorkflowState(draft.ownershipMode);
    // Atomically claim the draft so concurrent convert clicks cannot create
    // duplicate consignment items. The linked item id is written after the
    // item row exists because D1 enforces the foreign key immediately.
    const claimed = await db
      .update(quickIntakeDrafts)
      .set({ status: "converted" })
      .where(
        and(
          eq(quickIntakeDrafts.id, draft.id),
          eq(quickIntakeDrafts.status, "draft")
        )
      )
      .returning({ id: quickIntakeDrafts.id });
    if (claimed.length === 0) {
      throw new Error(
        "This quick intake draft was already converted or archived"
      );
    }
    try {
      await db.insert(consignmentItems).values({
        brand: draft.brand,
        category: draft.category,
        condition: draft.condition,
        createdBy: actorUserId,
        description: draft.description,
        id: itemId,
        intakeSubmissionId: draft.intakeSubmissionId,
        notes: draft.notes,
        ownershipMode: draft.ownershipMode,
        photos: draft.photos,
        sellerEmail: draft.sellerEmail,
        sellerName: draft.sellerName,
        sellerPhone: draft.sellerPhone,
        size: draft.size,
        status: workflow.status,
        termsStatus: workflow.termsStatus,
        title: draft.title,
      });
      const linked = await db
        .update(quickIntakeDrafts)
        .set({ consignmentItemId: itemId })
        .where(
          and(
            eq(quickIntakeDrafts.id, draft.id),
            eq(quickIntakeDrafts.status, "converted")
          )
        )
        .returning({ id: quickIntakeDrafts.id });
      if (linked.length === 0) {
        throw new Error("Could not link the converted draft to its item");
      }
    } catch (error) {
      await db.delete(consignmentItems).where(eq(consignmentItems.id, itemId));
      await db
        .update(quickIntakeDrafts)
        .set({ consignmentItemId: null, status: "draft" })
        .where(
          and(
            eq(quickIntakeDrafts.id, draft.id),
            eq(quickIntakeDrafts.status, "converted")
          )
        );
      throw error;
    }
    await auditAction({
      action: "quick_intake.converted",
      actorUserId,
      details: {
        intakeSubmissionId: draft.intakeSubmissionId,
        ownershipMode: draft.ownershipMode,
      },
      entityId: itemId,
      entityType: "consignment_item",
    });
    return { itemId };
  });

export const adminCreateConsignmentItem = createServerFn({ method: "POST" })
  .inputValidator(
    itemFieldsSchema.extend({
      intakeSubmissionId: z.string().nullable().optional(),
    })
  )
  .middleware([authMiddleware])
  .handler(async ({ context, data }) => {
    requireStaffPermission(context, "intake.manage");
    const db = requireDb(createDb());
    const actorUserId = context.session?.user.id ?? null;
    const contact = normalizeContact(data);
    await assertIntakeRecordExists(db, data.intakeSubmissionId);
    const workflow = initialWorkflowState(data.ownershipMode);
    const id = crypto.randomUUID();
    await db.insert(consignmentItems).values({
      ...contact,
      brand: cleanText(data.brand),
      category: cleanText(data.category),
      condition: cleanText(data.condition),
      createdBy: actorUserId,
      description: cleanText(data.description),
      id,
      intakeSubmissionId: data.intakeSubmissionId || null,
      listingPrice: data.listingPrice ?? null,
      notes: cleanText(data.notes),
      ownershipMode: data.ownershipMode,
      photos: JSON.stringify(data.photos),
      size: cleanText(data.size),
      status: workflow.status,
      termsStatus: workflow.termsStatus,
      title: data.title.trim(),
    });
    await auditAction({
      action: "consignment.item_created",
      actorUserId,
      details: {
        intakeSubmissionId: data.intakeSubmissionId || null,
        ownershipMode: data.ownershipMode,
      },
      entityId: id,
      entityType: "consignment_item",
    });
    return { id };
  });

export const adminUpdateConsignmentItem = createServerFn({ method: "POST" })
  .inputValidator(
    itemFieldsSchema.partial().extend({
      id: z.string(),
    })
  )
  .middleware([authMiddleware])
  .handler(async ({ context, data }) => {
    requireStaffPermission(context, "intake.manage");
    const db = requireDb(createDb());
    const existing = await db.query.consignmentItems.findFirst({
      where: eq(consignmentItems.id, data.id),
    });
    if (!existing) {
      throw new Error("Consignment item not found");
    }
    if (
      existing.status === "sold_in_store" ||
      existing.status === "sold_online"
    ) {
      throw new Error("Sold items can no longer be edited");
    }
    const update: Record<string, unknown> = {};
    if (
      data.sellerName !== undefined ||
      data.sellerPhone !== undefined ||
      data.sellerEmail !== undefined
    ) {
      const contact = normalizeContact({
        sellerEmail:
          data.sellerEmail === undefined
            ? existing.sellerEmail
            : data.sellerEmail,
        sellerName: data.sellerName ?? existing.sellerName,
        sellerPhone:
          data.sellerPhone === undefined
            ? existing.sellerPhone
            : data.sellerPhone,
      });
      update.sellerName = contact.sellerName;
      update.sellerPhone = contact.sellerPhone;
      update.sellerEmail = contact.sellerEmail;
    }
    if (data.title !== undefined) {
      update.title = data.title.trim();
    }
    if (data.brand !== undefined) {
      update.brand = cleanText(data.brand);
    }
    if (data.category !== undefined) {
      update.category = cleanText(data.category);
    }
    if (data.condition !== undefined) {
      update.condition = cleanText(data.condition);
    }
    if (data.size !== undefined) {
      update.size = cleanText(data.size);
    }
    if (data.description !== undefined) {
      update.description = cleanText(data.description);
    }
    if (data.notes !== undefined) {
      update.notes = cleanText(data.notes);
    }
    if (data.photos !== undefined) {
      update.photos = JSON.stringify(data.photos);
    }
    if (data.listingPrice !== undefined) {
      if (
        existing.termsStatus === "agreed" &&
        data.listingPrice !== existing.listingPrice
      ) {
        throw new Error(
          "Listing price is locked with this item's agreed terms snapshot"
        );
      }
      update.listingPrice = data.listingPrice;
    }
    const ownershipChanged =
      data.ownershipMode !== undefined &&
      data.ownershipMode !== existing.ownershipMode &&
      existing.termsStatus !== "agreed";
    if (ownershipChanged && data.ownershipMode) {
      update.ownershipMode = data.ownershipMode;
      const workflow = initialWorkflowState(data.ownershipMode);
      update.termsStatus = workflow.termsStatus;
      if (
        existing.status === "terms_pending" ||
        existing.status === "ready_to_list" ||
        existing.status === "listed"
      ) {
        update.status = workflow.status;
      }
    }
    await db
      .update(consignmentItems)
      .set(update)
      .where(eq(consignmentItems.id, data.id));
    if (ownershipChanged && existing.productId) {
      // A mode change re-opens terms review, so take the listing offline.
      await db
        .update(products)
        .set({ isActive: false })
        .where(eq(products.id, existing.productId));
      await db
        .delete(cartItems)
        .where(eq(cartItems.productId, existing.productId));
    }
    await auditAction({
      action: "consignment.item_updated",
      actorUserId: context.session?.user.id,
      details: { fields: Object.keys(update) },
      entityId: data.id,
      entityType: "consignment_item",
    });
    return { success: true };
  });

export const adminAgreeConsignmentTerms = createServerFn({ method: "POST" })
  .inputValidator(
    z.object({
      commissionPercent: z.number().min(0).max(100),
      itemId: z.string(),
      listingPrice: z.number().positive().max(1_000_000),
      payoutTiming: z.string().trim().min(1).max(120),
    })
  )
  .middleware([authMiddleware])
  .handler(async ({ context, data }) => {
    requireStaffPermission(context, "intake.manage");
    const db = requireDb(createDb());
    const item = await db.query.consignmentItems.findFirst({
      where: eq(consignmentItems.id, data.itemId),
    });
    if (!item) {
      throw new Error("Consignment item not found");
    }
    if (item.ownershipMode !== "consignment") {
      throw new Error("Only consignment items need consignment terms");
    }
    if (item.termsStatus === "agreed") {
      throw new Error(
        "Terms are already agreed for this item; agreed terms are preserved and cannot be rewritten"
      );
    }
    if (
      item.status === "sold_in_store" ||
      item.status === "sold_online" ||
      item.status === "withdrawn"
    ) {
      throw new Error("This item can no longer receive terms");
    }
    const agreedAt = new Date();
    const actorUserId = context.session?.user.id ?? null;
    const snapshot = buildTermsSnapshot({
      agreedAt,
      agreedBy: actorUserId,
      commissionPercent: data.commissionPercent,
      listingPrice: data.listingPrice,
      payoutTiming: data.payoutTiming,
    });
    const termsFields = {
      commissionPercent: snapshot.commissionPercent,
      listingPrice: snapshot.listingPrice,
      payoutTiming: snapshot.payoutTiming,
      termsAgreedAt: agreedAt,
      termsAgreedBy: actorUserId,
      termsSnapshot: JSON.stringify(snapshot),
      termsStatus: "agreed" as const,
    };
    await db
      .update(consignmentItems)
      .set({
        ...termsFields,
        status: item.status === "terms_pending" ? "ready_to_list" : item.status,
      })
      .where(eq(consignmentItems.id, item.id));
    await db.insert(consignmentTermsSnapshots).values({
      agreedAt,
      agreedBy: actorUserId,
      commissionPercent: snapshot.commissionPercent,
      id: crypto.randomUUID(),
      itemId: item.id,
      listingPrice: snapshot.listingPrice,
      payoutTiming: snapshot.payoutTiming,
      sellerPayout: snapshot.sellerPayout,
      storeCommission: snapshot.storeCommission,
    });
    if (item.productId) {
      await db
        .update(products)
        .set({ price: snapshot.listingPrice, salePrice: null })
        .where(eq(products.id, item.productId));
    }
    await auditAction({
      action: "consignment.terms_agreed",
      actorUserId,
      details: {
        commissionPercent: snapshot.commissionPercent,
        listingPrice: snapshot.listingPrice,
        payoutTiming: snapshot.payoutTiming,
        sellerPayout: snapshot.sellerPayout,
        storeCommission: snapshot.storeCommission,
      },
      entityId: item.id,
      entityType: "consignment_item",
    });
    return { snapshot };
  });

export const adminCreateProductFromConsignmentItem = createServerFn({
  method: "POST",
})
  .inputValidator(
    z.object({
      categoryId: z.string().nullable().optional(),
      gender: z.enum(["women", "men", "unisex"]).default("women"),
      itemId: z.string(),
      sizes: z.array(z.string()).optional(),
      slug: z.string().trim().max(120).optional().nullable(),
    })
  )
  .middleware([authMiddleware])
  .handler(async ({ context, data }) => {
    requireStaffPermission(context, "intake.manage");
    const db = requireDb(createDb());
    const item = await db.query.consignmentItems.findFirst({
      where: eq(consignmentItems.id, data.itemId),
    });
    if (!item) {
      throw new Error("Consignment item not found");
    }
    if (item.productId) {
      throw new Error("This item already has a linked product listing");
    }
    if (typeof item.listingPrice !== "number" || item.listingPrice <= 0) {
      throw new Error("Set a listing price before creating a product listing");
    }
    const productId = crypto.randomUUID();
    const baseSlug = slugifyTitle(data.slug || item.title);
    const slug = await uniqueProductSlug(db, baseSlug);
    const photos = parsePhotoUrls(item.photos);
    const sizes = data.sizes ?? (item.size ? [item.size] : undefined);
    await db.insert(products).values({
      brand: item.brand,
      categoryId: data.categoryId ?? null,
      condition: toProductCondition(item.condition),
      description: item.description,
      gender: data.gender,
      id: productId,
      isActive: false,
      price: item.listingPrice,
      quantity: 1,
      sizes: sizes && sizes.length > 0 ? JSON.stringify(sizes) : null,
      slug,
      title: item.title,
    });
    if (photos.length > 0) {
      await db.insert(productImages).values(
        photos.map((url, index) => ({
          id: crypto.randomUUID(),
          isPrimary: index === 0,
          productId,
          sortOrder: index,
          url,
        }))
      );
    }
    await db
      .update(consignmentItems)
      .set({ productId })
      .where(eq(consignmentItems.id, item.id));
    await auditAction({
      action: "consignment.product_created",
      actorUserId: context.session?.user.id,
      details: { productId, slug },
      entityId: item.id,
      entityType: "consignment_item",
    });
    return { productId, slug };
  });

export const adminLinkConsignmentProduct = createServerFn({ method: "POST" })
  .inputValidator(z.object({ itemId: z.string(), productId: z.string() }))
  .middleware([authMiddleware])
  .handler(async ({ context, data }) => {
    requireStaffPermission(context, "intake.manage");
    const db = requireDb(createDb());
    const item = await db.query.consignmentItems.findFirst({
      where: eq(consignmentItems.id, data.itemId),
    });
    if (!item) {
      throw new Error("Consignment item not found");
    }
    if (item.productId && item.productId !== data.productId) {
      throw new Error("This item is already linked to another product");
    }
    const product = await db.query.products.findFirst({
      where: eq(products.id, data.productId),
    });
    if (!product) {
      throw new Error("Product not found");
    }
    const otherLink = await db.query.consignmentItems.findFirst({
      where: and(
        eq(consignmentItems.productId, data.productId),
        ne(consignmentItems.id, item.id)
      ),
    });
    if (otherLink) {
      throw new Error("That product is already linked to another intake item");
    }
    await db
      .update(consignmentItems)
      .set({ productId: product.id })
      .where(eq(consignmentItems.id, item.id));
    // Until terms are agreed and the item is published, keep it offline.
    if (!isSaleReady(item) || item.status !== "listed") {
      await db
        .update(products)
        .set({ isActive: false })
        .where(eq(products.id, product.id));
    }
    await auditAction({
      action: "consignment.product_linked",
      actorUserId: context.session?.user.id,
      details: { productId: product.id },
      entityId: item.id,
      entityType: "consignment_item",
    });
    return { success: true };
  });

export const adminPublishConsignmentItem = createServerFn({ method: "POST" })
  .inputValidator(z.object({ itemId: z.string() }))
  .middleware([authMiddleware])
  .handler(async ({ context, data }) => {
    requireStaffPermission(context, "intake.manage");
    const db = requireDb(createDb());
    const item = await db.query.consignmentItems.findFirst({
      where: eq(consignmentItems.id, data.itemId),
    });
    if (!item) {
      throw new Error("Consignment item not found");
    }
    if (!isSaleReady(item)) {
      throw new Error(
        "Agree consignment terms before listing this item online"
      );
    }
    if (!item.productId) {
      throw new Error("Create or link a product listing before publishing");
    }
    if (
      item.status === "sold_in_store" ||
      item.status === "sold_online" ||
      item.status === "returned"
    ) {
      throw new Error("Sold or returned items cannot be published");
    }
    // Relisting a withdrawn one-of-a-kind item restores a single unit of stock.
    await db
      .update(products)
      .set({
        isActive: true,
        ...(item.status === "withdrawn" ? { quantity: 1 } : {}),
      })
      .where(eq(products.id, item.productId));
    await db
      .update(consignmentItems)
      .set({ listedAt: new Date(), status: "listed" })
      .where(eq(consignmentItems.id, item.id));
    await auditAction({
      action: "consignment.listed",
      actorUserId: context.session?.user.id,
      details: { productId: item.productId },
      entityId: item.id,
      entityType: "consignment_item",
    });
    return { success: true };
  });

export const adminMarkConsignmentInStoreSale = createServerFn({
  method: "POST",
})
  .inputValidator(
    z.object({
      itemId: z.string(),
      note: z.string().trim().max(500).optional().nullable(),
      salePrice: z.number().positive().max(1_000_000),
    })
  )
  .middleware([authMiddleware])
  .handler(async ({ context, data }) => {
    requireStaffPermission(context, "intake.manage");
    const db = requireDb(createDb());
    const item = await db.query.consignmentItems.findFirst({
      where: eq(consignmentItems.id, data.itemId),
    });
    if (!item) {
      throw new Error("Consignment item not found");
    }
    if (!canMarkInStoreSale(item)) {
      if (item.ownershipMode === "consignment" && !isSaleReady(item)) {
        throw new Error("Agree consignment terms before recording a sale");
      }
      throw new Error("This item is not ready to be marked sold in store");
    }
    const actorUserId = context.session?.user.id ?? null;
    const payout = evaluatePayoutEligibility({
      item,
      salePrice: data.salePrice,
    });
    await db
      .update(consignmentItems)
      .set({
        inStoreSaleAt: new Date(),
        inStoreSaleBy: actorUserId,
        inStoreSaleNote: cleanText(data.note),
        inStoreSalePrice: data.salePrice,
        status: "sold_in_store",
      })
      .where(eq(consignmentItems.id, item.id));
    if (item.productId) {
      await db
        .update(products)
        .set({ isActive: false, quantity: 0 })
        .where(eq(products.id, item.productId));
      await db.delete(cartItems).where(eq(cartItems.productId, item.productId));
    }
    await auditAction({
      action: "consignment.in_store_sale",
      actorUserId,
      details: {
        payoutEligible: payout.eligible,
        payoutTiming: payout.payoutTiming,
        salePrice: data.salePrice,
        sellerPayoutPreview: payout.sellerPayout,
        storeCommissionPreview: payout.storeCommission,
      },
      entityId: item.id,
      entityType: "consignment_item",
    });
    return { payout, success: true };
  });

export const adminWithdrawConsignmentItem = createServerFn({ method: "POST" })
  .inputValidator(z.object({ itemId: z.string() }))
  .middleware([authMiddleware])
  .handler(async ({ context, data }) => {
    requireStaffPermission(context, "intake.manage");
    const db = requireDb(createDb());
    const item = await db.query.consignmentItems.findFirst({
      where: eq(consignmentItems.id, data.itemId),
    });
    if (!item) {
      throw new Error("Consignment item not found");
    }
    if (item.status === "sold_in_store" || item.status === "sold_online") {
      throw new Error("Sold items cannot be withdrawn");
    }
    await db
      .update(consignmentItems)
      .set({ status: "withdrawn" })
      .where(eq(consignmentItems.id, item.id));
    if (item.productId) {
      await db
        .update(products)
        .set({ isActive: false, quantity: 0 })
        .where(eq(products.id, item.productId));
      await db.delete(cartItems).where(eq(cartItems.productId, item.productId));
    }
    await auditAction({
      action: "consignment.withdrawn",
      actorUserId: context.session?.user.id,
      entityId: item.id,
      entityType: "consignment_item",
    });
    return { success: true };
  });

export const adminGetUnlinkedProducts = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .handler(async ({ context }) => {
    requireStaffPermission(context, "intake.manage");
    const db = requireDb(createDb());
    const linked = await db
      .select({ productId: consignmentItems.productId })
      .from(consignmentItems)
      .where(isNotNull(consignmentItems.productId));
    const linkedIds = linked
      .map((row) => row.productId)
      .filter((id): id is string => typeof id === "string");
    return db.query.products.findMany({
      columns: {
        id: true,
        isActive: true,
        price: true,
        slug: true,
        title: true,
      },
      limit: 200,
      orderBy: [desc(products.createdAt)],
      where:
        linkedIds.length > 0 ? notInArray(products.id, linkedIds) : undefined,
    });
  });
