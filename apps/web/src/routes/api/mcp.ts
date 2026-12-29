import { createFileRoute } from "@tanstack/react-router";

import { ADMIN_MCP_INFO, adminTools } from "@/lib/mcp/admin-tools";
import { handleMcpHttp } from "@/lib/mcp/protocol";
import { resolveAgent } from "@/middleware/auth";

// Bearer-token API with no cookies, so any origin may call it.
const CORS_HEADERS = {
  "Access-Control-Allow-Headers":
    "Authorization, Content-Type, Mcp-Protocol-Version, Mcp-Session-Id",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Expose-Headers": "WWW-Authenticate",
  "Access-Control-Max-Age": "86400",
};

function withCors(response: Response): Response {
  const headers = new Headers(response.headers);
  for (const [key, value] of Object.entries(CORS_HEADERS)) {
    headers.set(key, value);
  }
  return new Response(response.body, {
    headers,
    status: response.status,
    statusText: response.statusText,
  });
}

function unauthorized(request: Request): Response {
  const { origin } = new URL(request.url);
  const challenge = `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"`;
  return Response.json(
    {
      error: {
        code: -32_001,
        message:
          "Sign in required. Connect this agent from your ReLuxury owner account.",
      },
      id: null,
      jsonrpc: "2.0",
    },
    { headers: { "WWW-Authenticate": challenge }, status: 401 }
  );
}

async function handle(request: Request): Promise<Response> {
  if (request.method === "POST" && !(await resolveAgent(request))) {
    return withCors(unauthorized(request));
  }
  return withCors(await handleMcpHttp(request, adminTools, ADMIN_MCP_INFO));
}

export const Route = createFileRoute("/api/mcp")({
  server: {
    handlers: {
      DELETE: ({ request }) => handle(request),
      GET: ({ request }) => handle(request),
      OPTIONS: () => new Response(null, { headers: CORS_HEADERS, status: 204 }),
      POST: ({ request }) => handle(request),
    },
  },
});
