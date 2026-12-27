import * as Sentry from "@sentry/tanstackstart-react";
import { createRouter as createTanStackRouter } from "@tanstack/react-router";

import Loader from "./components/loader";

import "./index.css";
import { routeTree } from "./routeTree.gen";

export const getRouter = () => {
  const router = createTanStackRouter({
    context: {},
    defaultNotFoundComponent: () => <div>Not Found</div>,
    defaultPendingComponent: () => <Loader />,
    defaultPreloadStaleTime: 0,
    routeTree,
    scrollRestoration: true,
  });

  if (
    !import.meta.env.DEV &&
    !router.isServer &&
    window.location.hostname === "reluxury.shop"
  ) {
    Sentry.init({
      dsn: "https://f9b043523361c4f6d1499e357ce17ab1@o4510278858309632.ingest.us.sentry.io/4511468981059584",
      enableLogs: true,
      ignoreErrors: [
        // Facebook in-app browser (iabjs) noise: its injected navigation
        // logger fires on beforeunload after the WebView bridge is gone.
        /Java object is gone/,
        /Error invoking postMessage/,
      ],
      integrations: [
        Sentry.tanstackRouterBrowserTracingIntegration(router),
        Sentry.replayIntegration({ maskAllInputs: true }),
      ],
      replaysOnErrorSampleRate: 1,
      replaysSessionSampleRate: 0.1,
      sendDefaultPii: true,
      tracesSampleRate: 1,
    });
  }

  return router;
};

declare module "@tanstack/react-router" {
  interface Register {
    router: ReturnType<typeof getRouter>;
  }
}
