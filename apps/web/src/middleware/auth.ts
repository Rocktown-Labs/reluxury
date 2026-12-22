import { createAuth } from "@reluxury/auth";
import { parseStaffPermissions } from "@reluxury/auth/permissions";
import type { StaffContext } from "@reluxury/auth/permissions";
import { createDb } from "@reluxury/db";
import { staffMembers } from "@reluxury/db/schema";
import { createMiddleware } from "@tanstack/react-start";
import { eq, and } from "drizzle-orm";

export const authMiddleware = createMiddleware()
  .client(async ({ next }) => next())
  .server(async ({ next, request }) => {
    let session = await createAuth().api.getSession({
      headers: request.headers,
    });
    if (session?.user && session.user.banned === true) {
      session = null;
    }
    let staff: StaffContext | null = null;
    if (session?.user) {
      try {
        const db = createDb();
        const row = await db.query.staffMembers.findFirst({
          where: and(
            eq(staffMembers.userId, session.user.id),
            eq(staffMembers.isActive, true)
          ),
        });
        if (row) {
          staff = {
            id: row.id,
            isActive: row.isActive,
            permissions: parseStaffPermissions(row.permissions),
            role: row.role as StaffContext["role"],
            title: row.title,
          };
        }
      } catch {
        staff = null;
      }
    }
    return next({
      context: { session: session ? { ...session, staff } : session },
    });
  });
