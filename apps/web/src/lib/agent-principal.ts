// Server-only helpers. They live outside the middleware file because plain
// functions there are kept in the browser bundle, and they pull in the
// database client, which cannot load in a browser.
import type { createAuth } from "@reluxury/auth";
import {
  AGENT_MCP_PATH,
  readBearerToken,
  resolveAgentAccessToken,
} from "@reluxury/auth/agent";
import type { AgentPrincipal } from "@reluxury/auth/agent";
import type { AuthDb } from "@reluxury/auth/otp";
import { parseStaffPermissions } from "@reluxury/auth/permissions";
import type { StaffContext } from "@reluxury/auth/permissions";
import { createDb } from "@reluxury/db";
import { staffMembers } from "@reluxury/db/schema";
import { eq, and } from "drizzle-orm";

import { canUseAgent } from "@/lib/agent-owner";

export type CookieSession = Awaited<
  ReturnType<ReturnType<typeof createAuth>["api"]["getSession"]>
>;

export type AgentInfo = AgentPrincipal["agent"];

export async function loadStaff(userId: string): Promise<StaffContext | null> {
  try {
    const row = await createDb().query.staffMembers.findFirst({
      where: and(
        eq(staffMembers.userId, userId),
        eq(staffMembers.isActive, true)
      ),
    });
    if (!row) {
      return null;
    }
    return {
      id: row.id,
      isActive: row.isActive,
      permissions: parseStaffPermissions(row.permissions),
      role: row.role as StaffContext["role"],
      title: row.title,
    };
  } catch {
    return null;
  }
}

export function isAgentRequest(request: Request): boolean {
  return new URL(request.url).pathname === AGENT_MCP_PATH;
}

/**
 * Agent tokens are honoured only on the MCP endpoint, and only for active
 * the active store owner. Server functions the MCP tools call run inside that
 * same request, so they see the agent as the owner who approved it, while a
 * token sent anywhere else is ignored.
 */
export async function resolveAgent(request: Request): Promise<{
  agent: AgentInfo;
  session: NonNullable<CookieSession>;
  staff: StaffContext;
} | null> {
  if (!isAgentRequest(request)) {
    return null;
  }
  const token = readBearerToken(request.headers);
  if (!token) {
    return null;
  }
  const principal = await resolveAgentAccessToken(createDb() as AuthDb, token);
  if (!principal) {
    return null;
  }
  const staff = await loadStaff(principal.user.id);
  if (!canUseAgent(staff)) {
    return null;
  }
  return {
    agent: principal.agent,
    // Same fields Better Auth's getSession returns, built from the token row.
    session: {
      session: principal.session,
      user: principal.user,
    } as unknown as NonNullable<CookieSession>,
    staff,
  };
}
