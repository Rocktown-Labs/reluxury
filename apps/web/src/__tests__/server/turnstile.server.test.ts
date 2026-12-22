import { describe, expect, it, vi } from "vitest";

import { verifyTurnstile } from "@/functions/turnstile";

vi.mock("@tanstack/react-start", () => ({
  createServerFn: () => ({
    handler(fn: unknown) {
      return fn;
    },
    inputValidator() {
      return this;
    },
    middleware() {
      return this;
    },
  }),
}));
vi.mock("@/middleware/auth", () => ({ authMiddleware: {} }));

function callVerify(input: { action: "login" | "signup"; token: string }) {
  return Reflect.apply(verifyTurnstile, null, [{ data: input }]) as {
    configured: boolean;
    success: boolean;
  };
}

describe("verifyTurnstile", () => {
  it("fails open when the secret is not configured", async () => {
    const result = await callVerify({ action: "login", token: "" });
    expect(result.configured).toBe(false);
    expect(result.success).toBe(true);
  });

  it("fails open for signup too without a secret", async () => {
    const result = await callVerify({ action: "signup", token: "any-token" });
    expect(result.configured).toBe(false);
    expect(result.success).toBe(true);
  });
});
