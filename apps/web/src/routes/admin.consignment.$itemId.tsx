/* oxlint-disable no-use-before-define, func-style, typescript/no-explicit-any, complexity, no-negated-condition, no-nested-ternary */
import { Badge } from "@reluxury/ui/components/badge";
import { Button } from "@reluxury/ui/components/button";
import { Input } from "@reluxury/ui/components/input";
import { Label } from "@reluxury/ui/components/label";
import { Textarea } from "@reluxury/ui/components/textarea";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link, redirect } from "@tanstack/react-router";
import {
  ArrowLeft,
  Banknote,
  CheckCircle2,
  ExternalLink,
  Package,
  Receipt,
  Store,
} from "lucide-react";
import { useEffect, useState } from "react";
import { toast } from "sonner";

import {
  adminAgreeConsignmentTerms,
  adminCreateProductFromConsignmentItem,
  adminLinkConsignmentProduct,
  adminMarkConsignmentInStoreSale,
  adminPublishConsignmentItem,
  adminUpdateConsignmentItem,
  adminWithdrawConsignmentItem,
} from "@/functions/consignment";
import { getUser } from "@/functions/get-user";
import {
  PAYOUT_TIMING_OPTIONS,
  canMarkInStoreSale,
  consignmentStatusLabel,
  evaluatePayoutEligibility,
  formatCurrency,
  isSaleReady,
  ownershipModeLabel,
  parsePhotoUrls,
  parseTermsSnapshot,
  payoutTimingLabel,
  previewConsignmentSplit,
  termsStatusLabel,
} from "@/lib/consignment";
import {
  adminConsignmentItemQueryOptions,
  adminUnlinkedProductsQueryOptions,
} from "@/lib/queries";
import { queryClient } from "@/lib/query-client";

export const Route = createFileRoute("/admin/consignment/$itemId")({
  beforeLoad: async () => {
    const session = await getUser();
    const staff = (session as any)?.staff as
      | { isActive?: boolean; permissions?: string[]; role?: string }
      | undefined;
    const isFullAdmin =
      Boolean(staff?.isActive) &&
      (staff?.role === "owner" || staff?.role === "admin");
    const canManageIntake =
      (isFullAdmin || (staff?.permissions ?? []).includes("intake.manage")) &&
      Boolean(staff?.isActive);
    if (!session || !canManageIntake) {
      throw redirect({ to: "/" });
    }
    return { session };
  },
  component: AdminConsignmentItemDetail,
  loader: ({ params }) =>
    queryClient.ensureQueryData(
      adminConsignmentItemQueryOptions(params.itemId)
    ),
});

function formatDate(value: string | Date | null | undefined): string {
  if (!value) {
    return "—";
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return "—";
  }
  return date.toLocaleString();
}

