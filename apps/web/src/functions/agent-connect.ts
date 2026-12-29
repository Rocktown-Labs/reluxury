import { createDb } from "@reluxury/db";
import { oauthAccessToken, oauthApplication } from "@reluxury/db/schema";
import { createServerFn } from "@tanstack/react-start";
import { and, desc, eq } from "drizzle-orm";
import { z } from "zod";

import { auditAction } from "@/lib/audit";
import { isFullAccess } from "@/lib/staff-auth";
import { authMiddleware } from "@/middleware/auth";

function redirectHosts(redirectUrls: string): string[] {
  const hosts = redirectUrls.split(",").flatMap((value) => {
    try {
      return [new URL(value.trim()).host];
    } catch {
      return [];
    }
  });
  return [...new Set(hosts)];
}

/** What the connect page needs: who is signed in and which agent is asking. */
export const getAgentConnectState = createServerFn({ method: "GET" })
  .inputValidator(z.object({ clientId: z.string().max(200).optional() }))
  .middleware([authMiddleware])
  .handler(async ({ context, data }) => {
    const { session } = context;
    let client: { name: string; redirectHosts: string[] } | null = null;
    if (data.clientId && session) {
      const row = await createDb().query.oauthApplication.findFirst({
        where: eq(oauthApplication.clientId, data.clientId),
      });
      if (row && row.disabled !== true) {
        client = {
          name: row.name || "An AI agent",
          redirectHosts: redirectHosts(row.redirectUrls),
        };
      }
    }
    return {
      canConnect: isFullAccess(session),
      client,
      signedIn: Boolean(session),
      userEmail: session?.user.email ?? null,
    };
  });

/** Agents the signed-in owner has connected, one row per agent. */
export const adminListAgentConnections = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .handler(async ({ context }) => {
    if (!isFullAccess(context.session) || !context.session) {
      throw new Error("Forbidden: owner or admin access required");
    }
    const rows = await createDb()
      .select({
        clientId: oauthApplication.clientId,
        connectedAt: oauthAccessToken.createdAt,
        lastActiveAt: oauthAccessToken.updatedAt,
        name: oauthApplication.name,
        refreshTokenExpiresAt: oauthAccessToken.refreshTokenExpiresAt,
      })
      .from(oauthAccessToken)
      .innerJoin(
        oauthApplication,
        eq(oauthApplication.clientId, oauthAccessToken.clientId)
      )
      .where(eq(oauthAccessToken.userId, context.session.user.id))
      .orderBy(desc(oauthAccessToken.updatedAt));
    const now = Date.now();
    const byClient = new Map<
      string,
      {
        clientId: string;
        connectedAt: Date;
        expiresAt: Date;
        lastActiveAt: Date;
        name: string;
      }
    >();
    for (const row of rows) {
      if (row.refreshTokenExpiresAt.getTime() <= now) {
        continue;
      }
      const existing = byClient.get(row.clientId);
      if (!existing) {
        byClient.set(row.clientId, {
          clientId: row.clientId,
          connectedAt: row.connectedAt,
          expiresAt: row.refreshTokenExpiresAt,
          lastActiveAt: row.lastActiveAt,
          name: row.name || "AI agent",
        });
      } else if (row.connectedAt < existing.connectedAt) {
        existing.connectedAt = row.connectedAt;
      }
    }
    return [...byClient.values()];
  });

/** Signs an agent out at once: its access and refresh tokens are deleted. */
export const adminRevokeAgentConnection = createServerFn({ method: "POST" })
  .inputValidator(z.object({ clientId: z.string().min(1).max(200) }))
  .middleware([authMiddleware])
  .handler(async ({ context, data }) => {
    if (!isFullAccess(context.session) || !context.session) {
      throw new Error("Forbidden: owner or admin access required");
    }
    // An agent cannot disconnect itself or other agents through its tools.
    if (context.session.agent) {
      throw new Error("Disconnect agents from the admin screen");
    }
    await createDb()
      .delete(oauthAccessToken)
      .where(
        and(
          eq(oauthAccessToken.userId, context.session.user.id),
          eq(oauthAccessToken.clientId, data.clientId)
        )
      );
    await auditAction({
      action: "agent.disconnected",
      actorUserId: context.session.user.id,
      entityId: data.clientId,
      entityType: "oauth_client",
    });
    return { success: true };
  });
