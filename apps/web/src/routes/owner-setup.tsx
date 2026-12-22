import { Button } from "@reluxury/ui/components/button";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { toast } from "sonner";
import { z } from "zod";

import { acceptOwnerSetup, requestOwnerSetup } from "@/functions/owner-setup";
import { authClient } from "@/lib/auth-client";

const searchSchema = z.object({
  token: z.string().optional(),
});

export const Route = createFileRoute("/owner-setup")({
  component: RouteComponent,
  validateSearch: searchSchema,
});

function RouteComponent() {
  const navigate = useNavigate();
  const { token } = Route.useSearch();
  const { data: session, isPending } = authClient.useSession();
  const [isSending, setIsSending] = useState(false);
  const [isAccepting, setIsAccepting] = useState(false);
  const [requested, setRequested] = useState(false);

  const handleRequest = async () => {
    setIsSending(true);
    try {
      await requestOwnerSetup();
      setRequested(true);
      toast.success(
        "If this inbox is configured for owner access, a verification link has been sent"
      );
    } catch (error) {
      toast.error(
        error instanceof Error
          ? error.message
          : "Could not request owner verification"
      );
    } finally {
      setIsSending(false);
    }
  };

  const handleResendVerification = async () => {
    if (!session?.user.email) {
      return;
    }
    const { error } = await authClient.sendVerificationEmail({
      callbackURL: "/owner-setup",
      email: session.user.email,
    });
    if (error) {
      toast.error(error.message || "Could not send verification email");
      return;
    }
    toast.success("Verification email sent — check your inbox");
  };

  const handleAccept = async () => {
    if (!token) {
      toast.error("This owner verification link is missing its token");
      return;
    }
    setIsAccepting(true);
    try {
      await acceptOwnerSetup({ data: token });
      toast.success("Owner access activated");
      await navigate({ to: "/admin" });
    } catch (error) {
      toast.error(
        error instanceof Error
          ? error.message
          : "Could not activate owner access"
      );
    } finally {
      setIsAccepting(false);
    }
  };

  if (isPending) {
    return (
      <div className="mx-auto mt-10 w-full max-w-md p-6 text-center text-muted-foreground">
        Loading...
      </div>
    );
  }

  if (!session) {
    const redirectPath = token
      ? `/owner-setup?token=${encodeURIComponent(token)}`
      : "/owner-setup";
    return (
      <div className="mx-auto mt-10 w-full max-w-md space-y-4 p-6 text-center">
        <h1 className="text-3xl font-bold">Owner Setup</h1>
        <p className="text-sm text-muted-foreground">
          Sign in with the configured owner inbox first, then continue this
          verification link.
        </p>
        <Link search={{ redirect: redirectPath }} to="/login">
          <Button className="w-full">Go to Sign In</Button>
        </Link>
      </div>
    );
  }

  if (token) {
    return (
      <div className="mx-auto mt-10 w-full max-w-md space-y-4 p-6 text-center">
        <h1 className="text-3xl font-bold">Verify Owner Access</h1>
        <p className="text-sm text-muted-foreground">
          Signed in as {session.user.email}. Confirm this one-time link to
          activate owner access for that inbox.
        </p>
        <Button
          className="w-full"
          disabled={isAccepting}
          onClick={handleAccept}
        >
          {isAccepting ? "Activating..." : "Activate Owner Access"}
        </Button>
      </div>
    );
  }

  if (session.user.emailVerified !== true) {
    return (
      <div className="mx-auto mt-10 w-full max-w-md space-y-4 p-6 text-center">
        <h1 className="text-3xl font-bold">Verify Your Email First</h1>
        <p className="text-sm text-muted-foreground">
          Owner access requires a verified inbox. Verify {session.user.email}{" "}
          before requesting owner setup.
        </p>
        <Button className="w-full" onClick={handleResendVerification}>
          Resend verification email
        </Button>
      </div>
    );
  }

  return (
    <div className="mx-auto mt-10 w-full max-w-md space-y-4 p-6 text-center">
      <h1 className="text-3xl font-bold">Owner Setup</h1>
      <p className="text-sm text-muted-foreground">
        Signed in as verified {session.user.email}. Request a one-time link at
        the configured owner inbox to activate owner access.
      </p>
      <Button className="w-full" disabled={isSending} onClick={handleRequest}>
        {isSending ? "Sending..." : "Send owner verification link"}
      </Button>
      {requested && (
        <p className="text-sm text-muted-foreground">
          Check the configured owner inbox for the one-time link. It expires in
          30 minutes.
        </p>
      )}
    </div>
  );
}
