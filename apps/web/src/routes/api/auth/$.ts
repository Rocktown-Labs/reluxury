import { createAuth } from "@reluxury/auth";
import { createFileRoute } from "@tanstack/react-router";

import { gateAgentAuthorize, gateAgentToken } from "@/lib/agent-authorize";

export const Route = createFileRoute("/api/auth/$")({
  server: {
    handlers: {
      GET: async ({ request }) => {
        const auth = createAuth();
        const gated = await gateAgentAuthorize(auth, request);
        if (gated instanceof Response) {
          return gated;
        }
        return auth.handler(gated);
      },
      POST: async ({ request }) => {
        const auth = createAuth();
        const blocked = await gateAgentToken(auth, request);
        return blocked ?? auth.handler(request);
      },
    },
  },
});
