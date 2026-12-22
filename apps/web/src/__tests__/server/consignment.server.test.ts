import { describe, expect, it } from "vitest";

import {
  buildTermsSnapshot,
  canMarkInStoreSale,
  canSellConsignmentOnline,
  evaluatePayoutEligibility,
  hasMinimalSellerContact,
  isSaleReady,
  isTermsAgreed,
  parseTermsSnapshot,
  previewConsignmentSplit,
  sanitizePayoutTiming,
} from "@/lib/consignment";
import { itemFieldsSchema, updateItemSchema } from "@/lib/consignment-input";

describe("previewConsignmentSplit", () => {
  it("leaves both settings unset by default", () => {
    const preview = previewConsignmentSplit({
      commissionPercent: null,
      payoutTiming: null,
      salePrice: 120,
    });
    expect(preview.eligible).toBe(false);
    expect(preview.storeCommission).toBeNull();
    expect(preview.sellerPayout).toBeNull();
    expect(preview.reason).toContain("commission");
  });

  it("requires payout timing before the split is payout eligible", () => {
    const preview = previewConsignmentSplit({
      commissionPercent: 30,
      payoutTiming: null,
      salePrice: 120,
    });
    expect(preview.eligible).toBe(false);
    expect(preview.reason).toContain("Payout timing");
  });

  it("computes round cents for seller and store", () => {
    const preview = previewConsignmentSplit({
      commissionPercent: 30,
      payoutTiming: "net_15",
      salePrice: 49.99,
    });
    expect(preview.eligible).toBe(true);
    expect(preview.storeCommission).toBe(15);
    expect(preview.sellerPayout).toBe(34.99);
    expect((preview.storeCommission ?? 0) + (preview.sellerPayout ?? 0)).toBe(
      49.99
    );
  });

  it("supports a zero percent commission and rejects out-of-range values", () => {
    const zero = previewConsignmentSplit({
      commissionPercent: 0,
      payoutTiming: "on_sale",
      salePrice: 80,
    });
    expect(zero.eligible).toBe(true);
    expect(zero.storeCommission).toBe(0);
    expect(zero.sellerPayout).toBe(80);

    const invalid = previewConsignmentSplit({
      commissionPercent: 140,
      payoutTiming: "on_sale",
      salePrice: 80,
    });
    expect(invalid.eligible).toBe(false);
  });
});

describe("terms readiness", () => {
  const consignment = {
    commissionPercent: 25,
    ownershipMode: "consignment" as const,
    payoutTiming: "monthly",
    termsStatus: "agreed" as const,
  };

  it("requires agreed terms with both values for consigned items", () => {
    expect(isTermsAgreed(consignment)).toBe(true);
    expect(isTermsAgreed({ ...consignment, payoutTiming: null })).toBe(false);
    expect(isTermsAgreed({ ...consignment, commissionPercent: null })).toBe(
      false
    );
  });

  it("does not require consignment terms for outright or store stock", () => {
    expect(
      isSaleReady({
        commissionPercent: null,
        ownershipMode: "outright",
        payoutTiming: null,
        termsStatus: "not_required",
      })
    ).toBe(true);
    expect(
      isSaleReady({
        commissionPercent: null,
        ownershipMode: "store_stock",
        payoutTiming: null,
        termsStatus: "not_required",
      })
    ).toBe(true);
  });

  it("blocks consigned sales until terms are agreed and the item is listed", () => {
    expect(canSellConsignmentOnline({ ...consignment, status: "listed" })).toBe(
      true
    );
    expect(
      canSellConsignmentOnline({ ...consignment, status: "ready_to_list" })
    ).toBe(false);
    expect(
      canSellConsignmentOnline({
        ...consignment,
        status: "listed",
        termsStatus: "unset",
      })
    ).toBe(false);
    expect(
      canSellConsignmentOnline({
        ...consignment,
        commissionPercent: null,
        status: "listed",
      })
    ).toBe(false);
  });

  it("allows marking an in-store sale only for sale-ready listed items", () => {
    expect(canMarkInStoreSale({ ...consignment, status: "listed" })).toBe(true);
    expect(
      canMarkInStoreSale({
        ...consignment,
        status: "listed",
        termsStatus: "unset",
      })
    ).toBe(false);
    expect(
      canMarkInStoreSale({ ...consignment, status: "sold_in_store" })
    ).toBe(false);
  });
});

