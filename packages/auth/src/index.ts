import { createDb, readBusinessContact } from "@reluxury/db";
import * as schema from "@reluxury/db/schema/auth";
import { env } from "@reluxury/env/server";
import {
  EMAIL_FROM,
  resetPasswordHtml,
  verifyEmailHtml,
  welcomeHtml,
} from "@reluxury/transactional";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { createAuthMiddleware } from "better-auth/api";
import { admin } from "better-auth/plugins";
import { tanstackStartCookies } from "better-auth/tanstack-start";

import { sendAppEmail } from "./mail";

async function sendWelcomeEmail(email: string, name: string) {
  try {
    const business = await readBusinessContact(createDb());
    await sendAppEmail({
      from: EMAIL_FROM.noreply,
      html: welcomeHtml({ business, name }),
      kind: "auth.welcome",
      subject: "Welcome to ReLUXURY",
      to: email,
    });
  } catch (error) {
    console.error("Welcome email failed", error);
  }
}

async function sendResetPasswordEmail(email: string, url: string) {
  try {
    await sendAppEmail({
      from: EMAIL_FROM.noreply,
      html: resetPasswordHtml({ url }),
      kind: "auth.password_reset",
      subject: "Reset your ReLUXURY password",
      to: email,
    });
  } catch (error) {
    console.error("Reset password email failed", error);
  }
}

async function sendVerificationEmail(email: string, url: string) {
  try {
    await sendAppEmail({
      from: EMAIL_FROM.noreply,
      html: verifyEmailHtml({ url }),
      kind: "auth.verify_email",
      subject: "Verify your ReLUXURY email",
      to: email,
    });
  } catch (error) {
    console.error("Verification email failed", error);
  }
}

export function createAuth() {
  const db = createDb();
  const googleClientId = env.GOOGLE_CLIENT_ID;
  const googleClientSecret = env.GOOGLE_CLIENT_SECRET;

  return betterAuth({
    baseURL: env.BETTER_AUTH_URL,
    database: drizzleAdapter(db, {
      provider: "sqlite",
      schema,
    }),
    emailAndPassword: {
      enabled: true,
      // Keep customer email/password login working without forcing email
      // verification, but make recovery revoke every existing session.
      requireEmailVerification: false,
      revokeSessionsOnPasswordReset: true,
      async sendResetPassword({ user, url }) {
        await sendResetPasswordEmail(user.email, url);
      },
    },
    emailVerification: {
      expiresIn: 60 * 60 * 24,
      sendOnSignUp: true,
      async sendVerificationEmail({ user, url }) {
        await sendVerificationEmail(user.email, url);
      },
    },
    hooks: {
      after: createAuthMiddleware(async (c) => {
        if (c.path !== "/sign-up/email") {
          return;
        }
        const user = c.context.newSession?.user;
        if (user) {
          await sendWelcomeEmail(user.email, user.name);
        }
      }),
    },
    plugins: [
      tanstackStartCookies(),
      admin({
        adminRole: "admin",
        defaultRole: "customer",
      }),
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
