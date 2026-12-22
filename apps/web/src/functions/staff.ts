import { getAppBaseUrl, sendAppEmail } from "@reluxury/auth/mail";
import {
  getPermissionsForRole,
  isValidPermission,
  isValidRole,
} from "@reluxury/auth/permissions";
import type { StaffRole } from "@reluxury/auth/permissions";
import { createDb, readBusinessContact } from "@reluxury/db";
import {
  staffMembers,
  staffInvitations,
  auditLog,
  session as authSession,
  shifts,
  storeSettings,
  user,
} from "@reluxury/db/schema";
import {
  EMAIL_FROM,
  shiftReminderHtml,
  staffInvitationHtml,
} from "@reluxury/transactional";
import { createServerFn } from "@tanstack/react-start";
import { eq, and, desc, gte, asc, ne } from "drizzle-orm";
import { z } from "zod";

import { auditAction } from "@/lib/audit";
import { requireDb } from "@/lib/db";
import type { AppDb } from "@/lib/db";
import { centralDayKey, centralTime } from "@/lib/shifts";
import {
  assertCanAssignStaffRole,
  isFullAccess,
  requireStaffPermission,
} from "@/lib/staff-auth";
import type { SessionWithStaff } from "@/lib/staff-auth";
import { authMiddleware } from "@/middleware/auth";

const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

function inviteUrl(token: string): string {
  return `${getAppBaseUrl()}/accept-invite?token=${encodeURIComponent(token)}`;
}

async function revokeUserSessions(
  db: AppDb,
  userId: string,
  keepToken?: string
): Promise<void> {
  const where = keepToken
    ? and(eq(authSession.userId, userId), ne(authSession.token, keepToken))
    : eq(authSession.userId, userId);
  await db.delete(authSession).where(where);
}

async function setUserRole(
  db: AppDb,
  userId: string,
  role: "admin" | "customer"
): Promise<void> {
  await db.update(user).set({ role }).where(eq(user.id, userId));
}

async function countActiveOwners(
  db: AppDb,
  excludeUserId?: string
): Promise<number> {
  const owners = await db.query.staffMembers.findMany({
    where: and(eq(staffMembers.role, "owner"), eq(staffMembers.isActive, true)),
  });
  return owners.filter((row) => row.userId !== excludeUserId).length;
}

export const adminGetMyStaffContext = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .handler(async ({ context }) => {
    const session = context.session as SessionWithStaff | null;
    if (!session) {
      return { isFullAdmin: false, staff: null };
    }
    return {
      isFullAdmin: isFullAccess(session),
      staff: session.staff ?? null,
    };
  });

export const adminGetStaffList = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .handler(async ({ context }) => {
    requireStaffPermission(context, "staff.manage");
    const db = createDb();
    const [members, invitations] = await Promise.all([
      db.query.staffMembers.findMany({
        orderBy: [desc(staffMembers.createdAt)],
        with: { user: true },
      }),
      db.query.staffInvitations.findMany({
        orderBy: [desc(staffInvitations.createdAt)],
      }),
    ]);
    return { invitations, members };
  });

const inviteInput = z.object({
  email: z.string().email(),
  name: z.string().min(1),
  permissions: z.array(z.string()).optional(),
  role: z.string(),
});

