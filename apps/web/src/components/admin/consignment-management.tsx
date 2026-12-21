/* oxlint-disable no-use-before-define, func-style, typescript/no-explicit-any, complexity */
import { Badge } from "@reluxury/ui/components/badge";
import { Button, buttonVariants } from "@reluxury/ui/components/button";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@reluxury/ui/components/dialog";
import { Input } from "@reluxury/ui/components/input";
import { Label } from "@reluxury/ui/components/label";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@reluxury/ui/components/table";
import { Textarea } from "@reluxury/ui/components/textarea";
import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import {
  Banknote,
  Camera,
  ExternalLink,
  Loader2,
  Phone,
  Plus,
  Receipt,
  Trash2,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";

import {
  adminArchiveQuickIntakeDraft,
  adminConvertQuickIntakeDraftToItem,
  adminCreateConsignmentItem,
  adminSaveQuickIntakeDraft,
  adminUpdateConsignmentSettings,
  adminUploadQuickIntakePhoto,
} from "@/functions/consignment";
import {
  CONSIGNMENT_STATUSES,
  OWNERSHIP_MODES,
  PAYOUT_TIMING_OPTIONS,
  consignmentStatusLabel,
  formatCurrency,
  ownershipModeLabel,
  parsePhotoUrls,
  payoutTimingLabel,
  previewConsignmentSplit,
  QUICK_INTAKE_MAX_PHOTOS,
  termsStatusLabel,
} from "@/lib/consignment";
import { readFileAsBase64 } from "@/lib/file-utils";
import { adminConsignmentOverviewQueryOptions } from "@/lib/queries";
import { queryClient } from "@/lib/query-client";

const EMPTY_DRAFT_FORM = {
  brand: "",
  category: "",
  condition: "",
  description: "",
  intakeSubmissionId: "",
  notes: "",
  ownershipMode: "consignment",
  photos: [] as string[],
  sellerEmail: "",
  sellerName: "",
  sellerPhone: "",
  size: "",
  title: "",
};

type DraftFormState = typeof EMPTY_DRAFT_FORM;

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

function payoutTimingSelectOptions(current: string | null | undefined) {
  const options: { label: string; value: string }[] = [
    { label: "Not set — owner to decide", value: "" },
    ...PAYOUT_TIMING_OPTIONS.map((option) => ({
      label: option.label,
      value: option.value,
    })),
  ];
  if (current && !options.some((option) => option.value === current)) {
    options.push({ label: current, value: current });
  }
  return options;
}

function saveDraftLabel(saving: boolean, editingId: string | null): string {
  if (saving) {
    return "Saving...";
  }
  if (editingId) {
    return "Save changes";
  }
  return "Save draft";
}

function OwnershipBadge({ mode }: { mode: string }) {
  let tone = "border-emerald-400/30 text-emerald-300 bg-emerald-400/5";
  if (mode === "consignment") {
    tone = "border-gold/30 text-gold bg-gold/5";
  } else if (mode === "outright") {
    tone = "border-sky-400/30 text-sky-300 bg-sky-400/5";
  }
  return (
    <Badge variant="outline" className={`text-[11px] ${tone}`}>
      {ownershipModeLabel(mode as any)}
    </Badge>
  );
}

function TermsBadge({ item }: { item: any }) {
  if (item.termsStatus === "agreed") {
    return (
      <span className="text-xs text-foreground">
        {item.commissionPercent}% · {payoutTimingLabel(item.payoutTiming)}
      </span>
    );
  }
  return (
    <span className="text-xs text-muted-foreground">
      {termsStatusLabel(item.termsStatus)}
    </span>
  );
}

export default function ConsignmentManagement({
  canManageSettings,
}: {
  canManageSettings: boolean;
}) {
  const navigate = useNavigate();
  const { data, isLoading } = useQuery(adminConsignmentOverviewQueryOptions());
  const [settingsInitialized, setSettingsInitialized] = useState(false);
  const [commissionInput, setCommissionInput] = useState("");
  const [payoutTimingInput, setPayoutTimingInput] = useState("");
  const [previewPrice, setPreviewPrice] = useState("100");
  const [savingSettings, setSavingSettings] = useState(false);

  const [draftDialogOpen, setDraftDialogOpen] = useState(false);
  const [editingDraftId, setEditingDraftId] = useState<string | null>(null);
  const [draftForm, setDraftForm] = useState<DraftFormState>(EMPTY_DRAFT_FORM);
  const [uploadingPhoto, setUploadingPhoto] = useState(false);
  const [savingDraft, setSavingDraft] = useState(false);
  const photoInputRef = useRef<HTMLInputElement>(null);

  const [itemDialogOpen, setItemDialogOpen] = useState(false);
  const [itemForm, setItemForm] = useState({
    brand: "",
    category: "",
    condition: "",
    description: "",
    listingPrice: "",
    notes: "",
    ownershipMode: "consignment",
    sellerEmail: "",
    sellerName: "",
    sellerPhone: "",
    size: "",
    title: "",
  });
  const [savingItem, setSavingItem] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState("all");

  useEffect(() => {
    if (data && !settingsInitialized) {
      setCommissionInput(
        data.settings.commissionPercent === null
          ? ""
          : String(data.settings.commissionPercent)
      );
      setPayoutTimingInput(data.settings.payoutTiming ?? "");
      setSettingsInitialized(true);
    }
  }, [data, settingsInitialized]);

  const refresh = () => queryClient.invalidateQueries({ queryKey: ["admin"] });

  const handleSaveSettings = async () => {
    const trimmedCommission = commissionInput.trim();
    const parsedCommission =
      trimmedCommission === "" ? null : Number(trimmedCommission);
    if (
      parsedCommission !== null &&
      (!Number.isFinite(parsedCommission) ||
        parsedCommission < 0 ||
        parsedCommission > 100)
    ) {
      toast.error(
        "Commission must be between 0 and 100, or blank to leave unset"
      );
      return;
    }
    setSavingSettings(true);
    try {
      await adminUpdateConsignmentSettings({
        data: {
          commissionPercent: parsedCommission,
          payoutTiming:
            payoutTimingInput.trim() === "" ? null : payoutTimingInput,
        },
      });
      toast.success(
        "Consignment settings saved — existing item snapshots were not changed"
      );
      setSettingsInitialized(true);
      await refresh();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Save failed");
    } finally {
      setSavingSettings(false);
    }
  };

  const handleClearSettings = async () => {
    setSavingSettings(true);
    try {
      await adminUpdateConsignmentSettings({
        data: { commissionPercent: null, payoutTiming: null },
      });
      setCommissionInput("");
      setPayoutTimingInput("");
      toast.success("Store commission and payout timing are now unset");
      await refresh();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Save failed");
    } finally {
      setSavingSettings(false);
    }
  };

  const openNewDraft = () => {
    setEditingDraftId(null);
    setDraftForm({ ...EMPTY_DRAFT_FORM, photos: [] });
    setDraftDialogOpen(true);
  };

  const openEditDraft = (draft: any) => {
    setEditingDraftId(draft.id);
    setDraftForm({
      brand: draft.brand ?? "",
      category: draft.category ?? "",
      condition: draft.condition ?? "",
      description: draft.description ?? "",
      intakeSubmissionId: draft.intakeSubmissionId ?? "",
      notes: draft.notes ?? "",
      ownershipMode: draft.ownershipMode ?? "consignment",
      photos: parsePhotoUrls(draft.photos),
      sellerEmail: draft.sellerEmail ?? "",
      sellerName: draft.sellerName ?? "",
      sellerPhone: draft.sellerPhone ?? "",
      size: draft.size ?? "",
      title: draft.title ?? "",
    });
    setDraftDialogOpen(true);
  };

  const handlePhotoFiles = async (files: FileList | null) => {
    if (!files || files.length === 0) {
      return;
    }
    const remaining = QUICK_INTAKE_MAX_PHOTOS - draftForm.photos.length;
    if (remaining <= 0) {
      toast.error(`Up to ${QUICK_INTAKE_MAX_PHOTOS} photos per quick intake`);
      return;
    }
    setUploadingPhoto(true);
    let added = 0;
    let failedMessage: string | null = null;
    try {
      for (const file of [...files].slice(0, remaining)) {
        try {
          const base64 = await readFileAsBase64(file);
          const result = await adminUploadQuickIntakePhoto({
            data: {
              base64,
              contentType: file.type || "image/jpeg",
              fileName: file.name || "phone-photo.jpg",
            },
          });
          // Keep every photo that already reached storage even if a later one fails.
          setDraftForm((previous) => ({
            ...previous,
            photos: [...previous.photos, result.url],
          }));
          added += 1;
        } catch (error) {
          failedMessage =
            error instanceof Error ? error.message : "Photo upload failed";
          break;
        }
      }
      if (added > 0) {
        toast.success(`Added ${added} photo(s)`);
      }
      if (failedMessage) {
        toast.error(failedMessage);
      }
    } finally {
      setUploadingPhoto(false);
      if (photoInputRef.current) {
        photoInputRef.current.value = "";
      }
    }
  };

  const handleSaveDraft = async () => {
    setSavingDraft(true);
    try {
      await adminSaveQuickIntakeDraft({
        data: {
          brand: draftForm.brand || null,
          category: draftForm.category || null,
          condition: draftForm.condition || null,
          description: draftForm.description || null,
          id: editingDraftId ?? undefined,
          intakeSubmissionId: draftForm.intakeSubmissionId || null,
          notes: draftForm.notes || null,
          ownershipMode: draftForm.ownershipMode as any,
          photos: draftForm.photos,
          sellerEmail: draftForm.sellerEmail || null,
          sellerName: draftForm.sellerName,
          sellerPhone: draftForm.sellerPhone || null,
          size: draftForm.size || null,
          title: draftForm.title,
        },
      });
      toast.success(
        editingDraftId
          ? "Quick intake draft updated"
          : "Phone photo draft saved"
      );
      setDraftDialogOpen(false);
      await refresh();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Draft save failed");
    } finally {
      setSavingDraft(false);
    }
  };

  const handleConvertDraft = async (draftId: string) => {
    setBusyId(draftId);
    try {
      const result = await adminConvertQuickIntakeDraftToItem({
        data: { draftId },
      });
      toast.success("Quick intake converted — opening item");
      await refresh();
      await navigate({
        params: { itemId: result.itemId },
        to: "/admin/consignment/$itemId",
      });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Convert failed");
    } finally {
      setBusyId(null);
    }
  };

  const handleArchiveDraft = async (draftId: string) => {
    setBusyId(draftId);
    try {
      await adminArchiveQuickIntakeDraft({ data: draftId });
      toast.success("Draft archived");
      await refresh();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Archive failed");
    } finally {
      setBusyId(null);
    }
  };

  const openNewItem = () => {
    setItemForm({
      brand: "",
      category: "",
      condition: "",
      description: "",
      listingPrice: "",
      notes: "",
      ownershipMode: "consignment",
      sellerEmail: "",
      sellerName: "",
      sellerPhone: "",
      size: "",
      title: "",
    });
    setItemDialogOpen(true);
  };

  const handleSaveItem = async () => {
    setSavingItem(true);
    try {
      const result = await adminCreateConsignmentItem({
        data: {
          brand: itemForm.brand || null,
          category: itemForm.category || null,
          condition: itemForm.condition || null,
          description: itemForm.description || null,
          listingPrice:
            itemForm.listingPrice.trim() === ""
              ? null
              : Number(itemForm.listingPrice),
          notes: itemForm.notes || null,
          ownershipMode: itemForm.ownershipMode as any,
          photos: [],
          sellerEmail: itemForm.sellerEmail || null,
          sellerName: itemForm.sellerName,
          sellerPhone: itemForm.sellerPhone || null,
          size: itemForm.size || null,
          title: itemForm.title,
        },
      });
      toast.success("Item created — opening detail");
      setItemDialogOpen(false);
      await refresh();
      await navigate({
        params: { itemId: result.id },
        to: "/admin/consignment/$itemId",
      });
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : "Item creation failed"
      );
    } finally {
      setSavingItem(false);
    }
  };

  if (isLoading || !data) {
    return (
      <div className="flex justify-center items-center py-12">
        <Loader2 className="h-8 w-8 text-gold animate-spin" />
      </div>
    );
  }

  const { settings } = data;
  const commissionValue =
    commissionInput.trim() === "" ? null : Number(commissionInput);
  const preview = previewConsignmentSplit({
    commissionPercent:
      typeof commissionValue === "number" && Number.isFinite(commissionValue)
        ? commissionValue
        : null,
    payoutTiming: payoutTimingInput || null,
    salePrice: Number(previewPrice) || 0,
  });
  const filteredItems =
    statusFilter === "all"
      ? data.items
      : data.items.filter((item: any) => item.status === statusFilter);
  const activeDrafts = data.drafts.filter(
    (draft: any) => draft.status !== "converted" && draft.status !== "archived"
  );
  const convertedDrafts = data.drafts.filter(
    (draft: any) => draft.status === "converted"
  );

  return (
    <div className="space-y-8">
      <div className="flex flex-wrap items-start justify-between gap-4 pb-4 border-b border-gold/10">
        <div>
          <h2 className="font-display text-2xl text-foreground">
            Consignment &amp; Quick Intake
          </h2>
          <p className="text-sm text-muted-foreground mt-1 max-w-2xl">
            Start phone-photo drafts at the counter, reuse mail-in records,
            agree per-item consignment terms with a saved snapshot, and mark
            in-store sales that pull the item from online availability.
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button
            onClick={openNewDraft}
            className="bg-gold text-primary-foreground hover:bg-gold/90"
          >
            <Camera className="h-4 w-4 mr-2" />
            New phone draft
          </Button>
          <Button variant="outline" onClick={openNewItem}>
            <Plus className="h-4 w-4 mr-2" />
            New item
          </Button>
        </div>
      </div>

      <section className="grid gap-4 lg:grid-cols-2">
        <div className="rounded-xl border border-gold/10 bg-card p-5 space-y-4">
          <div className="flex items-center gap-2">
            <Banknote className="h-5 w-5 text-gold" />
            <h3 className="font-display text-lg text-gold">
              Store consignment setup
            </h3>
          </div>
          <p className="text-xs text-muted-foreground">
            Defaults start unset so the owner can choose the store commission
            and payout timing later. Changing defaults never rewrites agreed
            item terms.
          </p>
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-2">
              <Label htmlFor="commission-percent">Store commission (%)</Label>
              <Input
                id="commission-percent"
                inputMode="decimal"
                disabled={!canManageSettings}
                value={commissionInput}
                onChange={(event: any) =>
                  setCommissionInput(event.target.value)
                }
                placeholder="Not set — owner to decide"
                className="border-gold/10"
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="payout-timing">Payout timing</Label>
              <select
                id="payout-timing"
                disabled={!canManageSettings}
                value={payoutTimingInput}
                onChange={(event) => setPayoutTimingInput(event.target.value)}
                className="h-10 w-full rounded-md border border-gold/10 bg-background px-3 text-sm text-foreground disabled:opacity-60"
              >
                {payoutTimingSelectOptions(settings.payoutTiming).map(
                  (option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  )
                )}
              </select>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              onClick={handleSaveSettings}
              disabled={!canManageSettings || savingSettings}
              size="sm"
            >
              {savingSettings ? "Saving..." : "Save consignment defaults"}
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={handleClearSettings}
              disabled={!canManageSettings || savingSettings}
            >
              Leave both unset
            </Button>
            {!canManageSettings && (
              <span className="text-xs text-muted-foreground">
                Settings permission required to edit store defaults.
              </span>
            )}
          </div>
          <div className="rounded-lg border border-gold/10 bg-background/50 p-3 text-xs text-muted-foreground space-y-1">
            <p>
              Current defaults:{" "}
              <span className="text-foreground">
                {settings.commissionPercent === null
                  ? "Commission not set"
                  : `${settings.commissionPercent}% commission`}
              </span>{" "}
              ·{" "}
              <span className="text-foreground">
                {settings.payoutTiming
                  ? payoutTimingLabel(settings.payoutTiming)
                  : "Payout timing not set"}
              </span>
            </p>
            <p>No payouts are implemented or executed — previews only.</p>
          </div>
        </div>

        <div className="rounded-xl border border-gold/10 bg-card p-5 space-y-4">
          <div className="flex items-center gap-2">
            <Receipt className="h-5 w-5 text-gold" />
            <h3 className="font-display text-lg text-gold">
              Split &amp; payout eligibility preview
            </h3>
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-2">
              <Label htmlFor="preview-price">Sale price ($)</Label>
              <Input
                id="preview-price"
                inputMode="decimal"
                value={previewPrice}
                onChange={(event: any) => setPreviewPrice(event.target.value)}
                className="border-gold/10"
              />
            </div>
            <div className="rounded-lg border border-gold/10 bg-background/50 p-3 space-y-1 text-sm">
              <p className="flex justify-between">
                <span className="text-muted-foreground">Store commission</span>
                <span className="font-mono text-gold">
                  {formatCurrency(preview.storeCommission)}
                </span>
              </p>
              <p className="flex justify-between">
                <span className="text-muted-foreground">Seller payout</span>
                <span className="font-mono text-emerald-400">
                  {formatCurrency(preview.sellerPayout)}
                </span>
              </p>
              <p className="flex justify-between text-xs pt-1 border-t border-gold/10">
                <span className="text-muted-foreground">Payout eligible</span>
                <span
                  className={
                    preview.eligible ? "text-emerald-400" : "text-amber-400"
                  }
                >
                  {preview.eligible ? "Yes (preview)" : "No"}
                </span>
              </p>
            </div>
          </div>
          {preview.reason ? (
            <p className="text-xs text-amber-400">{preview.reason}</p>
          ) : (
            <p className="text-xs text-muted-foreground">
              At {preview.commissionPercent}% commission with payout timing{" "}
              {payoutTimingLabel(preview.payoutTiming)}, the seller would
              receive {formatCurrency(preview.sellerPayout)} and the store would
              retain {formatCurrency(preview.storeCommission)}. This is a
              preview only — no payout is sent.
            </p>
          )}
        </div>
      </section>

      <section className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="font-display text-lg text-foreground flex items-center gap-2">
              <Phone className="h-4 w-4 text-gold" />
              Quick intake drafts
            </h3>
            <p className="text-xs text-muted-foreground">
              Phone drafts need only a seller name plus phone or email. Reuse an
              existing mail-in/drop-off record instead of creating a duplicate.
            </p>
          </div>
          <Badge variant="outline" className="border-gold/20 text-gold">
            {activeDrafts.length} open · {convertedDrafts.length} converted
          </Badge>
        </div>
        <div className="rounded-xl border border-gold/10 overflow-hidden bg-card">
          <Table>
            <TableHeader>
              <TableRow className="border-gold/10 hover:bg-transparent">
                <TableHead className="text-gold">Draft</TableHead>
                <TableHead className="text-gold">Seller contact</TableHead>
                <TableHead className="text-gold">Ownership</TableHead>
                <TableHead className="text-gold">Linked record</TableHead>
                <TableHead className="text-gold">Status</TableHead>
                <TableHead className="text-gold text-right">Actions</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {activeDrafts.map((draft: any) => (
                <TableRow key={draft.id} className="border-gold/10">
                  <TableCell>
                    <p className="text-sm font-medium">{draft.title}</p>
                    <p className="text-xs text-muted-foreground">
                      {parsePhotoUrls(draft.photos).length} photo(s) ·{" "}
                      {formatDate(draft.createdAt)}
                    </p>
                  </TableCell>
                  <TableCell>
                    <p className="text-sm">{draft.sellerName}</p>
                    <p className="text-xs text-muted-foreground">
                      {draft.sellerPhone || "No phone"}
                      {draft.sellerEmail ? ` · ${draft.sellerEmail}` : ""}
                    </p>
                  </TableCell>
                  <TableCell>
                    <OwnershipBadge mode={draft.ownershipMode} />
                  </TableCell>
                  <TableCell className="text-xs text-muted-foreground">
                    {draft.intakeSubmission
                      ? `${draft.intakeSubmission.contactName} · ${draft.intakeSubmission.type} · ${draft.intakeSubmission.status}`
                      : "New record (none linked)"}
                  </TableCell>
                  <TableCell>
                    <Badge
                      variant="outline"
                      className="text-[11px] capitalize border-gold/20 text-gold"
                    >
                      {draft.status}
                    </Badge>
                  </TableCell>
                  <TableCell className="text-right">
                    <div className="flex flex-wrap justify-end gap-1.5">
                      <Link
                        params={{ draftId: draft.id }}
                        to="/admin/intake/$draftId"
                        className={buttonVariants({
                          size: "sm",
                          variant: "outline",
                        })}
                      >
                        <ExternalLink className="h-3.5 w-3.5 mr-1" />
                        Details
                      </Link>
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => openEditDraft(draft)}
                      >
                        Edit
                      </Button>
                      <Button
                        size="sm"
                        disabled={busyId === draft.id}
                        onClick={() => handleConvertDraft(draft.id)}
                      >
                        {busyId === draft.id ? "Working..." : "Convert to item"}
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={busyId === draft.id}
                        onClick={() => handleArchiveDraft(draft.id)}
                        aria-label={`Archive draft ${draft.title}`}
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </Button>
                    </div>
                  </TableCell>
                </TableRow>
              ))}
              {activeDrafts.length === 0 && (
                <TableRow>
                  <TableCell
                    colSpan={6}
                    className="text-center text-sm text-muted-foreground py-8"
                  >
                    No quick intake drafts yet. Start one with a phone photo.
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </div>
        {convertedDrafts.length > 0 && (
          <div className="rounded-xl border border-gold/10 bg-card/60 p-3 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <span className="text-gold">Converted drafts:</span>
            {convertedDrafts.map((draft: any) => (
              <Link
                key={draft.id}
                params={{ itemId: draft.consignmentItemId }}
                to="/admin/consignment/$itemId"
                className="underline hover:text-gold"
              >
                {draft.title} ({draft.sellerName})
              </Link>
            ))}
          </div>
        )}
      </section>

      <section className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="font-display text-lg text-foreground">
            Consignment &amp; store items
          </h3>
          <select
            value={statusFilter}
            onChange={(event) => setStatusFilter(event.target.value)}
            className="h-9 rounded-xl border border-gold/10 bg-background px-3 text-sm text-foreground"
          >
            <option value="all">All statuses</option>
            {CONSIGNMENT_STATUSES.map((status) => (
              <option key={status} value={status}>
                {consignmentStatusLabel(status)}
              </option>
            ))}
          </select>
        </div>
        <div className="rounded-xl border border-gold/10 overflow-hidden bg-card">
          <Table>
            <TableHeader>
              <TableRow className="border-gold/10 hover:bg-transparent">
                <TableHead className="text-gold">Item</TableHead>
                <TableHead className="text-gold">Ownership</TableHead>
                <TableHead className="text-gold">Terms snapshot</TableHead>
                <TableHead className="text-gold">Status</TableHead>
                <TableHead className="text-gold">Linked</TableHead>
                <TableHead className="text-gold text-right">Manage</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {filteredItems.map((item: any) => (
                <TableRow key={item.id} className="border-gold/10">
                  <TableCell>
                    <p className="text-sm font-medium">{item.title}</p>
                    <p className="text-xs text-muted-foreground">
                      {item.sellerName}
                      {item.brand ? ` · ${item.brand}` : ""}
                    </p>
                  </TableCell>
                  <TableCell>
                    <OwnershipBadge mode={item.ownershipMode} />
                  </TableCell>
                  <TableCell>
                    <TermsBadge item={item} />
                  </TableCell>
                  <TableCell>
                    <Badge
                      variant="outline"
                      className="text-[11px] border-gold/20 text-gold"
                    >
                      {consignmentStatusLabel(item.status)}
                    </Badge>
                  </TableCell>
                  <TableCell className="text-xs text-muted-foreground">
                    {item.product ? (
                      <span>
                        Product: {item.product.title}{" "}
                        {item.product.isActive ? "(online)" : "(offline)"}
                      </span>
                    ) : (
                      <span>No product listing</span>
                    )}
                    {item.intakeSubmission && (
                      <span className="block">
                        Mail record: {item.intakeSubmission.contactName} (
                        {item.intakeSubmission.type})
                      </span>
                    )}
                  </TableCell>
                  <TableCell className="text-right">
                    <Link
                      params={{ itemId: item.id }}
                      to="/admin/consignment/$itemId"
                      className={buttonVariants({
                        size: "sm",
                        variant: "outline",
                      })}
                    >
                      <ExternalLink className="h-3.5 w-3.5 mr-1" />
                      Open
                    </Link>
                  </TableCell>
                </TableRow>
              ))}
              {filteredItems.length === 0 && (
                <TableRow>
                  <TableCell
                    colSpan={6}
                    className="text-center text-sm text-muted-foreground py-8"
                  >
                    No items in this view.
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </div>
      </section>

      <Dialog open={draftDialogOpen} onOpenChange={setDraftDialogOpen}>
        <DialogContent className="max-w-2xl bg-card border border-gold/25 p-6">
          <DialogHeader>
            <DialogTitle className="text-gold font-display font-light text-2xl">
              {editingDraftId ? "Edit phone draft" : "New phone photo draft"}
            </DialogTitle>
          </DialogHeader>
          <div className="space-y-4 max-h-[70vh] overflow-y-auto pr-2">
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-2">
                <Label>Seller name *</Label>
                <Input
                  value={draftForm.sellerName}
                  onChange={(event: any) =>
                    setDraftForm({
                      ...draftForm,
                      sellerName: event.target.value,
                    })
                  }
                  placeholder="Minimal contact"
                  className="border-gold/10"
                />
              </div>
              <div className="space-y-2">
                <Label>Ownership</Label>
                <select
                  value={draftForm.ownershipMode}
                  onChange={(event) =>
                    setDraftForm({
                      ...draftForm,
                      ownershipMode: event.target.value,
                    })
                  }
                  className="h-10 w-full rounded-md border border-gold/10 bg-background px-3 text-sm text-foreground"
                >
                  {OWNERSHIP_MODES.map((mode) => (
                    <option key={mode} value={mode}>
                      {ownershipModeLabel(mode)}
                    </option>
                  ))}
                </select>
              </div>
              <div className="space-y-2">
                <Label>Phone</Label>
                <Input
                  value={draftForm.sellerPhone}
                  onChange={(event: any) =>
                    setDraftForm({
                      ...draftForm,
                      sellerPhone: event.target.value,
                    })
                  }
                  placeholder="(501) 555-0134"
                  className="border-gold/10"
                />
              </div>
              <div className="space-y-2">
                <Label>Email</Label>
                <Input
                  type="email"
                  value={draftForm.sellerEmail}
                  onChange={(event: any) =>
                    setDraftForm({
                      ...draftForm,
                      sellerEmail: event.target.value,
                    })
                  }
                  placeholder="Optional if phone is set"
                  className="border-gold/10"
                />
              </div>
            </div>
            <p className="text-xs text-muted-foreground">
              Add a seller name plus at least one of phone or email.
            </p>
            <div className="space-y-2">
              <Label>Item title *</Label>
              <Input
                value={draftForm.title}
                onChange={(event: any) =>
                  setDraftForm({ ...draftForm, title: event.target.value })
                }
                placeholder="e.g. Chanel quilted flap bag"
                className="border-gold/10"
              />
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-2">
                <Label>Brand</Label>
                <Input
                  value={draftForm.brand}
                  onChange={(event: any) =>
                    setDraftForm({ ...draftForm, brand: event.target.value })
                  }
                  className="border-gold/10"
                />
              </div>
              <div className="space-y-2">
                <Label>Category</Label>
                <Input
                  value={draftForm.category}
                  onChange={(event: any) =>
                    setDraftForm({ ...draftForm, category: event.target.value })
                  }
                  className="border-gold/10"
                />
              </div>
              <div className="space-y-2">
                <Label>Condition</Label>
                <Input
                  value={draftForm.condition}
                  onChange={(event: any) =>
                    setDraftForm({
                      ...draftForm,
                      condition: event.target.value,
                    })
                  }
                  placeholder="excellent, good, fair..."
                  className="border-gold/10"
                />
              </div>
              <div className="space-y-2">
                <Label>Size</Label>
                <Input
                  value={draftForm.size}
                  onChange={(event: any) =>
                    setDraftForm({ ...draftForm, size: event.target.value })
                  }
                  className="border-gold/10"
                />
              </div>
            </div>
            <div className="space-y-2">
              <Label>Description</Label>
              <Textarea
                value={draftForm.description}
                onChange={(event: any) =>
                  setDraftForm({
                    ...draftForm,
                    description: event.target.value,
                  })
                }
                className="border-gold/10"
              />
            </div>
            <div className="space-y-2">
              <Label>Reuse mail-in / drop-off record</Label>
              <select
                value={draftForm.intakeSubmissionId}
                onChange={(event) =>
                  setDraftForm({
                    ...draftForm,
                    intakeSubmissionId: event.target.value,
                  })
                }
                className="h-10 w-full rounded-md border border-gold/10 bg-background px-3 text-sm text-foreground"
              >
                <option value="">No linked record</option>
                {data.intakes.map((intake: any) => (
                  <option key={intake.id} value={intake.id}>
                    {intake.contactName} · {intake.type} · {intake.status} ·{" "}
                    {intake.contactEmail}
                  </option>
                ))}
              </select>
            </div>
            <div className="space-y-2">
              <Label>Phone photos</Label>
              <div className="flex flex-wrap items-center gap-2">
                <input
                  ref={photoInputRef}
                  type="file"
                  accept="image/*"
                  capture="environment"
                  multiple
                  className="hidden"
                  onChange={(event) => handlePhotoFiles(event.target.files)}
                />
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={
                    uploadingPhoto ||
                    draftForm.photos.length >= QUICK_INTAKE_MAX_PHOTOS
                  }
                  onClick={() => photoInputRef.current?.click()}
                >
                  <Camera className="h-4 w-4 mr-2" />
                  {uploadingPhoto ? "Uploading..." : "Take / choose photos"}
                </Button>
                <span className="text-xs text-muted-foreground">
                  {draftForm.photos.length}/{QUICK_INTAKE_MAX_PHOTOS} attached
                </span>
              </div>
              {draftForm.photos.length > 0 && (
                <div className="flex flex-wrap gap-2 pt-1">
                  {draftForm.photos.map((url, index) => (
                    <div
                      key={`${url.slice(0, 24)}-${index}`}
                      className="relative h-16 w-16 rounded-lg overflow-hidden border border-gold/15"
                    >
                      <img
                        src={url}
                        alt={`Draft item ${index + 1}`}
                        className="h-full w-full object-cover"
                      />
                      <button
                        type="button"
                        aria-label={`Remove photo ${index + 1}`}
                        onClick={() =>
                          setDraftForm({
                            ...draftForm,
                            photos: draftForm.photos.filter(
                              (_photo, photoIndex) => photoIndex !== index
                            ),
                          })
                        }
                        className="absolute top-0.5 right-0.5 h-4 w-4 rounded-full bg-black/70 text-white text-[10px] leading-none"
                      >
                        ×
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
            <div className="space-y-2">
              <Label>Staff notes</Label>
              <Textarea
                value={draftForm.notes}
                onChange={(event: any) =>
                  setDraftForm({ ...draftForm, notes: event.target.value })
                }
                className="border-gold/10"
              />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setDraftDialogOpen(false)}>
              Cancel
            </Button>
            <Button
              onClick={handleSaveDraft}
              disabled={savingDraft || uploadingPhoto}
              className="bg-gold text-primary-foreground"
            >
              {saveDraftLabel(savingDraft, editingDraftId)}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={itemDialogOpen} onOpenChange={setItemDialogOpen}>
        <DialogContent className="max-w-2xl bg-card border border-gold/25 p-6">
          <DialogHeader>
            <DialogTitle className="text-gold font-display font-light text-2xl">
              New consignment / intake item
            </DialogTitle>
          </DialogHeader>
          <div className="space-y-4 max-h-[70vh] overflow-y-auto pr-2">
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-2">
                <Label>Seller name *</Label>
                <Input
                  value={itemForm.sellerName}
                  onChange={(event: any) =>
                    setItemForm({ ...itemForm, sellerName: event.target.value })
                  }
                  className="border-gold/10"
                />
              </div>
              <div className="space-y-2">
                <Label>Ownership</Label>
                <select
                  value={itemForm.ownershipMode}
                  onChange={(event) =>
                    setItemForm({
                      ...itemForm,
                      ownershipMode: event.target.value,
                    })
                  }
                  className="h-10 w-full rounded-md border border-gold/10 bg-background px-3 text-sm text-foreground"
                >
                  {OWNERSHIP_MODES.map((mode) => (
                    <option key={mode} value={mode}>
                      {ownershipModeLabel(mode)}
                    </option>
                  ))}
                </select>
              </div>
              <div className="space-y-2">
                <Label>Phone</Label>
                <Input
                  value={itemForm.sellerPhone}
                  onChange={(event: any) =>
                    setItemForm({
                      ...itemForm,
                      sellerPhone: event.target.value,
                    })
                  }
                  className="border-gold/10"
                />
              </div>
              <div className="space-y-2">
                <Label>Email</Label>
                <Input
                  type="email"
                  value={itemForm.sellerEmail}
                  onChange={(event: any) =>
                    setItemForm({
                      ...itemForm,
                      sellerEmail: event.target.value,
                    })
                  }
                  className="border-gold/10"
                />
              </div>
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-2">
                <Label>Item title *</Label>
                <Input
                  value={itemForm.title}
                  onChange={(event: any) =>
                    setItemForm({ ...itemForm, title: event.target.value })
                  }
                  className="border-gold/10"
                />
              </div>
              <div className="space-y-2">
                <Label>Listing price ($)</Label>
                <Input
                  inputMode="decimal"
                  value={itemForm.listingPrice}
                  onChange={(event: any) =>
                    setItemForm({
                      ...itemForm,
                      listingPrice: event.target.value,
                    })
                  }
                  className="border-gold/10"
                />
              </div>
              <div className="space-y-2">
                <Label>Brand</Label>
                <Input
                  value={itemForm.brand}
                  onChange={(event: any) =>
                    setItemForm({ ...itemForm, brand: event.target.value })
                  }
                  className="border-gold/10"
                />
              </div>
              <div className="space-y-2">
                <Label>Category</Label>
                <Input
                  value={itemForm.category}
                  onChange={(event: any) =>
                    setItemForm({ ...itemForm, category: event.target.value })
                  }
                  className="border-gold/10"
                />
              </div>
              <div className="space-y-2">
                <Label>Condition</Label>
                <Input
                  value={itemForm.condition}
                  placeholder="e.g. excellent, like new"
                  onChange={(event: any) =>
                    setItemForm({ ...itemForm, condition: event.target.value })
                  }
                  className="border-gold/10"
                />
              </div>
              <div className="space-y-2">
                <Label>Size</Label>
                <Input
                  value={itemForm.size}
                  onChange={(event: any) =>
                    setItemForm({ ...itemForm, size: event.target.value })
                  }
                  className="border-gold/10"
                />
              </div>
            </div>
            <div className="space-y-2">
              <Label>Description</Label>
              <Textarea
                value={itemForm.description}
                onChange={(event: any) =>
                  setItemForm({ ...itemForm, description: event.target.value })
                }
                className="border-gold/10"
              />
            </div>
            <div className="space-y-2">
              <Label>Staff notes</Label>
              <Textarea
                value={itemForm.notes}
                onChange={(event: any) =>
                  setItemForm({ ...itemForm, notes: event.target.value })
                }
                className="border-gold/10"
              />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setItemDialogOpen(false)}>
              Cancel
            </Button>
            <Button
              onClick={handleSaveItem}
              disabled={savingItem}
              className="bg-gold text-primary-foreground"
            >
              {savingItem ? "Saving..." : "Create item"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
