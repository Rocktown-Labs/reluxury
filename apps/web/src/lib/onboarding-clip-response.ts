export const privateHeaders = { "Cache-Control": "private, no-store" };

/** The part of an R2 object body that the clip response needs. */
export interface ClipObject {
  body: BodyInit | null;
  range?: { offset?: number; length?: number } | { suffix: number };
  size: number;
}

/** Builds the 200 or 206 response for a clip, honouring a single byte range. */
export function clipResponse(options: {
  captions: boolean;
  clip: ClipObject;
  rangeRequested: boolean;
}): Response {
  const { captions, clip, rangeRequested } = options;
  const headers = {
    ...privateHeaders,
    "Accept-Ranges": "bytes",
    "Content-Type": captions ? "text/vtt; charset=utf-8" : "video/mp4",
    "X-Content-Type-Options": "nosniff",
  };
  const { range } = clip;
  if (rangeRequested && range) {
    // A suffix longer than the object means the whole object (RFC 9110).
    const offset =
      "suffix" in range
        ? Math.max(0, clip.size - range.suffix)
        : Math.min(range.offset ?? 0, clip.size);
    const length =
      "suffix" in range
        ? Math.min(range.suffix, clip.size)
        : Math.min(range.length ?? clip.size - offset, clip.size - offset);
    return new Response(clip.body, {
      headers: {
        ...headers,
        "Content-Length": String(length),
        "Content-Range": `bytes ${offset}-${offset + length - 1}/${clip.size}`,
      },
      status: 206,
    });
  }
  return new Response(clip.body, {
    headers: { ...headers, "Content-Length": String(clip.size) },
  });
}
