export const CONNECT_MANUAL_REVIEW_MARKER = "manual review";

export type ConnectStatusKind = "payout" | "seller";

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

export function getConnectStatusLabel(
  status: string,
  kind: ConnectStatusKind
): string {
  const labels =
    kind === "seller"
      ? CONNECT_SELLER_STATUS_LABELS
      : CONNECT_PAYOUT_STATUS_LABELS;
  return labels[status] ?? status;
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

/** Shared by server retry guards and UI so wording changes cannot drift. */
export function payoutNeedsManualReview(
  statusReason: string | null | undefined
): boolean {
  return (
    statusReason?.toLowerCase().includes(CONNECT_MANUAL_REVIEW_MARKER) ?? false
  );
}

interface CachedCurrencyFormatter {
  divisor: number;
  formatter: Intl.NumberFormat;
}

const connectCurrencyFormatters = new Map<string, CachedCurrencyFormatter>();

export function formatConnectCurrency(cents: number, currency = "usd"): string {
  const code = (currency || "usd").toUpperCase();
  try {
    let entry = connectCurrencyFormatters.get(code);
    if (!entry) {
      const formatter = new Intl.NumberFormat("en-US", {
        currency: code,
        style: "currency",
      });
      const fractionDigits =
        formatter.resolvedOptions().maximumFractionDigits ?? 2;
      entry = { divisor: 10 ** fractionDigits, formatter };
      connectCurrencyFormatters.set(code, entry);
    }
    return entry.formatter.format(cents / entry.divisor);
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
