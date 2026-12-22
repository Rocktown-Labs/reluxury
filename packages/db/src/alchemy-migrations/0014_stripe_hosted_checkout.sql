ALTER TABLE orders ADD COLUMN payment_status text DEFAULT 'unpaid' NOT NULL;
--> statement-breakpoint
ALTER TABLE orders ADD COLUMN reservation_status text DEFAULT 'reserved' NOT NULL;
--> statement-breakpoint
ALTER TABLE orders ADD COLUMN refunded_amount real DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE orders ADD COLUMN payment_failure_reason text;
--> statement-breakpoint
ALTER TABLE orders ADD COLUMN stripe_checkout_session_id text;
--> statement-breakpoint
ALTER TABLE orders ADD COLUMN stripe_checkout_url text;
--> statement-breakpoint
ALTER TABLE orders ADD COLUMN stripe_checkout_expires_at integer;
--> statement-breakpoint
ALTER TABLE orders ADD COLUMN stripe_payment_intent_id text;
--> statement-breakpoint
ALTER TABLE orders ADD COLUMN stripe_refund_id text;
--> statement-breakpoint
CREATE UNIQUE INDEX orders_stripe_checkout_session_idx ON orders(stripe_checkout_session_id);
--> statement-breakpoint
CREATE INDEX orders_payment_status_idx ON orders(payment_status);
--> statement-breakpoint
ALTER TABLE event_registrations ADD COLUMN order_id text REFERENCES orders(id) ON DELETE cascade;
--> statement-breakpoint
CREATE INDEX event_registrations_order_idx ON event_registrations(order_id);
--> statement-breakpoint
CREATE TABLE payment_webhook_events (
  id text PRIMARY KEY NOT NULL,
  type text NOT NULL,
  live_mode integer DEFAULT false NOT NULL,
  processed_at integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL
);
--> statement-breakpoint
CREATE TABLE notification_outbox (
  id text PRIMARY KEY NOT NULL,
  order_id text NOT NULL REFERENCES orders(id) ON DELETE cascade,
  dedupe_key text NOT NULL,
  kind text NOT NULL,
  recipient text NOT NULL,
  subject text NOT NULL,
  html text NOT NULL,
  status text DEFAULT 'captured' NOT NULL,
  created_at integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL
);
--> statement-breakpoint
CREATE INDEX notification_outbox_order_idx ON notification_outbox(order_id);
--> statement-breakpoint
CREATE UNIQUE INDEX notification_outbox_order_dedupe_idx ON notification_outbox(order_id, dedupe_key);
--> statement-breakpoint
UPDATE orders SET
  payment_status = CASE WHEN status = 'cancelled' THEN 'cancelled' ELSE 'paid' END,
  reservation_status = CASE WHEN status = 'cancelled' THEN 'released' ELSE 'committed' END,
  paid_at = CASE WHEN status = 'cancelled' THEN paid_at ELSE COALESCE(paid_at, created_at) END;
