import { useT, type MessageKey } from "@orrn/i18n";
import { Button } from "@orrn/ui/components/button";
import { Field, TextInput } from "@orrn/ui/components/field";
import { useRef, useState, type FormEvent } from "react";

import { authClient } from "@/shared/lib/auth-client";

import { signInErrorKey } from "./auth-errors";
import { CodeField } from "./code-field";
import { FormAlert } from "./form-alert";
import { usePageTitle } from "./use-page-title";

/** The sign-in page's PIN step, for floor staff: a username and six digits, both set by their manager. The server decides who may (`@orrn/auth` pin.ts). */
export function PinSignIn({ finish, onBack }: { finish: () => Promise<void>; onBack: () => void }) {
  const { t } = useT();
  const [username, setUsername] = useState("");
  const [pin, setPin] = useState("");
  const [error, setError] = useState<MessageKey | null>(null);
  const [pending, setPending] = useState(false);
  const pinRef = useRef<HTMLInputElement>(null);
  usePageTitle(t("auth.pin.title"));

  async function submit(value = pin) {
    if (pending) return;
    if (!username.trim()) return setError("auth.pin.usernameNeeded");
    if (value.length !== 6) return setError("auth.pin.sixDigits");
    setError(null);
    setPending(true);
    try {
      const { error: failure } = await authClient.$fetch<{ status: boolean }>("/sign-in/pin", { method: "POST", body: { username: username.trim(), pin: value } });
      if (failure) {
        setError(signInErrorKey(failure));
        setPin("");
        pinRef.current?.focus();
        return;
      }
      authClient.$store.notify("$sessionSignal");
      await finish();
    } catch (thrown) {
      setError(signInErrorKey(thrown as Error));
    } finally {
      setPending(false);
    }
  }

  return (
    <div data-slot="pin-sign-in" className="flex w-full min-w-0 flex-col gap-6">
      <div className="flex flex-col gap-2">
        <h1 className="orrn-auth-title">{t("auth.pin.title")}</h1>
        <p className="m-0 text-[15px] leading-6 text-muted-foreground">{t("auth.pin.body")}</p>
      </div>
      <form
        noValidate
        className="flex flex-col gap-5"
        aria-busy={pending || undefined}
        onSubmit={(e: FormEvent) => {
          e.preventDefault();
          void submit();
        }}
      >
        <Field label={t("auth.pin.username")}>
          <TextInput
            name="username"
            autoComplete="off"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            autoFocus
            value={username}
            onChange={(e) => setUsername(e.currentTarget.value)}
          />
        </Field>
        <CodeField ref={pinRef} secret label={t("auth.pin.label")} value={pin} onValueChange={setPin} onComplete={(full) => void submit(full)} />
        {error ? (
          <FormAlert>
            <span data-testid="pin-error">{t(error)}</span>
          </FormAlert>
        ) : null}
        <Button type="submit" size="lg" loading={pending} className="w-full">
          {pending ? t("auth.login.submitting") : t("auth.login.submit")}
        </Button>
        <Button type="button" variant="ghost" className="h-auto min-h-11 w-full whitespace-normal py-2 text-center text-muted-foreground" onClick={onBack}>
          {t("auth.pin.back")}
        </Button>
      </form>
    </div>
  );
}
