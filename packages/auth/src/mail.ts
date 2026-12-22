import { createDb } from "@reluxury/db";
import { mailCaptures } from "@reluxury/db/schema";
import { env } from "@reluxury/env/server";
import { EMAIL_FROM } from "@reluxury/transactional";

export type MailTransport = "capture" | "cloudflare";

interface RuntimeMailEnv {
  ADMIN_EMAILS?: string;
  APP_ENV?: string;
  EMAIL?: {
    send: (message: {
      from: { email: string; name?: string } | string;
      html: string;
      subject: string;
      to: string;
    }) => Promise<unknown>;
  };
  MAIL_MODE?: string;
}

function runtimeEnv(): RuntimeMailEnv {
  return env as unknown as RuntimeMailEnv;
}

export function parseConfiguredAdminEmails(raw?: string | null): string[] {
  const value = raw ?? runtimeEnv().ADMIN_EMAILS ?? "";
  return value
    .split(",")
    .map((email) => email.trim().toLowerCase())
    .filter(Boolean);
}

export function getConfiguredAdminEmails(): string[] {
  return parseConfiguredAdminEmails();
}

export function getAppBaseUrl(): string {
  const runtime = env as unknown as {
    BETTER_AUTH_URL?: string;
    CORS_ORIGIN?: string;
  };
  const candidate = runtime.BETTER_AUTH_URL || runtime.CORS_ORIGIN || "";
  if (candidate) {
    try {
      return new URL(candidate).origin;
    } catch {
      // Fall through to local development default.
    }
  }
  return "http://127.0.0.1:3002";
}

export function getMailTransportMode(
  runtime: RuntimeMailEnv = runtimeEnv()
): MailTransport {
  if (
    runtime.MAIL_MODE === "cloudflare" &&
    runtime.EMAIL &&
    typeof runtime.EMAIL.send === "function"
  ) {
    return "cloudflare";
  }
  return "capture";
}

export function isProductionRuntime(
  runtime: RuntimeMailEnv = runtimeEnv()
): boolean {
  return runtime.APP_ENV?.trim().toLowerCase() === "production";
}

export function isMailDeliveryConfigured(
  runtime: RuntimeMailEnv = runtimeEnv()
): boolean {
  return (
    !isProductionRuntime(runtime) ||
    getMailTransportMode(runtime) === "cloudflare"
  );
}

function parseAddress(value: string): { email: string; name?: string } {
  const match = /^\s*(.*?)\s*<([^>]+)>\s*$/.exec(value);
  if (match) {
    const name = match[1]?.trim();
    return {
      email: match[2].trim(),
      ...(name ? { name } : {}),
    };
  }
  return { email: value.trim() };
}

export interface AppEmailInput {
  dedupeKey?: string;
  from?: string;
  html: string;
  kind: string;
  subject: string;
  to: string;
}

export interface AppEmailResult {
  duplicate?: boolean;
  error?: string;
  id?: string;
  ok: boolean;
  transport: MailTransport;
}

/**
 * Single application mail transport.
 *
 * Production (`APP_ENV=production` with `MAIL_MODE=cloudflare` and the `EMAIL`
 * binding) sends through Cloudflare Email Service. Every other environment
 * (preview, local, tests) captures messages in `mail_captures` and never makes
 * an external request.
 */
export async function sendAppEmail(
  input: AppEmailInput
): Promise<AppEmailResult> {
  const runtime = runtimeEnv();
  const transport = getMailTransportMode(runtime);

  if (
    (isProductionRuntime(runtime) || runtime.MAIL_MODE === "cloudflare") &&
    transport !== "cloudflare"
  ) {
    // Production mail (or explicit cloudflare intent) with a missing binding
    // must not silently capture sign-in codes where nobody will read them.
    console.error(
      "Production mail transport is unavailable (check EMAIL binding and MAIL_MODE)"
    );
    return {
      error: "Email transport unavailable",
      ok: false,
      transport: "cloudflare",
    };
  }

  if (transport === "cloudflare" && runtime.EMAIL) {
    const emailBinding = runtime.EMAIL;
    try {
      await emailBinding.send({
        from: parseAddress(input.from ?? EMAIL_FROM.noreply),
        html: input.html,
        subject: input.subject,
        to: input.to,
      });
      return { ok: true, transport };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error("Cloudflare email send failed", input.kind, message);
      return { error: message, ok: false, transport };
    }
  }

  try {
    const db = createDb();
    const id = crypto.randomUUID();
    const inserted = await db
      .insert(mailCaptures)
      .values({
        dedupeKey: input.dedupeKey ?? null,
        html: input.html,
        id,
        kind: input.kind,
        recipient: input.to,
        status: "captured",
        subject: input.subject,
      })
      .onConflictDoNothing()
      .returning({ id: mailCaptures.id });
    return {
      duplicate: inserted.length === 0,
      id: inserted[0]?.id ?? undefined,
      ok: true,
      transport,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error("Mail capture failed", input.kind, message);
    return { error: message, ok: false, transport };
  }
}
