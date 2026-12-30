import { createFileRoute } from "@tanstack/react-router";

import { authorizationServerMetadata } from "@/lib/agent-discovery";

export const Route = createFileRoute("/.well-known/oauth-authorization-server")(
  {
    server: {
      handlers: {
        GET: ({ request }) => authorizationServerMetadata(request),
      },
    },
  }
);
