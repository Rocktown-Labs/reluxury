import { createDb } from "@reluxury/db";
import * as schema from "@reluxury/db/schema/auth";
import { env } from "@reluxury/env/server";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { createAuthMiddleware } from "better-auth/api";
import { admin, mcp } from "better-auth/plugins";
import { tanstackStartCookies } from "better-auth/tanstack-start";

import { AGENT_CONNECT_PAGE, AGENT_MCP_PATH } from "./agent";
import type { AuthDb } from "./otp";
import { ensureConfiguredOwnerAccess, passwordlessOtp } from "./otp";
import {
  betterAuthStripePlugin,
  isStripeWebhookConfigured,
  provisionStripeCustomerSafely,
} from "./stripe";

export function createAuth() {
  const db = createDb() as AuthDb;
  const googleClientId = env.GOOGLE_CLIENT_ID;
  const googleClientSecret = env.GOOGLE_CLIENT_SECRET;

  return betterAuth({
    baseURL: env.BETTER_AUTH_URL,
    database: drizzleAdapter(db, {
      provider: "sqlite",
      schema,
    }),
    // Password authentication is permanently disabled. Only emailed one-time
    // codes and the configured Google provider may create sessions.
    disabledPaths: [
      "/sign-in/email",
      "/sign-up/email",
      "/request-password-reset",
      "/reset-password",
      "/reset-password/:token",
      "/change-password",
      "/set-password",
      "/verify-password",
      "/send-verification-email",
      "/verify-email",
      "/admin/set-user-password",
      "/admin/create-user",
    ],
    hooks: {
      after: createAuthMiddleware(async (c) => {
        // Keep configured-owner auto-provisioning consistent for social
        // callbacks as well as the emailed-OTP flow.
        if (!c.path?.includes("/callback/")) {
          return;
        }
        const user = c.context.newSession?.user;
        if (user?.emailVerified === true) {
          try {
            await ensureConfiguredOwnerAccess(db, {
              banned: user.banned,
              email: user.email,
              id: user.id,
            });
          } catch (error) {
            // Never block a completed OAuth callback on provisioning.
            console.error(
              "Owner auto-provisioning failed during OAuth",
              error instanceof Error ? error.message : "unknown error"
            );
          }
          await provisionStripeCustomerSafely(db, {
            email: user.email,
            id: user.id,
            name: user.name ?? null,
          });
        }
      }),
    },
    plugins: [
      tanstackStartCookies(),
      admin({
        adminRoles: ["admin"],
        defaultRole: "customer",
      }),
      passwordlessOtp(),
      // OAuth for AI agents (MCP). The owner signs in and approves the agent
      // on /connect-agent; the agent never sees a password or static key.
      // The authorize gate in routes/api/auth/$.ts forces that consent screen
      // and limits it to owner/admin staff.
      mcp({
        loginPage: AGENT_CONNECT_PAGE,
        oidcConfig: {
          accessTokenExpiresIn: 60 * 60,
          allowPlainCodeChallengeMethod: false,
          codeExpiresIn: 5 * 60,
          consentPage: AGENT_CONNECT_PAGE,
          loginPage: AGENT_CONNECT_PAGE,
          refreshTokenExpiresIn: 60 * 60 * 24 * 30,
          requirePKCE: true,
        },
        resource: `${env.BETTER_AUTH_URL}${AGENT_MCP_PATH}`,
      }),
      ...(isStripeWebhookConfigured()
        ? [
            betterAuthStripePlugin({
              stripeWebhookSecret: env.STRIPE_WEBHOOK_SECRET ?? "",
            }),
          ]
        : []),
    ],
    secret: env.BETTER_AUTH_SECRET,
    session: {
      expiresIn: 60 * 60 * 24 * 30,
      updateAge: 60 * 60 * 24 * 7,
    },
    socialProviders:
      googleClientId && googleClientSecret
        ? {
            google: {
              clientId: googleClientId,
              clientSecret: googleClientSecret,
            },
          }
        : undefined,
    trustedOrigins: [
      env.CORS_ORIGIN,
      env.BETTER_AUTH_URL,
      "https://reluxury.shop",
      "https://www.reluxury.shop",
      "https://reluxury.localhost",
      "http://reluxury.localhost",
      "http://localhost:3002",
      "http://127.0.0.1:3002",
      "http://localhost:3001",
      "http://127.0.0.1:3001",
      "http://localhost:3000",
      "http://127.0.0.1:3000",
    ].filter(Boolean),
  });
}
