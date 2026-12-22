import { createDb } from "@reluxury/db";
import { paymentWebhookEvents } from "@reluxury/db/schema";
import { eq } from "drizzle-orm";

import { requireDb } from "@/lib/db";
import { dispatchNotificationOutbox } from "@/lib/notifications";
import { processStripeEvent } from "@/lib/payments";
import type { StripeWebhookEvent } from "@/lib/payments";
import {
  getStripeMode,
  getStripeWebhookSecret,
  isStripeEventModeAllowed,
  verifyStripeWebhookSignature,
} from "@/lib/stripe";

export async function handleStripeWebhook(
  request: Request,
  secret = getStripeWebhookSecret()
): Promise<Response> {
  if (!secret) {
    console.error("Stripe webhook secret not configured");
    return new Response("Webhook not configured", { status: 500 });
  }
  const payload = await request.text();
  const signature = request.headers.get("stripe-signature");
  const valid = await verifyStripeWebhookSignature({
    header: signature,
    payload,
    secret,
  });
  if (!valid) {
    return new Response("Invalid signature", { status: 400 });
  }

  let event: StripeWebhookEvent;
  try {
    event = JSON.parse(payload) as StripeWebhookEvent;
  } catch {
    return new Response("Invalid payload", { status: 400 });
  }
  if (!event?.id || !event.type || !event.data?.object) {
    return new Response("Invalid event", { status: 400 });
  }
  if (!isStripeEventModeAllowed(event.livemode)) {
    return new Response(
      getStripeMode() === "live"
        ? "Test mode events are not accepted in live mode"
        : "Live mode events are not accepted",
      { status: 400 }
    );
  }

  const db = requireDb(createDb());
  const inserted = await db
    .insert(paymentWebhookEvents)
    .values({
      id: event.id,
      liveMode: event.livemode === true,
      type: event.type,
    })
    .onConflictDoNothing()
    .returning({ id: paymentWebhookEvents.id });

  const duplicate = inserted.length === 0;
  try {
    // Re-run processing for duplicates: every mutation is idempotent, and
    // reprocessing recovers events whose worker died mid-flight.
    await processStripeEvent(db, event);
  } catch (error) {
    console.error("Stripe webhook processing failed", event.id, error);
    if (!duplicate) {
      await db
        .delete(paymentWebhookEvents)
        .where(eq(paymentWebhookEvents.id, event.id));
    }
    return new Response("Webhook processing failed", { status: 500 });
  }
  try {
    await dispatchNotificationOutbox(db);
  } catch (error) {
    // Delivery is retried on the next event; never fail the payment webhook.
    console.error("Notification outbox dispatch failed", event.id, error);
  }
  return duplicate
    ? Response.json({ duplicate: true, received: true })
    : Response.json({ received: true });
}
