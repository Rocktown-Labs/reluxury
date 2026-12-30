/**
 * The authorize query travels through sign-in as one base64url value.
 * Sign-in redirects reject percent-encoded slashes, and the query holds a
 * redirect_uri full of them.
 */
export function encodePendingAuthorize(params: URLSearchParams): string {
  const copy = new URLSearchParams(params);
  copy.delete("prompt");
  return btoa(copy.toString())
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

/** Reverses encodePendingAuthorize; returns null for anything malformed. */
export function decodePendingAuthorize(value: string): string | null {
  try {
    const base64 = value.replaceAll("-", "+").replaceAll("_", "/");
    const query = atob(base64);
    const params = new URLSearchParams(query);
    if (!params.get("client_id") || !params.get("redirect_uri")) {
      return null;
    }
    params.delete("prompt");
    return params.toString();
  } catch {
    return null;
  }
}
