import {
  OTP_LENGTH,
  OTP_RESEND_COOLDOWN_SECONDS,
  OTP_TTL_SECONDS,
} from "@reluxury/auth/otp-shared";
import { Button } from "@reluxury/ui/components/button";
import { Input } from "@reluxury/ui/components/input";
import { Label } from "@reluxury/ui/components/label";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { z } from "zod";

import RequiredMark from "@/components/required-mark";
import { authClient } from "@/lib/auth-client";
import { mergeGuestCartAfterSignIn } from "@/lib/post-auth";

import GoogleIcon from "./google-icon";
import Loader from "./loader";
import TurnstileWidget from "./turnstile-widget";

interface RequestOtpResponse {
  cooldownSeconds: number;
  expiresInSeconds: number;
  ok: boolean;
}

interface VerifyOtpResponse {
  ok: boolean;
  redirectTo: string;
  user: {
    email: string;
    id: string;
    name: string;
    role: string;
    staffRole: string | null;
  };
}

interface AuthFetchResult<T> {
  data: T | null;
  error: { code?: string; message?: string } | null;
}

async function readAuthResponse<T>(
  request: Promise<unknown>
): Promise<AuthFetchResult<T>> {
  const result = (await request) as AuthFetchResult<T>;
  return {
    data: result?.data ?? null,
    error: result?.error ?? null,
  };
}

