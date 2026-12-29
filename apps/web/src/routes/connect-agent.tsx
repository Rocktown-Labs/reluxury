import { Button, buttonVariants } from "@reluxury/ui/components/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@reluxury/ui/components/card";
import { createFileRoute, Link } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { z } from "zod";

import PasswordlessAuthForm from "@/components/passwordless-auth-form";
import { getAgentConnectState } from "@/functions/agent-connect";
import { decodePendingAuthorize } from "@/lib/agent-pending";
import { authClient } from "@/lib/auth-client";

const searchSchema = z.object({
  consent_code: z.string().max(500).optional(),
  error: z.string().max(100).optional(),
  pending: z.string().max(8000).optional(),
});

const CAN_DO = [
  "Read and update products, photos, categories and promotions",
  "Read orders and change their status",
  "Read and update workshops, bundles and alterations",
  "Read customers and the dashboard numbers",
  "Update the store contact details",
];

const CANNOT_DO = [
  "Refund money or change payment settings",
  "Buy shipping labels or change shipping settings",
  "Change membership prices",
  "Add or remove staff, or ban customers",
  "Disconnect agents or connect new ones",
];

export const Route = createFileRoute("/connect-agent")({
  component: ConnectAgentPage,
  head: () => ({
    meta: [
      { title: "Connect an AI agent | Reluxury" },
      { content: "noindex", name: "robots" },
      { content: "no-referrer", name: "referrer" },
    ],
  }),
  loader: ({ deps }) =>
    getAgentConnectState({ data: { consentCode: deps.consentCode } }),
  loaderDeps: ({ search }) => ({ consentCode: search.consent_code }),
  validateSearch: searchSchema,
});

function Shell({ children }: { children: React.ReactNode }) {
  return (
    <div className="container mx-auto flex max-w-xl flex-col gap-6 px-4 py-12">
      {children}
    </div>
  );
}

function ConnectAgentPage() {
  const search = Route.useSearch();
  const state = Route.useLoaderData();
  const pendingQuery = search.pending
    ? decodePendingAuthorize(search.pending)
    : null;

  if (search.error === "not_allowed" || (state.signedIn && !state.canConnect)) {
    return (
      <Shell>
        <Card>
          <CardHeader>
            <CardTitle>
              Only the owner or an admin can connect an agent
            </CardTitle>
            <CardDescription>
              {state.userEmail
                ? `You are signed in as ${state.userEmail}, which does not have owner or admin access.`
                : "Sign in with an owner or admin account and try again."}
            </CardDescription>
          </CardHeader>
          <CardFooter>
            <Link className={buttonVariants({ variant: "outline" })} to="/">
              Back to the shop
            </Link>
          </CardFooter>
        </Card>
      </Shell>
    );
  }

  if (!state.signedIn) {
    const redirectTo = search.pending
      ? `/connect-agent?pending=${search.pending}`
      : "/connect-agent";
    return (
      <Shell>
        <div className="space-y-2 text-center">
          <h1 className="font-semibold text-2xl">Connect your AI agent</h1>
          <p className="text-muted-foreground">
            Sign in with your owner or admin account. Next you will see exactly
            what the agent is asking for, and you can allow or deny it.
          </p>
        </div>
        <PasswordlessAuthForm redirectTo={redirectTo} />
      </Shell>
    );
  }

  if (pendingQuery) {
    return <ResumeAuthorize query={pendingQuery} />;
  }

  if (search.consent_code && !state.client) {
    return (
      <Shell>
        <Card>
          <CardHeader>
            <CardTitle>This request has expired</CardTitle>
            <CardDescription>
              Approval links last a few minutes and work once. Start the
              connection again from your agent.
            </CardDescription>
          </CardHeader>
        </Card>
      </Shell>
    );
  }

  if (search.consent_code && state.client) {
    return (
      <ConsentCard
        client={state.client}
        consentCode={search.consent_code}
        userEmail={state.userEmail}
      />
    );
  }

  return <Instructions />;
}

