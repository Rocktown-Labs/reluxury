export const EMAIL_FROM = {
  intake: "ReLUXURY Intake <intake@mail.reluxury.shop>",
  noreply: "ReLUXURY <noreply@mail.reluxury.shop>",
  orders: "ReLUXURY Orders <orders@mail.reluxury.shop>",
  tailoring: "ReLUXURY Tailoring <tailoring@mail.reluxury.shop>",
  workshops: "ReLUXURY Workshops <workshops@mail.reluxury.shop>",
} as const;

export interface EmailBusinessInfo {
  address: string;
  phone: string;
}

const DEFAULT_EMAIL_BUSINESS: EmailBusinessInfo = {
  address: "14217 Corvallis Rd, Ste F, Maumelle, AR 72113",
  phone: "(501) 404-8696",
};

function escapeHtml(value: string | number): string {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function safeHttpUrl(value: string): string {
  try {
    const url = new URL(value, "https://reluxury.shop");
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      return "#";
    }
    return escapeHtml(url.toString());
  } catch {
    return "#";
  }
}

function businessFooter(business?: EmailBusinessInfo): string {
  const info = business ?? DEFAULT_EMAIL_BUSINESS;
  const address = info.address.replaceAll("\n", ", ");
  return `<p style="color:#6b6259;font-size:12px;border-top:1px solid #eee;padding-top:12px;margin-top:20px">${escapeHtml(address)} · ${escapeHtml(info.phone)}</p>`;
}

export function welcomeHtml(props: {
  business?: EmailBusinessInfo;
  name: string;
}) {
  return `<div style="font-family:sans-serif;max-width:560px;margin:0 auto"><div style="background:#0a0a0a;color:#d4af77;padding:24px;text-align:center;font-weight:700;letter-spacing:4px">ReLUXURY</div><div style="padding:24px"><h1>Welcome, ${escapeHtml(props.name)}!</h1><p>Thanks for joining — shop pre-loved luxury, book alterations, and grab a seat in our free workshops.</p><p><a href="https://reluxury.shop/shop">Start shopping</a> · <a href="https://reluxury.shop/events">Browse workshops</a></p>${businessFooter(props.business)}</div></div>`;
}

export function otpCodeHtml(props: { code: string; expiresInMinutes: number }) {
  const code = escapeHtml(props.code);
  return `<div style="font-family:sans-serif;max-width:480px;margin:0 auto;padding:24px"><div style="background:#0a0a0a;color:#d4af77;padding:24px;text-align:center;font-weight:700;letter-spacing:4px">ReLUXURY</div><h1 style="font-size:22px">Your sign-in code</h1><p>Enter this ${props.code.length}-digit code to sign in or create your ReLUXURY account:</p><p style="font-size:32px;font-weight:700;letter-spacing:8px;text-align:center;margin:24px 0">${code}</p><p>This code expires in ${escapeHtml(props.expiresInMinutes)} minutes and can only be used once.</p><p style="color:#6b6259;font-size:12px">If you did not request this code, you can ignore this email.</p></div>`;
}

export function staffInvitationHtml(props: {
  business?: EmailBusinessInfo;
  inviteUrl: string;
  inviterName: string;
  roleTitle: string;
}) {
  return `<div style="font-family:sans-serif;max-width:560px;margin:0 auto"><div style="background:#0a0a0a;color:#d4af77;padding:24px;text-align:center;font-weight:700;letter-spacing:4px">ReLUXURY</div><div style="padding:24px"><h1>Join the ReLUXURY team</h1><p>${escapeHtml(props.inviterName)} has invited you to join ReLUXURY as <strong>${escapeHtml(props.roleTitle)}</strong>.</p><p><a href="${safeHttpUrl(props.inviteUrl)}">Accept invitation</a></p><p style="color:#6b6259">This link expires in 7 days. Sign in (or create your account) with the invited email address first.</p>${businessFooter(props.business)}</div></div>`;
}

export function tailoringBookingHtml(props: {
  business?: EmailBusinessInfo;
  customerName: string;
  preferredDate: string;
  serviceType: string;
}) {
  return `<div style="font-family:sans-serif;max-width:560px;margin:0 auto"><div style="background:#0a0a0a;color:#d4af77;padding:24px;text-align:center;font-weight:700;letter-spacing:4px">ReLUXURY</div><div style="padding:24px"><h1>Request received</h1><p>Hi ${escapeHtml(props.customerName)}, we got your tailoring request for <strong>${escapeHtml(props.serviceType)}</strong> (${escapeHtml(props.preferredDate)}). We'll confirm your appointment shortly.</p><p><a href="https://reluxury.shop/dashboard">View my bookings</a></p>${businessFooter(props.business)}</div></div>`;
}

