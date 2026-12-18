import { useT, type MessageKey } from "@orrn/i18n";
import { Button } from "@orrn/ui/components/button";
import { Field, TextInput } from "@orrn/ui/components/field";
import { useMutation } from "@tanstack/react-query";
import { useEffect, useId, useRef, useState, type FormEvent } from "react";

import { authClient } from "@/shared/lib/auth-client";
import { trpc } from "@/shared/utils/trpc";

import { phoneCodeErrorKey, phoneRequestErrorKey } from "./auth-errors";
import { CodeField } from "./code-field";
import { FormAlert } from "./form-alert";
import { usePageTitle } from "./use-page-title";

/** The server sends at most one code a minute to a number (`OTP_RESEND_MS`). */
export const RESEND_SECONDS = 60;

/** Counts down to 0 once a second; `start` begins again. */
export function useCountdown(): [seconds: number, start: (from: number) => void] {
  const [seconds, setSeconds] = useState(0);
  const running = seconds > 0;
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => setSeconds((s) => Math.max(0, s - 1)), 1000);
    return () => clearInterval(timer);
  }, [running]);
  return [seconds, setSeconds];
}

/**
 * Sign-in with a code sent over WhatsApp (docs/WHATSAPP_OTP.md): the number, then the code. Reached from a button that
 * shows only where a plant has it switched on. The server never says whether a number is known, so neither does this.
 */
export function PhoneSignIn({ finish, onBack, heading }: { finish: () => Promise<void>; onBack(): void; heading: boolean }) {
  const { t } = useT();
  const [phone, setPhone] = useState("");
  const [sentTo, setSentTo] = useState<string | null>(null);
  const [code, setCode] = useState("");
  const [fieldError, setFieldError] = useState<MessageKey | null>(null);
  const [error, setError] = useState<MessageKey | null>(null);
  const [verifying, setVerifying] = useState(false);
  const [wait, startWait] = useCountdown();
  const inputRef = useRef<HTMLInputElement>(null);
  const bodyId = useId();
  const request = useMutation(trpc.auth.phone.requestCode.mutationOptions());
  const pending = verifying || request.isPending;
  const title = sentTo ? t("auth.phone.codeTitle") : t("auth.phone.title");
  usePageTitle(heading ? title : null);

  // Each step puts the keyboard where the next thing is typed.
  useEffect(() => inputRef.current?.focus(), [sentTo]);

  async function send() {
    if (pending) return;
    const typed = phone.trim();
    setError(null);
    if (!typed) {
      setFieldError("auth.phone.numberRequired");
      return inputRef.current?.focus();
    }
    setFieldError(null);
    try {
      await request.mutateAsync({ phone: typed });
      setCode("");
      setSentTo(typed);
      startWait(RESEND_SECONDS);
    } catch (thrown) {
      const key = phoneRequestErrorKey(thrown);
      if (key === "auth.errors.phoneInvalid" && !sentTo) setFieldError(key);
      else setError(key);
    }
  }

  async function verify(value = code) {
    if (pending || !sentTo) return;
    if (value.length !== 6) {
      setFieldError("auth.totp.codeRequired");
      return inputRef.current?.focus();
    }
    setFieldError(null);
    setError(null);
    setVerifying(true);
    try {
      const { error: failure } = await authClient.$fetch<{ status: boolean }>("/sign-in/phone-number", { method: "POST", body: { phoneNumber: sentTo, code: value } });
      if (failure) {
        const key = phoneCodeErrorKey(failure);
        if (key === "auth.errors.phoneCodeWrong") {
          setCode("");
          setFieldError(key);
          inputRef.current?.focus();
        } else setError(key);
        return;
      }
      authClient.$store.notify("$sessionSignal");
      await finish();
    } catch (thrown) {
      setError(phoneCodeErrorKey(thrown as Error));
    } finally {
      setVerifying(false);
    }
  }

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    void (sentTo ? verify() : send());
  };

  return (
    <div data-slot="phone-sign-in" className="flex w-full min-w-0 flex-col gap-6">
      <div className="flex flex-col gap-2">
        {heading ? <h1 className="orrn-auth-title">{title}</h1> : null}
        <p id={bodyId} role={sentTo ? "status" : undefined} className="m-0 text-[15px] leading-6 text-muted-foreground">
          {sentTo ? t("auth.phone.codeBody", { phone: sentTo }) : t("auth.phone.body")}
        </p>
      </div>
      <form noValidate onSubmit={onSubmit} className="flex flex-col gap-5" aria-busy={pending || undefined}>
        {sentTo ? (
          <CodeField
            ref={inputRef}
            label={t("auth.phone.code")}
            value={code}
            onValueChange={setCode}
            onComplete={(full) => void verify(full)}
            error={fieldError ? t(fieldError) : undefined}
            describedBy={bodyId}
          />
        ) : (
          <Field label={t("auth.phone.number")} hint={t("auth.phone.numberHint")} error={fieldError ? t(fieldError) : undefined}>
            <TextInput ref={inputRef} type="tel" name="phone" autoComplete="tel" inputMode="tel" maxLength={24} value={phone} onChange={(e) => setPhone(e.currentTarget.value)} />
          </Field>
        )}
        {error ? <FormAlert>{t(error)}</FormAlert> : null}
        <Button type="submit" size="lg" className="w-full" loading={sentTo ? verifying : request.isPending} data-testid="phone-submit">
          {sentTo ? t("auth.login.submit") : t("auth.phone.send")}
        </Button>
        <div className="flex flex-col items-stretch gap-1">
          {sentTo ? (
            <>
              <Button type="button" variant="ghost" className="h-auto min-h-11 w-full whitespace-normal py-2 text-center" disabled={wait > 0 || pending} onClick={() => void send()}>
                {wait > 0 ? t("auth.phone.resendIn", { seconds: wait }) : t("auth.phone.resend")}
              </Button>
              <Button
                type="button"
                variant="ghost"
                className="h-auto min-h-11 w-full whitespace-normal py-2 text-center"
                onClick={() => {
                  setSentTo(null);
                  setFieldError(null);
                  setError(null);
                }}
              >
                {t("auth.phone.otherNumber")}
              </Button>
            </>
          ) : null}
          <Button type="button" variant="ghost" className="h-auto min-h-11 w-full whitespace-normal py-2 text-center text-muted-foreground" onClick={onBack}>
            {t("auth.phone.back")}
          </Button>
        </div>
      </form>
    </div>
  );
}
