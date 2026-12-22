export const CONNECT_SELLER_STATUS_LABELS: Record<string, string> = {
  disabled: "Disabled",
  enabled: "Enabled — ready for payouts",
  not_started: "Not started",
  pending: "Onboarding pending",
  restricted: "Action needed",
};

export const CONNECT_PAYOUT_STATUS_LABELS: Record<string, string> = {
  blocked: "Blocked",
  eligible: "Eligible — awaiting payout",
  failed: "Failed",
  paid: "Paid (test mode)",
  processing: "Processing",
  reversed: "Reversed",
};

export function getConnectStatusLabel(status: string): string {
  return (
    CONNECT_SELLER_STATUS_LABELS[status] ??
    CONNECT_PAYOUT_STATUS_LABELS[status] ??
    status
  );
}

export function connectStatusClass(status: string): string {
  if (status === "enabled" || status === "eligible") {
    return "border-emerald-500/40 bg-emerald-500/10 text-emerald-400";
  }
  if (status === "paid") {
    return "border-sky-500/40 bg-sky-500/10 text-sky-400";
  }
  if (status === "disabled" || status === "failed" || status === "reversed") {
    return "border-destructive/40 bg-destructive/10 text-destructive";
  }
  return "border-gold/30 bg-gold/10 text-gold";
}

export function formatConnectCurrency(cents: number, currency = "usd"): string {
  const code = (currency || "usd").toUpperCase();
  try {
    return new Intl.NumberFormat("en-US", {
      currency: code,
      style: "currency",
    }).format(cents / 100);
  } catch {
    return `${code} ${(cents / 100).toFixed(2)}`;
  }
}

export function parseRequirementsList(
  raw: string | null | undefined
): string[] {
  if (!raw) {
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((entry): entry is string => typeof entry === "string")
      : [];
  } catch {
    return [];
  }
}
