/* oxlint-disable complexity */
import { Badge } from "@reluxury/ui/components/badge";
import { Button } from "@reluxury/ui/components/button";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@reluxury/ui/components/table";
import { createFileRoute, Link, redirect } from "@tanstack/react-router";
import { ArrowLeft, ExternalLink, RefreshCw } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { z } from "zod";

import {
  getMySellerStatus,
  refreshMySellerStatus,
  startMySellerOnboarding,
} from "@/functions/connect";
import { getUser } from "@/functions/get-user";
import type { ConnectPayoutRow } from "@/lib/connect";

const sellerSearchSchema = z.object({
  refresh: z.coerce.number().optional(),
  returned: z.coerce.number().optional(),
});

export const Route = createFileRoute("/seller")({
  beforeLoad: async () => {
    const session = await getUser();
    if (!session) {
      throw redirect({ to: "/login" });
    }
    return { session };
  },
  component: SellerComponent,
  loader: async () => getMySellerStatus(),
  validateSearch: (search) => sellerSearchSchema.parse(search),
});

const STATUS_LABELS: Record<string, string> = {
  disabled: "Disabled",
  enabled: "Enabled — ready for payouts",
  not_started: "Not started",
  pending: "Onboarding pending",
  restricted: "Action needed",
};

const PAYOUT_LABELS: Record<string, string> = {
  blocked: "Blocked",
  eligible: "Eligible — awaiting payout",
  failed: "Failed",
  paid: "Paid (test mode)",
  processing: "Processing",
  reversed: "Reversed",
};

