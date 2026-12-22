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
    // A range that covers no bytes (past the end, a zero suffix, or an empty
    // object) is unsatisfiable: answer 416 with the object size (RFC 9110).
    if (length <= 0) {
      return new Response(null, {
        headers: { ...headers, "Content-Range": `bytes */${clip.size}` },
        status: 416,
      });
    }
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
