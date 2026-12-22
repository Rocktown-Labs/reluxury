import { createFileRoute, redirect } from "@tanstack/react-router";
import { z } from "zod";

import PasswordlessAuthForm from "@/components/passwordless-auth-form";
import { getUser } from "@/functions/get-user";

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

function getSafeRedirect(
  redirectParam: string | undefined
): string | undefined {
  if (
    !redirectParam ||
    !redirectParam.startsWith("/") ||
    redirectParam.startsWith("//") ||
    redirectParam.includes("\\") ||
    // oxlint-disable-next-line no-control-regex -- reject control characters in redirects
    /[\u0000-\u001F\u007F]/.test(redirectParam)
  ) {
    return undefined;
  }
  try {
    const url = new URL(redirectParam, "https://reluxury.local");
    if (url.origin !== "https://reluxury.local") {
      return undefined;
    }
    if (url.pathname === "/login") {
      return undefined;
    }
    return `${url.pathname}${url.search}${url.hash}`;
  } catch {
    return undefined;
  }
}

function RouteComponent() {
  const { redirect: redirectParam } = Route.useSearch();
  return <PasswordlessAuthForm redirectTo={getSafeRedirect(redirectParam)} />;
}