export default function PasswordlessAuthForm({
  redirectTo,
}: {
  redirectTo?: string;
}) {
  const { isPending } = authClient.useSession();
  const [step, setStep] = useState<"email" | "code">("email");
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [isSending, setIsSending] = useState(false);
  const [isVerifying, setIsVerifying] = useState(false);
  const [turnstileToken, setTurnstileToken] = useState<string | null>(null);
  const [captchaError, setCaptchaError] = useState<string | null>(null);
  const [captchaKey, setCaptchaKey] = useState(0);
  const [cooldownUntil, setCooldownUntil] = useState(0);
  const [cooldownRemaining, setCooldownRemaining] = useState(0);
  const [expiresInMinutes, setExpiresInMinutes] = useState(
    Math.round(OTP_TTL_SECONDS / 60)
  );

  const resetCaptcha = () => {
    setTurnstileToken(null);
    setCaptchaError(null);
    setCaptchaKey((key) => key + 1);
  };

  const handleTurnstileToken = (token: string) => {
    setTurnstileToken(token);
    setCaptchaError(null);
  };

  const handleTurnstileError = () => {
    setTurnstileToken(null);
    setCaptchaError(
      "Verification failed to load. Retry the check before requesting a code."
    );
  };

  const handleTurnstileExpire = () => {
    setTurnstileToken(null);
    setCaptchaError("Verification expired. Please complete the check again.");
  };

  useEffect(() => {
    if (!cooldownUntil) {
      setCooldownRemaining(0);
      return;
    }
    const update = () => {
      const remaining = Math.max(
        0,
        Math.ceil((cooldownUntil - Date.now()) / 1000)
      );
      setCooldownRemaining(remaining);
      if (remaining === 0) {
        clearInterval(timer);
        setCooldownUntil(0);
      }
    };
    const timer = setInterval(update, 1000);
    update();
    return () => clearInterval(timer);
  }, [cooldownUntil]);

  const requestCode = async (isResend: boolean) => {
    const normalizedEmail = email.trim().toLowerCase();
    if (!z.email().safeParse(normalizedEmail).success) {
      toast.error("Enter a valid email address");
      return;
    }
    if (isResend && cooldownRemaining > 0) {
      return;
    }
    setIsSending(true);
    try {
      const result = await readAuthResponse<RequestOtpResponse>(
        authClient.$fetch("/passwordless/request-otp", {
          body: {
            email: normalizedEmail,
            turnstileToken: turnstileToken ?? "",
          },
          method: "POST",
        })
      );
      if (result.error || !result.data?.ok) {
        const captchaFailed = result.error?.code === "CAPTCHA_FAILED";
        const errorMessage = captchaFailed
          ? "Complete the verification check, then try again."
          : result.error?.message || "Could not send a code. Please try again.";
        resetCaptcha();
        if (captchaFailed) {
          setCaptchaError(errorMessage);
        }
        toast.error(errorMessage);
        return;
      }
      setEmail(normalizedEmail);
      setStep("code");
      setCode("");
      setExpiresInMinutes(
        Math.max(
          1,
          Math.round((result.data.expiresInSeconds ?? OTP_TTL_SECONDS) / 60)
        )
      );
      setCooldownUntil(
        Date.now() +
          (result.data.cooldownSeconds ?? OTP_RESEND_COOLDOWN_SECONDS) * 1000
      );
      resetCaptcha();
      toast.success(`Check your email for a ${OTP_LENGTH}-digit code`);
    } catch {
      toast.error("Could not send a code. Please try again.");
      resetCaptcha();
    } finally {
      setIsSending(false);
    }
  };

  const handleVerify = async (event: React.FormEvent) => {
    event.preventDefault();
    if (code.length !== OTP_LENGTH) {
      toast.error(`Enter the ${OTP_LENGTH}-digit code from your email`);
      return;
    }
    setIsVerifying(true);
    try {
      const result = await readAuthResponse<VerifyOtpResponse>(
        authClient.$fetch("/passwordless/verify-otp", {
          body: { code, email },
          method: "POST",
        })
      );
      if (result.error || !result.data?.ok) {
        toast.error(
          result.error?.message ||
            "That code is invalid or has expired. Request a new code."
        );
        return;
      }
      setCode("");
      await mergeGuestCartAfterSignIn();
      toast.success("Signed in");
      const destination = redirectTo ?? result.data.redirectTo ?? "/dashboard";
      window.location.assign(destination);
    } catch {
      toast.error("Could not verify that code. Please try again.");
    } finally {
      setIsVerifying(false);
    }
  };

  const handleGoogleSignIn = async () => {
    const callbackURL = redirectTo
      ? `/login?redirect=${encodeURIComponent(redirectTo)}`
      : "/login";
    try {
      await authClient.signIn.social(
        { callbackURL, provider: "google" },
        {
          onError: (error) => {
            toast.error(error.error.message || "Google sign-in unavailable");
          },
        }
      );
    } catch {
      toast.error("Google sign-in unavailable. Please use email instead.");
    }
  };

  let resendLabel = "Resend code";
  if (cooldownRemaining > 0) {
    resendLabel = `Resend code in ${cooldownRemaining}s`;
  } else if (isSending) {
    resendLabel = "Sending...";
  }

  if (isPending) {
    return <Loader />;
  }

  return (
    <div className="mx-auto mt-10 w-full max-w-md p-6">
      <h1 className="mb-2 text-center text-3xl font-bold">
        {step === "email" ? "Welcome to ReLUXURY" : "Enter Your Code"}
      </h1>
      <p className="mb-6 text-center text-sm text-muted-foreground">
        {step === "email"
          ? `Sign in or create an account with a ${OTP_LENGTH}-digit code emailed to you — no password needed.`
          : `We sent a ${OTP_LENGTH}-digit code to ${email}. It expires in ${expiresInMinutes} minutes.`}
      </p>

      {step === "email" ? (
        <>
          <Button
            type="button"
            variant="outline"
            className="mb-4 w-full gap-2"
            onClick={handleGoogleSignIn}
          >
            <GoogleIcon />
            Continue with Google
          </Button>
          <p className="mb-4 text-center text-xs uppercase tracking-[0.2em] text-muted-foreground">
            or use email
          </p>
          <form
            className="space-y-4"
            onSubmit={(event) => {
              event.preventDefault();
              void requestCode(false);
            }}
          >
            <div className="space-y-2">
              <Label htmlFor="login-email">
                Email
                <RequiredMark />
              </Label>
              <Input
                id="login-email"
                name="email"
                type="email"
                autoComplete="email"
                value={email}
                onChange={(event) => setEmail(event.target.value)}
                placeholder="you@example.com"
              />
            </div>
            <TurnstileWidget
              key={captchaKey}
              action="login"
              onError={handleTurnstileError}
              onExpire={handleTurnstileExpire}
              onToken={handleTurnstileToken}
              resetKey={captchaKey}
            />
            {captchaError ? (
              <>
                <p className="text-center text-xs text-destructive">
                  {captchaError}
                </p>
                <Button
                  type="button"
                  variant="link"
                  size="sm"
                  onClick={resetCaptcha}
                >
                  Retry check
                </Button>
              </>
            ) : null}
            <Button
              type="submit"
              className="w-full"
              disabled={isSending || !email.trim()}
            >
              {isSending ? "Sending..." : "Email me a code"}
            </Button>
          </form>
        </>
      ) : (
        <form className="space-y-4" onSubmit={handleVerify}>
          <div className="space-y-2" data-sentry-mask>
            <Label htmlFor="otp-code">
              {OTP_LENGTH}-digit code
              <RequiredMark />
            </Label>
            <Input
              id="otp-code"
              name="code"
              type="password"
              inputMode="numeric"
              autoComplete="one-time-code"
              pattern="[0-9]*"
              maxLength={OTP_LENGTH}
              className="text-center text-2xl tracking-[0.4em]"
              placeholder={"0".repeat(OTP_LENGTH)}
              value={code}
              disabled={isVerifying}
              onChange={(event) =>
                setCode(
                  event.target.value.replaceAll(/\D/g, "").slice(0, OTP_LENGTH)
                )
              }
            />
          </div>
          <Button
            type="submit"
            className="w-full"
            disabled={isVerifying || code.length !== OTP_LENGTH}
          >
            {isVerifying ? "Verifying..." : "Verify code"}
          </Button>
          <div className="flex flex-col items-center gap-1 border-t border-gold/10 pt-4">
            <p className="text-center text-xs text-muted-foreground">
              Need a new code? Complete the check below, then resend.
            </p>
            <TurnstileWidget
              key={captchaKey}
              action="login"
              onError={handleTurnstileError}
              onExpire={handleTurnstileExpire}
              onToken={handleTurnstileToken}
              resetKey={captchaKey}
            />
            {captchaError ? (
              <>
                <p className="text-center text-xs text-destructive">
                  {captchaError}
                </p>
                <Button
                  type="button"
                  variant="link"
                  size="sm"
                  onClick={resetCaptcha}
                >
                  Retry check
                </Button>
              </>
            ) : null}
            <Button
              type="button"
              variant="link"
              disabled={isSending || cooldownRemaining > 0}
              onClick={() => void requestCode(true)}
            >
              {resendLabel}
            </Button>
            <Button
              type="button"
              variant="link"
              className="text-muted-foreground"
              onClick={() => {
                setStep("email");
                setCode("");
                setCooldownUntil(0);
                resetCaptcha();
              }}
            >
              Use a different email
            </Button>
          </div>
        </form>
      )}
    </div>
  );
}