export const adminInviteStaff = createServerFn({ method: "POST" })
  .inputValidator(inviteInput)
  .middleware([authMiddleware])
  .handler(async ({ context, data }) => {
    requireStaffPermission(context, "staff.manage");
    if (!isValidRole(data.role)) {
      throw new Error("Invalid role");
    }
    assertCanAssignStaffRole(context.session, data.role);
    const permissions = (
      data.permissions ?? getPermissionsForRole(data.role)
    ).filter(isValidPermission);
    const email = data.email.trim().toLowerCase();
    const db = requireDb(createDb());
    const existingUser = await db.query.user.findFirst({
      where: eq(user.email, email),
    });
    if (existingUser?.banned) {
      throw new Error("This email belongs to a suspended account");
    }
    if (existingUser) {
      const activeMember = await db.query.staffMembers.findFirst({
        where: and(
          eq(staffMembers.userId, existingUser.id),
          eq(staffMembers.isActive, true)
        ),
      });
      if (activeMember) {
        throw new Error("This email already belongs to an active staff member");
      }
    }
    // Only one live invitation per inbox.
    await db
      .update(staffInvitations)
      .set({ status: "revoked" })
      .where(
        and(
          eq(staffInvitations.email, email),
          eq(staffInvitations.status, "pending")
        )
      );
    const token = crypto.randomUUID();
    const id = crypto.randomUUID();
    await db.insert(staffInvitations).values({
      email,
      expiresAt: new Date(Date.now() + INVITE_TTL_MS),
      id,
      invitedBy: context.session?.user.id ?? "",
      name: data.name,
      permissions: JSON.stringify(permissions),
      role: data.role,
      status: "pending",
      token,
    });
    await auditAction({
      action: "staff.invited",
      actorUserId: context.session?.user.id,
      details: { email, role: data.role },
      entityId: id,
      entityType: "staff_invitation",
    });
    try {
      const result = await sendAppEmail({
        from: EMAIL_FROM.noreply,
        html: staffInvitationHtml({
          inviteUrl: inviteUrl(token),
          inviterName: context.session?.user.name ?? "ReLUXURY",
          roleTitle: data.role,
        }),
        kind: "staff.invite",
        subject: "You're invited to the ReLUXURY team",
        to: email,
      });
      if (!result.ok) {
        console.error("Staff invite email failed", result.error);
      }
    } catch (error) {
      console.error("Staff invite email failed", error);
    }
    return { id, success: true };
  });

interface StaffUpdateInput {
  isActive?: boolean;
  permissions?: string[];
  role?: string;
  title?: string | null;
}

function buildStaffUpdate(
  data: StaffUpdateInput,
  currentRole: string
): {
  nextRole: StaffRole;
  update: Partial<typeof staffMembers.$inferInsert>;
} {
  const nextRole = (data.role ?? currentRole) as StaffRole;
  const update: Partial<typeof staffMembers.$inferInsert> = {};
  if (data.role) {
    update.role = nextRole;
    update.permissions = JSON.stringify(
      (data.permissions ?? getPermissionsForRole(nextRole)).filter(
        isValidPermission
      )
    );
  } else if (data.permissions) {
    update.permissions = JSON.stringify(
      data.permissions.filter(isValidPermission)
    );
  }
  if (data.isActive !== undefined) {
    update.isActive = data.isActive;
  }
  if (data.title !== undefined) {
    update.title = data.title;
  }
  return { nextRole, update };
}

export const adminUpdateStaff = createServerFn({ method: "POST" })
  .inputValidator(
    z.object({
      id: z.string(),
      isActive: z.boolean().optional(),
      permissions: z.array(z.string()).optional(),
      role: z.string().optional(),
      title: z.string().nullable().optional(),
    })
  )
  .middleware([authMiddleware])
  .handler(async ({ context, data }) => {
    requireStaffPermission(context, "staff.manage");
    const db = requireDb(createDb());
    const member = await db.query.staffMembers.findFirst({
      where: eq(staffMembers.id, data.id),
    });
    if (!member) {
      throw new Error("Staff member not found");
    }
    if (member.userId === context.session?.user.id) {
      throw new Error("You cannot change your own role or status");
    }
    if (data.role && !isValidRole(data.role)) {
      throw new Error("Invalid role");
    }
    if (data.role && data.role !== member.role) {
      assertCanAssignStaffRole(context.session, data.role as StaffRole);
    }
    const { nextRole, update } = buildStaffUpdate(data, member.role);
    const nextActive = data.isActive ?? member.isActive;
    if (member.role === "owner" && (!nextActive || nextRole !== "owner")) {
      const remaining = await countActiveOwners(db, member.userId);
      if (remaining === 0) {
        throw new Error("Cannot remove the last active owner");
      }
    }
    await db
      .update(staffMembers)
      .set(update)
      .where(eq(staffMembers.id, data.id));
    const fullAccess =
      nextActive && (nextRole === "owner" || nextRole === "admin");
    await setUserRole(db, member.userId, fullAccess ? "admin" : "customer");
    if (!nextActive) {
      await revokeUserSessions(db, member.userId);
    }
    await auditAction({
      action: "staff.updated",
      actorUserId: context.session?.user.id,
      details: { role: nextRole, userId: member.userId },
      entityId: data.id,
      entityType: "staff_member",
    });
    return { success: true };
  });

