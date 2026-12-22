import { z } from "zod";

import { isFullAccess } from "@/lib/staff-auth";
import type { StaffSession } from "@/lib/staff-auth";

export const onboardingStepId = z.enum([
  "signin",
  "profile",
  "payments",
  "taxes",
  "consignment",
  "inventory",
  "fulfillment",
  "services",
  "staff",
  "notifications",
  "checkout",
  "launch",
]);
export type OnboardingStepId = z.infer<typeof onboardingStepId>;

export const onboardingSteps = {
  checkout: {
    action:
      "In an isolated Stripe test environment, complete a checkout. Check the paid order and captured customer confirmation.",
    tabs: ["orders"],
    title: "Test checkout",
  },
  consignment: {
    action:
      "Set the store commission and payout timing, then review the agreement used when accepting an item.",
    tabs: ["consignment"],
    title: "Consignment terms and payouts",
  },
  fulfillment: {
    action:
      "Review the Shippo settings and pickup location. Confirm the customer-facing return policy before launch.",
    tabs: ["settings", "orders"],
    title: "Shipping, pickup and returns",
  },
  inventory: {
    action:
      "Set categories and check the first listing’s measurements, size, price, photos and quantity.",
    tabs: ["categories", "products"],
    title: "Inventory and first listing",
  },
  launch: {
    action:
      "Review the open blockers and confirm the storefront and order workflow with your administrator.",
    tabs: [],
    title: "Launch review",
  },
  notifications: {
    action:
      "Confirm the team inbox receives order alerts and check the customer confirmation in a test environment.",
    tabs: ["orders"],
    title: "Customer emails and order alerts",
  },
  payments: {
    action:
      "Ask your administrator to confirm the Stripe account can accept payments and receives checkout webhooks.",
    tabs: [],
    title: "Stripe payments",
  },
  profile: {
    action:
      "Check the storefront logo and confirm the contact details, address and hours.",
    tabs: ["settings"],
    title: "Store profile",
  },
  services: {
    action:
      "Check alteration intake and staff availability. Confirm upcoming workshop dates and seat limits.",
    tabs: ["alterations", "events", "schedule"],
    title: "Alterations and workshops",
  },
  signin: {
    action:
      "Sign in with the email code (passwordless login). Confirm the owner account works, then sign out and sign back in once.",
    tabs: [],
    title: "Sign in and confirm your owner account",
  },
  staff: {
    action:
      "Review team roles and invitations. Give each person only the access they need.",
    tabs: ["staff"],
    title: "Staff and permissions",
  },
  taxes: {
    action:
      "Confirm the collection requirements with your tax adviser and have your administrator configure and verify collection before selling.",
    tabs: [],
    title: "Sales tax",
  },
} satisfies Record<
  OnboardingStepId,
  { title: string; action: string; tabs: string[] }
>;

export const onboardingProgress = z.object({
  confirmed: z.boolean().optional(),
  help: z.boolean().optional(),
  note: z.string().trim().max(500).optional(),
});
export type OnboardingProgress = z.infer<typeof onboardingProgress>;

export function requireOnboardingAccess(
  session: StaffSession | null,
  ownerOnly = false
): void {
  if (
    !isFullAccess(session) ||
    (ownerOnly && session?.staff?.role !== "owner")
  ) {
    throw new Error("Forbidden");
  }
}

export function parseOnboardingProgress(value: string): OnboardingProgress {
  try {
    const result = onboardingProgress.safeParse(JSON.parse(value));
    return result.success ? result.data : {};
  } catch {
    return {};
  }
}

export function onboardingKey(staffId: string, step: OnboardingStepId): string {
  return `onboarding:${staffId}:${step}`;
}
