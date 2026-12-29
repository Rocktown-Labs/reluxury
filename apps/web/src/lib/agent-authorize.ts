import type { createAuth } from "@reluxury/auth";
import { AGENT_CONNECT_PAGE } from "@reluxury/auth/agent";

import { encodePendingAuthorize } from "@/lib/agent-pending";
import { loadStaff } from "@/lib/agent-principal";

export const AGENT_AUTHORIZE_PATH = "/api/auth/mcp/authorize";
export const AGENT_TOKEN_PATH = "/api/auth/mcp/token";

function redirectTo(location: URL): Response {
  return new Response(null, {
    headers: { "Cache-Control": "no-store", Location: location.toString() },
    status: 302,
  });
}

/**
 * Runs before Better Auth's MCP authorize endpoint.
 *
 * - Signed-out visitors go to the connect page to sign in first, so Better
 *   Auth never has to resume the flow from a login cookie.
 * - Only active owner/admin staff can approve an agent.
 * - `prompt=consent` is forced, so every new connection shows the consent
 *   screen. Without it, a crafted link could mint a token silently for an
 *   owner who is already signed in.
 *
 * Returns the request to hand to Better Auth, or a redirect response.
 */
export async function gateAgentAuthorize(
  auth: ReturnType<typeof createAuth>,
  request: Request
): Promise<Request | Response> {
  const url = new URL(request.url);
  if (url.pathname !== AGENT_AUTHORIZE_PATH) {
    return request;
  }
  const connectUrl = new URL(AGENT_CONNECT_PAGE, url.origin);
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session?.user || session.user.banned === true) {
    connectUrl.searchParams.set(
      "pending",
      encodePendingAuthorize(url.searchParams)
    );
    return redirectTo(connectUrl);
  }
  const staff = await loadStaff(session.user.id);
  if (!staff?.isActive || (staff.role !== "owner" && staff.role !== "admin")) {
    connectUrl.searchParams.set("error", "not_allowed");
    return redirectTo(connectUrl);
  }
  url.searchParams.set("prompt", "consent");
  return new Request(url, request);
}

async function readTokenCode(request: Request): Promise<string | null> {
  const type = request.headers.get("content-type") ?? "";
  try {
    if (type.includes("application/json")) {
      const body = (await request.clone().json()) as Record<string, unknown>;
      return body.grant_type === "authorization_code" &&
        typeof body.code === "string"
        ? body.code
        : null;
    }
    const form = new URLSearchParams(await request.clone().text());
    return form.get("grant_type") === "authorization_code"
      ? form.get("code")
      : null;
  } catch {
    return null;
  }
}

/**
 * Runs before Better Auth's MCP token endpoint.
 *
 * Better Auth's MCP token exchange does not check whether a code still
 * waits for consent, so the code shown on the consent screen could be
 * swapped for a token without anyone clicking Allow. Only codes issued
 * after Allow may be exchanged.
 */
export async function gateAgentToken(
  auth: ReturnType<typeof createAuth>,
  request: Request
): Promise<Response | null> {
  if (new URL(request.url).pathname !== AGENT_TOKEN_PATH) {
    return null;
  }
  const code = await readTokenCode(request);
  if (!code) {
    return null;
  }
  const context = await auth.$context;
  const verification =
    await context.internalAdapter.findVerificationValue(code);
  if (!verification) {
    return null;
  }
  let requireConsent = false;
  try {
    requireConsent =
      (JSON.parse(verification.value) as { requireConsent?: unknown })
        .requireConsent === true;
  } catch {
    requireConsent = false;
  }
  if (!requireConsent) {
    return null;
  }
  return Response.json(
    {
      error: "invalid_grant",
      error_description: "This request has not been approved yet",
    },
    { headers: { "Cache-Control": "no-store" }, status: 400 }
  );
}
