export type OwnershipMode = "consignment" | "outright" | "store_stock";

export type ConsignmentStatus =
  | "terms_pending"
  | "ready_to_list"
  | "listed"
  | "sold_in_store"
  | "sold_online"
  | "returned"
  | "withdrawn";

export type TermsStatus = "unset" | "agreed" | "not_required";

export interface ConsignmentTermsLike {
  commissionPercent: number | null;
  listingPrice?: number | null;
  ownershipMode: OwnershipMode;
  payoutTiming: string | null;
  termsStatus: TermsStatus;
}

export interface ConsignmentSaleLike extends ConsignmentTermsLike {
  inStoreSalePrice?: number | null;
  status: ConsignmentStatus;
}

export interface SplitPreview {
  commissionPercent: number | null;
  eligible: boolean;
  payoutTiming: string | null;
  reason: string | null;
  salePrice: number;
  sellerPayout: number | null;
  storeCommission: number | null;
}

export interface TermsSnapshot {
  agreedAt: string;
  agreedBy: string | null;
  commissionPercent: number;
  listingPrice: number;
  payoutTiming: string;
  sellerPayout: number;
  storeCommission: number;
}

export const OWNERSHIP_MODES: OwnershipMode[] = [
  "consignment",
  "outright",
  "store_stock",
];

export const QUICK_INTAKE_MAX_PHOTOS = 8;
export const QUICK_INTAKE_MAX_UPLOAD_BYTES = 10 * 1024 * 1024;

export const CONSIGNMENT_STATUSES: ConsignmentStatus[] = [
  "terms_pending",
  "ready_to_list",
  "listed",
  "sold_in_store",
  "sold_online",
  "returned",
  "withdrawn",
];

export const PAYOUT_TIMING_OPTIONS = [
  { label: "On sale (when the item sells)", value: "on_sale" },
  { label: "Net 15 after sale", value: "net_15" },
  { label: "Net 30 after sale", value: "net_30" },
  { label: "Monthly", value: "monthly" },
] as const;

const OWNERSHIP_LABELS: Record<OwnershipMode, string> = {
  consignment: "Consignment",
  outright: "Outright purchase",
  store_stock: "Store stock",
};

const STATUS_LABELS: Record<ConsignmentStatus, string> = {
  listed: "Listed online",
  ready_to_list: "Ready to list",
  returned: "Returned to seller",
  sold_in_store: "Sold in store",
  sold_online: "Sold online",
  terms_pending: "Terms pending",
  withdrawn: "Withdrawn",
};

const TERMS_LABELS: Record<TermsStatus, string> = {
  agreed: "Terms agreed",
  not_required: "No consignment terms needed",
  unset: "Terms not set",
};

const PAYOUT_TIMING_LABELS: Record<string, string> = Object.fromEntries(
  PAYOUT_TIMING_OPTIONS.map((option) => [option.value, option.label])
);

export function ownershipModeLabel(mode: OwnershipMode): string {
  return OWNERSHIP_LABELS[mode] ?? mode;
}

export function consignmentStatusLabel(status: ConsignmentStatus): string {
  return STATUS_LABELS[status] ?? status;
}

export function termsStatusLabel(status: TermsStatus): string {
  return TERMS_LABELS[status] ?? status;
}

export function payoutTimingLabel(value: string | null): string {
  if (!value) {
    return "Not set";
  }
  return PAYOUT_TIMING_LABELS[value] ?? value;
}

export function formatCurrency(value: number | null | undefined): string {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return "—";
  }
  return `$${value.toFixed(2)}`;
}

function roundCurrency(value: number): number {
  return Math.round(value * 100) / 100;
}

export function sanitizePayoutTiming(
  value: string | null | undefined
): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function isValidCommissionPercent(
  value: number | null | undefined
): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= 100
  );
}

export function normalizeCommissionPercent(
  value: number | null | undefined
): number | null {
  if (!isValidCommissionPercent(value)) {
    return null;
  }
  return value;
}

/**
 * Preview-only seller/store split. Never moves money — it only shows what an
 * agreed percentage would produce and whether payout would be eligible.
 */
