import { Button } from "@reluxury/ui/components/button";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Bot, Copy } from "lucide-react";
import { useEffect, useState } from "react";
import { toast } from "sonner";

import {
  adminListAgentConnections,
  adminRevokeAgentConnection,
} from "@/functions/agent-connect";
import { queryClient } from "@/lib/query-client";

const QUERY_KEY = ["admin", "agent-connections"] as const;

function formatDate(value: Date | string) {
  return new Date(value).toLocaleString(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  });
}

/**
 * Owner/admin card: the address to give an AI agent, the agents connected
 * now, and a Disconnect button for each. Hidden for other staff.
 */
export default function AgentAccessCard() {
  const [connectorUrl, setConnectorUrl] = useState(
    "https://reluxury.shop/api/mcp"
  );
  useEffect(() => {
    setConnectorUrl(`${window.location.origin}/api/mcp`);
  }, []);

  const {
    data: connections,
    error,
    isLoading,
  } = useQuery({
    queryFn: () => adminListAgentConnections(),
    queryKey: QUERY_KEY,
    retry: false,
  });

  const revoke = useMutation({
    mutationFn: adminRevokeAgentConnection,
    onError: (err) => {
      toast.error(err.message || "Could not disconnect the agent");
    },
    onSuccess: async () => {
      toast.success("Agent disconnected");
      await queryClient.invalidateQueries({ queryKey: QUERY_KEY });
    },
  });

  if (error) {
    return null;
  }

  const copyUrl = async () => {
    try {
      await navigator.clipboard.writeText(connectorUrl);
      toast.success("Address copied");
    } catch {
      toast.error("Could not copy. Select the address and copy it instead.");
    }
  };

  return (
    <div className="max-w-2xl bg-card border border-gold/10 rounded-xl p-6 space-y-6">
      <h3 className="font-display text-lg font-light text-gold flex items-center gap-2">
        <Bot className="h-5 w-5 text-gold" /> AI Agent Access
      </h3>

      <div className="space-y-2 text-sm">
        <p className="text-muted-foreground">
          Let your AI agent (for example Claude or ChatGPT) manage products,
          orders, workshops and more for you. In your agent, add a custom
          connector with this address, sign in with your email code, then choose
          Allow. It cannot issue refunds, change payment or shipping settings,
          or manage staff.
        </p>
        <div className="flex items-center gap-2">
          <code className="flex-1 break-all rounded-md border border-gold/10 bg-muted/40 p-2 font-mono text-xs">
            {connectorUrl}
          </code>
          <Button onClick={copyUrl} size="sm" variant="outline">
            <Copy className="h-4 w-4" /> Copy
          </Button>
        </div>
      </div>

      <div className="space-y-3">
        <p className="font-medium text-sm">Connected agents</p>
        {isLoading && (
          <p className="text-muted-foreground text-sm">Loading...</p>
        )}
        {!isLoading && (connections?.length ?? 0) === 0 && (
          <p className="text-muted-foreground text-sm">
            No agents are connected.
          </p>
        )}
        {connections?.map((connection) => (
          <div
            className="flex items-center justify-between gap-4 rounded-lg border border-gold/10 p-3"
            key={connection.clientId}
          >
            <div className="min-w-0 text-sm">
              <p className="truncate font-medium">{connection.name}</p>
              <p className="text-muted-foreground text-xs">
                Connected {formatDate(connection.connectedAt)}. Last renewed{" "}
                {formatDate(connection.lastActiveAt)}.
              </p>
            </div>
            <Button
              disabled={revoke.isPending}
              onClick={() =>
                revoke.mutate({ data: { clientId: connection.clientId } })
              }
              size="sm"
              variant="destructive"
            >
              Disconnect
            </Button>
          </div>
        ))}
      </div>
    </div>
  );
}