export const adminRemoveStaff = createServerFn({ method: "POST" })
  .inputValidator(z.string())
  .middleware([authMiddleware])
  .handler(async ({ context, data: id }) => {
    requireStaffPermission(context, "staff.manage");
    const db = requireDb(createDb());
    const member = await db.query.staffMembers.findFirst({
      where: eq(staffMembers.id, id),
    });
    if (!member) {
      throw new Error("Staff member not found");
    }
    if (member.userId === context.session?.user.id) {
      throw new Error("You cannot remove yourself");
    }
    if (member.role === "owner") {
      const remaining = await countActiveOwners(db, member.userId);
      if (remaining === 0) {
        throw new Error("Cannot remove the last active owner");
      }
    }
    await db
      .update(staffMembers)
      .set({ isActive: false })
      .where(eq(staffMembers.id, id));
    await setUserRole(db, member.userId, "customer");
    await revokeUserSessions(db, member.userId);
    await auditAction({
      action: "staff.removed",
      actorUserId: context.session?.user.id,
      details: { userId: member.userId },
      entityId: id,
      entityType: "staff_member",
    });
    return { success: true };
  });

export const adminResendInvite = createServerFn({ method: "POST" })
  .inputValidator(z.string())
  .middleware([authMiddleware])
  .handler(async ({ context, data: id }) => {
    requireStaffPermission(context, "staff.manage");
    const db = requireDb(createDb());
    const invite = await db.query.staffInvitations.findFirst({
      where: eq(staffInvitations.id, id),
    });
    if (!invite || invite.status !== "pending") {
      throw new Error("Invitation not found or no longer pending");
    }
    if (isValidRole(invite.role)) {
      assertCanAssignStaffRole(context.session, invite.role);
    }
    if (new Date(invite.expiresAt).getTime() < Date.now()) {
      await db
        .update(staffInvitations)
        .set({ status: "expired" })
        .where(eq(staffInvitations.id, invite.id));
      throw new Error("Invitation has expired");
    }
    const result = await sendAppEmail({
      from: EMAIL_FROM.noreply,
      html: staffInvitationHtml({
        inviteUrl: inviteUrl(invite.token),
        inviterName: context.session?.user.name ?? "ReLUXURY",
        roleTitle: invite.role,
      }),
      kind: "staff.invite_reminder",
      subject: "Reminder: you're invited to the ReLUXURY team",
      to: invite.email,
    });
    if (!result.ok) {
      throw new Error("Could not send invitation email");
    }
    return { success: true };
  });

export const adminRevokeInvite = createServerFn({ method: "POST" })
  .inputValidator(z.string())
  .middleware([authMiddleware])
  .handler(async ({ context, data: id }) => {
    requireStaffPermission(context, "staff.manage");
    const db = requireDb(createDb());
    await db
      .update(staffInvitations)
      .set({ status: "revoked" })
      .where(eq(staffInvitations.id, id));
    await auditAction({
      action: "staff.invite_revoked",
      actorUserId: context.session?.user.id,
      entityId: id,
      entityType: "staff_invitation",
    });
    return { success: true };
  });

