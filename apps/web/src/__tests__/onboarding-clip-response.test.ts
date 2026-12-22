import { describe, expect, it } from "vitest";

import { clipResponse } from "@/lib/onboarding-clip-response";

const size = 1000;
const clip = (
  range?: { offset?: number; length?: number } | { suffix: number }
) => ({
  body: null,
  range,
  size,
});

describe("clipResponse", () => {
  it("returns 200 with the full length when no range was requested", () => {
    const res = clipResponse({
      captions: false,
      clip: clip(),
      rangeRequested: false,
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Length")).toBe("1000");
    expect(res.headers.get("Accept-Ranges")).toBe("bytes");
    expect(res.headers.get("Content-Range")).toBeNull();
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
  });

  it("returns 206 with Content-Range for an explicit byte range", () => {
    const res = clipResponse({
      captions: false,
      clip: clip({ length: 200, offset: 100 }),
      rangeRequested: true,
    });
    expect(res.status).toBe(206);
    expect(res.headers.get("Content-Range")).toBe("bytes 100-299/1000");
    expect(res.headers.get("Content-Length")).toBe("200");
  });

  it("returns 206 for a suffix range", () => {
    const res = clipResponse({
      captions: false,
      clip: clip({ suffix: 50 }),
      rangeRequested: true,
    });
    expect(res.status).toBe(206);
    expect(res.headers.get("Content-Range")).toBe("bytes 950-999/1000");
    expect(res.headers.get("Content-Length")).toBe("50");
  });

  it("returns 200 when a range was sent but R2 resolved none", () => {
    const res = clipResponse({
      captions: false,
      clip: clip(),
      rangeRequested: true,
    });
    expect(res.status).toBe(200);
  });

  it("sets the content type from the captions flag", () => {
    const vtt = clipResponse({
      captions: true,
      clip: clip(),
      rangeRequested: false,
    });
    expect(vtt.headers.get("Content-Type")).toBe("text/vtt; charset=utf-8");
    const mp4 = clipResponse({
      captions: false,
      clip: clip(),
      rangeRequested: false,
    });
    expect(mp4.headers.get("Content-Type")).toBe("video/mp4");
  });
});
