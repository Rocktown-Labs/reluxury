import { readdirSync, readFileSync } from "node:fs";

import { resolveAgentAccessToken } from "@reluxury/auth/agent";
import type { AuthDb } from "@reluxury/auth/otp";
import * as schema from "@reluxury/db/schema";
import { drizzle } from "drizzle-orm/d1";
import { Miniflare } from "miniflare";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { z } from "zod";

import { gateAgentAuthorize, gateAgentToken } from "@/lib/agent-authorize";
import {
  decodePendingAuthorize,
  encodePendingAuthorize,
} from "@/lib/agent-pending";
import { resolveAgent } from "@/lib/agent-principal";
import {
  defineTool,
  handleMcpHttp,
  handleMcpMessage,
} from "@/lib/mcp/protocol";

vi.mock("@tanstack/react-start", () => ({
  createMiddleware: () => ({
    client() {
      return this;
    },
    server() {
      return this;
    },
  }),
}));
vi.mock("@reluxury/auth", () => ({ createAuth: vi.fn() }));
vi.mock("@reluxury/db", () => ({ createDb: () => database }));

let database: ReturnType<typeof drizzle<typeof schema>>;
let mf: Miniflare;

const INFO = { instructions: "Test server", name: "test", version: "1.0.0" };

const tools = [
  defineTool({
    description: "Adds two numbers",
    inputSchema: z.object({ a: z.number(), b: z.number() }),
    name: "add",
    run: ({ a, b }) => Promise.resolve({ sum: a + b }),
  }),
  defineTool({
    description: "Always fails",
    inputSchema: z.object({}),
    name: "explode",
    run: () => Promise.reject(new Error("Forbidden: nope")),
  }),
];

function rpc(body: unknown) {
  return new Request("https://shop.test/api/mcp", {
    body: JSON.stringify(body),
    headers: { "Content-Type": "application/json" },
    method: "POST",
  });
}

describe("MCP protocol", () => {
  it("initializes with a supported protocol version", async () => {
    const response = await handleMcpMessage(
      {
        id: 1,
        jsonrpc: "2.0",
        method: "initialize",
        params: { protocolVersion: "2025-03-26" },
      },
      tools,
      INFO
    );
    expect(response?.result).toMatchObject({
      capabilities: { tools: { listChanged: false } },
      protocolVersion: "2025-03-26",
      serverInfo: { name: "test" },
    });
  });

  it("falls back to the newest version for an unknown one", async () => {
    const response = await handleMcpMessage(
      {
        id: 1,
        jsonrpc: "2.0",
        method: "initialize",
        params: { protocolVersion: "1999-01-01" },
      },
      tools,
      INFO
    );
    expect(response?.result).toMatchObject({ protocolVersion: "2025-06-18" });
  });

  it("lists tools with JSON input schemas", async () => {
    const response = await handleMcpMessage(
      { id: 2, jsonrpc: "2.0", method: "tools/list" },
      tools,
      INFO
    );
    const { tools: listed } = (response?.result ?? { tools: [] }) as {
      tools: Record<string, unknown>[];
    };
    expect(listed.map((tool) => tool.name)).toEqual(["add", "explode"]);
    expect(listed[0]?.inputSchema).toMatchObject({
      properties: { a: { type: "number" } },
      type: "object",
    });
    expect(listed[0]?.inputSchema).not.toHaveProperty("$schema");
  });

  it("runs a tool and returns its JSON as text", async () => {
    const response = await handleMcpMessage(
      {
        id: 3,
        jsonrpc: "2.0",
        method: "tools/call",
        params: { arguments: { a: 2, b: 3 }, name: "add" },
      },
      tools,
      INFO
    );
    const result = response?.result as {
      content: { text: string }[];
      isError: boolean;
    };
    expect(result.isError).toBe(false);
    expect(JSON.parse(result.content[0]?.text ?? "")).toEqual({ sum: 5 });
  });

  it("reports invalid input and tool errors as tool errors", async () => {
    const invalid = await handleMcpMessage(
      {
        id: 4,
        jsonrpc: "2.0",
        method: "tools/call",
        params: { arguments: { a: "x" }, name: "add" },
      },
      tools,
      INFO
    );
    expect(invalid?.result).toMatchObject({ isError: true });
    const failed = await handleMcpMessage(
      {
        id: 5,
        jsonrpc: "2.0",
        method: "tools/call",
        params: { name: "explode" },
      },
      tools,
      INFO
    );
    expect(failed?.result).toMatchObject({
      content: [{ text: "Forbidden: nope" }],
      isError: true,
    });
  });

  it("rejects unknown tools and methods", async () => {
    const unknownTool = await handleMcpMessage(
      {
        id: 6,
        jsonrpc: "2.0",
        method: "tools/call",
        params: { name: "drop_tables" },
      },
      tools,
      INFO
    );
    expect(unknownTool?.error?.code).toBe(-32_602);
    const unknownMethod = await handleMcpMessage(
      { id: 7, jsonrpc: "2.0", method: "resources/list" },
      tools,
      INFO
    );
    expect(unknownMethod?.error?.code).toBe(-32_601);
  });

  it("accepts notifications with 202 and no body", async () => {
    const response = await handleMcpHttp(
      rpc({ jsonrpc: "2.0", method: "notifications/initialized" }),
      tools,
      INFO
    );
    expect(response.status).toBe(202);
  });

  it("answers batches in order", async () => {
    const response = await handleMcpHttp(
      rpc([
        { id: "a", jsonrpc: "2.0", method: "ping" },
        { jsonrpc: "2.0", method: "notifications/initialized" },
        { id: "b", jsonrpc: "2.0", method: "ping" },
      ]),
      tools,
      INFO
    );
    const body = (await response.json()) as { id: string }[];
    expect(body.map((entry) => entry.id)).toEqual(["a", "b"]);
  });

  it("rejects GET and malformed JSON", async () => {
    const get = await handleMcpHttp(
      new Request("https://shop.test/api/mcp"),
      tools,
      INFO
    );
    expect(get.status).toBe(405);
    const broken = new Request("https://shop.test/api/mcp", {
      body: "{not json",
      method: "POST",
    });
    const response = await handleMcpHttp(broken, tools, INFO);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: -32_700 } });
  });
});

