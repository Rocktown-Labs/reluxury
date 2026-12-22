/* oxlint-disable typescript/no-explicit-any */
import { Badge } from "@reluxury/ui/components/badge";
import { Button } from "@reluxury/ui/components/button";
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
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { toast } from "sonner";

import {
  adminPaySellerPayout,
  adminRefreshSellerStatus,
  adminStartSellerOnboarding,
} from "@/functions/connect";
import { adminConnectOverviewQueryOptions } from "@/lib/queries";
import { queryClient } from "@/lib/query-client";

function currency(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

function parseRequirements(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((entry): entry is string => typeof entry === "string")
      : [];
  } catch {
    return [];
  }
}

const SELLER_STATUS_LABELS: Record<string, string> = {
  disabled: "Disabled",
  enabled: "Enabled",
  not_started: "Not started",
  pending: "Onboarding pending",
  restricted: "Restricted",
};

const PAYOUT_STATUS_LABELS: Record<string, string> = {
  blocked: "Blocked",
  eligible: "Eligible",
  failed: "Failed",
  paid: "Paid (test)",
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

function payoutActionLabel(isBusy: boolean, status: string): string {
  if (isBusy) {
    return "Sending…";
  }
  return status === "processing" ? "Retry transfer" : "Pay (test mode)";
}

export default function ConnectManagement() {
  const { data, isLoading, refetch } = useQuery(
    adminConnectOverviewQueryOptions()
  );
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  const [linkUrl, setLinkUrl] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const connectEnabled = data?.connectEnabled === true;

  const handleStartOnboarding = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!email.trim() || !name.trim()) {
      toast.error("Seller name and email are required");
      return;
    }
    setBusy("onboarding");
    try {
      const result = await adminStartSellerOnboarding({
        data: { email: email.trim(), name: name.trim() },
      });
      setLinkUrl(result.linkUrl);
      toast.success("Seller onboarding link created (Stripe test mode)");
      await queryClient.invalidateQueries({
        queryKey: adminConnectOverviewQueryOptions().queryKey,
      });
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : "Onboarding could not start"
      );
    } finally {
      setBusy(null);
    }
  };

  const handleRefreshSeller = async (sellerId: string) => {
    setBusy(`seller-${sellerId}`);
    try {
      await adminRefreshSellerStatus({ data: { sellerId } });
      toast.success("Seller status refreshed from Stripe test mode");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Refresh failed");
    } finally {
      setBusy(null);
      await refetch();
    }
  };

  const handlePayPayout = async (payoutId: string) => {
    setBusy(`payout-${payoutId}`);
    try {
      const result = await adminPaySellerPayout({ data: { payoutId } });
      toast.success(
        result.alreadyPaid
          ? "Payout was already sent"
          : "Payout sent in Stripe test mode"
      );
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Payout failed");
    } finally {
      setBusy(null);
      await queryClient.invalidateQueries({
        queryKey: adminConnectOverviewQueryOptions().queryKey,
      });
    }
  };

  if (isLoading || !data) {
    return (
      <div className="rounded-xl border border-gold/10 bg-card p-8 text-sm text-muted-foreground">
        Loading seller payouts…
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 pb-3 border-b border-gold/10">
        <div>
          <h2 className="font-display text-xl text-foreground">
            Seller Onboarding &amp; Payouts
          </h2>
          <p className="text-xs text-muted-foreground">
            Stripe Connect for consignment sellers. Test mode only — live
            payouts stay disabled.
          </p>
        </div>
        <Badge
          variant="outline"
          className={
            connectEnabled
              ? "border-emerald-500/40 text-emerald-400"
              : "border-destructive/40 text-destructive"
          }
        >
          {connectEnabled
            ? "Stripe test mode connected"
            : "Connect disabled on this stage"}
        </Badge>
      </div>

      {!connectEnabled && (
        <div className="rounded-xl border border-destructive/30 bg-destructive/5 p-4 text-sm text-muted-foreground">
          This stage is not running Stripe test mode, so seller onboarding and
          payouts are turned off. No live transfers can be created from here.
        </div>
      )}

      <div className="rounded-xl border border-gold/10 bg-card p-5 space-y-4">
        <div>
          <h3 className="font-display text-lg text-foreground">
            Start or resume seller onboarding
          </h3>
          <p className="text-xs text-muted-foreground">
            Creates a Stripe Express connected account (test mode) and a hosted
            onboarding link for the seller.
          </p>
        </div>
        <form
          onSubmit={handleStartOnboarding}
          className="grid gap-3 sm:grid-cols-[1fr_1fr_auto] sm:items-end"
        >
          <div className="space-y-1.5">
            <Label htmlFor="connect-seller-name">Seller name</Label>
            <Input
              id="connect-seller-name"
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder="Synth Seller"
              disabled={!connectEnabled || busy === "onboarding"}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="connect-seller-email">Seller email</Label>
            <Input
              id="connect-seller-email"
              type="email"
              value={email}
              onChange={(event) => setEmail(event.target.value)}
              placeholder="seller@example.invalid"
              disabled={!connectEnabled || busy === "onboarding"}
            />
          </div>
          <Button
            type="submit"
            disabled={!connectEnabled || busy === "onboarding"}
            className="bg-gold text-primary-foreground hover:bg-gold-dark"
          >
            {busy === "onboarding" ? "Creating…" : "Create onboarding link"}
          </Button>
        </form>
        {linkUrl && (
          <div className="space-y-2 rounded-lg border border-gold/20 bg-gold/5 p-3">
            <Label htmlFor="connect-onboarding-link">
              Hosted onboarding link (Stripe test mode)
            </Label>
            <div className="flex flex-col sm:flex-row gap-2">
              <Input
                id="connect-onboarding-link"
                readOnly
                value={linkUrl}
                className="font-mono text-xs"
              />
              <Button
                type="button"
                variant="outline"
                onClick={() => {
                  window.open(linkUrl, "_blank", "noopener,noreferrer");
                }}
              >
                Open link
              </Button>
            </div>
            <p className="text-[11px] text-muted-foreground">
              The seller can also sign in with this email and open{" "}
              <span className="font-mono">/seller</span> to continue onboarding.
            </p>
          </div>
        )}
      </div>

      <div className="space-y-3">
        <h3 className="font-display text-lg text-foreground">Sellers</h3>
        <div className="rounded-xl border border-gold/10 overflow-x-auto bg-card">
          <Table>
            <TableHeader>
              <TableRow className="border-gold/10 hover:bg-transparent">
                <TableHead className="text-gold">Seller</TableHead>
                <TableHead className="text-gold">Status</TableHead>
                <TableHead className="text-gold">Capabilities</TableHead>
                <TableHead className="text-gold">Requirements</TableHead>
                <TableHead className="text-gold text-right">Action</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.sellers.length === 0 ? (
                <TableRow>
                  <TableCell
                    colSpan={5}
                    className="text-center text-sm text-muted-foreground py-6"
                  >
                    No sellers onboarded yet.
                  </TableCell>
                </TableRow>
              ) : (
                data.sellers.map((seller: any) => {
                  const requirements = parseRequirements(
                    seller.requirementsDue ?? "[]"
                  );
                  return (
                    <TableRow key={seller.id} className="border-gold/10">
                      <TableCell>
                        <div className="text-sm">{seller.name}</div>
                        <div className="text-xs text-muted-foreground">
                          {seller.email}
                        </div>
                        {seller.stripeAccountId && (
                          <div className="text-[10px] font-mono text-muted-foreground">
                            {seller.stripeAccountId}
                          </div>
                        )}
                      </TableCell>
                      <TableCell>
                        <span
                          className={`inline-flex rounded-full border px-2 py-0.5 text-[11px] ${statusClass(seller.onboardingStatus)}`}
                        >
                          {SELLER_STATUS_LABELS[seller.onboardingStatus] ??
                            seller.onboardingStatus}
                        </span>
                        {seller.disabledReason && (
                          <div className="text-[11px] text-destructive mt-1">
                            {seller.disabledReason}
                          </div>
                        )}
                      </TableCell>
                      <TableCell className="text-xs text-muted-foreground">
                        <div>
                          Payouts: {seller.payoutsEnabled ? "enabled" : "off"}
                        </div>
                        <div>
                          Charges: {seller.chargesEnabled ? "enabled" : "off"}
                        </div>
                        <div>
                          Details:{" "}
                          {seller.detailsSubmitted ? "submitted" : "incomplete"}
                        </div>
                      </TableCell>
                      <TableCell className="text-xs text-muted-foreground max-w-[220px]">
                        {requirements.length === 0
                          ? "None due"
                          : requirements.join(", ")}
                      </TableCell>
                      <TableCell className="text-right">
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={
                            !connectEnabled ||
                            !seller.stripeAccountId ||
                            busy === `seller-${seller.id}`
                          }
                          onClick={() => handleRefreshSeller(seller.id)}
                        >
                          {busy === `seller-${seller.id}`
                            ? "Refreshing…"
                            : "Refresh status"}
                        </Button>
                      </TableCell>
                    </TableRow>
                  );
                })
              )}
            </TableBody>
          </Table>
        </div>
      </div>

      <div className="space-y-3">
        <h3 className="font-display text-lg text-foreground">Payout ledger</h3>
        <div className="rounded-xl border border-gold/10 overflow-x-auto bg-card">
          <Table>
            <TableHeader>
              <TableRow className="border-gold/10 hover:bg-transparent">
                <TableHead className="text-gold">Seller</TableHead>
                <TableHead className="text-gold">Source</TableHead>
                <TableHead className="text-gold text-right">Sale</TableHead>
                <TableHead className="text-gold text-right">
                  Seller payout
                </TableHead>
                <TableHead className="text-gold">Status</TableHead>
                <TableHead className="text-gold text-right">Action</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.payouts.length === 0 ? (
                <TableRow>
                  <TableCell
                    colSpan={6}
                    className="text-center text-sm text-muted-foreground py-6"
                  >
                    No consignment payout obligations yet. They are created
                    automatically when a consignment item sells online or in
                    store.
                  </TableCell>
                </TableRow>
              ) : (
                data.payouts.map((payout: any) => (
                  <TableRow key={payout.id} className="border-gold/10">
                    <TableCell>
                      <div className="text-sm">{payout.sellerName}</div>
                      <div className="text-xs text-muted-foreground">
                        {payout.sellerEmail ?? "No seller email"}
                      </div>
                    </TableCell>
                    <TableCell className="text-xs text-muted-foreground">
                      <div>
                        {payout.source === "online_order"
                          ? "Online order"
                          : "In-store sale"}
                      </div>
                      {payout.orderId && (
                        <div className="font-mono text-[10px]">
                          {payout.orderId.slice(0, 8)}
                        </div>
                      )}
                    </TableCell>
                    <TableCell className="text-right text-xs font-mono">
                      {currency(payout.saleAmountCents)}
                    </TableCell>
                    <TableCell className="text-right text-sm font-mono text-gold">
                      {currency(payout.amountCents)}
                      {payout.refundedCents > 0 && (
                        <div className="text-[10px] text-muted-foreground">
                          −{currency(payout.refundedCents)} refunded
                        </div>
                      )}
                    </TableCell>
                    <TableCell className="max-w-[240px]">
                      <span
                        className={`inline-flex rounded-full border px-2 py-0.5 text-[11px] ${statusClass(payout.status)}`}
                      >
                        {PAYOUT_STATUS_LABELS[payout.status] ?? payout.status}
                      </span>
                      {payout.statusReason && (
                        <div className="text-[11px] text-muted-foreground mt-1">
                          {payout.statusReason}
                        </div>
                      )}
                      {payout.lastError && (
                        <div className="text-[11px] text-destructive mt-1 break-words">
                          {payout.lastError}
                        </div>
                      )}
                      {payout.stripeTransferId && (
                        <div className="text-[10px] font-mono text-muted-foreground mt-1">
                          {payout.stripeTransferId}
                        </div>
                      )}
                    </TableCell>
                    <TableCell className="text-right">
                      {(payout.status === "eligible" ||
                        payout.status === "processing") &&
                        payout.amountCents > 0 && (
                          <Button
                            size="sm"
                            disabled={
                              !connectEnabled || busy === `payout-${payout.id}`
                            }
                            className="bg-gold text-primary-foreground hover:bg-gold-dark"
                            onClick={() => handlePayPayout(payout.id)}
                          >
                            {payoutActionLabel(
                              busy === `payout-${payout.id}`,
                              payout.status
                            )}
                          </Button>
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
  );
}