function ResumeAuthorize({ query }: { query: string }) {
  useEffect(() => {
    window.location.assign(`/api/auth/mcp/authorize?${query}`);
  }, [query]);
  return (
    <Shell>
      <p className="text-center text-muted-foreground">
        Signed in. Opening the approval screen...
      </p>
    </Shell>
  );
}

function PermissionList({
  items,
  title,
}: {
  items: readonly string[];
  title: string;
}) {
  return (
    <div className="space-y-2">
      <p className="font-medium text-sm">{title}</p>
      <ul className="list-disc space-y-1 pl-5 text-muted-foreground text-sm">
        {items.map((item) => (
          <li key={item}>{item}</li>
        ))}
      </ul>
    </div>
  );
}

function ConsentCard({
  client,
  consentCode,
  userEmail,
}: {
  client: { name: string; redirectHost: string };
  consentCode: string;
  userEmail: string | null;
}) {
  const [busy, setBusy] = useState<"allow" | "deny" | null>(null);

  const answer = async (accept: boolean) => {
    setBusy(accept ? "allow" : "deny");
    try {
      const result = (await authClient.$fetch("/oauth2/consent", {
        body: { accept, consent_code: consentCode },
        method: "POST",
      })) as {
        data: { redirectURI?: string } | null;
        error: { message?: string } | null;
      };
      const redirectURI = result.data?.redirectURI;
      if (result.error || !redirectURI) {
        toast.error(
          result.error?.message ||
            "This request has expired. Start the connection again from your agent."
        );
        setBusy(null);
        return;
      }
      window.location.assign(redirectURI);
    } catch {
      toast.error("Could not send your answer. Please try again.");
      setBusy(null);
    }
  };

  return (
    <Shell>
      <Card>
        <CardHeader>
          <CardTitle>{client.name} wants to manage the shop for you</CardTitle>
          <CardDescription>
            It will act as {userEmail ?? "you"}. Only allow this if you started
            the connection from your own agent just now.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-5">
          <p className="rounded-md border bg-muted/40 p-3 text-sm">
            After you answer, you go back to{" "}
            <span className="font-medium">{client.redirectHost}</span>. If you
            do not recognise this address, choose Deny.
          </p>
          <PermissionList items={CAN_DO} title="It will be able to" />
          <PermissionList items={CANNOT_DO} title="It will not be able to" />
          <p className="text-muted-foreground text-sm">
            You can disconnect it any time in Admin, Settings, AI agent access.
          </p>
        </CardContent>
        <CardFooter className="flex justify-end gap-3">
          <Button
            disabled={busy !== null}
            onClick={() => answer(false)}
            variant="outline"
          >
            {busy === "deny" ? "Denying..." : "Deny"}
          </Button>
          <Button disabled={busy !== null} onClick={() => answer(true)}>
            {busy === "allow" ? "Allowing..." : "Allow"}
          </Button>
        </CardFooter>
      </Card>
    </Shell>
  );
}

function Instructions() {
  const [connectorUrl, setConnectorUrl] = useState(
    "https://reluxury.shop/api/mcp"
  );
  useEffect(() => {
    setConnectorUrl(`${window.location.origin}/api/mcp`);
  }, []);
  return (
    <Shell>
      <Card>
        <CardHeader>
          <CardTitle>Connect your AI agent</CardTitle>
          <CardDescription>
            Let your agent (for example Claude or ChatGPT) do admin work on the
            shop for you.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4 text-sm">
          <ol className="list-decimal space-y-2 pl-5">
            <li>
              In your agent, add a custom connector (MCP server) with this
              address:
              <code className="mt-1 block break-all rounded-md border bg-muted/40 p-2">
                {connectorUrl}
              </code>
            </li>
            <li>Your agent opens this site. Sign in with your email code.</li>
            <li>Check what it asks for, then choose Allow.</li>
          </ol>
          <p className="text-muted-foreground">
            No password or key to copy. You can disconnect it any time in Admin,
            Settings, AI agent access.
          </p>
        </CardContent>
      </Card>
    </Shell>
  );
}
