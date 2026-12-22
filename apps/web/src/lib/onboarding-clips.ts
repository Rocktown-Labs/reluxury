import type { OnboardingStepId } from "@/lib/onboarding";

export interface OnboardingClip {
  id: string;
  key: string;
  step: OnboardingStepId;
  title: string;
}

export const onboardingClips: OnboardingClip[] = [
  {
    id: "catalog-01-edit-product-photos",
    key: "inventory",
    step: "inventory",
    title: "Add photos to a product",
  },
  {
    id: "catalog-02-storefront-photos",
    key: "catalog-02-storefront-photos",
    step: "inventory",
    title: "Check the photos in the shop",
  },
  {
    id: "catalog-03-phone-product-photos",
    key: "catalog-03-phone-product-photos",
    step: "inventory",
    title: "Add product photos on a phone",
  },
  {
    id: "consignment-01-intake",
    key: "consignment-01-intake",
    step: "consignment",
    title: "Take in a consigned item",
  },
  {
    id: "consignment-02-terms-publish",
    key: "consignment",
    step: "consignment",
    title: "Lock consignment terms and publish",
  },
  {
    id: "consignment-03-counter-quick-intake",
    key: "consignment-03-counter-quick-intake",
    step: "consignment",
    title: "Quick intake at the counter",
  },
  {
    id: "consignment-04-in-store-sale",
    key: "consignment-04-in-store-sale",
    step: "consignment",
    title: "Sell an item in store and take it offline",
  },
  {
    id: "staff-01-invite",
    key: "staff",
    step: "staff",
    title: "Invite a team member",
  },
  {
    id: "staff-02-accept-invite",
    key: "staff-02-accept-invite",
    step: "staff",
    title: "Team member accepts the invite",
  },
  {
    id: "staff-03-remove-access",
    key: "staff-03-remove-access",
    step: "staff",
    title: "Remove a team member's access",
  },
  {
    id: "staff-04-phone-invite",
    key: "staff-04-phone-invite",
    step: "staff",
    title: "Invite a team member on a phone",
  },
  {
    id: "services-01-alteration-booking",
    key: "services-01-alteration-booking",
    step: "services",
    title: "Customer books an alteration",
  },
  {
    id: "services-02-alteration-quote-complete",
    key: "services-02-alteration-quote-complete",
    step: "services",
    title: "Quote, approve and complete an alteration",
  },
  {
    id: "services-03-phone-alterations",
    key: "services-03-phone-alterations",
    step: "services",
    title: "Alterations on a phone",
  },
  {
    id: "services-04-workshop-create",
    key: "services",
    step: "services",
    title: "Create a workshop",
  },
  {
    id: "services-05-workshop-registration",
    key: "services-05-workshop-registration",
    step: "services",
    title: "Customer registers for a workshop",
  },
  {
    id: "services-06-workshop-roster",
    key: "services-06-workshop-roster",
    step: "services",
    title: "Check the attendee roster",
  },
  {
    id: "services-07-phone-workshop-create",
    key: "services-07-phone-workshop-create",
    step: "services",
    title: "Create a workshop on a phone",
  },
  {
    id: "services-08-phone-workshop-registration-roster",
    key: "services-08-phone-workshop-registration-roster",
    step: "services",
    title: "Workshop registration and roster on a phone",
  },
  {
    id: "checkout-01-customer-checkout",
    key: "checkout",
    step: "checkout",
    title: "Customer checkout with Stripe (test mode)",
  },
  {
    id: "fulfillment-01-order-refunds",
    key: "fulfillment",
    step: "fulfillment",
    title: "Open an order and refund it (test mode)",
  },
  {
    id: "fulfillment-02-consignment-order-refund",
    key: "fulfillment-02-consignment-order-refund",
    step: "fulfillment",
    title: "Refund a consignment order (test mode)",
  },
  {
    id: "stripe-01-payout-onboarding-blocked",
    key: "stripe-01-payout-onboarding-blocked",
    step: "payments",
    title: "Seller payout setup: currently blocked",
  },
  {
    id: "stripe-02-payout-ledger-blocked",
    key: "stripe-02-payout-ledger-blocked",
    step: "payments",
    title: "Payout ledger: blocked and reversed",
  },
  {
    id: "stripe-03-phone-payouts-blocked",
    key: "stripe-03-phone-payouts-blocked",
    step: "payments",
    title: "Seller payouts on a phone: blocked",
  },
];
