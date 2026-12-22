import { env } from "@reluxury/env/server";
import { createFileRoute } from "@tanstack/react-router";

import { clipResponse } from "@/lib/onboarding-clip-response";
import { onboardingClips } from "@/lib/onboarding-clips";
import { isFullAccess } from "@/lib/staff-auth";
import { authMiddleware } from "@/middleware/auth";

const privateHeaders = { "Cache-Control": "private, no-store" };

export const Route = createFileRoute("/api/admin/onboarding-clip/$step")({
  server: {
    handlers: {
      GET: async ({ context, params, request }) => {
        if (!isFullAccess(context.session)) {
          return new Response(null, { headers: privateHeaders, status: 404 });
        }
        const item = onboardingClips.find(
          (entry) => entry.id === params.step || entry.key === params.step
        );
        const captions =
          new URL(request.url).searchParams.get("captions") === "1";
        const extension = captions ? "vtt" : "mp4";
        // Passing the request headers lets R2 apply the Range header; the
        // resolved range comes back on the object.
        const clip = item
          ? await env.ONBOARDING_MEDIA?.get(`${item.key}.${extension}`, {
              range: request.headers,
            })
          : null;
        if (!clip) {
          return new Response(null, { headers: privateHeaders, status: 404 });
        }
        return clipResponse({
          captions,
          clip,
          rangeRequested: request.headers.has("range"),
        });
      },
    },
    middleware: [authMiddleware],
  },
});
