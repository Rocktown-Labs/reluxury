export const STRIPE_API_BASE = "https://api.stripe.com/v1";
export const STRIPE_WEBHOOK_TOLERANCE_SECONDS = 300;

export function isStripeLiveKey(key: string): boolean {
  return key.startsWith("sk_live_") || key.startsWith("rk_live_");
}

export function isStripeTestKey(key: string): boolean {
  return key.startsWith("sk_test_") || key.startsWith("rk_test_");
}

function hexFromBytes(bytes: Uint8Array): string {
  let result = "";
  for (const byte of bytes) {
    result += byte.toString(16).padStart(2, "0");
  }
  return result;
}

function hexToBytes(hex: string): Uint8Array | null {
  if (!/^[0-9a-f]{64}$/i.test(hex)) {
    return null;
  }
  const bytes = new Uint8Array(hex.length / 2);
  for (let index = 0; index < hex.length; index += 2) {
    bytes[index / 2] = Number.parseInt(hex.slice(index, index + 2), 16);
  }
  return bytes;
}

export async function hmacSha256Hex(
  secret: string,
  payload: string
): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret) as BufferSource,
    { hash: "SHA-256", name: "HMAC" },
    false,
    ["sign"]
  );
  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    encoder.encode(payload) as BufferSource
  );
  return hexFromBytes(new Uint8Array(signature));
}

export async function verifyStripeWebhookSignature(input: {
  header: string | null;
  nowMs?: number;
  payload: string;
  secret: string;
  toleranceSeconds?: number;
}): Promise<boolean> {
  if (!input.secret || !input.header) {
    return false;
  }
  const parts = input.header.split(",").map((part) => part.trim());
  let timestamp = Number.NaN;
  const signatures: string[] = [];
  for (const part of parts) {
    const [key, value] = part.split("=");
    if (key === "t") {
      timestamp = Number(value);
    } else if (key === "v1" && value) {
      signatures.push(value);
    }
  }
  if (!Number.isInteger(timestamp) || signatures.length === 0) {
    return false;
  }
  const nowSeconds = Math.floor((input.nowMs ?? Date.now()) / 1000);
  const tolerance = input.toleranceSeconds ?? STRIPE_WEBHOOK_TOLERANCE_SECONDS;
  if (Math.abs(nowSeconds - timestamp) > tolerance) {
    return false;
  }
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(input.secret) as BufferSource,
    { hash: "SHA-256", name: "HMAC" },
    false,
    ["verify"]
  );
  const payloadBytes = encoder.encode(
    `${timestamp}.${input.payload}`
  ) as BufferSource;
  for (const signature of signatures) {
    const signatureBytes = hexToBytes(signature);
    if (
      signatureBytes &&
      // oxlint-disable-next-line no-await-in-loop -- Stripe may send several v1 signatures
      (await crypto.subtle.verify(
        "HMAC",
        key,
        signatureBytes as BufferSource,
        payloadBytes
      ))
    ) {
      return true;
    }
  }
  return false;
}