export const acceptStaffInvite = createServerFn({ method: "POST" })
  .inputValidator(z.string())
  .middleware([authMiddleware])
  .handler(async ({ context, data: token }) => {
    if (!context.session) {
      throw new Error("Unauthorized");
    }
    if (context.session.user.banned === true) {
      throw new Error("Unauthorized");
    }
    const db = requireDb(createDb());
    const invite = await db.query.staffInvitations.findFirst({
      where: eq(staffInvitations.token, token),
    });
    if (!invite || invite.status !== "pending") {
      throw new Error("Invitation is invalid or no longer pending");
    }
    if (new Date(invite.expiresAt).getTime() < Date.now()) {
      await db
        .update(staffInvitations)
        .set({ status: "expired" })
        .where(eq(staffInvitations.id, invite.id));
      throw new Error("Invitation has expired");
    }
    if (
      invite.email.toLowerCase() !== context.session.user.email.toLowerCase()
    ) {
      throw new Error("This invitation was sent to a different email address");
    }
    // Require a verified inbox so a pre-registered account cannot claim an
    // invitation addressed to someone else.
    if (context.session.user.emailVerified !== true) {
      throw new Error(
        "Verify your email address before accepting this invitation"
      );
    }
    const existing = await db.query.staffMembers.findFirst({
      where: eq(staffMembers.userId, context.session.user.id),
    });
    if (existing?.isActive) {
      throw new Error("You are already an active staff member");
    }
    if (existing) {
      await db
        .update(staffMembers)
        .set({
          invitedBy: invite.invitedBy,
          isActive: true,
          permissions: invite.permissions,
          role: invite.role as StaffRole,
        })
        .where(eq(staffMembers.id, existing.id));
    } else {
      await db.insert(staffMembers).values({
        id: crypto.randomUUID(),
        invitedBy: invite.invitedBy,
        isActive: true,
        permissions: invite.permissions,
        role: invite.role as StaffRole,
        title: null,
        userId: context.session.user.id,
      });
    }
    const fullAccess = invite.role === "owner" || invite.role === "admin";
    await setUserRole(
      db,
      context.session.user.id,
      fullAccess ? "admin" : "customer"
    );
    await db
      .update(staffInvitations)
      .set({ status: "accepted" })
      .where(eq(staffInvitations.id, invite.id));
    // Drop any other sessions that predate the role grant.
    const sessionToken = (
      context.session as unknown as { session?: { token?: string } }
    )?.session?.token;
    await revokeUserSessions(db, context.session.user.id, sessionToken);
    await auditAction({
      action: "staff.invite_accepted",
      actorUserId: context.session.user.id,
      entityId: invite.id,
      entityType: "staff_invitation",
    });
    return { success: true };
  });

export const adminSetUserBanned = createServerFn({ method: "POST" })
  .inputValidator(
    z.object({
      banned: z.boolean(),
      email: z.string().email(),
      reason: z.string().optional(),
    })
  )
  .middleware([authMiddleware])
  .handler(async ({ context, data }) => {
    requireStaffPermission(context, "staff.manage");
    const db = requireDb(createDb());
    const target = await db.query.user.findFirst({
      where: eq(user.email, data.email.toLowerCase()),
    });
    if (!target) {
      throw new Error("User not found");
    }
    if (target.id === context.session?.user.id) {
      throw new Error("You cannot ban yourself");
    }
    if (data.banned) {
      const member = await db.query.staffMembers.findFirst({
        where: eq(staffMembers.userId, target.id),
      });
      if (member?.isActive) {
        if (member.role === "owner") {
          const remaining = await countActiveOwners(db, target.id);
          if (remaining === 0) {
            throw new Error("Cannot ban the last active owner");
          }
        }
        await db
          .update(staffMembers)
          .set({ isActive: false })
          .where(eq(staffMembers.id, member.id));
      }
      await setUserRole(db, target.id, "customer");
    }
    await db
      .update(user)
      .set({
        banExpires: null,
        banReason: data.banned ? (data.reason ?? "Disabled by staff") : null,
        banned: data.banned,
      })
      .where(eq(user.id, target.id));
    if (data.banned) {
      await revokeUserSessions(db, target.id);
    }
    await auditAction({
      action: data.banned ? "user.banned" : "user.unbanned",
      actorUserId: context.session?.user.id,
      details: { email: data.email },
      entityId: target.id,
      entityType: "user",
    });
    return { success: true };
  });

