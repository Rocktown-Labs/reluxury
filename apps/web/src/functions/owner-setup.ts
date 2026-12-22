import {
  getAppBaseUrl,
  getConfiguredAdminEmails,
  sendAppEmail,
} from "@reluxury/auth/mail";
import {
  getPermissionsForRole,
  STAFF_PERMISSIONS,
} from "@reluxury/auth/permissions";
import { createDb } from "@reluxury/db";
import {
  ownerSetupTokens,
  session as authSession,
  staffMembers,
  user,
} from "@reluxury/db/schema";
import { EMAIL_FROM, ownerSetupHtml } from "@reluxury/transactional";
import { createServerFn } from "@tanstack/react-start";
import { and, eq, isNull, ne } from "drizzle-orm";
import { z } from "zod";

import { auditAction } from "@/lib/audit";
import { requireDb } from "@/lib/db";
import type { SessionWithStaff } from "@/lib/staff-auth";
import { authMiddleware } from "@/middleware/auth";

const OWNER_SETUP_TTL_MS = 30 * 60 * 1000;

interface SessionWithToken {
  session?: { token?: string } | null;
  staff?: SessionWithStaff["staff"];
  user: SessionWithStaff["user"];
}

function toHex(buffer: ArrayBuffer): string {
  return [...new Uint8Array(buffer)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

async function hashToken(token: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(token)
  );
  return toHex(digest);
}

function generateToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCodePoint(byte);
  }
  return btoa(binary)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

async function revokeOtherSessions(
  db: ReturnType<typeof requireDb>,
  userId: string,
  keepToken?: string
): Promise<void> {
  const where = keepToken
    ? and(eq(authSession.userId, userId), ne(authSession.token, keepToken))
    : eq(authSession.userId, userId);
  await db.delete(authSession).where(where);
}

export const requestOwnerSetup = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .handler(async ({ context }) => {
    const session = context.session as SessionWithToken | null;
    if (!session?.user) {
      throw new Error("Unauthorized");
    }
    if (session.user.banned === true) {
      throw new Error("Unauthorized");
    }
    if (session.user.emailVerified !== true) {
      throw new Error(
        "Verify your email address before requesting owner access"
      );
    }
    const email = session.user.email.toLowerCase();
    const configured = getConfiguredAdminEmails();
    if (!configured.includes(email)) {
      // Generic response: do not reveal whether an inbox is configured.
      return { requested: true };
    }

    const db = requireDb(createDb());
    const existingStaff = await db.query.staffMembers.findFirst({
      where: eq(staffMembers.userId, session.user.id),
    });
    if (existingStaff?.isActive && existingStaff.role === "owner") {
      return { alreadyOwner: true, requested: true };
    }

    await db
      .update(ownerSetupTokens)
      .set({ consumedAt: new Date() })
      .where(
        and(
          eq(ownerSetupTokens.email, email),
          isNull(ownerSetupTokens.consumedAt)
        )
      );

    const token = generateToken();
    const tokenHash = await hashToken(token);
    await db.insert(ownerSetupTokens).values({
      email,
      expiresAt: new Date(Date.now() + OWNER_SETUP_TTL_MS),
      id: crypto.randomUUID(),
      tokenHash,
    });

    const url = `${getAppBaseUrl()}/owner-setup?token=${encodeURIComponent(token)}`;
    const result = await sendAppEmail({
      from: EMAIL_FROM.noreply,
      html: ownerSetupHtml({ url }),
      kind: "auth.owner_setup",
      subject: "Verify ReLUXURY owner access",
      to: email,
    });
    if (!result.ok) {
      throw new Error("Could not send owner verification email");
    }
    await auditAction({
      action: "owner.setup_requested",
      actorUserId: session.user.id,
      details: { email },
      entityType: "user",
    });
    return { requested: true };
  });

export const acceptOwnerSetup = createServerFn({ method: "POST" })
  .inputValidator(z.string().min(1))
  .middleware([authMiddleware])
  .handler(async ({ context, data: token }) => {
    const session = context.session as SessionWithToken | null;
    if (!session?.user) {
      throw new Error("Unauthorized");
    }
    if (session.user.banned === true) {
      throw new Error("Unauthorized");
    }
    if (session.user.emailVerified !== true) {
      throw new Error(
        "Verify your email address before accepting owner access"
      );
    }
    const email = session.user.email.toLowerCase();
    const configured = getConfiguredAdminEmails();
    if (!configured.includes(email)) {
      throw new Error("This owner verification link is invalid or has expired");
    }

    const db = requireDb(createDb());
    const tokenHash = await hashToken(token);
    const tokenRow = await db.query.ownerSetupTokens.findFirst({
      where: eq(ownerSetupTokens.tokenHash, tokenHash),
    });
    if (!tokenRow || tokenRow.email !== email) {
      throw new Error("This owner verification link is invalid or has expired");
    }
    if (tokenRow.consumedAt) {
      throw new Error("This owner verification link has already been used");
    }
    if (new Date(tokenRow.expiresAt).getTime() < Date.now()) {
      throw new Error("This owner verification link has expired");
    }

    const permissions = JSON.stringify(
      getPermissionsForRole("owner").filter((permission) =>
        (STAFF_PERMISSIONS as readonly string[]).includes(permission)
      )
    );
    const existingStaff = await db.query.staffMembers.findFirst({
      where: eq(staffMembers.userId, session.user.id),
    });
    if (existingStaff) {
      await db
        .update(staffMembers)
        .set({ isActive: true, permissions, role: "owner" })
        .where(eq(staffMembers.id, existingStaff.id));
    } else {
      await db.insert(staffMembers).values({
        id: crypto.randomUUID(),
        invitedBy: null,
        isActive: true,
        permissions,
        role: "owner",
        title: null,
        userId: session.user.id,
      });
    }

    await db
      .update(user)
      .set({ emailVerified: true, role: "admin" })
      .where(eq(user.id, session.user.id));
    const now = new Date();
    await db
      .update(ownerSetupTokens)
      .set({ consumedAt: now })
      .where(
        and(
          eq(ownerSetupTokens.email, email),
          isNull(ownerSetupTokens.consumedAt)
        )
      );
    await revokeOtherSessions(db, session.user.id, session.session?.token);

    await auditAction({
      action: "owner.setup_completed",
      actorUserId: session.user.id,
      details: { email },
      entityId: session.user.id,
      entityType: "user",
    });
    return { success: true };
  });
