import { Button } from "@reluxury/ui/components/button";
import { useQuery } from "@tanstack/react-query";
import { useRef, useState } from "react";

import { getOnboarding, saveOnboardingStep } from "@/functions/onboarding";
import type { Onboarding } from "@/functions/onboarding";
import { onboardingStepId, onboardingSteps } from "@/lib/onboarding";
import type { OnboardingProgress, OnboardingStepId } from "@/lib/onboarding";
import type { OnboardingClip } from "@/lib/onboarding-clips";

function describeStore(snapshot: Onboarding["snapshot"]) {
  const { contact, consignment, product, workshop } = snapshot;
  return {
    checkout: [
      "Your confirmation records a test you ran in a separate Stripe test environment.",
    ],
    consignment: [
      typeof consignment?.commissionPercent === "number"
        ? `${consignment.commissionPercent}% store commission`
        : "Commission unset",
      consignment?.payoutTiming || "Payout timing unset",
      "Agreed terms are recorded per item in Consignment.",
    ],
    fulfillment: [
      snapshot.shippoConfigured
        ? "Shippo key saved. Verify rates before shipping."
        : "No Shippo key saved in Settings",
      `Pickup: ${contact.address}`,
    ],
    inventory: [
      snapshot.category
        ? `Active category: ${snapshot.category}`
        : "No active category",
      product
        ? `${product.title} · $${product.price.toFixed(2)}`
        : "No active, priced, in-stock listing with an active category and photo",
    ],
    launch: [
      "This review records your checks and help requests. Publishing is handled separately.",
    ],
    notifications: [
      snapshot.alertInbox
        ? `Admin alerts: ${snapshot.alertInbox}`
        : "No admin alert inbox configured",
      snapshot.mailMode === "capture"
        ? "This environment captures email locally."
        : "This environment uses Cloudflare Email.",
    ],
    payments: [
      `Stripe mode: ${snapshot.stripeMode}`,
      snapshot.stripeConfigured
        ? "A mode-matched key and a webhook secret are present. Account and webhook delivery still need verification."
        : "The Stripe key or webhook secret is missing or does not match this environment.",
    ],
    profile: [
      contact.businessName,
      contact.email || "Contact email missing",
      contact.phone,
      contact.address,
      contact.hours,
      "The storefront uses the bundled ReLUXURY branding.",
    ],
    services: [
      workshop
        ? `${workshop.title} · ${workshop.capacity === null ? "No limit set" : `${workshop.capacity} seats`}`
        : "No active upcoming workshop",
    ],
    signin: [],
    staff: [`${snapshot.staffCount} active team members`],
    taxes: [
      "Checkout currently records zero tax. There is no tax settings screen.",
    ],
  } satisfies Record<OnboardingStepId, string[]>;
}

function blockerFor(
  step: OnboardingStepId,
  snapshot: Onboarding["snapshot"]
): string | null {
  switch (step) {
    case "profile": {
      return snapshot.contact.email.trim()
        ? null
        : "Add the store contact email in Settings.";
    }
    case "payments": {
      return snapshot.stripeConfigured
        ? null
        : "Ask an administrator to configure Stripe checkout and the webhook for this environment.";
    }
    case "taxes": {
      return "Resolve tax collection before launch. Checkout currently records zero tax.";
    }
    case "inventory": {
      return snapshot.product
        ? null
        : "Publish an in-stock item with a price, category and photo.";
    }
    default: {
      return null;
    }
  }
}