export function previewConsignmentSplit(input: {
  commissionPercent: number | null | undefined;
  payoutTiming?: string | null;
  salePrice: number;
}): SplitPreview {
  const salePrice = Number.isFinite(input.salePrice)
    ? roundCurrency(Math.max(0, input.salePrice))
    : 0;
  const commissionPercent = normalizeCommissionPercent(
    input.commissionPercent ?? null
  );
  const payoutTiming = sanitizePayoutTiming(input.payoutTiming ?? null);

  if (salePrice <= 0) {
    return {
      commissionPercent,
      eligible: false,
      payoutTiming,
      reason: "Enter a sale price to preview the split.",
      salePrice,
      sellerPayout: null,
      storeCommission: null,
    };
  }
  if (commissionPercent === null) {
    return {
      commissionPercent: null,
      eligible: false,
      payoutTiming,
      reason: "Store commission is not set yet — owner to decide.",
      salePrice,
      sellerPayout: null,
      storeCommission: null,
    };
  }
  if (payoutTiming === null) {
    return {
      commissionPercent,
      eligible: false,
      payoutTiming: null,
      reason: "Payout timing is not set yet — owner to decide.",
      salePrice,
      sellerPayout: null,
      storeCommission: null,
    };
  }

  const totalCents = Math.round(salePrice * 100);
  const storeCommissionCents = Math.min(
    totalCents,
    Math.max(0, Math.round(salePrice * commissionPercent))
  );
  return {
    commissionPercent,
    eligible: true,
    payoutTiming,
    reason: null,
    salePrice,
    sellerPayout: (totalCents - storeCommissionCents) / 100,
    storeCommission: storeCommissionCents / 100,
  };
}

export function requiresConsignmentTerms(
  ownershipMode: OwnershipMode
): boolean {
  return ownershipMode === "consignment";
}

export function isTermsAgreed(item: ConsignmentTermsLike): boolean {
  if (item.termsStatus !== "agreed") {
    return false;
  }
  if (!isValidCommissionPercent(item.commissionPercent)) {
    return false;
  }
  return sanitizePayoutTiming(item.payoutTiming) !== null;
}

/** Whether an item has everything needed to be listed or sold. */
export function isSaleReady(
  item: Pick<
    ConsignmentTermsLike,
    "commissionPercent" | "ownershipMode" | "payoutTiming" | "termsStatus"
  >
): boolean {
  if (!requiresConsignmentTerms(item.ownershipMode)) {
    return true;
  }
  return isTermsAgreed({
    ...item,
    ownershipMode: item.ownershipMode,
  });
}

/**
 * Online storefront and checkout gate: only published, sale-ready items may
 * be sold, and consigned items always need agreed terms.
 */
export function canSellConsignmentOnline(
  item: Pick<
    ConsignmentTermsLike,
    "commissionPercent" | "ownershipMode" | "payoutTiming" | "termsStatus"
  > & { status: ConsignmentStatus }
): boolean {
  if (item.status !== "listed") {
    return false;
  }
  return isSaleReady(item);
}

export function canMarkInStoreSale(
  item: Pick<
    ConsignmentTermsLike,
    "commissionPercent" | "ownershipMode" | "payoutTiming" | "termsStatus"
  > & { status: ConsignmentStatus }
): boolean {
  if (item.status !== "listed" && item.status !== "ready_to_list") {
    return false;
  }
  return isSaleReady(item);
}

export interface PayoutEligibility {
  commissionPercent: number | null;
  eligible: boolean;
  payoutTiming: string | null;
  reason: string | null;
  salePrice: number;
  sellerPayout: number | null;
  storeCommission: number | null;
}

/**
 * Payout eligibility preview for a recorded sale. Nothing here executes or
 * schedules a payout; it only evaluates whether the agreed snapshot qualifies.
 */
