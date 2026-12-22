import { z } from "zod";

import { QUICK_INTAKE_MAX_PHOTOS } from "./consignment";

export const ownershipModeSchema = z.enum([
  "consignment",
  "outright",
  "store_stock",
]);

const photoListSchema = z
  .array(z.string().min(1).max(15_000_000))
  .max(QUICK_INTAKE_MAX_PHOTOS);

const contactFieldsSchema = z.object({
  sellerEmail: z
    .union([z.email(), z.literal("")])
    .optional()
    .nullable(),
  sellerName: z.string().trim().min(1, "Seller name is required").max(160),
  sellerPhone: z.string().trim().max(40).optional().nullable(),
});

/**
 * Field rules without defaults. Partial updates must use this schema so
 * omitted fields stay omitted instead of being reset to defaults (for
 * example, ownershipMode falling back to "consignment").
 */
export const itemFieldsBaseSchema = contactFieldsSchema.extend({
  brand: z.string().trim().max(120).optional().nullable(),
  category: z.string().trim().max(120).optional().nullable(),
  condition: z.string().trim().max(60).optional().nullable(),
  description: z.string().trim().max(4000).optional().nullable(),
  listingPrice: z.number().positive().max(1_000_000).nullable().optional(),
  notes: z.string().trim().max(2000).optional().nullable(),
  ownershipMode: ownershipModeSchema,
  photos: photoListSchema,
  size: z.string().trim().max(60).optional().nullable(),
  title: z.string().trim().min(1, "Item title is required").max(200),
});

export const itemFieldsSchema = itemFieldsBaseSchema.extend({
  ownershipMode: ownershipModeSchema.default("consignment"),
  photos: photoListSchema.default([]),
});

export const quickDraftSchema = itemFieldsSchema
  .omit({ listingPrice: true })
  .extend({
    id: z.string().optional(),
    intakeSubmissionId: z.string().nullable().optional(),
  });

export const updateItemSchema = itemFieldsBaseSchema
  .partial()
  .extend({ id: z.string() });