export function tailoringStatusHtml(props: {
  business?: EmailBusinessInfo;
  customerName: string;
  serviceType: string;
  status: string;
}) {
  return `<div style="font-family:sans-serif;max-width:560px;margin:0 auto"><div style="background:#0a0a0a;color:#d4af77;padding:24px;text-align:center;font-weight:700;letter-spacing:4px">ReLUXURY</div><div style="padding:24px"><h1>Booking update</h1><p>Hi ${escapeHtml(props.customerName)}, your tailoring request for <strong>${escapeHtml(props.serviceType)}</strong> is now <strong>${escapeHtml(props.status)}</strong>.</p>${businessFooter(props.business)}</div></div>`;
}

export function workshopConfirmHtml(props: {
  attendeeName: string;
  business?: EmailBusinessInfo;
  location?: string;
  startDate: string;
  title: string;
}) {
  return `<div style="font-family:sans-serif;max-width:560px;margin:0 auto"><div style="background:#0a0a0a;color:#d4af77;padding:24px;text-align:center;font-weight:700;letter-spacing:4px">ReLUXURY</div><div style="padding:24px"><h1>You&apos;re registered!</h1><p>Hi ${escapeHtml(props.attendeeName)}, we got you — your spot for <strong>${escapeHtml(props.title)}</strong> is confirmed.</p><p>📅 ${escapeHtml(props.startDate)}<br/>📍 ${escapeHtml(props.location ?? "ReLUXURY Boutique, Maumelle AR")}</p><p><a href="https://reluxury.shop/dashboard">View my workshops</a></p><p style="color:#6b6259">Free workshop — just show up a few minutes early.</p>${businessFooter(props.business)}</div></div>`;
}

export function workshopReminderHtml(props: {
  attendeeName: string;
  business?: EmailBusinessInfo;
  location?: string;
  startDate: string;
  title: string;
}) {
  return `<div style="font-family:sans-serif;max-width:560px;margin:0 auto"><div style="background:#0a0a0a;color:#d4af77;padding:24px;text-align:center;font-weight:700;letter-spacing:4px">ReLUXURY</div><div style="padding:24px"><h1>See you soon, ${escapeHtml(props.attendeeName)}</h1><p>Reminder — <strong>${escapeHtml(props.title)}</strong> is coming up.</p><p>📅 ${escapeHtml(props.startDate)}<br/>📍 ${escapeHtml(props.location ?? "ReLUXURY Boutique, Maumelle AR")}</p>${businessFooter(props.business)}</div></div>`;
}

export function orderConfirmationHtml(props: {
  business?: EmailBusinessInfo;
  customerName: string;
  deliveryMethod: string;
  items: { price: number; quantity: number; title: string }[];
  orderNumber: string;
  total: number;
}) {
  const rows = props.items
    .map(
      (i) =>
        `<p>${escapeHtml(i.quantity)} × ${escapeHtml(i.title)} — $${i.price.toFixed(2)}</p>`
    )
    .join("");
  return `<div style="font-family:sans-serif;max-width:560px;margin:0 auto"><div style="background:#0a0a0a;color:#d4af77;padding:24px;text-align:center;font-weight:700;letter-spacing:4px">ReLUXURY</div><div style="padding:24px"><h1>Order confirmed</h1><p>Hi ${escapeHtml(props.customerName)}, order <strong>${escapeHtml(props.orderNumber)}</strong> (${escapeHtml(props.deliveryMethod)}) is confirmed.</p>${rows}<p><strong>Total: $${props.total.toFixed(2)}</strong></p>${businessFooter(props.business)}</div></div>`;
}

export function intakeSubmittedHtml(props: {
  business?: EmailBusinessInfo;
  customerName: string;
  itemCount: number;
  type: string;
}) {
  return `<div style="font-family:sans-serif;max-width:560px;margin:0 auto"><div style="background:#0a0a0a;color:#d4af77;padding:24px;text-align:center;font-weight:700;letter-spacing:4px">ReLUXURY</div><div style="padding:24px"><h1>Submission received</h1><p>Hi ${escapeHtml(props.customerName)}, we got your consignment submission (${escapeHtml(props.itemCount)} item${props.itemCount === 1 ? "" : "s"}, ${props.type === "mailin" ? "mail-in" : "in-store drop-off"}). Our team reviews every submission and will reply within 2 business days.</p><p><a href="https://reluxury.shop/dashboard">Track your submission</a></p>${businessFooter(props.business)}</div></div>`;
}

