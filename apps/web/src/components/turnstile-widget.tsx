import { useEffect, useRef } from "react";

import { TURNSTILE_SITE_KEY } from "@/lib/turnstile";
import type { TurnstileAction } from "@/lib/turnstile";

interface TurnstileWindow {
  render: (
    container: HTMLElement,
    options: {
      action: string;
      callback: (token: string) => void;
      "error-callback": () => void;
      "expired-callback": () => void;
      sitekey: string;
    }
  ) => string;
  remove: (widgetId: string) => void;
  reset: (widgetId: string) => void;
}

declare global {
  interface Window {
    turnstile?: TurnstileWindow;
  }
}

const TURNSTILE_SCRIPT_SRC =
  "https://challenges.cloudflare.com/turnstile/v0/api.js";
const TURNSTILE_SCRIPT_TIMEOUT_MS = 5000;

function waitForTurnstileScript(script: HTMLScriptElement): Promise<boolean> {
  // oxlint-disable-next-line promise/avoid-new
  return new Promise((resolve) => {
    let settled = false;
    const finish = (loaded: boolean) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      script.removeEventListener("load", onLoad);
      script.removeEventListener("error", onError);
      if (loaded) {
        script.dataset.reluxuryTurnstileLoaded = "true";
        delete script.dataset.reluxuryTurnstileFailed;
      } else {
        script.dataset.reluxuryTurnstileFailed = "true";
        delete script.dataset.reluxuryTurnstileLoaded;
      }
      // oxlint-disable-next-line promise/no-multiple-resolved -- settled guards single resolution
      resolve(loaded);
    };
    const onLoad = () => finish(Boolean(window.turnstile));
    const onError = () => finish(false);
    const timer = setTimeout(
      () => finish(Boolean(window.turnstile)),
      TURNSTILE_SCRIPT_TIMEOUT_MS
    );
    script.addEventListener("load", onLoad, { once: true });
    script.addEventListener("error", onError, { once: true });
  });
}

function loadTurnstileScript(): Promise<boolean> {
  if (typeof document === "undefined") {
    return Promise.resolve(false);
  }
  if (window.turnstile) {
    return Promise.resolve(true);
  }
  const existing = document.querySelector<HTMLScriptElement>(
    `script[src="${TURNSTILE_SCRIPT_SRC}"]`
  );
  if (existing) {
    const previousLoadSettled =
      existing.dataset.reluxuryTurnstileFailed === "true" ||
      existing.dataset.reluxuryTurnstileLoaded === "true";
    if (!previousLoadSettled) {
      return waitForTurnstileScript(existing);
    }
    // A previous load failed, or the API vanished after a prior load; drop
    // the stale tag so this mount can retry with a fresh script.
    existing.remove();
  }
  const script = document.createElement("script");
  script.src = TURNSTILE_SCRIPT_SRC;
  script.async = true;
  script.defer = true;
  const loaded = waitForTurnstileScript(script);
  document.head.append(script);
  return loaded;
}

export default function TurnstileWidget({
  action,
  onError,
  onExpire,
  onToken,
  resetKey,
}: {
  action: TurnstileAction;
  onError: () => void;
  onExpire: () => void;
  onToken: (token: string) => void;
  resetKey: number;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const widgetIdRef = useRef<string | null>(null);
  const callbacksRef = useRef({ onError, onExpire, onToken });

  useEffect(() => {
    callbacksRef.current = { onError, onExpire, onToken };
  }, [onError, onExpire, onToken]);

  useEffect(() => {
    let cancelled = false;
    const mount = async () => {
      const loaded = await loadTurnstileScript();
      if (cancelled || !loaded || !containerRef.current || !window.turnstile) {
        if (!cancelled && !loaded) {
          callbacksRef.current.onError();
        }
        return;
      }
      try {
        widgetIdRef.current = window.turnstile.render(containerRef.current, {
          action,
          callback: (token: string) => callbacksRef.current.onToken(token),
          "error-callback": () => callbacksRef.current.onError(),
          "expired-callback": () => callbacksRef.current.onExpire(),
          sitekey: TURNSTILE_SITE_KEY,
        });
      } catch {
        callbacksRef.current.onError();
      }
    };
    void mount();
    return () => {
      cancelled = true;
      if (widgetIdRef.current && window.turnstile) {
        try {
          window.turnstile.remove(widgetIdRef.current);
        } catch {
          // widget already gone
        }
        widgetIdRef.current = null;
      }
    };
  }, [action]);

  useEffect(() => {
    if (resetKey > 0 && widgetIdRef.current && window.turnstile) {
      try {
        window.turnstile.reset(widgetIdRef.current);
      } catch {
        // widget already gone
      }
    }
  }, [resetKey]);

  return (
    <div className="flex justify-center">
      <div ref={containerRef} />
    </div>
  );
}
