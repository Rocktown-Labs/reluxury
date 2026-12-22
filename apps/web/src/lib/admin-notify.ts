import { getConfiguredAdminEmails, sendAppEmail } from "@reluxury/auth/mail";
import { EMAIL_FROM } from "@reluxury/transactional";

export function getAdminEmail(): string | null {
  return getConfiguredAdminEmails()[0] ?? null;
}

export async function notifyAdmin(subject: string, html: string) {
  const to = getAdminEmail();
  if (!to) {
    return;
  }
  try {
    await sendAppEmail({
      from: EMAIL_FROM.noreply,
      html,
      kind: "admin.notification",
      subject: `[ReLUXURY Admin] ${subject}`,
      to,
    });
  } catch (error) {
    console.error("Admin notification failed", error);
  }
}