describe("pending authorize query", () => {
  it("round-trips the query and drops prompt", () => {
    const params = new URLSearchParams({
      client_id: "abc",
      code_challenge: "xyz",
      prompt: "none",
      redirect_uri: "https://claude.ai/api/mcp/auth_callback",
      state: "s+/=",
    });
    const encoded = encodePendingAuthorize(params);
    expect(encoded).toMatch(/^[\w-]+$/);
    const decoded = new URLSearchParams(decodePendingAuthorize(encoded) ?? "");
    expect(decoded.get("redirect_uri")).toBe(
      "https://claude.ai/api/mcp/auth_callback"
    );
    expect(decoded.get("state")).toBe("s+/=");
    expect(decoded.has("prompt")).toBe(false);
  });

  it("rejects junk and queries without a client", () => {
    expect(decodePendingAuthorize("%%%")).toBeNull();
    expect(
      decodePendingAuthorize(encodePendingAuthorize(new URLSearchParams("a=1")))
    ).toBeNull();
  });
});

function tokenRequest(body: string, type: string) {
  return new Request("https://shop.test/api/auth/mcp/token", {
    body,
    headers: { "Content-Type": type },
    method: "POST",
  });
}

const HOUR = 60 * 60 * 1000;

async function seedAgent({
  clientDisabled = false,
  expiresIn = HOUR,
  role = "owner" as "owner" | "admin" | "manager",
  staffActive = true,
  token = "token-ok",
  userBanned = false,
  userId = "user-owner",
}: {
  clientDisabled?: boolean;
  expiresIn?: number;
  role?: "owner" | "admin" | "manager";
  staffActive?: boolean;
  token?: string;
  userBanned?: boolean;
  userId?: string;
} = {}) {
  const now = new Date();
  await database.insert(schema.user).values({
    banned: userBanned,
    createdAt: now,
    email: `${userId}@example.test`,
    emailVerified: true,
    id: userId,
    name: userId,
    updatedAt: now,
  });
  await database.insert(schema.staffMembers).values({
    id: `staff-${userId}`,
    isActive: staffActive,
    role,
    updatedAt: now,
    userId,
  });
  const clientId = `client-${userId}`;
  await database.insert(schema.oauthApplication).values({
    clientId,
    createdAt: now,
    disabled: clientDisabled,
    id: `app-${userId}`,
    name: "Claude",
    redirectUrls: "https://claude.ai/api/mcp/auth_callback",
    type: "public",
    updatedAt: now,
  });
  await database.insert(schema.oauthAccessToken).values({
    accessToken: token,
    accessTokenExpiresAt: new Date(now.getTime() + expiresIn),
    clientId,
    createdAt: now,
    id: `tok-${userId}`,
    refreshToken: `refresh-${token}`,
    refreshTokenExpiresAt: new Date(now.getTime() + 30 * 24 * HOUR),
    scopes: "openid",
    updatedAt: now,
    userId,
  });
}

