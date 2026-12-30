import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import { Stack } from "alchemy/Stack";
import { config } from "dotenv";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";

config({ path: "./.env" });
config({ path: "../../apps/web/.env" });

const PROD_DOMAIN = "reluxury.shop";

const isProdStage = (stage: string) => stage === "prod";
const appEnvFor = (isProd: boolean) => (isProd ? "production" : "development");

// Physical names pinned to the v1 scheme ({app}-{id}-{stage}, worker name
// explicit) so the first v2 deploy can adopt the live resources instead of
// creating new ones. Deploy with `alchemy deploy --adopt` once.
export const Database = Cloudflare.D1.Database(
  "database",
  Stack.useSync((stack) => ({
    migrations: "../../packages/db/src/alchemy-migrations",
    name: `reluxury-database-${stack.stage}`,
  }))
);

export const ProductImages = Cloudflare.R2.Bucket(
  "product-images",
  Stack.useSync((stack) => ({
    name: `reluxury-product-images-${stack.stage}`,
    publicAccess: true,
  }))
);

export const OnboardingMedia = Cloudflare.R2.Bucket(
  "onboarding-media",
  Stack.useSync((stack) => ({
    name: `reluxury-onboarding-media-${stack.stage}`,
    publicAccess: false,
  }))
);

export const Web = Cloudflare.Website.Vite(
  "web",
  Stack.useSync((stack) => {
    const isProd = isProdStage(stack.stage);
    const isPreview =
      typeof stack.stage === "string" && stack.stage.startsWith("pr-");
    const previewDomain = `${stack.stage}.${PROD_DOMAIN}`;
    // Non-prod stages (PR previews, dev) use their own worker URL so auth
    // cookies and origin checks work on the preview hostname.
    // PR previews get a first-party subdomain (pr-<n>.reluxury.shop) so
    // OAuth callbacks and cookies behave like production.
    let baseUrl: string | typeof Cloudflare.Worker.URL;
    if (isProd) {
      baseUrl = `https://${PROD_DOMAIN}`;
    } else if (isPreview) {
      baseUrl = `https://${previewDomain}`;
    } else {
      baseUrl = Cloudflare.Worker.URL;
    }
    let domain: { aliases?: string[]; name: string } | undefined;
    if (isProd) {
      domain = { aliases: [`www.${PROD_DOMAIN}`], name: PROD_DOMAIN };
    } else if (isPreview) {
      domain = { name: previewDomain };
    }
    return {
      dev: {
        host: process.env.HOST ?? "127.0.0.1",
        port: process.env.PORT ? Number(process.env.PORT) : 3001,
      },
      // Custom domain: zone reluxury.shop already exists in the account,
      // so Cloudflare provisions DNS + certificates automatically.
      domain,
      env: {
        // Configured inbox(es) automatically receive owner access after a
        // verified passwordless email code. No hardcoded default: an empty
        // value disables auto owner access entirely. Preview stages never
        // receive a real owner inbox, so no preview can grant owner access.
        ADMIN_EMAILS: isPreview ? "" : (process.env.ADMIN_EMAILS ?? ""),
        APP_DOMAIN: PROD_DOMAIN,
        // Explicit stage marker so production-only guards (Turnstile fail
        // closed, hostname allowlist) never depend on the mail transport mode.
        APP_ENV: appEnvFor(isProd),
        BETTER_AUTH_SECRET: Config.Redacted("BETTER_AUTH_SECRET"),
        BETTER_AUTH_URL: baseUrl,
        CORS_ORIGIN: isProd || isPreview ? baseUrl : Cloudflare.Worker.URL,
        DB: Database,
        // Cloudflare Email Service binding. Only used when MAIL_MODE is
        // "cloudflare" (production); preview/local capture mail in D1.
        EMAIL: Cloudflare.Email.SendEmail("EMAIL"),
        // Free-tier address suggestions; empty disables them (manual entry).
        GEOAPIFY_API_KEY: Config.Redacted("GEOAPIFY_API_KEY").pipe(
          Config.withDefault(Redacted.make(""))
        ),
        GOOGLE_CLIENT_ID: process.env.GOOGLE_CLIENT_ID ?? "",
        GOOGLE_CLIENT_SECRET: Config.Redacted("GOOGLE_CLIENT_SECRET").pipe(
          Config.withDefault(Redacted.make(""))
        ),
        MAIL_MODE: isProd ? "cloudflare" : "capture",
        ONBOARDING_MEDIA: OnboardingMedia,
        PRODUCT_IMAGES: ProductImages,
        // Static per-stage fallback: resolving the live r2.dev hostname via
        // Output.fromEffect breaks plan diffing on this beta, and the prod
        // hostname is stable for the adopted bucket's lifetime.
        PRODUCT_IMAGES_PUBLIC_URL:
          process.env.PRODUCT_IMAGES_PUBLIC_URL ??
          (stack.stage === "prod"
            ? "https://pub-0cbd5b44f2c542f2b59bf4e8bca2ffa4.r2.dev"
            : ""),
        // Retained for legacy Resend webhook signature setup; never used for
        // outbound mail (all outbound mail goes through Cloudflare Email).
        RESEND_API_KEY: Config.Redacted("RESEND_API_KEY").pipe(
          Config.withDefault(Redacted.make(""))
        ),
        RESEND_WEBHOOK_SECRET: Config.Redacted("RESEND_WEBHOOK_SECRET").pipe(
          Config.withDefault(Redacted.make(""))
        ),
        // Stripe keys are stage-isolated: only production runs live, and
        // every other stage (preview, dev) stays in test mode with no keys
        // injected by CI.
        STRIPE_MODE: isProd ? "live" : "test",
        STRIPE_SECRET_KEY: isPreview
          ? ""
          : Config.Redacted("STRIPE_SECRET_KEY").pipe(
              Config.withDefault(Redacted.make(""))
            ),
        STRIPE_WEBHOOK_SECRET: isPreview
          ? ""
          : Config.Redacted("STRIPE_WEBHOOK_SECRET").pipe(
              Config.withDefault(Redacted.make(""))
            ),
        TURNSTILE_SECRET_KEY: Config.Redacted("TURNSTILE_SECRET_KEY").pipe(
          Config.withDefault(Redacted.make(""))
        ),
      },
      name: isProd ? "reluxury-web" : `reluxury-web-${stack.stage}`,
      observability: {
        enabled: true,
      },
      placement: {
        mode: "smart",
      },
      rootDir: "../../apps/web",
    };
  })
);

export type WebEnv = Cloudflare.InferEnv<typeof Web>;

export default Alchemy.Stack(
  "reluxury",
  { providers: Cloudflare.providers(), state: Cloudflare.state() },
  Effect.gen(function* stack() {
    const web = yield* Web;
    return { url: web.url };
  })
);