export const adminGetAuditLog = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .handler(async ({ context }) => {
    requireStaffPermission(context, "audit.view");
    const db = createDb();
    return db.query.auditLog.findMany({
      limit: 100,
      orderBy: [desc(auditLog.createdAt)],
      with: { actor: true },
    });
  });

// Shifts / scheduling (P4)

const shiftInput = z.object({
  endAt: z.string().datetime(),
  notes: z.string().optional(),
  position: z.string().optional(),
  staffId: z.string(),
  startAt: z.string().datetime(),
  status: z
    .enum(["scheduled", "confirmed", "completed", "cancelled", "no_show"])
    .optional(),
});

export const adminGetShifts = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .handler(async ({ context }) => {
    requireStaffPermission(context, "schedule.manage");
    const db = requireDb(createDb());
    const [allShifts, members] = await Promise.all([
      db.query.shifts.findMany({
        orderBy: [asc(shifts.startAt)],
        with: { staff: { with: { user: true } } },
      }),
      db.query.staffMembers.findMany({
        orderBy: [desc(staffMembers.createdAt)],
        with: { user: true },
      }),
    ]);
    return {
      assignable: members
        .filter((member) => member.isActive && member.userId)
        .map((member) => ({
          alias: member.alias,
          id: member.id,
          name: member.user?.name ?? member.alias ?? "Staff",
          role: member.role,
        })),
      shifts: allShifts,
    };
  });

export const getMyShifts = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .handler(async ({ context }) => {
    if (!context.session) {
      throw new Error("Unauthorized");
    }
    const staffId = context.session.staff?.id ?? null;
    if (!staffId) {
      return [];
    }
    const db = requireDb(createDb());
    return db.query.shifts.findMany({
      orderBy: [asc(shifts.startAt)],
      where: and(eq(shifts.staffId, staffId), gte(shifts.startAt, new Date())),
    });
  });

export const adminCreateShift = createServerFn({ method: "POST" })
  .inputValidator(shiftInput)
  .middleware([authMiddleware])
  .handler(async ({ context, data }) => {
    requireStaffPermission(context, "schedule.manage");
    if (new Date(data.endAt).getTime() <= new Date(data.startAt).getTime()) {
      throw new Error("Shift end must be after shift start");
    }
    const db = requireDb(createDb());
    const id = crypto.randomUUID();
    await db.insert(shifts).values({
      createdBy: context.session?.user.id ?? null,
      endAt: new Date(data.endAt),
      id,
      notes: data.notes ?? null,
      position: data.position ?? null,
      staffId: data.staffId,
      startAt: new Date(data.startAt),
      status: data.status ?? "scheduled",
    });
    await auditAction({
      action: "shift.created",
      actorUserId: context.session?.user.id,
      entityId: id,
      entityType: "shift",
    });
    return { id };
  });

export const adminUpdateShift = createServerFn({ method: "POST" })
  .inputValidator(
    z.object({
      endAt: z.string().datetime().optional(),
      id: z.string(),
      notes: z.string().optional().nullable(),
      position: z.string().optional().nullable(),
      staffId: z.string().optional(),
      startAt: z.string().datetime().optional(),
      status: z
        .enum(["scheduled", "confirmed", "completed", "cancelled", "no_show"])
        .optional(),
    })
  )
  .middleware([authMiddleware])
  .handler(async ({ context, data }) => {
    requireStaffPermission(context, "schedule.manage");
    const db = requireDb(createDb());
    const { id, ...update } = data;
    if (
      update.startAt &&
      update.endAt &&
      new Date(update.endAt).getTime() <= new Date(update.startAt).getTime()
    ) {
      throw new Error("Shift end must be after shift start");
    }
    await db
      .update(shifts)
      .set({
        ...update,
        endAt: update.endAt ? new Date(update.endAt) : undefined,
        startAt: update.startAt ? new Date(update.startAt) : undefined,
      })
      .where(eq(shifts.id, id));
    await auditAction({
      action: "shift.updated",
      actorUserId: context.session?.user.id,
      entityId: id,
      entityType: "shift",
    });
    return { success: true };
  });

