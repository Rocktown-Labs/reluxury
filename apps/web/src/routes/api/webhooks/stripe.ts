import { createFileRoute } from "@tanstack/react-router";

import { handleStripeWebhook } from "@/functions/stripe-webhook";

export const Route = createFileRoute("/api/webhooks/stripe")({
  server: {
    handlers: {
      POST: ({ request }) => handleStripeWebhook(request),
    },
  },
});
