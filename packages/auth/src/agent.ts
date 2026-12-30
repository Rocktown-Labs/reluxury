import {
  oauthAccessToken,
  oauthApplication,
  user,
} from "@reluxury/db/schema/auth";
import { eq } from "drizzle-orm";

import type { AuthDb } from "./otp";

/** The only path where an agent's OAuth access token is honoured. */
export const AGENT_MCP_PATH = "/api/mcp";
/** Sign-in and consent page for connecting an agent. */
export const AGENT_CONNECT_PAGE = "/connect-agent";

const BEARER_PATTERN = /^Bearer\s+([\w.~+/=-]+)$/i;

export function readBearerToken(headers: Headers): string | null {
  const match = BEARER_PATTERN.exec(headers.get("authorization") ?? "");
  return match?.[1] ?? null;
}

export interface AgentPrincipal {
  agent: { clientId: string; clientName: string; tokenId: string };
  session: {
    createdAt: Date;
    expiresAt: Date;
    id: string;
    impersonatedBy: null;
    ipAddress: null;
    token: string;
    updatedAt: Date;
    userAgent: null;
    userId: string;
  };
  user: typeof user.$inferSelect;
}

/**
 * Resolves an MCP OAuth access token into the user it was issued to.
 * Returns null for unknown, expired, or disabled-client tokens and for
 * banned users. Callers still decide whether that user may act as staff.
 */
export async function resolveAgentAccessToken(
  db: AuthDb,
  token: string,
  now: Date = new Date()
): Promise<AgentPrincipal | null> {
  const [row] = await db
    .select({
      client: oauthApplication,
      token: oauthAccessToken,
      user,
    })
    .from(oauthAccessToken)
    .innerJoin(
      oauthApplication,
      eq(oauthApplication.clientId, oauthAccessToken.clientId)
    )
    .innerJoin(user, eq(user.id, oauthAccessToken.userId))
    .where(eq(oauthAccessToken.accessToken, token))
    .limit(1);
  if (!row) {
    return null;
  }
  if (row.token.accessTokenExpiresAt.getTime() <= now.getTime()) {
    return null;
  }
  if (row.client.disabled === true || row.user.banned === true) {
    return null;
  }
  return {
    agent: {
      clientId: row.client.clientId,
      clientName: row.client.name,
      tokenId: row.token.id,
    },
    session: {
      createdAt: row.token.createdAt,
      expiresAt: row.token.accessTokenExpiresAt,
      id: `agent:${row.token.id}`,
      impersonatedBy: null,
      ipAddress: null,
      // Never echo the bearer token back into app context.
      token: "",
      updatedAt: row.token.updatedAt,
      userAgent: null,
      userId: row.user.id,
    },
    user: row.user,
  };
}