export const adminDeleteShift = createServerFn({ method: "POST" })
  .inputValidator(z.string())
  .middleware([authMiddleware])
  .handler(async ({ context, data: id }) => {
    requireStaffPermission(context, "schedule.manage");
    const db = requireDb(createDb());
    await db.delete(shifts).where(eq(shifts.id, id));
    await auditAction({
      action: "shift.deleted",
      actorUserId: context.session?.user.id,
      entityId: id,
      entityType: "shift",
    });
    return { success: true };
  });

const SHIFT_REMINDER_LOG_KEY = "shift_reminder_log";

interface ShiftWithStaff {
  endAt: Date;
  id: string;
  position: string | null;
  staff?: {
    alias: string | null;
    user?: { email: string; name: string | null } | null;
  } | null;
  startAt: Date;
}

async function sendShiftReminderEmail(
  business: Awaited<ReturnType<typeof readBusinessContact>>,
  shift: ShiftWithStaff
): Promise<boolean> {
  const email = shift.staff?.user?.email;
  if (!email) {
    return false;
  }
  const name = shift.staff?.alias || shift.staff?.user?.name || "there";
  try {
    const result = await sendAppEmail({
      from: EMAIL_FROM.noreply,
      html: shiftReminderHtml({
        business,
        endAt: centralTime(shift.endAt),
        position: shift.position,
        staffName: name,
        startAt: centralTime(shift.startAt),
      }),
      kind: "staff.shift_reminder",
      subject: "Your ReLUXURY shift today",
      to: email,
    });
    if (!result.ok) {
      console.error("Shift reminder failed", result.error);
      return false;
    }
    return true;
  } catch (error) {
    console.error("Shift reminder failed", error);
    return false;
  }
}

function isReminderCandidate(
  shift: { id: string; startAt: Date; status: string },
  sentIds: Set<string>,
  todayKey: string
): boolean {
  if (shift.status !== "scheduled" && shift.status !== "confirmed") {
    return false;
  }
  if (centralDayKey(shift.startAt) !== todayKey) {
    return false;
  }
  return !sentIds.has(shift.id);
}

export const adminSendShiftReminders = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .handler(async ({ context }) => {
    requireStaffPermission(context, "schedule.manage");
    const db = requireDb(createDb());
    const todayKey = centralDayKey(new Date());
    const logRow = await db.query.storeSettings.findFirst({
      where: eq(storeSettings.key, SHIFT_REMINDER_LOG_KEY),
    });
    let logged: { date?: string; ids?: string[] } = {};
    try {
      logged = logRow?.value ? JSON.parse(logRow.value) : {};
    } catch {
      logged = {};
    }
    const sentIds = new Set(
      logged.date === todayKey && Array.isArray(logged.ids) ? logged.ids : []
    );
    const upcoming = await db.query.shifts.findMany({
      orderBy: [asc(shifts.startAt)],
      where: gte(shifts.startAt, new Date(Date.now() - 24 * 60 * 60 * 1000)),
      with: { staff: { with: { user: true } } },
    });
    const business = await readBusinessContact();
    let sent = 0;
    const failed: string[] = [];
    for (const shift of upcoming) {
      if (!isReminderCandidate(shift, sentIds, todayKey)) {
        continue;
      }
      if (!shift.staff?.user?.email) {
        continue;
      }
      const delivered = await sendShiftReminderEmail(business, shift);
      if (delivered) {
        sentIds.add(shift.id);
        sent += 1;
      } else {
        failed.push(shift.id);
      }
    }
    const value = JSON.stringify({ date: todayKey, ids: [...sentIds] });
    if (logRow) {
      await db
        .update(storeSettings)
        .set({ value })
        .where(eq(storeSettings.key, SHIFT_REMINDER_LOG_KEY));
    } else {
      await db.insert(storeSettings).values({
        id: crypto.randomUUID(),
        key: SHIFT_REMINDER_LOG_KEY,
        value,
      });
    }
    return { failed, sent };
  });
