import { Toaster } from "@reluxury/ui/components/sonner";
import * as Sentry from "@sentry/tanstackstart-react";
import { QueryClientProvider } from "@tanstack/react-query";
import {
  HeadContent,
  Outlet,
  Scripts,
  createRootRouteWithContext,
} from "@tanstack/react-router";
import { useEffect } from "react";

import Footer from "../components/footer";
import Header from "../components/header";
import { getFooterContact } from "../functions/store";
import { queryClient } from "../lib/query-client";

import appCss from "../index.css?url";

// oxlint-disable-next-line typescript/no-empty-interface, typescript/no-empty-object-type
export interface RouterAppContext {}

export const Route = createRootRouteWithContext<RouterAppContext>()({
  component: RootDocument,
  errorComponent: RootErrorComponent,

  head: ({ loaderData }) => {
    const contact = loaderData?.contact as
      | { address?: string; businessName?: string; phone?: string }
      | null
      | undefined;
    const traceData = loaderData?.traceData;
    const traceMeta = Object.entries(traceData ?? {}).flatMap(
      ([name, content]) =>
        (name === "sentry-trace" || name === "baggage") && content
          ? [{ content, name }]
          : []
    );
    const streetAddress =
      contact?.address?.split("\n")[0] ?? "14217 Corvallis Rd, Ste F";
    return {
      links: [
        {
          href: appCss,
          rel: "stylesheet",
        },
        {
          href: "https://fonts.googleapis.com",
          rel: "preconnect",
        },
        {
          crossOrigin: "anonymous",
          href: "https://fonts.gstatic.com",
          rel: "preconnect",
        },
        {
          href: "https://fonts.googleapis.com/css2?family=Cormorant+Garamond:wght@300..700&family=Playfair+Display:wght@400..900&display=swap",
          rel: "stylesheet",
        },
        {
          href: "/favicon.jpg",
          rel: "icon",
          type: "image/jpeg",
        },
        {
          href: "https://reluxury.shop/",
          rel: "canonical",
        },
      ],
      meta: [
        ...traceMeta,
        {
          charSet: "utf-8",
        },
        {
          content: "width=device-width, initial-scale=1",
          name: "viewport",
        },
        {
          title: "ReLUXURY | Elevated Resale & Alterations Boutique",
        },
        {
          content:
            "ReLUXURY Consignment & Alterations Boutique - Elevated resale fashion and expert alterations in Maumelle, AR. Shop pre-loved luxury, book alterations, and join free workshops.",
          name: "description",
        },
        {
          content: "#0a0a0a",
          name: "theme-color",
        },
        {
          content: "ReLUXURY | Elevated Resale & Alterations Boutique",
          property: "og:title",
        },
        {
          content:
            "Elevated resale fashion, expert alterations, and free workshops in Maumelle, AR.",
          property: "og:description",
        },
        {
          content: "website",
          property: "og:type",
        },
        {
          content: "https://reluxury.shop/",
          property: "og:url",
        },
        {
          content: "https://reluxury.shop/logo.jpg",
          property: "og:image",
        },
        {
          content: "ReLUXURY Boutique",
          property: "og:site_name",
        },
        {
          content: "en_US",
          property: "og:locale",
        },
        {
          content: "summary_large_image",
          name: "twitter:card",
        },
        {
          content: "ReLUXURY | Elevated Resale & Alterations Boutique",
          name: "twitter:title",
        },
        {
          content:
            "Elevated resale fashion, expert alterations, and free workshops in Maumelle, AR.",
          name: "twitter:description",
        },
        {
          content: "https://reluxury.shop/logo.jpg",
          name: "twitter:image",
        },
      ],
      scripts: [
        {
          children: JSON.stringify({
            "@context": "https://schema.org",
            "@type": "ClothingStore",
            address: {
              "@type": "PostalAddress",
              addressLocality: "Maumelle",
              addressRegion: "AR",
              postalCode: "72113",
              streetAddress,
            },
            image: "https://reluxury.shop/logo.jpg",
            name:
              contact?.businessName ??
              "ReLUXURY Consignment & Alterations Boutique",
            telephone: contact?.phone ?? "(501) 404-8696",
            url: "https://reluxury.shop/",
          }),
          type: "application/ld+json",
        },
      ],
    };
  },
  loader: async () => {
    const traceData = Sentry.getTraceData();
    try {
      return { contact: await getFooterContact(), traceData };
    } catch {
      return { contact: null, traceData };
    }
  },
});

function RootDocument() {
  const { contact } = Route.useLoaderData();
  return (
    <html lang="en" className="dark">
      <head>
        <HeadContent />
      </head>
      <body className="min-h-screen bg-background text-foreground">
        <QueryClientProvider client={queryClient}>
          <div className="flex min-h-screen flex-col">
            <Header />
            <main className="flex-1">
              <Outlet />
            </main>
            <Footer initialContact={contact} />
          </div>
          <Toaster richColors />
        </QueryClientProvider>
        <Scripts />
      </body>
    </html>
  );
}

function RootErrorComponent({ error }: { error: unknown }) {
  useEffect(() => {
    Sentry.captureException(error);
  }, [error]);

  return (
    <html lang="en" className="dark">
      <head>
        <HeadContent />
      </head>
      <body className="min-h-screen bg-background text-foreground">
        <div className="flex min-h-screen flex-col items-center justify-center px-4 text-center">
          <h1 className="font-display text-3xl text-gold mb-4">
            Something went wrong
          </h1>
          <p className="text-muted-foreground mb-6 max-w-md">
            We&apos;ve been notified and are looking into it. Please try
            refreshing the page.
          </p>
          <button
            type="button"
            onClick={() => window.location.reload()}
            className="rounded-md bg-gold px-6 py-2 text-sm font-medium text-primary-foreground hover:bg-gold-dark transition-colors"
          >
            Refresh Page
          </button>
        </div>
        <Scripts />
      </body>
    </html>
  );
}
