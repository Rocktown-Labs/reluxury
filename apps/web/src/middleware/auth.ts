import { createAuth } from "@reluxury/auth";
import type { StaffContext } from "@reluxury/auth/permissions";
import { createMiddleware } from "@tanstack/react-start";

import { isAgentRequest, loadStaff, resolveAgent } from "@/lib/agent-principal";
import type { AgentInfo, CookieSession } from "@/lib/agent-principal";

export type { AgentInfo } from "@/lib/agent-principal";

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