function StepCard({
  step,
  details,
  progress,
  blocked,
  clips,
  onNavigate,
  onSave,
}: {
  step: OnboardingStepId;
  details: string[];
  progress: OnboardingProgress;
  blocked: string | null;
  clips: OnboardingClip[];
  onNavigate: (tab: string) => void;
  onSave: (patch: OnboardingProgress) => void;
}) {
  const config = onboardingSteps[step];
  const [note, setNote] = useState(progress.note ?? "");
  const [selectedClip, setSelectedClip] = useState("");
  const clip = clips.find((item) => item.id === selectedClip) ?? clips[0];
  return (
    <details className="rounded-xl border border-gold/15 bg-card p-4 sm:p-5">
      <summary className="cursor-pointer font-medium">
        {config.title}
        <span className="ml-2 text-sm font-normal text-muted-foreground">
          {blocked && "· Blocked"}
          {!blocked && (progress.confirmed ? "· Confirmed" : "· To review")}
          {progress.help && " · Help requested"}
        </span>
      </summary>
      <div className="mt-4 space-y-4 text-sm">
        <p>{config.action}</p>
        <ul className="space-y-1 text-muted-foreground">
          {details.map((detail) => (
            <li className="whitespace-pre-line break-words" key={detail}>
              {detail}
            </li>
          ))}
        </ul>
        {blocked && <p className="rounded-md bg-gold/10 p-3">{blocked}</p>}
        {clip ? (
          <div className="space-y-2">
            <label className="block max-w-xl">
              Training clip
              <select
                className="block w-full rounded-md border border-input bg-background p-2"
                value={clip.id}
                onChange={(event) => setSelectedClip(event.target.value)}
              >
                {clips.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.title}
                  </option>
                ))}
              </select>
            </label>
            <p className="text-muted-foreground">
              Silent demo with example data.
            </p>
            <video
              aria-label={clip.title}
              className="w-full max-w-xl rounded-md"
              controls
              key={clip.id}
              preload="none"
              src={`/api/admin/onboarding-clip/${clip.id}`}
            >
              <track
                kind="captions"
                src={`/api/admin/onboarding-clip/${clip.id}?captions=1`}
                srcLang="en"
                label="English"
              />
            </video>
          </div>
        ) : (
          <p className="text-muted-foreground">Training clip pending.</p>
        )}

        <div className="flex flex-wrap gap-2">
          {config.tabs.map((tab) => (
            <Button
              className="capitalize"
              key={tab}
              onClick={() => onNavigate(tab)}
              size="sm"
              variant="outline"
            >
              Open {tab}
            </Button>
          ))}
        </div>
        <div className="flex flex-wrap gap-4">
          <label className="flex items-center gap-2">
            <input
              type="checkbox"
              checked={progress.confirmed ?? false}
              onChange={(event) => onSave({ confirmed: event.target.checked })}
            />
            I reviewed this step
          </label>
          <label className="flex items-center gap-2">
            <input
              type="checkbox"
              checked={progress.help ?? false}
              onChange={(event) => onSave({ help: event.target.checked })}
            />
            I need help
          </label>
        </div>
        <label className="block space-y-1">
          <span>Notes for administrators (save when you leave the field)</span>
          <textarea
            className="block w-full rounded-md border border-input bg-background p-2"
            maxLength={500}
            rows={2}
            value={note}
            onChange={(event) => setNote(event.target.value)}
            onBlur={() => {
              const value = note.trim();
              if (value !== (progress.note ?? "")) {
                onSave({ note: value });
              }
            }}
          />
        </label>
      </div>
    </details>
  );
}

function OwnerOverview({ owners }: { owners: Onboarding["owners"] }) {
  return (
    <section className="space-y-3 rounded-xl border border-gold/15 bg-card p-5">
      <h2 className="font-display text-xl">Owner progress</h2>
      {owners.length === 0 && (
        <p className="text-sm text-muted-foreground">
          There are no active owners yet.
        </p>
      )}
      {owners.map((owner) => {
        const confirmed = Object.values(owner.steps).filter(
          (step) => step.confirmed
        ).length;
        const flagged = onboardingStepId.options.filter(
          (step) => owner.steps[step].help || owner.steps[step].note
        );
        return (
          <article
            key={owner.id}
            className="space-y-1 border-t border-gold/15 pt-3 text-sm"
          >
            <h3 className="font-medium">
              {owner.name}{" "}
              <span className="break-all font-normal text-muted-foreground">
                · {owner.email}
              </span>
            </h3>
            <p>
              {confirmed} of {onboardingStepId.options.length} steps reviewed
            </p>
            {flagged.map((step) => (
              <p className="break-words text-muted-foreground" key={step}>
                {onboardingSteps[step].title}
                {owner.steps[step].help && " · Help requested"}
                {owner.steps[step].note && ` · ${owner.steps[step].note}`}
              </p>
            ))}
          </article>
        );
      })}
    </section>
  );
}

