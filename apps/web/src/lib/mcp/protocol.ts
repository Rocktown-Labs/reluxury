import { z } from "zod";

/**
 * Minimal Model Context Protocol server over Streamable HTTP, stateless and
 * JSON-only. It covers what tool-calling clients use: initialize, ping,
 * tools/list and tools/call. Kept dependency-free so it runs on Workers.
 */

export const SUPPORTED_PROTOCOL_VERSIONS = [
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
] as const;

const MAX_RESULT_CHARS = 200_000;

export interface McpTool<Input extends z.ZodType = z.ZodType> {
  annotations?: {
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    readOnlyHint?: boolean;
  };
  description: string;
  inputSchema: Input;
  name: string;
  run: (input: z.output<Input>) => Promise<unknown>;
}

export interface McpServerInfo {
  instructions: string;
  name: string;
  version: string;
}

type JsonRpcId = string | number;

interface JsonRpcResponse {
  error?: { code: number; message: string };
  id: JsonRpcId | null;
  jsonrpc: "2.0";
  result?: unknown;
}

const requestSchema = z.object({
  id: z.union([z.string(), z.number()]).optional(),
  jsonrpc: z.literal("2.0"),
  method: z.string(),
  params: z.record(z.string(), z.unknown()).optional(),
});

const callParamsSchema = z.object({
  arguments: z.record(z.string(), z.unknown()).optional(),
  name: z.string(),
});

export function defineTool<Input extends z.ZodType>(
  tool: McpTool<Input>
): McpTool {
  return tool as unknown as McpTool;
}

function rpcError(
  id: JsonRpcId | null,
  code: number,
  message: string
): JsonRpcResponse {
  return { error: { code, message }, id, jsonrpc: "2.0" };
}

function textResult(text: string, isError = false) {
  const clipped =
    text.length > MAX_RESULT_CHARS
      ? `${text.slice(0, MAX_RESULT_CHARS)}\n…(truncated; narrow the request)`
      : text;
  return { content: [{ text: clipped, type: "text" }], isError };
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) {
    return error.message;
  }
  return "The tool failed";
}

export function negotiateProtocolVersion(requested: unknown): string {
  return SUPPORTED_PROTOCOL_VERSIONS.includes(
    requested as (typeof SUPPORTED_PROTOCOL_VERSIONS)[number]
  )
    ? (requested as string)
    : SUPPORTED_PROTOCOL_VERSIONS[0];
}

export function describeTools(tools: McpTool[]) {
  return tools.map((tool) => {
    const { $schema: _ignored, ...inputSchema } = z.toJSONSchema(
      tool.inputSchema,
      { io: "input", unrepresentable: "any" }
    ) as Record<string, unknown>;
    return {
      annotations: tool.annotations,
      description: tool.description,
      inputSchema,
      name: tool.name,
    };
  });
}

async function callTool(tools: McpTool[], params: unknown) {
  const parsed = callParamsSchema.safeParse(params);
  if (!parsed.success) {
    return null;
  }
  const tool = tools.find((entry) => entry.name === parsed.data.name);
  if (!tool) {
    return null;
  }
  const input = tool.inputSchema.safeParse(parsed.data.arguments ?? {});
  if (!input.success) {
    return textResult(`Invalid input: ${z.prettifyError(input.error)}`, true);
  }
  try {
    const output = await tool.run(input.data);
    return textResult(JSON.stringify(output ?? { success: true }, null, 2));
  } catch (error) {
    return textResult(errorMessage(error), true);
  }
}

/** Handles one JSON-RPC message. Returns null for notifications. */
export async function handleMcpMessage(
  message: unknown,
  tools: McpTool[],
  info: McpServerInfo
): Promise<JsonRpcResponse | null> {
  const parsed = requestSchema.safeParse(message);
  if (!parsed.success) {
    return rpcError(null, -32_600, "Invalid request");
  }
  const { id, method, params } = parsed.data;
  if (id === undefined) {
    return null;
  }
  switch (method) {
    case "initialize": {
      return {
        id,
        jsonrpc: "2.0",
        result: {
          capabilities: { tools: { listChanged: false } },
          instructions: info.instructions,
          protocolVersion: negotiateProtocolVersion(params?.protocolVersion),
          serverInfo: { name: info.name, version: info.version },
        },
      };
    }
    case "ping": {
      return { id, jsonrpc: "2.0", result: {} };
    }
    case "tools/list": {
      return { id, jsonrpc: "2.0", result: { tools: describeTools(tools) } };
    }
    case "tools/call": {
      const result = await callTool(tools, params);
      return result
        ? { id, jsonrpc: "2.0", result }
        : rpcError(id, -32_602, "Unknown tool or invalid call");
    }
    default: {
      return rpcError(id, -32_601, `Method not found: ${method}`);
    }
  }
}

const JSON_HEADERS = {
  "Cache-Control": "no-store",
  "Content-Type": "application/json",
};

/** Streamable HTTP transport: POST JSON-RPC in, JSON out. */
export async function handleMcpHttp(
  request: Request,
  tools: McpTool[],
  info: McpServerInfo
): Promise<Response> {
  if (request.method !== "POST") {
    return new Response(null, {
      headers: { Allow: "POST" },
      status: 405,
    });
  }
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json(rpcError(null, -32_700, "Parse error"), {
      headers: JSON_HEADERS,
      status: 400,
    });
  }
  if (Array.isArray(body)) {
    const responses: JsonRpcResponse[] = [];
    for (const message of body) {
      const response = await handleMcpMessage(message, tools, info);
      if (response) {
        responses.push(response);
      }
    }
    return responses.length > 0
      ? Response.json(responses, { headers: JSON_HEADERS })
      : new Response(null, { status: 202 });
  }
  const response = await handleMcpMessage(body, tools, info);
  return response
    ? Response.json(response, { headers: JSON_HEADERS })
    : new Response(null, { status: 202 });
}
