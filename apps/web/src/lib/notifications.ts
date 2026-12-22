import { getMailTransportMode, sendAppEmail } from "@reluxury/auth/mail";
import { notificationOutbox } from "@reluxury/db/schema";
import { EMAIL_FROM } from "@reluxury/transactional";
import { eq } from "drizzle-orm";

import type { AppDb } from "@/lib/db";

/**
 * Delivers captured payment notifications from the outbox.
 *
 * Only production (`MAIL_MODE=cloudflare`) sends externally. Preview, local
 * and test environments keep rows captured in `notification_outbox` so no
 * real mail ever leaves the environment.
 */
export async function dispatchNotificationOutbox(
  db: AppDb
): Promise<{ failed: number; sent: number; skipped: boolean }> {
  if (getMailTransportMode() !== "cloudflare") {
    return { failed: 0, sent: 0, skipped: true };
  }
  const pending = await db.query.notificationOutbox.findMany({
    where: eq(notificationOutbox.status, "captured"),
  });
  let sent = 0;
  let failed = 0;
  for (const row of pending) {
    const result = await sendAppEmail({
      dedupeKey: `outbox:${row.orderId}:${row.dedupeKey}`,
      from: EMAIL_FROM.noreply,
      html: row.html,
      kind: `payment.${row.kind}`,
      subject: row.subject,
      to: row.recipient,
    });
    if (result.ok) {
      await db
        .update(notificationOutbox)
        .set({ status: "sent" })
        .where(eq(notificationOutbox.id, row.id));
      sent += 1;
    } else {
      await db
        .update(notificationOutbox)
        .set({ status: "failed" })
        .where(eq(notificationOutbox.id, row.id));
      failed += 1;
    }
  }
  return { failed, sent, skipped: false };
}
