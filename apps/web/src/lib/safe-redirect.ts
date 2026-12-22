const REDIRECT_BASE = "https://reluxury.local";

/**
 * Validates a post-sign-in redirect target so it can only navigate within this
 * site. Returns a single-slash path + query + hash, or undefined when unsafe.
 */
export function getSafeRedirect(
  redirectParam: string | undefined
): string | undefined {
  if (
    !redirectParam ||
    !redirectParam.startsWith("/") ||
    redirectParam.startsWith("//") ||
    redirectParam.includes("\\") ||
    /%(?:2f|5c)/i.test(redirectParam) ||
    // oxlint-disable-next-line no-control-regex -- reject control characters in redirects
    /[\u0000-\u001F\u007F]/.test(redirectParam)
  ) {
    return undefined;
  }
  try {
    const url = new URL(redirectParam, REDIRECT_BASE);
    if (url.origin !== REDIRECT_BASE) {
      return undefined;
    }
    const normalizedPath = url.pathname.replace(/\/+$/, "").toLowerCase();
    if (normalizedPath === "/login") {
      return undefined;
    }
    const safePath = `${url.pathname}${url.search}${url.hash}`;
    // Re-validate the serialized value: URL normalization can turn encoded
    // dot/slash segments into a protocol-relative "//host" path.
    if (
      !safePath.startsWith("/") ||
      safePath.startsWith("//") ||
      safePath.includes("\\")
    ) {
      return undefined;
    }
    return safePath;
  } catch {
    return undefined;
  }
}
