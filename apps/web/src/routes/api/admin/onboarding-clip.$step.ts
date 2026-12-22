import { env } from "@reluxury/env/server";
import { createFileRoute } from "@tanstack/react-router";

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
        const clip = item
          ? await env.ONBOARDING_MEDIA?.get(`${item.key}.${extension}`)
          : null;
        if (!clip) {
          return new Response(null, { headers: privateHeaders, status: 404 });
        }
        return new Response(clip.body, {
          headers: {
            ...privateHeaders,
            "Content-Length": String(clip.size),
            "Content-Type": captions ? "text/vtt; charset=utf-8" : "video/mp4",
            "X-Content-Type-Options": "nosniff",
          },
        });
      },
    },
    middleware: [authMiddleware],
  },
});