function mcpRequest(token: string, path = "/api/mcp") {
  return new Request(`https://shop.test${path}`, {
    headers: { Authorization: `Bearer ${token}` },
    method: "POST",
  });
}

describe("agent access tokens", () => {
  beforeAll(async () => {
    mf = new Miniflare({
      compatibilityDate: "2026-05-01",
      d1Databases: ["DB"],
      modules: true,
      script: "export default {fetch(){return new Response()}}",
    });
    const d1 = await mf.getD1Database("DB");
    database = drizzle(d1, { schema });
    const dir = "../../packages/db/src/alchemy-migrations/";
    for (const file of readdirSync(dir)
      .filter((name) => name.endsWith(".sql"))
      // oxlint-disable-next-line unicorn/no-array-sort -- ES2022 target
      .sort()) {
      const text = readFileSync(dir + file, "utf-8");
      for (const statement of text.split(
        file.startsWith("0012")
          ? "--> statement-breakpoint"
          : /;\s*(?:--> statement-breakpoint)?(?=\s*\n|$)/
      )) {
        if (statement.replaceAll(/--.*/g, "").trim()) {
          // oxlint-disable-next-line no-await-in-loop -- ordered migrations
          await d1.prepare(statement).run();
        }
      }
    }
  });

  afterAll(async () => {
    await mf.dispose();
  });

  beforeEach(async () => {
    for (const table of [
      "oauth_access_token",
      "oauth_application",
      "staff_members",
      "user",
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- ordered cleanup
      await database.run(`DELETE FROM ${table}`);
    }
  });

  it("resolves a valid token to its owner without echoing the token", async () => {
    await seedAgent();
    const principal = await resolveAgentAccessToken(
      database as unknown as AuthDb,
      "token-ok"
    );
    expect(principal?.user.id).toBe("user-owner");
    expect(principal?.agent).toMatchObject({
      clientId: "client-user-owner",
      clientName: "Claude",
    });
    expect(principal?.session.token).toBe("");
  });

  it("refuses unknown, expired, disabled-client and banned-user tokens", async () => {
    const db = database as unknown as AuthDb;
    expect(await resolveAgentAccessToken(db, "nope")).toBeNull();
    await seedAgent({ expiresIn: -1000, token: "expired", userId: "u1" });
    expect(await resolveAgentAccessToken(db, "expired")).toBeNull();
    await seedAgent({ clientDisabled: true, token: "disabled", userId: "u2" });
    expect(await resolveAgentAccessToken(db, "disabled")).toBeNull();
    await seedAgent({ token: "banned", userBanned: true, userId: "u3" });
    expect(await resolveAgentAccessToken(db, "banned")).toBeNull();
  });

  it("honours tokens only on the MCP endpoint", async () => {
    await seedAgent();
    const agent = await resolveAgent(mcpRequest("token-ok"));
    expect(agent?.staff.role).toBe("owner");
    expect(agent?.session.user.id).toBe("user-owner");
    expect(
      await resolveAgent(mcpRequest("token-ok", "/_serverFn/abc"))
    ).toBeNull();
    expect(
      await resolveAgent(mcpRequest("token-ok", "/api/mcp/extra"))
    ).toBeNull();
  });

  it("only lets the active store owner act through an agent", async () => {
    await seedAgent({ role: "admin", token: "admin", userId: "u-admin" });
    await seedAgent({ role: "manager", token: "manager", userId: "u-mgr" });
    await seedAgent({ staffActive: false, token: "former", userId: "u-old" });
    expect(await resolveAgent(mcpRequest("admin"))).toBeNull();
    expect(await resolveAgent(mcpRequest("manager"))).toBeNull();
    expect(await resolveAgent(mcpRequest("former"))).toBeNull();
  });
  describe("agent OAuth gates", () => {
    function fakeAuth(
      verification: { value: string } | null,
      session: unknown = null
    ) {
      return {
        $context: Promise.resolve({
          internalAdapter: {
            findVerificationValue: vi.fn().mockResolvedValue(verification),
          },
        }),
        api: { getSession: vi.fn().mockResolvedValue(session) },
      } as unknown as Parameters<typeof gateAgentToken>[0];
    }

    it("blocks swapping a code that still waits for Allow", async () => {
      const auth = fakeAuth({
        value: JSON.stringify({ requireConsent: true }),
      });
      const form = tokenRequest(
        "grant_type=authorization_code&code=abc",
        "application/x-www-form-urlencoded"
      );
      const blocked = await gateAgentToken(auth, form);
      expect(blocked?.status).toBe(400);
      expect(await blocked?.json()).toMatchObject({ error: "invalid_grant" });
      const json = tokenRequest(
        JSON.stringify({ code: "abc", grant_type: "authorization_code" }),
        "application/json"
      );
      const blockedJson = await gateAgentToken(auth, json);
      expect(blockedJson?.status).toBe(400);
    });

    it("lets approved codes and refreshes through with the body intact", async () => {
      const approved = fakeAuth({
        value: JSON.stringify({ requireConsent: false }),
      });
      const request = tokenRequest(
        "grant_type=authorization_code&code=abc",
        "application/x-www-form-urlencoded"
      );
      expect(await gateAgentToken(approved, request)).toBeNull();
      expect(await request.text()).toContain("code=abc");
      const refresh = tokenRequest(
        "grant_type=refresh_token&refresh_token=r",
        "application/x-www-form-urlencoded"
      );
      expect(await gateAgentToken(fakeAuth(null), refresh)).toBeNull();
    });

    it("sends signed-out visitors to the connect page with the query packed", async () => {
      const authorize = new Request(
        "https://shop.test/api/auth/mcp/authorize?client_id=c1&redirect_uri=https%3A%2F%2Fclaude.ai%2Fcb&response_type=code&prompt=none"
      );
      const result = await gateAgentAuthorize(fakeAuth(null), authorize);
      expect(result).toBeInstanceOf(Response);
      const location = new URL(
        (result as Response).headers.get("Location") ?? ""
      );
      expect(location.pathname).toBe("/connect-agent");
      const pending = decodePendingAuthorize(
        location.searchParams.get("pending") ?? ""
      );
      expect(new URLSearchParams(pending ?? "").get("client_id")).toBe("c1");
    });

    it("forces the consent screen for the owner and blocks other staff", async () => {
      await seedAgent({ role: "admin", token: "a", userId: "u-adm2" });
      await seedAgent({ role: "manager", token: "m", userId: "u-mgr2" });
      await seedAgent({ role: "owner", token: "o", userId: "u-own2" });
      const authorize =
        "https://shop.test/api/auth/mcp/authorize?client_id=c1&redirect_uri=https%3A%2F%2Fclaude.ai%2Fcb&prompt=none";
      const manager = await gateAgentAuthorize(
        fakeAuth(null, { user: { banned: false, id: "u-mgr2" } }),
        new Request(authorize)
      );
      expect((manager as Response).headers.get("Location")).toContain(
        "error=not_allowed"
      );
      const admin = await gateAgentAuthorize(
        fakeAuth(null, { user: { banned: false, id: "u-adm2" } }),
        new Request(authorize)
      );
      expect((admin as Response).headers.get("Location")).toContain(
        "error=not_allowed"
      );
      const owner = await gateAgentAuthorize(
        fakeAuth(null, { user: { banned: false, id: "u-own2" } }),
        new Request(authorize)
      );
      expect(owner).toBeInstanceOf(Request);
      expect(new URL((owner as Request).url).searchParams.get("prompt")).toBe(
        "consent"
      );
    });
  });
});
