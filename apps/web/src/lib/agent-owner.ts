/**
 * Only the store owner's account can connect, use, list or disconnect an AI
 * agent. Admins and other staff cannot, so making someone an admin later
 * does not hand them the owner's agent access.
 */
export function canUseAgent(
  staff: { isActive?: boolean; role?: string } | null | undefined
): boolean {
  return staff?.isActive === true && staff.role === "owner";
}
