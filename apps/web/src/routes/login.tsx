import { createFileRoute, redirect } from "@tanstack/react-router";
import { z } from "zod";

import PasswordlessAuthForm from "@/components/passwordless-auth-form";
import { getUser } from "@/functions/get-user";
import { getSafeRedirect } from "@/lib/safe-redirect";

const searchSchema = z.object({
  redirect: z.string().optional(),
});

export const Route = createFileRoute("/login")({
  beforeLoad: async ({ search }) => {
    const redirectTo = getSafeRedirect(search.redirect);
    let session: Awaited<ReturnType<typeof getUser>> | null = null;
    try {
      session = await getUser();
    } catch {
      session = null;
    }
    if (!session) {
      return;
    }
    if (redirectTo) {
      throw redirect({ href: redirectTo });
    }
    const staffRole = session.staff?.isActive ? session.staff.role : null;
    throw redirect({ to: staffRole ? "/admin" : "/dashboard" });
  },
  component: RouteComponent,
  validateSearch: searchSchema,
});

function RouteComponent() {
  const { redirect: redirectParam } = Route.useSearch();
  return <PasswordlessAuthForm redirectTo={getSafeRedirect(redirectParam)} />;
}
