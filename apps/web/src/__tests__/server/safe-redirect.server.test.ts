import { describe, expect, it } from "vitest";

import { getSafeRedirect } from "@/lib/safe-redirect";

describe("getSafeRedirect", () => {
  it("keeps same-site paths with query and hash", () => {
    expect(getSafeRedirect("/sell?step=1#items")).toBe("/sell?step=1#items");
    expect(getSafeRedirect("/admin")).toBe("/admin");
    expect(getSafeRedirect("/")).toBe("/");
  });

  it("rejects external, protocol-relative and encoded bypass attempts", () => {
    for (const unsafe of [
      undefined,
      "",
      "https://evil.example",
      "//evil.example",
      "/..//evil.example",
      "/..%2F%2Fevil.example",
      "/%2F%2Fevil.example",
      "/\\evil.example",
      "/%5Cevil.example",
      "/foo\\bar",
      "/foo\nbar",
      ["javascript", "alert(1)"].join(":"),
    ]) {
      expect(getSafeRedirect(unsafe), String(unsafe)).toBeUndefined();
    }
  });

  it("rejects login loops case-insensitively and with trailing slashes", () => {
    expect(getSafeRedirect("/login")).toBeUndefined();
    expect(getSafeRedirect("/login/")).toBeUndefined();
    expect(getSafeRedirect("/LOGIN")).toBeUndefined();
    expect(getSafeRedirect("/Login/?redirect=/login")).toBeUndefined();
  });
});
