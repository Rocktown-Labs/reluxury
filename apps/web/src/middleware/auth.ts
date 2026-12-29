import { createAuth } from "@reluxury/auth";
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
import { createMiddleware } from "@tanstack/react-start";
import { eq, and } from "drizzle-orm";

type CookieSession = Awaited<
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

function isAgentRequest(request: Request): boolean {
  return new URL(request.url).pathname === AGENT_MCP_PATH;
}

/**
 * Agent tokens are honoured only on the MCP endpoint, and only for active
 * owner/admin staff. Server functions the MCP tools call run inside that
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
  if (!staff?.isActive || (staff.role !== "owner" && staff.role !== "admin")) {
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

export const authMiddleware = createMiddleware()
  .client(async ({ next }) => next())
  .server(async ({ next, request }) => {
    if (isAgentRequest(request)) {
      // The MCP endpoint never falls back to browser cookies, so a page the
      // owner visits cannot drive admin tools through it.
      const agentSession = await resolveAgent(request);
      return next({
        context: {
          session: agentSession
            ? {
                ...agentSession.session,
                agent: agentSession.agent as AgentInfo | null,
                staff: agentSession.staff as StaffContext | null,
              }
            : null,
        },
      });
    }
    let session: CookieSession = await createAuth().api.getSession({
      headers: request.headers,
    });
    if (session?.user && session.user.banned === true) {
      session = null;
    }
    const staff = session?.user ? await loadStaff(session.user.id) : null;
    return next({
      context: {
        session: session
          ? { ...session, agent: null as AgentInfo | null, staff }
          : session,
      },
    });
  });
