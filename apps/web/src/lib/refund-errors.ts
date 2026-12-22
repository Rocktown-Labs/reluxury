// Marker shared by the admin refund server function and the admin order UI so
// the client can rotate its refund key only for terminal Stripe failures
// without depending on the wording of user-facing error messages.
const TERMINAL_REFUND_MARKER = "[REFUND_CLAIM_TERMINAL]";

export function terminalRefundError(message: string): Error {
  return new Error(`${TERMINAL_REFUND_MARKER} ${message}`);
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  if (error && typeof error === "object" && "message" in error) {
    const { message } = error as { message?: unknown };
    return typeof message === "string" ? message : "";
  }
  return typeof error === "string" ? error : "";
}

export function isTerminalRefundError(error: unknown): boolean {
  return errorMessage(error).includes(TERMINAL_REFUND_MARKER);
}

export function refundErrorDisplayMessage(
  error: unknown,
  fallback = "Failed to refund order payment."
): string {
  const message = errorMessage(error).replaceAll(TERMINAL_REFUND_MARKER, "");
  const trimmed = message.trim();
  return trimmed || fallback;
}
