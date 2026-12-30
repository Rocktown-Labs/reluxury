import { createFileRoute } from "@tanstack/react-router";

import { protectedResourceMetadata } from "@/lib/agent-discovery";

export const Route = createFileRoute("/.well-known/oauth-protected-resource/$")(
  {
    server: {
      handlers: {
        GET: ({ request }) => protectedResourceMetadata(request),
      },
    },
  }
);
