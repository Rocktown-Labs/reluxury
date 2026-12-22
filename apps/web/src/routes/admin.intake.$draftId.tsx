/* oxlint-disable no-use-before-define, func-style, typescript/no-explicit-any, complexity */
import { Badge } from "@reluxury/ui/components/badge";
import { Button } from "@reluxury/ui/components/button";
import { Input } from "@reluxury/ui/components/input";
import { Label } from "@reluxury/ui/components/label";
import { Textarea } from "@reluxury/ui/components/textarea";
import { useQuery } from "@tanstack/react-query";
import {
  createFileRoute,
  Link,
  redirect,
  useNavigate,
} from "@tanstack/react-router";
import { ArrowLeft, Camera, Link2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";

import {
  adminConvertQuickIntakeDraftToItem,
  adminSaveQuickIntakeDraft,
  adminUploadQuickIntakePhoto,
} from "@/functions/consignment";
import { getUser } from "@/functions/get-user";
import {
  OWNERSHIP_MODES,
  ownershipModeLabel,
  parsePhotoUrls,
  QUICK_INTAKE_MAX_PHOTOS,
} from "@/lib/consignment";
import type { OwnershipMode } from "@/lib/consignment";
import { readFileAsBase64 } from "@/lib/file-utils";
import { adminQuickIntakeDraftQueryOptions } from "@/lib/queries";
import { queryClient } from "@/lib/query-client";

export const Route = createFileRoute("/admin/intake/$draftId")({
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
  component: AdminQuickIntakeDraftDetail,
  loader: ({ params }) =>
    queryClient.ensureQueryData(
      adminQuickIntakeDraftQueryOptions(params.draftId)
    ),
});

function parseItemCount(raw: string | null | undefined): number {
  if (!raw) {
    return 0;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.length : 0;
  } catch {
    return 0;
  }
}

function AdminQuickIntakeDraftDetail() {
  const { draftId } = Route.useParams();
  const loaderData = Route.useLoaderData();
  const navigate = useNavigate();
  const { data } = useQuery({
    ...adminQuickIntakeDraftQueryOptions(draftId),
    initialData: loaderData,
  });
  const { draft } = data;
  const { intakes } = data;

  const [form, setForm] = useState<{
    brand: string;
    category: string;
    condition: string;
    description: string;
    intakeSubmissionId: string;
    notes: string;
    ownershipMode: OwnershipMode;
    photos: string[];
    sellerEmail: string;
    sellerName: string;
    sellerPhone: string;
    size: string;
    title: string;
  }>({
    brand: "",
    category: "",
    condition: "",
    description: "",
    intakeSubmissionId: "",
    notes: "",
    ownershipMode: "consignment",
    photos: [],
    sellerEmail: "",
    sellerName: "",
    sellerPhone: "",
    size: "",
    title: "",
  });
  const [uploading, setUploading] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const photoInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setForm({
      brand: draft.brand ?? "",
      category: draft.category ?? "",
      condition: draft.condition ?? "",
      description: draft.description ?? "",
      intakeSubmissionId: draft.intakeSubmissionId ?? "",
      notes: draft.notes ?? "",
      ownershipMode: (draft.ownershipMode as OwnershipMode) ?? "consignment",
      photos: parsePhotoUrls(draft.photos),
      sellerEmail: draft.sellerEmail ?? "",
      sellerName: draft.sellerName ?? "",
      sellerPhone: draft.sellerPhone ?? "",
      size: draft.size ?? "",
      title: draft.title ?? "",
    });
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [draft.id]);

  const refresh = async () => {
    await queryClient.invalidateQueries({ queryKey: ["admin"] });
  };

  const refreshQuietly = async () => {
    try {
      await refresh();
    } catch (error) {
      console.warn("Could not refresh admin cache", error);
    }
  };

  const handlePhotoFiles = async (files: FileList | null) => {
    if (!files || files.length === 0) {
      return;
    }
    const remaining = QUICK_INTAKE_MAX_PHOTOS - form.photos.length;
    if (remaining <= 0) {
      toast.error(`Up to ${QUICK_INTAKE_MAX_PHOTOS} photos per quick intake`);
      return;
    }
    setUploading(true);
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
          setForm((previous) => ({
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
      setUploading(false);
      if (photoInputRef.current) {
        photoInputRef.current.value = "";
      }
    }
  };

  const saveCurrentDraft = () =>
    adminSaveQuickIntakeDraft({
      data: {
        brand: form.brand || null,
        category: form.category || null,
        condition: form.condition || null,
        description: form.description || null,
        id: draft.id,
        intakeSubmissionId: form.intakeSubmissionId || null,
        notes: form.notes || null,
        ownershipMode: form.ownershipMode,
        photos: form.photos,
        sellerEmail: form.sellerEmail || null,
        sellerName: form.sellerName,
        sellerPhone: form.sellerPhone || null,
        size: form.size || null,
        title: form.title,
      },
    });

  const handleSave = async () => {
    setBusy("save");
    try {
      await saveCurrentDraft();
      toast.success("Quick intake draft saved");
      await refreshQuietly();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Save failed");
    } finally {
      setBusy(null);
    }
  };

  const handleConvert = async () => {
    setBusy("convert");
    try {
      // Persist any in-progress edits before converting the stored draft.
      await saveCurrentDraft();
      const result = await adminConvertQuickIntakeDraftToItem({
        data: { draftId: draft.id },
      });
      toast.success("Quick intake converted — opening item");
      await refreshQuietly();
      await navigate({
        params: { itemId: result.itemId },
        to: "/admin/consignment/$itemId",
      });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Convert failed");
    } finally {
      setBusy(null);
    }
  };

  const linkedRecord = draft.intakeSubmission;

  return (
    <div className="min-h-screen bg-background p-4 lg:p-8">
      <div className="max-w-4xl mx-auto space-y-6">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <Link
              search={{ tab: "consignment" }}
              to="/admin"
              className="inline-flex items-center gap-1.5 text-xs text-gold hover:underline"
            >
              <ArrowLeft className="h-3.5 w-3.5" /> Back to Quick Intake
            </Link>
            <h1 className="font-display text-2xl text-foreground mt-1">
              {draft.title}
            </h1>
            <p className="text-sm text-muted-foreground">
              {ownershipModeLabel(draft.ownershipMode)} · {draft.sellerName} ·{" "}
              {draft.sellerPhone || draft.sellerEmail || "No contact"}
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            <Badge
              variant="outline"
              className="border-gold/20 text-gold capitalize"
            >
              {draft.status}
            </Badge>
            {draft.consignmentItemId && (
              <Link
                params={{ itemId: draft.consignmentItemId }}
                to="/admin/consignment/$itemId"
                className="text-xs text-gold underline self-center"
              >
                Open converted item
              </Link>
            )}
          </div>
        </div>

        <div className="grid gap-6 lg:grid-cols-3">
          <section className="lg:col-span-2 rounded-xl border border-gold/10 bg-card p-5 space-y-4">
            <h2 className="font-display text-lg text-gold">
              Phone intake details
            </h2>
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-2">
                <Label>Seller name *</Label>
                <Input
                  value={form.sellerName}
                  onChange={(event: any) =>
                    setForm({ ...form, sellerName: event.target.value })
                  }
                  className="border-gold/10"
                />
              </div>
              <div className="space-y-2">
                <Label>Ownership</Label>
                <select
                  disabled={draft.status !== "draft"}
                  value={form.ownershipMode}
                  onChange={(event) =>
                    setForm({
                      ...form,
                      ownershipMode: event.target.value as OwnershipMode,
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
                  value={form.sellerPhone}
                  onChange={(event: any) =>
                    setForm({ ...form, sellerPhone: event.target.value })
                  }
                  className="border-gold/10"
                />
              </div>
              <div className="space-y-2">
                <Label>Email</Label>
                <Input
                  type="email"
                  value={form.sellerEmail}
                  onChange={(event: any) =>
                    setForm({ ...form, sellerEmail: event.target.value })
                  }
                  className="border-gold/10"
                />
              </div>
              <div className="space-y-2 sm:col-span-2">
                <Label>Item title *</Label>
                <Input
                  value={form.title}
                  onChange={(event: any) =>
                    setForm({ ...form, title: event.target.value })
                  }
                  className="border-gold/10"
                />
              </div>
              <div className="space-y-2">
                <Label>Brand</Label>
                <Input
                  value={form.brand}
                  onChange={(event: any) =>
                    setForm({ ...form, brand: event.target.value })
                  }
                  className="border-gold/10"
                />
              </div>
              <div className="space-y-2">
                <Label>Category</Label>
                <Input
                  value={form.category}
                  onChange={(event: any) =>
                    setForm({ ...form, category: event.target.value })
                  }
                  className="border-gold/10"
                />
              </div>
              <div className="space-y-2">
                <Label>Condition</Label>
                <Input
                  value={form.condition}
                  onChange={(event: any) =>
                    setForm({ ...form, condition: event.target.value })
                  }
                  className="border-gold/10"
                />
              </div>
              <div className="space-y-2">
                <Label>Size</Label>
                <Input
                  value={form.size}
                  onChange={(event: any) =>
                    setForm({ ...form, size: event.target.value })
                  }
                  className="border-gold/10"
                />
              </div>
            </div>
            <div className="space-y-2">
              <Label>Description</Label>
              <Textarea
                value={form.description}
                onChange={(event: any) =>
                  setForm({ ...form, description: event.target.value })
                }
                className="border-gold/10"
              />
            </div>
            <div className="space-y-2">
              <Label>Photos</Label>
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
                    uploading ||
                    busy !== null ||
                    draft.status !== "draft" ||
                    form.photos.length >= QUICK_INTAKE_MAX_PHOTOS
                  }
                  onClick={() => photoInputRef.current?.click()}
                >
                  <Camera className="h-4 w-4 mr-2" />
                  {uploading ? "Uploading..." : "Add phone photos"}
                </Button>
                <span className="text-xs text-muted-foreground">
                  {form.photos.length}/{QUICK_INTAKE_MAX_PHOTOS} attached
                </span>
              </div>
              {form.photos.length > 0 && (
                <div className="flex flex-wrap gap-2 pt-1">
                  {form.photos.map((url, index) => (
                    <div
                      key={`${url.slice(0, 24)}-${index}`}
                      className="relative h-20 w-20 rounded-lg overflow-hidden border border-gold/15"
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
                          setForm({
                            ...form,
                            photos: form.photos.filter(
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
                value={form.notes}
                onChange={(event: any) =>
                  setForm({ ...form, notes: event.target.value })
                }
                className="border-gold/10"
              />
            </div>
            <div className="flex flex-wrap gap-2">
              <Button
                disabled={
                  busy !== null || uploading || draft.status !== "draft"
                }
                onClick={handleSave}
                className="bg-gold text-primary-foreground"
              >
                {busy === "save" ? "Saving..." : "Save draft"}
              </Button>
              {draft.status === "draft" && (
                <Button
                  variant="outline"
                  disabled={busy !== null || uploading}
                  onClick={handleConvert}
                >
                  {busy === "convert"
                    ? "Converting..."
                    : "Convert to consignment item"}
                </Button>
              )}
            </div>
          </section>

          <div className="space-y-6">
            <section className="rounded-xl border border-gold/10 bg-card p-5 space-y-3">
              <h2 className="font-display text-lg text-gold flex items-center gap-2">
                <Link2 className="h-4 w-4" /> Reuse mail-in record
              </h2>
              <p className="text-xs text-muted-foreground">
                Link this phone draft to an existing mail-in or drop-off record
                so the converted item reuses it instead of creating a duplicate.
              </p>
              <select
                value={form.intakeSubmissionId}
                onChange={(event) =>
                  setForm({ ...form, intakeSubmissionId: event.target.value })
                }
                disabled={draft.status !== "draft"}
                className="h-10 w-full rounded-md border border-gold/10 bg-background px-3 text-sm text-foreground disabled:opacity-60"
              >
                <option value="">No linked record</option>
                {(
                  intakes as {
                    id: string;
                    contactName: string;
                    type: string;
                    status: string;
                    contactEmail: string;
                  }[]
                ).map((intake) => (
                  <option key={intake.id} value={intake.id}>
                    {intake.contactName} · {intake.type} · {intake.status} ·{" "}
                    {intake.contactEmail}
                  </option>
                ))}
              </select>
              <p className="text-xs text-muted-foreground">
                Save draft to apply the link.{" "}
                {linkedRecord
                  ? "Linked record is shown below."
                  : "No record linked yet."}
              </p>
            </section>

            {linkedRecord && (
              <section className="rounded-xl border border-gold/10 bg-card p-5 space-y-2 text-xs text-muted-foreground">
                <h2 className="font-display text-base text-gold">
                  Linked intake record
                </h2>
                <p className="text-sm text-foreground">
                  {linkedRecord.contactName}
                </p>
                <p>{linkedRecord.contactEmail}</p>
                {linkedRecord.phone && <p>{linkedRecord.phone}</p>}
                <p className="capitalize">
                  {linkedRecord.type} · {linkedRecord.status}
                </p>
                <p>{parseItemCount(linkedRecord.items)} item(s) on record</p>
                {linkedRecord.inboundTrackingNumber && (
                  <p>Tracking: {linkedRecord.inboundTrackingNumber}</p>
                )}
                <p>
                  Created {new Date(linkedRecord.createdAt).toLocaleString()}
                </p>
                <p className="text-gold">
                  This draft reuses the existing record — converting creates the
                  consignment item linked to it without duplicating intake.
                </p>
              </section>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
