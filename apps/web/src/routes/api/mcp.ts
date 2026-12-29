import { createFileRoute } from "@tanstack/react-router";

import { resolveAgent } from "@/lib/agent-principal";
import type { AgentInfo } from "@/lib/agent-principal";
import { auditAction } from "@/lib/audit";
import { ADMIN_MCP_INFO, adminTools } from "@/lib/mcp/admin-tools";
import { handleMcpHttp } from "@/lib/mcp/protocol";
import type { McpTool } from "@/lib/mcp/protocol";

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

/**
 * Records every change an agent makes, on top of the audit entries the admin
 * functions already write, so the owner can tell agent edits from their own.
 */
function auditedTools(agent: AgentInfo, userId: string): McpTool[] {
  return adminTools.map((tool) =>
    tool.annotations?.readOnlyHint
      ? tool
      : {
          ...tool,
          run: async (input) => {
            const output = await tool.run(input);
            await auditAction({
              action: "agent.tool_call",
              actorUserId: userId,
              details: { agent: agent.clientName, tool: tool.name },
              entityId: agent.clientId,
              entityType: "oauth_client",
            });
            return output;
          },
        }
  );
}

async function handle(request: Request): Promise<Response> {
  if (request.method !== "POST") {
    return withCors(await handleMcpHttp(request, adminTools, ADMIN_MCP_INFO));
  }
  const principal = await resolveAgent(request);
  if (!principal) {
    return withCors(unauthorized(request));
  }
  const tools = auditedTools(principal.agent, principal.session.user.id);
  return withCors(await handleMcpHttp(request, tools, ADMIN_MCP_INFO));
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
