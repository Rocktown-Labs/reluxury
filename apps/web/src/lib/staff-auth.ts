import { hasPermission } from "@reluxury/auth/permissions";
import type {
  StaffContext,
  StaffPermission,
  StaffRole,
} from "@reluxury/auth/permissions";

export interface StaffSession {
  staff?: StaffContext | null;
  user: {
    banned?: boolean | null;
    emailVerified?: boolean | null;
    role?: string | null;
  };
}

export interface SessionWithStaff {
  staff?: StaffContext | null;
  user: {
    banned?: boolean | null;
    email: string;
    emailVerified?: boolean | null;
    id: string;
    name: string;
    role?: string | null;
  };
}

export function hasActiveStaff(
  session: StaffSession | null | undefined
): boolean {
  return Boolean(session?.staff?.isActive);
}

export function isFullAccess(session: StaffSession | null): boolean {
  if (!session || session.user.banned === true) {
    return false;
  }
  const { staff } = session;
  if (!staff?.isActive) {
    return false;
  }
  return staff.role === "owner" || staff.role === "admin";
}

export function requireStaffPermission(
  context: { session: StaffSession | null },
  permission: StaffPermission
) {
  if (!context.session) {
    throw new Error("Unauthorized");
  }
  if (context.session.user.banned === true) {
    throw new Error("Unauthorized");
  }
  if (isFullAccess(context.session)) {
    return;
  }
  const { staff } = context.session;
  if (!staff?.isActive) {
    throw new Error("Forbidden: staff access is not active");
  }
  if (!hasPermission(staff, permission)) {
    throw new Error(`Forbidden: missing ${permission} permission`);
  }
}

/**
 * Least-privilege guard for assigning staff roles. Only active owners may
 * grant owner access; only active owners/admins may grant admin access.
 * Other staff with `staff.manage` may still manage non-privileged roles.
 */
export function assertCanAssignStaffRole(
  session: StaffSession | null,
  targetRole: StaffRole
): void {
  if (!session || session.user.banned === true || !session.staff?.isActive) {
    throw new Error("Unauthorized");
  }
  if (!isFullAccess(session) && !hasPermission(session.staff, "staff.manage")) {
    throw new Error("Forbidden: missing staff.manage permission");
  }
  const actorRole = session.staff.role;
  if (targetRole === "owner" && actorRole !== "owner") {
    throw new Error("Forbidden: only an owner can grant owner access");
  }
  if (
    targetRole === "admin" &&
    actorRole !== "owner" &&
    actorRole !== "admin"
  ) {
    throw new Error("Forbidden: only an owner or admin can grant admin access");
  }
}
