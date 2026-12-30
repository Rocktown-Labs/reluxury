import { createAuth } from "@reluxury/auth";
import { createDb } from "@reluxury/db";
import { oauthAccessToken, oauthApplication } from "@reluxury/db/schema";
import { createServerFn } from "@tanstack/react-start";
import { and, desc, eq } from "drizzle-orm";
import { z } from "zod";

import { canUseAgent } from "@/lib/agent-owner";
import { auditAction } from "@/lib/audit";
import { authMiddleware } from "@/middleware/auth";

interface PendingConsent {
  clientId?: unknown;
  redirectURI?: unknown;
  requireConsent?: unknown;
  userId?: unknown;
}

function hostOf(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  try {
    return new URL(value).host;
  } catch {
    return null;
  }
}

function parsePending(value: string | undefined): PendingConsent {
  try {
    return JSON.parse(value ?? "{}") as PendingConsent;
  } catch {
    return {};
  }
}

/**
 * What the connect page needs: who is signed in and, for a consent screen,
 * which agent is asking and where the answer goes. Both come from the
 * stored request behind the consent code, never from the page address, so
 * a crafted link cannot dress one agent up as another.
 */
export const getAgentConnectState = createServerFn({ method: "GET" })
  .inputValidator(z.object({ consentCode: z.string().max(500).optional() }))
  .middleware([authMiddleware])
  .handler(async ({ context, data }) => {
    const { session } = context;
    let client: { name: string; redirectHost: string } | null = null;
    if (data.consentCode && session && !session.agent) {
      const authContext = await createAuth().$context;
      const verification =
        await authContext.internalAdapter.findVerificationValue(
          data.consentCode
        );
      const pending = parsePending(verification?.value);
      const redirectHost = hostOf(pending.redirectURI);
      if (
        verification &&
        verification.expiresAt.getTime() > Date.now() &&
        pending.requireConsent === true &&
        pending.userId === session.user.id &&
        typeof pending.clientId === "string" &&
        redirectHost
      ) {
        const row = await createDb().query.oauthApplication.findFirst({
          where: eq(oauthApplication.clientId, pending.clientId),
        });
        if (row && row.disabled !== true) {
          client = { name: row.name || "An AI agent", redirectHost };
        }
      }
    }
    return {
      canConnect: canUseAgent(session?.staff),
      client,
      signedIn: Boolean(session),
      userEmail: session?.user.email ?? null,
    };
  });

/** Agents the signed-in owner has connected, one row per agent. */
export const adminListAgentConnections = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .handler(async ({ context }) => {
    if (!context.session || !canUseAgent(context.session.staff)) {
      throw new Error("Forbidden: only the store owner can manage AI agents");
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
    if (!context.session || !canUseAgent(context.session.staff)) {
      throw new Error("Forbidden: only the store owner can manage AI agents");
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