function OwnerChecklist({
  initial,
  onNavigate,
}: {
  initial: Onboarding;
  onNavigate: (tab: string) => void;
}) {
  const owner = initial.owners.find((entry) => entry.id === initial.ownStaffId);
  const [changes, setChanges] = useState<
    Partial<Record<OnboardingStepId, OnboardingProgress>>
  >({});
  const pending = useRef(new Map<OnboardingStepId, OnboardingProgress>());
  const syncing = useRef(false);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);

  const sync = async () => {
    if (syncing.current) {
      return;
    }
    syncing.current = true;
    setSaving(true);
    setFailed(false);
    try {
      for (const [step, patch] of pending.current) {
        // Keep a newer change to this step queued if it arrives during this write.
        await saveOnboardingStep({ data: { patch, step } });
        if (pending.current.get(step) === patch) {
          pending.current.delete(step);
        } else {
          const next = pending.current.get(step);
          pending.current.delete(step);
          if (next) {
            pending.current.set(step, next);
          }
        }
      }
    } catch {
      setFailed(true);
    } finally {
      syncing.current = false;
      setSaving(false);
    }
  };

  if (!owner) {
    return null;
  }
  const details = describeStore(initial.snapshot);
  const confirmed = onboardingStepId.options.filter(
    (step) => changes[step]?.confirmed ?? owner.steps[step].confirmed
  ).length;
  const blockers = onboardingStepId.options.filter((step) =>
    blockerFor(step, initial.snapshot)
  );

  return (
    <section className="space-y-4" aria-label="Your checklist">
      <div className="rounded-xl border border-gold/20 bg-gold/5 p-4 sm:p-6">
        <h2 className="font-display text-xl">Your checklist</h2>
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2 text-sm">
          <p>
            {confirmed} of {onboardingStepId.options.length} reviewed ·{" "}
            {blockers.length} store blockers
          </p>
          <p role="status">
            {saving && "Saving…"}
            {!saving && (failed ? "Save failed" : "Changes save automatically")}
          </p>
        </div>
        <progress
          aria-label="Checklist progress"
          className="mt-2 w-full accent-gold"
          max={onboardingStepId.options.length}
          value={confirmed}
        />
        {failed && (
          <Button onClick={() => void sync()} size="sm" variant="outline">
            Retry save
          </Button>
        )}
        {blockers.length > 0 && (
          <ul className="mt-3 list-disc space-y-1 pl-5 text-sm">
            {blockers.map((step) => (
              <li key={step}>{blockerFor(step, initial.snapshot)}</li>
            ))}
          </ul>
        )}
      </div>
      <div className="min-w-0 space-y-3">
        {onboardingStepId.options.map((step) => (
          <StepCard
            key={step}
            step={step}
            blocked={blockerFor(step, initial.snapshot)}
            clips={initial.clips.filter((item) => item.step === step)}
            details={details[step]}
            onNavigate={onNavigate}
            progress={{ ...owner.steps[step], ...changes[step] }}
            onSave={(patch) => {
              pending.current.set(step, {
                ...pending.current.get(step),
                ...patch,
              });
              setChanges((previous) => ({
                ...previous,
                [step]: { ...previous[step], ...patch },
              }));
              void sync();
            }}
          />
        ))}
      </div>
    </section>
  );
}

export function GuidedOnboarding({
  onNavigate,
  viewerKey,
}: {
  onNavigate: (tab: string) => void;
  viewerKey: string;
}) {
  const { data, error, refetch } = useQuery<Onboarding>({
    queryFn: () => getOnboarding(),
    queryKey: ["admin", "guided-onboarding", viewerKey],
    staleTime: 0,
  });
  if (error) {
    return (
      <Button onClick={() => void refetch()} variant="outline">
        Could not load onboarding. Retry
      </Button>
    );
  }
  if (!data) {
    return <p role="status">Loading onboarding…</p>;
  }

  const otherOwners = data.owners.filter(
    (owner) => owner.id !== data.ownStaffId
  );
  const isOwner = otherOwners.length < data.owners.length;
  return (
    <div className="mx-auto max-w-5xl space-y-6">
      <header>
        <h1 className="font-display text-3xl sm:text-4xl">
          Store launch checklist
        </h1>
        <p className="mt-2 text-sm text-muted-foreground">
          Review your current setup and ask an administrator for help where you
          need it.
        </p>
      </header>
      <OwnerChecklist key={viewerKey} initial={data} onNavigate={onNavigate} />
      {(!isOwner || otherOwners.length > 0) && (
        <OwnerOverview owners={otherOwners} />
      )}
    </div>
  );
}
