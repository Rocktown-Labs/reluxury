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

import { ConnectStatusPill } from "@/components/connect-status-pill";
import {
  adminPaySellerPayout,
  adminRefreshSellerStatus,
  adminStartSellerOnboarding,
} from "@/functions/connect";
import type { ConnectPayoutRow, ConnectSellerRow } from "@/lib/connect";
import {
  formatConnectCurrency,
  parseRequirementsList,
  payoutNeedsManualReview,
} from "@/lib/connect-shared";
import { adminConnectOverviewQueryOptions } from "@/lib/queries";
import { queryClient } from "@/lib/query-client";

function payoutActionLabel(isBusy: boolean, status: string): string {
  if (isBusy) {
    return "Sending…";
  }
  return status === "processing" ? "Retry transfer" : "Pay (test mode)";
}

interface OnboardingLink {
  sellerEmail: string;
  sellerName: string;
  url: string;
}

export default function ConnectManagement() {
  const {
    data,
    error: queryError,
    isError,
    isLoading,
    refetch,
  } = useQuery(adminConnectOverviewQueryOptions());
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  const [link, setLink] = useState<OnboardingLink | null>(null);
  const [busyActions, setBusyActions] = useState<Set<string>>(() => new Set());

  const connectEnabled = data?.connectEnabled === true;
  const isBusy = (key: string) => busyActions.has(key);
  const startBusy = (key: string) => {
    setBusyActions((previous) => new Set(previous).add(key));
  };
  const endBusy = (key: string) => {
    setBusyActions((previous) => {
      const next = new Set(previous);
      next.delete(key);
      return next;
    });
  };

  const handleStartOnboarding = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!email.trim() || !name.trim()) {
      toast.error("Seller name and email are required");
      return;
    }
    const action = "onboarding";
    setLink(null);
    startBusy(action);
    try {
      const result = await adminStartSellerOnboarding({
        data: { email: email.trim(), name: name.trim() },
      });
      setLink({
        sellerEmail: result.seller.email,
        sellerName: result.seller.name,
        url: result.linkUrl,
      });
      toast.success("Seller onboarding link created (Stripe test mode)");
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : "Onboarding could not start"
      );
    } finally {
      await queryClient.invalidateQueries({
        queryKey: adminConnectOverviewQueryOptions().queryKey,
      });
      endBusy(action);
    }
  };

  const handleRefreshSeller = async (sellerId: string) => {
    const action = `seller-${sellerId}`;
    startBusy(action);
    try {
      await adminRefreshSellerStatus({ data: { sellerId } });
      toast.success("Seller status refreshed from Stripe test mode");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Refresh failed");
    } finally {
      await refetch();
      endBusy(action);
    }
  };

  const handlePayPayout = async (payoutId: string) => {
    const action = `payout-${payoutId}`;
    startBusy(action);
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
      await queryClient.invalidateQueries({
        queryKey: adminConnectOverviewQueryOptions().queryKey,
      });
      endBusy(action);
    }
  };

  if (isError && !data) {
    return (
      <div className="rounded-xl border border-destructive/30 bg-destructive/5 p-8 text-sm text-muted-foreground">
        Seller payouts could not be loaded. You may not have payout permissions.
        {queryError instanceof Error && (
          <div className="mt-2 text-xs text-destructive">
            {queryError.message}
          </div>
        )}
        <Button
          size="sm"
          variant="outline"
          className="ml-3"
          onClick={() => void refetch()}
        >
          Retry
        </Button>
      </div>
    );
  }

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
              disabled={!connectEnabled || isBusy("onboarding")}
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
              disabled={!connectEnabled || isBusy("onboarding")}
            />
          </div>
          <Button
            type="submit"
            disabled={!connectEnabled || isBusy("onboarding")}
            className="bg-gold text-primary-foreground hover:bg-gold-dark"
          >
            {isBusy("onboarding") ? "Creating…" : "Create onboarding link"}
          </Button>
        </form>
        {link && (
          <div className="space-y-2 rounded-lg border border-gold/20 bg-gold/5 p-3">
            <Label htmlFor="connect-onboarding-link">
              Hosted onboarding link (Stripe test mode) — {link.sellerName} (
              {link.sellerEmail})
            </Label>
            <div className="flex flex-col sm:flex-row gap-2">
              <Input
                id="connect-onboarding-link"
                readOnly
                value={link.url}
                className="font-mono text-xs"
              />
              <Button
                type="button"
                variant="outline"
                onClick={() => {
                  window.open(link.url, "_blank", "noopener,noreferrer");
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
                data.sellers.map((seller: ConnectSellerRow) => {
                  const requirements = parseRequirementsList(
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
                        <ConnectStatusPill
                          kind="seller"
                          status={seller.onboardingStatus}
                        />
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
                            isBusy(`seller-${seller.id}`)
                          }
                          onClick={() => handleRefreshSeller(seller.id)}
                        >
                          {isBusy(`seller-${seller.id}`)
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
                data.payouts.map((payout: ConnectPayoutRow) => (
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
                      {formatConnectCurrency(
                        payout.saleAmountCents,
                        payout.currency
                      )}
                    </TableCell>
                    <TableCell className="text-right text-sm font-mono text-gold">
                      {formatConnectCurrency(
                        payout.amountCents,
                        payout.currency
                      )}
                      {payout.refundedCents > 0 && (
                        <div className="text-[10px] text-muted-foreground">
                          −
                          {formatConnectCurrency(
                            payout.refundedCents,
                            payout.currency
                          )}{" "}
                          refunded
                        </div>
                      )}
                    </TableCell>
                    <TableCell className="max-w-[240px]">
                      <ConnectStatusPill kind="payout" status={payout.status} />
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
                        !payoutNeedsManualReview(payout.statusReason) &&
                        payout.amountCents > 0 && (
                          <Button
                            size="sm"
                            disabled={
                              !connectEnabled || isBusy(`payout-${payout.id}`)
                            }
                            className="bg-gold text-primary-foreground hover:bg-gold-dark"
                            onClick={() => handlePayPayout(payout.id)}
                          >
                            {payoutActionLabel(
                              isBusy(`payout-${payout.id}`),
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