function AdminConsignmentItemDetail() {
  const { itemId } = Route.useParams();
  const loaderData = Route.useLoaderData();
  const { data } = useQuery({
    ...adminConsignmentItemQueryOptions(itemId),
    initialData: loaderData,
  });
  const { data: unlinkedProducts } = useQuery(
    adminUnlinkedProductsQueryOptions()
  );

  const { item } = data;
  const { settings } = data;
  const { draft } = data;

  const [commissionInput, setCommissionInput] = useState("");
  const [payoutTimingInput, setPayoutTimingInput] = useState("");
  const [listingPriceInput, setListingPriceInput] = useState("");
  const [salePriceInput, setSalePriceInput] = useState("");
  const [saleNote, setSaleNote] = useState("");
  const [selectedProductId, setSelectedProductId] = useState("");
  const [createGender, setCreateGender] = useState<"women" | "men" | "unisex">(
    "women"
  );
  const [editTitle, setEditTitle] = useState("");
  const [editSellerName, setEditSellerName] = useState("");
  const [editSellerPhone, setEditSellerPhone] = useState("");
  const [editSellerEmail, setEditSellerEmail] = useState("");
  const [editListingPrice, setEditListingPrice] = useState("");
  const [editNotes, setEditNotes] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [confirmingWithdraw, setConfirmingWithdraw] = useState(false);

  useEffect(() => {
    setCommissionInput(
      item.commissionPercent !== null
        ? String(item.commissionPercent)
        : settings.commissionPercent !== null
          ? String(settings.commissionPercent)
          : ""
    );
    setPayoutTimingInput(item.payoutTiming ?? settings.payoutTiming ?? "");
    setListingPriceInput(
      item.listingPrice !== null ? String(item.listingPrice) : ""
    );
    setSalePriceInput(
      item.listingPrice !== null ? String(item.listingPrice) : ""
    );
    setEditTitle(item.title ?? "");
    setEditSellerName(item.sellerName ?? "");
    setEditSellerPhone(item.sellerPhone ?? "");
    setEditSellerEmail(item.sellerEmail ?? "");
    setEditListingPrice(
      item.listingPrice !== null ? String(item.listingPrice) : ""
    );
    setEditNotes(item.notes ?? "");
  }, [
    item.commissionPercent,
    item.id,
    item.listingPrice,
    item.notes,
    item.payoutTiming,
    item.sellerEmail,
    item.sellerName,
    item.sellerPhone,
    item.title,
    settings.commissionPercent,
    settings.payoutTiming,
  ]);

  const refresh = async () => {
    await queryClient.invalidateQueries({ queryKey: ["admin"] });
  };

  const photos = parsePhotoUrls(item.photos);
  const snapshotFromItem = parseTermsSnapshot(item.termsSnapshot);
  const payoutTimingOptions = (() => {
    const options = [
      { label: "Not set — owner to decide", value: "" },
      ...PAYOUT_TIMING_OPTIONS.map((option) => ({
        label: option.label,
        value: option.value,
      })),
    ];
    if (
      payoutTimingInput &&
      !options.some((option) => option.value === payoutTimingInput)
    ) {
      options.push({ label: payoutTimingInput, value: payoutTimingInput });
    }
    return options;
  })();

  const listingPriceNumber =
    listingPriceInput.trim() === "" ? 0 : Number(listingPriceInput);
  const splitPreview = previewConsignmentSplit({
    commissionPercent:
      commissionInput.trim() === "" ? null : Number(commissionInput),
    payoutTiming: payoutTimingInput || null,
    salePrice: Number.isFinite(listingPriceNumber) ? listingPriceNumber : 0,
  });

  const salePriceNumber =
    salePriceInput.trim() === "" ? 0 : Number(salePriceInput);
  const payoutPreview = evaluatePayoutEligibility({
    item,
    salePrice:
      item.status === "sold_in_store"
        ? (item.inStoreSalePrice ?? salePriceNumber)
        : Number.isFinite(salePriceNumber)
          ? salePriceNumber
          : 0,
  });

  const handleAgreeTerms = async () => {
    const commission =
      commissionInput.trim() === "" ? null : Number(commissionInput);
    if (
      commission === null ||
      !Number.isFinite(commission) ||
      commission < 0 ||
      commission > 100
    ) {
      toast.error(
        "Enter a store commission between 0 and 100, or blank to leave unset"
      );
      return;
    }
    if (!payoutTimingInput) {
      toast.error("Choose a payout timing with an owner decision");
      return;
    }
    if (!Number.isFinite(listingPriceNumber) || listingPriceNumber <= 0) {
      toast.error("Enter a listing price greater than zero");
      return;
    }
    setBusy("terms");
    try {
      await adminAgreeConsignmentTerms({
        data: {
          commissionPercent: commission,
          itemId: item.id,
          listingPrice: listingPriceNumber,
          payoutTiming: payoutTimingInput,
        },
      });
      toast.success("Consignment terms agreed and snapshotted for this item");
      await refresh();
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : "Could not agree terms"
      );
    } finally {
      setBusy(null);
    }
  };

  const handleSaveDetails = async () => {
    setBusy("details");
    try {
      await adminUpdateConsignmentItem({
        data: {
          id: item.id,
          ...(item.termsStatus === "agreed"
            ? {}
            : {
                listingPrice:
                  editListingPrice.trim() === ""
                    ? null
                    : Number(editListingPrice),
              }),
          notes: editNotes || null,
          sellerEmail: editSellerEmail || null,
          sellerName: editSellerName,
          sellerPhone: editSellerPhone || null,
          title: editTitle,
        },
      });
      toast.success("Item details saved");
      await refresh();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Save failed");
    } finally {
      setBusy(null);
    }
  };

  const handleCreateListing = async () => {
    setBusy("create-product");
    try {
      const result = await adminCreateProductFromConsignmentItem({
        data: { gender: createGender, itemId: item.id },
      });
      toast.success(
        `Listing draft created (${result.slug}) — offline until published`
      );
      await refresh();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Listing failed");
    } finally {
      setBusy(null);
    }
  };

  const handleLinkProduct = async () => {
    if (!selectedProductId) {
      toast.error("Choose a product to link");
      return;
    }
    setBusy("link-product");
    try {
      await adminLinkConsignmentProduct({
        data: { itemId: item.id, productId: selectedProductId },
      });
      toast.success(
        "Product linked — stays offline until terms are agreed and published"
      );
      setSelectedProductId("");
      await refresh();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Link failed");
    } finally {
      setBusy(null);
    }
  };

  const handlePublish = async () => {
    setBusy("publish");
    try {
      await adminPublishConsignmentItem({ data: { itemId: item.id } });
      toast.success(
        item.status === "withdrawn"
          ? "Item relisted online"
          : "Item published online"
      );
      await refresh();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Publish failed");
    } finally {
      setBusy(null);
    }
  };

  const handleMarkInStoreSale = async () => {
    if (!Number.isFinite(salePriceNumber) || salePriceNumber <= 0) {
      toast.error("Enter the in-store sale price");
      return;
    }
    setBusy("sale");
    try {
      const result = await adminMarkConsignmentInStoreSale({
        data: {
          itemId: item.id,
          note: saleNote || null,
          salePrice: salePriceNumber,
        },
      });
      toast.success(
        result.payout.eligible
          ? `In-store sale recorded — online availability removed. Payout preview: ${formatCurrency(result.payout.sellerPayout)} to seller (not sent).`
          : "In-store sale recorded — online availability removed."
      );
      await refresh();
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : "Sale update failed"
      );
    } finally {
      setBusy(null);
    }
  };

  const handleWithdraw = async () => {
    setBusy("withdraw");
    try {
      await adminWithdrawConsignmentItem({ data: { itemId: item.id } });
      toast.success("Item withdrawn and removed from online availability");
      await refresh();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Withdraw failed");
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="min-h-screen bg-background p-4 lg:p-8">
      <div className="max-w-6xl mx-auto space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <Link
              search={{ tab: "consignment" }}
              to="/admin"
              className="inline-flex items-center gap-1.5 text-xs text-gold hover:underline"
            >
              <ArrowLeft className="h-3.5 w-3.5" /> Back to Consignment
            </Link>
            <h1 className="font-display text-2xl text-foreground mt-1">
              {item.title}
            </h1>
            <p className="text-sm text-muted-foreground">
              {item.sellerName} ·{" "}
              {item.sellerPhone || item.sellerEmail || "No contact"}
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            <Badge variant="outline" className="border-gold/30 text-gold">
              {ownershipModeLabel(item.ownershipMode)}
            </Badge>
            <Badge variant="outline" className="border-gold/20 text-gold">
              {consignmentStatusLabel(item.status)}
            </Badge>
            <Badge
              variant="outline"
              className="border-gold/20 text-muted-foreground"
            >
              {termsStatusLabel(item.termsStatus)}
            </Badge>
          </div>
        </div>

        <div className="grid gap-6 lg:grid-cols-3">
          <div className="lg:col-span-2 space-y-6">
            <section className="rounded-xl border border-gold/10 bg-card p-5 space-y-4">
              <div className="flex items-center justify-between gap-2">
                <h2 className="font-display text-lg text-gold">Item details</h2>
                {draft && (
                  <Link
                    params={{ draftId: draft.id }}
                    to="/admin/intake/$draftId"
                    className="text-xs text-gold underline"
                  >
                    View original quick intake draft
                  </Link>
                )}
              </div>
              {photos.length > 0 ? (
                <div className="flex flex-wrap gap-2">
                  {photos.map((url, index) => (
                    <img
                      key={`${url.slice(0, 24)}-${index}`}
                      src={url}
                      alt={`${item.title} view ${index + 1}`}
                      className="h-24 w-24 rounded-lg object-cover border border-gold/10"
                    />
                  ))}
                </div>
              ) : (
                <p className="text-xs text-muted-foreground">
                  No photos attached.
                </p>
              )}
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-2">
                  <Label>Title</Label>
                  <Input
                    value={editTitle}
                    onChange={(event: any) => setEditTitle(event.target.value)}
                    className="border-gold/10"
                  />
                </div>
                <div className="space-y-2">
                  <Label>Listing price ($)</Label>
                  <Input
                    inputMode="decimal"
                    disabled={item.termsStatus === "agreed"}
                    value={editListingPrice}
                    onChange={(event: any) =>
                      setEditListingPrice(event.target.value)
                    }
                    className="border-gold/10 disabled:opacity-60"
                  />
                  {item.termsStatus === "agreed" && (
                    <p className="text-[11px] text-muted-foreground">
                      Locked with the agreed terms snapshot.
                    </p>
                  )}
                </div>
                <div className="space-y-2">
                  <Label>Seller name</Label>
                  <Input
                    value={editSellerName}
                    onChange={(event: any) =>
                      setEditSellerName(event.target.value)
                    }
                    className="border-gold/10"
                  />
                </div>
                <div className="space-y-2">
                  <Label>Seller phone</Label>
                  <Input
                    value={editSellerPhone}
                    onChange={(event: any) =>
                      setEditSellerPhone(event.target.value)
                    }
                    className="border-gold/10"
                  />
                </div>
                <div className="space-y-2">
                  <Label>Seller email</Label>
                  <Input
                    value={editSellerEmail}
                    onChange={(event: any) =>
                      setEditSellerEmail(event.target.value)
                    }
                    className="border-gold/10"
                  />
                </div>
                <div className="space-y-2">
                  <Label>Brand / condition / size</Label>
                  <p className="text-sm text-muted-foreground pt-2">
                    {[item.brand, item.condition, item.size]
                      .filter(Boolean)
                      .join(" · ") || "—"}
                  </p>
                </div>
              </div>
              <div className="space-y-2">
                <Label>Staff notes</Label>
                <Textarea
                  value={editNotes}
                  onChange={(event: any) => setEditNotes(event.target.value)}
                  className="border-gold/10"
                />
              </div>
              <Button
                size="sm"
                variant="outline"
                disabled={busy === "details"}
                onClick={handleSaveDetails}
              >
                {busy === "details" ? "Saving..." : "Save item details"}
              </Button>
            </section>

            <section className="rounded-xl border border-gold/10 bg-card p-5 space-y-4">
              <div className="flex items-center gap-2">
                <Banknote className="h-5 w-5 text-gold" />
                <h2 className="font-display text-lg text-gold">
                  Consignment terms (per-item snapshot)
                </h2>
              </div>
              {item.ownershipMode !== "consignment" ? (
                <p className="text-sm text-muted-foreground">
                  {ownershipModeLabel(item.ownershipMode)} items do not need
                  consignment terms. The store owns this item, so there is no
                  consignor payout split.
                </p>
              ) : item.termsStatus === "agreed" ? (
                <div className="space-y-3">
                  <div className="rounded-lg border border-emerald-400/20 bg-emerald-400/5 p-4 space-y-1 text-sm">
                    <p className="flex items-center gap-1.5 text-emerald-300 font-medium">
                      <CheckCircle2 className="h-4 w-4" /> Locked terms snapshot
                    </p>
                    <p className="text-muted-foreground">
                      Commission:{" "}
                      <span className="text-foreground">
                        {item.commissionPercent}%
                      </span>{" "}
                      · Payout timing:{" "}
                      <span className="text-foreground">
                        {payoutTimingLabel(item.payoutTiming)}
                      </span>{" "}
                      · Listing price:{" "}
                      <span className="text-foreground">
                        {formatCurrency(item.listingPrice)}
                      </span>
                    </p>
                    {snapshotFromItem && (
                      <p className="text-muted-foreground">
                        Preview split at listing:{" "}
                        <span className="text-gold">
                          store{" "}
                          {formatCurrency(snapshotFromItem.storeCommission)}
                        </span>{" "}
                        ·{" "}
                        <span className="text-emerald-400">
                          seller {formatCurrency(snapshotFromItem.sellerPayout)}
                        </span>
                      </p>
                    )}
                    <p className="text-xs text-muted-foreground">
                      Agreed {formatDate(item.termsAgreedAt)}. Later changes to
                      store defaults never rewrite this snapshot.
                    </p>
                  </div>
                  {(item.snapshots ?? []).length > 0 && (
                    <div className="space-y-1">
                      <p className="text-xs text-muted-foreground uppercase tracking-wide">
                        Snapshot history
                      </p>
                      {item.snapshots.map((snapshot: any) => (
                        <p
                          key={snapshot.id}
                          className="text-xs text-muted-foreground"
                        >
                          {formatDate(snapshot.agreedAt)} —{" "}
                          {snapshot.commissionPercent}% ·{" "}
                          {payoutTimingLabel(snapshot.payoutTiming)} · listing{" "}
                          {formatCurrency(snapshot.listingPrice)} · store{" "}
                          {formatCurrency(snapshot.storeCommission)} / seller{" "}
                          {formatCurrency(snapshot.sellerPayout)}
                        </p>
                      ))}
                    </div>
                  )}
                </div>
              ) : (
                <div className="space-y-4">
                  <p className="text-xs text-muted-foreground">
                    Store defaults:{" "}
                    {settings.commissionPercent === null
                      ? "commission not set"
                      : `${settings.commissionPercent}% commission`}{" "}
                    ·{" "}
                    {settings.payoutTiming
                      ? payoutTimingLabel(settings.payoutTiming)
                      : "payout timing not set"}
                    . Both are left unset for the owner to decide; entering them
                    here locks this item's terms permanently.
                  </p>
                  <div className="grid gap-3 sm:grid-cols-3">
                    <div className="space-y-2">
                      <Label>Store commission (%)</Label>
                      <Input
                        inputMode="decimal"
                        value={commissionInput}
                        onChange={(event: any) =>
                          setCommissionInput(event.target.value)
                        }
                        placeholder="Not set — owner to decide"
                        className="border-gold/10"
                      />
                    </div>
                    <div className="space-y-2">
                      <Label>Payout timing</Label>
                      <select
                        value={payoutTimingInput}
                        onChange={(event) =>
                          setPayoutTimingInput(event.target.value)
                        }
                        className="h-10 w-full rounded-md border border-gold/10 bg-background px-3 text-sm text-foreground"
                      >
                        {payoutTimingOptions.map((option) => (
                          <option key={option.value} value={option.value}>
                            {option.label}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div className="space-y-2">
                      <Label>Listing price ($)</Label>
                      <Input
                        inputMode="decimal"
                        value={listingPriceInput}
                        onChange={(event: any) =>
                          setListingPriceInput(event.target.value)
                        }
                        className="border-gold/10"
                      />
                    </div>
                  </div>
                  <div className="rounded-lg border border-gold/10 bg-background/50 p-3 text-sm space-y-1">
                    <p className="flex justify-between">
                      <span className="text-muted-foreground">
                        Store commission preview
                      </span>
                      <span className="font-mono text-gold">
                        {formatCurrency(splitPreview.storeCommission)}
                      </span>
                    </p>
                    <p className="flex justify-between">
                      <span className="text-muted-foreground">
                        Seller payout preview
                      </span>
                      <span className="font-mono text-emerald-400">
                        {formatCurrency(splitPreview.sellerPayout)}
                      </span>
                    </p>
                    <p className="text-xs text-muted-foreground">
                      {splitPreview.eligible
                        ? "Payout eligible (preview only — no payout is executed)."
                        : splitPreview.reason}
                    </p>
                  </div>
                  <Button
                    disabled={busy === "terms"}
                    onClick={handleAgreeTerms}
                    className="bg-gold text-primary-foreground"
                  >
                    {busy === "terms"
                      ? "Saving snapshot..."
                      : "Agree terms & lock snapshot"}
                  </Button>
                </div>
              )}
            </section>
          </div>

          <div className="space-y-6">
            <section className="rounded-xl border border-gold/10 bg-card p-5 space-y-3">
              <h2 className="font-display text-lg text-gold flex items-center gap-2">
                <Package className="h-4 w-4" /> Online listing
              </h2>
              {item.product ? (
                <div className="space-y-2 text-sm">
                  <p className="font-medium">{item.product.title}</p>
                  <p className="text-xs text-muted-foreground">
                    slug: {item.product.slug} · price{" "}
                    {formatCurrency(item.product.price)}
                  </p>
                  <Badge
                    variant="outline"
                    className={
                      item.product.isActive
                        ? "border-emerald-400/30 text-emerald-300"
                        : "border-gold/20 text-muted-foreground"
                    }
                  >
                    {item.product.isActive
                      ? "Active online"
                      : "Offline / hidden"}
                  </Badge>
                  <div className="flex flex-wrap gap-2 pt-1">
                    <a
                      href={`/shop/${item.product.slug}`}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="text-xs text-gold underline inline-flex items-center gap-1"
                    >
                      View shop page <ExternalLink className="h-3 w-3" />
                    </a>
                  </div>
                  {item.status !== "listed" &&
                    item.status !== "sold_in_store" &&
                    item.status !== "sold_online" &&
                    item.status !== "returned" && (
                      <div className="space-y-1 pt-1">
                        <Button
                          size="sm"
                          disabled={busy === "publish" || !isSaleReady(item)}
                          onClick={handlePublish}
                        >
                          {busy === "publish"
                            ? "Publishing..."
                            : item.status === "withdrawn"
                              ? "Relist online"
                              : "Publish & list online"}
                        </Button>
                        {!isSaleReady(item) && (
                          <p className="text-xs text-amber-400">
                            Agree consignment terms before publishing online.
                          </p>
                        )}
                      </div>
                    )}
                </div>
              ) : (
                <div className="space-y-3">
                  <p className="text-xs text-muted-foreground">
                    Create an offline listing draft from this item, or link an
                    existing unlinked product.{" "}
                    {item.ownershipMode === "consignment"
                      ? "Sales stay blocked until terms are agreed and the item is published."
                      : "The item stays offline until it is published."}
                  </p>
                  <div className="space-y-1">
                    <Label>Catalog department</Label>
                    <select
                      value={createGender}
                      onChange={(event) =>
                        setCreateGender(
                          event.target.value as "women" | "men" | "unisex"
                        )
                      }
                      className="h-9 w-full rounded-md border border-gold/10 bg-background px-2 text-xs text-foreground"
                    >
                      <option value="women">Women</option>
                      <option value="men">Men</option>
                      <option value="unisex">Unisex</option>
                    </select>
                  </div>
                  <Button
                    size="sm"
                    disabled={busy === "create-product"}
                    onClick={handleCreateListing}
                  >
                    {busy === "create-product"
                      ? "Creating..."
                      : "Create product listing draft"}
                  </Button>
                  <div className="space-y-2 pt-2 border-t border-gold/10">
                    <Label>Or link an existing product</Label>
                    <select
                      value={selectedProductId}
                      onChange={(event) =>
                        setSelectedProductId(event.target.value)
                      }
                      className="h-9 w-full rounded-md border border-gold/10 bg-background px-2 text-xs text-foreground"
                    >
                      <option value="">Choose product...</option>
                      {(unlinkedProducts ?? []).map((product: any) => (
                        <option key={product.id} value={product.id}>
                          {product.title} ({product.slug})
                        </option>
                      ))}
                    </select>
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={busy === "link-product"}
                      onClick={handleLinkProduct}
                    >
                      {busy === "link-product" ? "Linking..." : "Link product"}
                    </Button>
                  </div>
                </div>
              )}
            </section>

            <section className="rounded-xl border border-gold/10 bg-card p-5 space-y-3">
              <h2 className="font-display text-lg text-gold flex items-center gap-2">
                <Store className="h-4 w-4" /> In-store sale
              </h2>
              {item.status === "sold_in_store" ? (
                <div className="space-y-2 text-sm">
                  <p className="text-emerald-300">
                    Sold in store on {formatDate(item.inStoreSaleAt)} for{" "}
                    {formatCurrency(item.inStoreSalePrice)}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    Removed from online availability without a POS.{" "}
                    {item.inStoreSaleNote
                      ? `Note: ${item.inStoreSaleNote}`
                      : ""}
                  </p>
                  <div className="rounded-lg border border-gold/10 bg-background/50 p-3 text-xs space-y-1">
                    <p className="text-muted-foreground">
                      Payout eligibility preview (no payout executed):
                    </p>
                    <p
                      className={
                        payoutPreview.eligible
                          ? "text-emerald-400"
                          : "text-amber-400"
                      }
                    >
                      {payoutPreview.eligible
                        ? `Eligible — seller ${formatCurrency(payoutPreview.sellerPayout)}, store ${formatCurrency(payoutPreview.storeCommission)} (${payoutTimingLabel(payoutPreview.payoutTiming)})`
                        : payoutPreview.reason}
                    </p>
                  </div>
                </div>
              ) : item.status === "sold_online" ? (
                <p className="text-sm text-emerald-300">
                  Sold online through checkout. Online availability is closed.
                </p>
              ) : (
                <div className="space-y-3">
                  <p className="text-xs text-muted-foreground">
                    Marking an in-store sale records the sale here and removes
                    the item from online availability (product hidden, quantity
                    0, cart lines cleared). No payout is executed.
                  </p>
                  <div className="space-y-2">
                    <Label>Sale price ($)</Label>
                    <Input
                      inputMode="decimal"
                      value={salePriceInput}
                      onChange={(event: any) =>
                        setSalePriceInput(event.target.value)
                      }
                      className="border-gold/10"
                    />
                  </div>
                  <div className="space-y-2">
                    <Label>Note (optional)</Label>
                    <Input
                      value={saleNote}
                      onChange={(event: any) => setSaleNote(event.target.value)}
                      placeholder="Walk-in customer, paid at register"
                      className="border-gold/10"
                    />
                  </div>
                  <div className="rounded-lg border border-gold/10 bg-background/50 p-3 text-xs space-y-1">
                    <p className="text-muted-foreground">
                      Live payout preview at{" "}
                      {formatCurrency(salePriceNumber || null)}:
                    </p>
                    <p
                      className={
                        payoutPreview.eligible
                          ? "text-emerald-400"
                          : "text-amber-400"
                      }
                    >
                      {payoutPreview.eligible
                        ? `Eligible — seller ${formatCurrency(payoutPreview.sellerPayout)}, store ${formatCurrency(payoutPreview.storeCommission)} (${payoutTimingLabel(payoutPreview.payoutTiming)})`
                        : payoutPreview.reason}
                    </p>
                  </div>
                  <Button
                    disabled={
                      busy === "sale" ||
                      !canMarkInStoreSale(item) ||
                      !Number.isFinite(salePriceNumber) ||
                      salePriceNumber <= 0
                    }
                    onClick={handleMarkInStoreSale}
                    className="bg-gold text-primary-foreground"
                  >
                    {busy === "sale"
                      ? "Recording..."
                      : "Mark sold in store & remove online"}
                  </Button>
                  {!canMarkInStoreSale(item) && (
                    <p className="text-xs text-amber-400">
                      {item.termsStatus === "unset" &&
                      item.ownershipMode === "consignment"
                        ? "Agree consignment terms before recording a sale."
                        : "Mark the item listed before recording an in-store sale."}
                    </p>
                  )}
                  {item.status !== "withdrawn" && !confirmingWithdraw && (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={busy === "withdraw"}
                      onClick={() => setConfirmingWithdraw(true)}
                    >
                      Withdraw item
                    </Button>
                  )}
                  {item.status !== "withdrawn" && confirmingWithdraw && (
                    <div className="rounded-lg border border-amber-400/30 bg-amber-400/5 p-3 space-y-2">
                      <p className="text-xs text-amber-300">
                        Withdraw this item? It will be hidden from the
                        storefront, removed from carts and set to quantity 0.
                      </p>
                      <div className="flex gap-2">
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={busy === "withdraw"}
                          onClick={handleWithdraw}
                        >
                          {busy === "withdraw"
                            ? "Withdrawing..."
                            : "Confirm withdraw"}
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={busy === "withdraw"}
                          onClick={() => setConfirmingWithdraw(false)}
                        >
                          Cancel
                        </Button>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </section>

            <section className="rounded-xl border border-gold/10 bg-card p-5 space-y-2 text-xs text-muted-foreground">
              <h2 className="font-display text-base text-gold flex items-center gap-2">
                <Receipt className="h-4 w-4" /> Linked records
              </h2>
              <p>
                Intake record:{" "}
                {item.intakeSubmission ? (
                  <span className="text-foreground">
                    {item.intakeSubmission.contactName} (
                    {item.intakeSubmission.type}, {item.intakeSubmission.status}
                    ) · {item.intakeSubmission.contactEmail}
                  </span>
                ) : (
                  "None linked"
                )}
              </p>
              {draft && (
                <p>
                  Quick draft:{" "}
                  <Link
                    params={{ draftId: draft.id }}
                    to="/admin/intake/$draftId"
                    className="text-gold underline"
                  >
                    open draft
                  </Link>
                </p>
              )}
              <p>Created {formatDate(item.createdAt)}</p>
            </section>
          </div>
        </div>
      </div>
    </div>
  );
}