function statusClass(status: string): string {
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

function currency(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

function parseRequirements(raw: string | undefined): string[] {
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

function SellerComponent() {
  const { seller, payouts } = Route.useLoaderData();
  const search = Route.useSearch();
  const [busy, setBusy] = useState<string | null>(null);

  const handleOnboarding = async () => {
    setBusy("onboarding");
    try {
      const result = await startMySellerOnboarding();
      window.location.assign(result.linkUrl);
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : "Onboarding could not start"
      );
      setBusy(null);
    }
  };

  const handleRefresh = async () => {
    setBusy("refresh");
    try {
      await refreshMySellerStatus();
      toast.success("Status refreshed from Stripe test mode");
      window.location.reload();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Refresh failed");
      setBusy(null);
    }
  };

  const requirements = parseRequirements(seller?.requirementsDue);
  const sellerStatus = seller?.onboardingStatus ?? "not_started";

  return (
    <div className="min-h-screen bg-background px-4 py-10">
      <div className="mx-auto max-w-4xl space-y-8">
        <div className="space-y-2">
          <Link
            to="/dashboard"
            className="inline-flex items-center gap-1.5 text-xs text-muted-foreground hover:text-gold"
          >
            <ArrowLeft className="h-3.5 w-3.5" /> Back to dashboard
          </Link>
          <h1 className="font-display text-3xl text-foreground">
            Seller Payouts
          </h1>
          <p className="text-sm text-muted-foreground">
            Set up your consignment seller account and track payouts. Stripe
            Connect is running in test mode — no live money moves.
          </p>
        </div>

        {search.returned === 1 && (
          <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/5 p-4 text-sm text-muted-foreground">
            Welcome back from Stripe. Your onboarding details were received —
            use Refresh status if the badge below has not updated yet.
          </div>
        )}
        {search.refresh === 1 && (
          <div className="rounded-xl border border-gold/30 bg-gold/5 p-4 text-sm text-muted-foreground">
            Your onboarding link expired. Start onboarding again to get a fresh
            link.
          </div>
        )}

        <div className="rounded-xl border border-gold/10 bg-card p-5 space-y-5">
          <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-3">
            <div>
              <h2 className="font-display text-xl text-foreground">
                Onboarding status
              </h2>
              <p className="text-xs text-muted-foreground">
                {seller?.email ??
                  "Sign in with the email your consignment is under."}
              </p>
            </div>
            <Badge variant="outline" className={statusClass(sellerStatus)}>
              {STATUS_LABELS[sellerStatus] ?? sellerStatus}
            </Badge>
          </div>

          {seller && (
            <div className="grid gap-3 sm:grid-cols-3 text-xs text-muted-foreground">
              <div className="rounded-lg border border-gold/10 p-3">
                <div className="text-foreground">Details</div>
                {seller.detailsSubmitted ? "Submitted" : "Incomplete"}
              </div>
              <div className="rounded-lg border border-gold/10 p-3">
                <div className="text-foreground">Payouts</div>
                {seller.payoutsEnabled ? "Enabled" : "Not enabled"}
              </div>
              <div className="rounded-lg border border-gold/10 p-3">
                <div className="text-foreground">Charges</div>
                {seller.chargesEnabled ? "Enabled" : "Not enabled"}
              </div>
            </div>
          )}

          {seller?.disabledReason && (
            <p className="text-sm text-destructive">
              Stripe reported a restriction: {seller.disabledReason}
            </p>
          )}
          {requirements.length > 0 && (
            <div className="rounded-lg border border-gold/20 bg-gold/5 p-3 text-xs text-muted-foreground">
              <div className="text-foreground mb-1">
                Outstanding requirements
              </div>
              {requirements.join(", ")}
            </div>
          )}

          <div className="flex flex-col sm:flex-row gap-3">
            {sellerStatus !== "enabled" && (
              <Button
                onClick={handleOnboarding}
                disabled={busy === "onboarding"}
                className="bg-gold text-primary-foreground hover:bg-gold-dark"
              >
                {busy === "onboarding" ? (
                  "Opening Stripe…"
                ) : (
                  <>
                    Start or continue onboarding{" "}
                    <ExternalLink className="ml-1.5 h-4 w-4" />
                  </>
                )}
              </Button>
            )}
            {seller?.stripeAccountId && (
              <Button
                variant="outline"
                onClick={handleRefresh}
                disabled={busy === "refresh"}
              >
                <RefreshCw className="mr-1.5 h-4 w-4" />
                {busy === "refresh" ? "Refreshing…" : "Refresh status"}
              </Button>
            )}
          </div>
        </div>

        <div className="space-y-3">
          <h2 className="font-display text-xl text-foreground">
            Your payout history
          </h2>
          <div className="rounded-xl border border-gold/10 overflow-x-auto bg-card">
            <Table>
              <TableHeader>
                <TableRow className="border-gold/10 hover:bg-transparent">
                  <TableHead className="text-gold">Date</TableHead>
                  <TableHead className="text-gold">Item</TableHead>
                  <TableHead className="text-gold text-right">Sale</TableHead>
                  <TableHead className="text-gold text-right">
                    Your payout
                  </TableHead>
                  <TableHead className="text-gold">Status</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {payouts.length === 0 ? (
                  <TableRow>
                    <TableCell
                      colSpan={5}
                      className="text-center text-sm text-muted-foreground py-6"
                    >
                      No payout obligations yet. They appear here once one of
                      your consignment items sells.
                    </TableCell>
                  </TableRow>
                ) : (
                  payouts.map((payout: ConnectPayoutRow) => (
                    <TableRow key={payout.id} className="border-gold/10">
                      <TableCell className="text-xs text-muted-foreground">
                        {new Date(payout.createdAt).toLocaleDateString(
                          "en-US",
                          {
                            day: "numeric",
                            month: "short",
                            year: "numeric",
                          }
                        )}
                      </TableCell>
                      <TableCell className="text-sm">
                        {payout.sellerName}
                        <div className="text-[11px] text-muted-foreground">
                          {payout.consignmentItemId
                            ? `Item ${payout.consignmentItemId.slice(0, 8)}`
                            : "Consignment sale"}
                        </div>
                      </TableCell>
                      <TableCell className="text-right text-xs font-mono text-muted-foreground">
                        {currency(payout.saleAmountCents)}
                      </TableCell>
                      <TableCell className="text-right text-sm font-mono text-gold">
                        {currency(payout.amountCents)}
                      </TableCell>
                      <TableCell className="max-w-[240px]">
                        <span
                          className={`inline-flex rounded-full border px-2 py-0.5 text-[11px] ${statusClass(payout.status)}`}
                        >
                          {PAYOUT_LABELS[payout.status] ?? payout.status}
                        </span>
                        {payout.statusReason && (
                          <div className="mt-1 text-[11px] text-muted-foreground">
                            {payout.statusReason}
                          </div>
                        )}
                      </TableCell>
                    </TableRow>
                  ))
                )}
              </TableBody>
            </Table>
          </div>
        </div>
      </div>
    </div>
  );
}