describe("payout eligibility preview", () => {
  it("is never eligible for outright or store stock", () => {
    const result = evaluatePayoutEligibility({
      item: {
        commissionPercent: null,
        ownershipMode: "outright",
        payoutTiming: null,
        status: "listed",
        termsStatus: "not_required",
      },
      salePrice: 100,
    });
    expect(result.eligible).toBe(false);
    expect(result.sellerPayout).toBeNull();
    expect(result.reason).toContain("outright");
  });

  it("previews an eligible split from agreed terms", () => {
    const result = evaluatePayoutEligibility({
      item: {
        commissionPercent: 40,
        ownershipMode: "consignment",
        payoutTiming: "on_sale",
        status: "sold_in_store",
        termsStatus: "agreed",
      },
      salePrice: 250,
    });
    expect(result.eligible).toBe(true);
    expect(result.storeCommission).toBe(100);
    expect(result.sellerPayout).toBe(150);
    expect(result.payoutTiming).toBe("on_sale");
  });

  it("is not eligible before terms are agreed or a sale price exists", () => {
    const unagreed = evaluatePayoutEligibility({
      item: {
        commissionPercent: null,
        ownershipMode: "consignment",
        payoutTiming: null,
        status: "terms_pending",
        termsStatus: "unset",
      },
      salePrice: 250,
    });
    expect(unagreed.eligible).toBe(false);

    const noSale = evaluatePayoutEligibility({
      item: {
        commissionPercent: 40,
        ownershipMode: "consignment",
        payoutTiming: "on_sale",
        status: "listed",
        termsStatus: "agreed",
      },
      salePrice: null,
    });
    expect(noSale.eligible).toBe(false);
  });
});

describe("terms snapshot", () => {
  const agreedAt = new Date("2026-12-21T15:00:00Z");

  it("freezes the agreed split into a serializable snapshot", () => {
    const snapshot = buildTermsSnapshot({
      agreedAt,
      agreedBy: "staff-1",
      commissionPercent: 30,
      listingPrice: 100,
      payoutTiming: "net_15",
    });
    expect(snapshot).toMatchObject({
      agreedAt: agreedAt.toISOString(),
      commissionPercent: 30,
      listingPrice: 100,
      payoutTiming: "net_15",
      sellerPayout: 70,
      storeCommission: 30,
    });
    expect(parseTermsSnapshot(JSON.stringify(snapshot))).toEqual(snapshot);
  });

  it("refuses to build a snapshot without payout timing", () => {
    expect(() =>
      buildTermsSnapshot({
        agreedAt,
        agreedBy: null,
        commissionPercent: 30,
        listingPrice: 100,
        payoutTiming: " ",
      })
    ).toThrow("payout timing");
  });

  it("rejects malformed snapshots", () => {
    expect(parseTermsSnapshot("not-json")).toBeNull();
    expect(parseTermsSnapshot(null)).toBeNull();
    expect(
      parseTermsSnapshot(JSON.stringify({ commissionPercent: 10 }))
    ).toBeNull();
  });
});

describe("quick intake helpers", () => {
  it("accepts a name plus one contact channel", () => {
    expect(
      hasMinimalSellerContact({
        sellerEmail: "",
        sellerName: "Maya",
        sellerPhone: "(501) 555-0134",
      })
    ).toBe(true);
    expect(
      hasMinimalSellerContact({
        sellerEmail: "maya@example.com",
        sellerName: "Maya",
        sellerPhone: null,
      })
    ).toBe(true);
    expect(
      hasMinimalSellerContact({
        sellerEmail: "",
        sellerName: "Maya",
        sellerPhone: "123",
      })
    ).toBe(false);
    expect(
      hasMinimalSellerContact({
        sellerEmail: "maya@example.com",
        sellerName: " ",
        sellerPhone: null,
      })
    ).toBe(false);
  });

  it("normalizes blank payout timing to unset", () => {
    expect(sanitizePayoutTiming("  ")).toBeNull();
    expect(sanitizePayoutTiming(" net_30 ")).toBe("net_30");
  });
});

describe("consignment input schemas", () => {
  it("defaults new items to consignment with no photos", () => {
    const parsed = itemFieldsSchema.parse({ sellerName: "Maya", title: "Bag" });
    expect(parsed.ownershipMode).toBe("consignment");
    expect(parsed.photos).toEqual([]);
  });

  it("does not inject defaults into partial item updates", () => {
    const parsed = updateItemSchema.parse({
      id: "item-1",
      listingPrice: 690,
      title: "Gucci GG Marmont Camera Bag",
    });
    expect(parsed).toEqual({
      id: "item-1",
      listingPrice: 690,
      title: "Gucci GG Marmont Camera Bag",
    });
    expect(parsed.ownershipMode).toBeUndefined();
    expect(parsed.photos).toBeUndefined();
  });
});