export function evaluatePayoutEligibility(input: {
  item: ConsignmentSaleLike;
  salePrice: number | null | undefined;
}): PayoutEligibility {
  const { item } = input;
  const salePrice =
    typeof input.salePrice === "number" && Number.isFinite(input.salePrice)
      ? roundCurrency(input.salePrice)
      : 0;
  if (!requiresConsignmentTerms(item.ownershipMode)) {
    return {
      commissionPercent: null,
      eligible: false,
      payoutTiming: null,
      reason:
        item.ownershipMode === "outright"
          ? "Store owns this item outright — no consignor payout."
          : "Store stock — no consignor payout.",
      salePrice,
      sellerPayout: null,
      storeCommission: null,
    };
  }
  if (item.termsStatus !== "agreed") {
    return {
      commissionPercent: null,
      eligible: false,
      payoutTiming: null,
      reason: "Consignment terms are not agreed — payout is not eligible.",
      salePrice,
      sellerPayout: null,
      storeCommission: null,
    };
  }
  if (salePrice <= 0) {
    return {
      commissionPercent: item.commissionPercent,
      eligible: false,
      payoutTiming: item.payoutTiming,
      reason: "Record a sale price before checking payout eligibility.",
      salePrice,
      sellerPayout: null,
      storeCommission: null,
    };
  }
  const preview = previewConsignmentSplit({
    commissionPercent: item.commissionPercent,
    payoutTiming: item.payoutTiming,
    salePrice,
  });
  return {
    commissionPercent: preview.commissionPercent,
    eligible: preview.eligible,
    payoutTiming: preview.payoutTiming,
    reason: preview.reason,
    salePrice,
    sellerPayout: preview.sellerPayout,
    storeCommission: preview.storeCommission,
  };
}

export function buildTermsSnapshot(input: {
  agreedAt: Date;
  agreedBy: string | null;
  commissionPercent: number;
  listingPrice: number;
  payoutTiming: string | null;
}): TermsSnapshot {
  const payoutTiming = sanitizePayoutTiming(input.payoutTiming);
  if (!isValidCommissionPercent(input.commissionPercent)) {
    throw new Error("Commission must be between 0 and 100");
  }
  if (!Number.isFinite(input.listingPrice) || input.listingPrice <= 0) {
    throw new Error("Listing price must be greater than zero");
  }
  if (!payoutTiming) {
    throw new Error("Choose a payout timing before agreeing terms");
  }
  const preview = previewConsignmentSplit({
    commissionPercent: input.commissionPercent,
    payoutTiming,
    salePrice: input.listingPrice,
  });
  if (
    !preview.eligible ||
    preview.storeCommission === null ||
    preview.sellerPayout === null
  ) {
    throw new Error(preview.reason ?? "Terms are incomplete");
  }
  return {
    agreedAt: input.agreedAt.toISOString(),
    agreedBy: input.agreedBy,
    commissionPercent: input.commissionPercent,
    listingPrice: roundCurrency(input.listingPrice),
    payoutTiming,
    sellerPayout: preview.sellerPayout,
    storeCommission: preview.storeCommission,
  };
}

export function parseTermsSnapshot(
  raw: string | null | undefined
): TermsSnapshot | null {
  if (!raw) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) {
      return null;
    }
    const record = parsed as Record<string, unknown>;
    if (
      typeof record.commissionPercent !== "number" ||
      typeof record.payoutTiming !== "string" ||
      typeof record.listingPrice !== "number" ||
      typeof record.storeCommission !== "number" ||
      typeof record.sellerPayout !== "number" ||
      typeof record.agreedAt !== "string"
    ) {
      return null;
    }
    return {
      agreedAt: record.agreedAt,
      agreedBy: typeof record.agreedBy === "string" ? record.agreedBy : null,
      commissionPercent: record.commissionPercent,
      listingPrice: record.listingPrice,
      payoutTiming: record.payoutTiming,
      sellerPayout: record.sellerPayout,
      storeCommission: record.storeCommission,
    };
  } catch {
    return null;
  }
}

/** Quick intake needs a name and at least one way to reach the seller. */
export function hasMinimalSellerContact(input: {
  sellerEmail?: string | null;
  sellerName?: string | null;
  sellerPhone?: string | null;
}): boolean {
  const name = input.sellerName?.trim() ?? "";
  if (name.length === 0) {
    return false;
  }
  const email = input.sellerEmail?.trim() ?? "";
  const phoneDigits = (input.sellerPhone ?? "").replaceAll(/\D/g, "");
  return email.length > 0 || phoneDigits.length >= 7;
}

export function parsePhotoUrls(raw: string | null | undefined): string[] {
  if (!raw) {
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed.filter(
      (entry): entry is string => typeof entry === "string" && entry.length > 0
    );
  } catch {
    return [];
  }
}