export function intakeDecisionHtml(props: {
  adminNote?: string;
  appointmentLabel?: string;
  business?: EmailBusinessInfo;
  customerName: string;
  decision: "approved" | "declined";
  offerAmount?: number | null;
}) {
  const offerAmount =
    typeof props.offerAmount === "number" ? props.offerAmount : null;
  const offer =
    props.decision === "approved" && offerAmount !== null && offerAmount > 0
      ? `<p>Our offer: <strong>$${offerAmount.toFixed(2)}</strong>. Accept it from your dashboard to move forward.</p><p><a href="https://reluxury.shop/dashboard">Review offer</a></p>`
      : "";
  const note = props.adminNote
    ? `<p style="color:#6b6259"><em>${escapeHtml(props.adminNote)}</em></p>`
    : "";
  const appointment = props.appointmentLabel
    ? `<p>Your drop-off appointment: <strong>${escapeHtml(props.appointmentLabel)}</strong>.</p>`
    : "";
  const headline =
    props.decision === "approved" ? "Good news!" : "Update on your submission";
  return `<div style="font-family:sans-serif;max-width:560px;margin:0 auto"><div style="background:#0a0a0a;color:#d4af77;padding:24px;text-align:center;font-weight:700;letter-spacing:4px">ReLUXURY</div><div style="padding:24px"><h1>${headline}</h1><p>Hi ${escapeHtml(props.customerName)}, ${props.decision === "approved" ? "we'd love to take your items" : "we're passing on your items this time"}.</p>${offer}${appointment}${note}${businessFooter(props.business)}</div></div>`;
}

export function intakeOfferResponseHtml(props: {
  accepted: boolean;
  business?: EmailBusinessInfo;
  customerName: string;
  customerEmail: string;
  offerAmount?: number | null;
}) {
  const offerText =
    typeof props.offerAmount === "number"
      ? ` of $${props.offerAmount.toFixed(2)}`
      : "";
  return `<div style="font-family:sans-serif"><h2>Offer ${props.accepted ? "accepted" : "declined"}</h2><p>${escapeHtml(props.customerName)} (${escapeHtml(props.customerEmail)}) ${props.accepted ? "accepted" : "declined"} the offer${offerText}.</p></div>`;
}

export function intakeReceivedHtml(props: {
  business?: EmailBusinessInfo;
  customerName: string;
}) {
  return `<div style="font-family:sans-serif;max-width:560px;margin:0 auto"><div style="background:#0a0a0a;color:#d4af77;padding:24px;text-align:center;font-weight:700;letter-spacing:4px">ReLUXURY</div><div style="padding:24px"><h1>Items received</h1><p>Hi ${escapeHtml(props.customerName)}, your consignment items arrived safely and are being prepared. We'll notify you once they're listed.</p>${businessFooter(props.business)}</div></div>`;
}

export function intakeLabelReadyHtml(props: {
  business?: EmailBusinessInfo;
  carrier?: string | null;
  customerName: string;
  labelUrl: string;
  trackingNumber?: string | null;
}) {
  const tracking =
    props.trackingNumber || props.carrier
      ? `<p>Carrier: ${escapeHtml(props.carrier ?? "USPS")}${props.trackingNumber ? ` · Tracking: ${escapeHtml(props.trackingNumber)}` : ""}</p>`
      : "";
  return `<div style="font-family:sans-serif;max-width:560px;margin:0 auto"><div style="background:#0a0a0a;color:#d4af77;padding:24px;text-align:center;font-weight:700;letter-spacing:4px">ReLUXURY</div><div style="padding:24px"><h1>Your shipping label is ready</h1><p>Hi ${escapeHtml(props.customerName)}, print the prepaid label below and drop your consignment box at any carrier location.</p>${tracking}<p><a href="${safeHttpUrl(props.labelUrl)}">Download shipping label (PDF)</a></p>${businessFooter(props.business)}</div></div>`;
}

export function shiftReminderHtml(props: {
  business?: EmailBusinessInfo;
  endAt: string;
  position?: string | null;
  staffName: string;
  startAt: string;
}) {
  return `<div style="font-family:sans-serif;max-width:560px;margin:0 auto"><div style="background:#0a0a0a;color:#d4af77;padding:24px;text-align:center;font-weight:700;letter-spacing:4px">ReLUXURY</div><div style="padding:24px"><h1>Shift today</h1><p>Hi ${escapeHtml(props.staffName)}, you're on the schedule today from ${escapeHtml(props.startAt)} to ${escapeHtml(props.endAt)}${props.position ? ` (${escapeHtml(props.position)})` : ""}.</p>${businessFooter(props.business)}</div></div>`;
}
