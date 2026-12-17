import { useT, type MessageKey } from "@orrn/i18n";
import { Button } from "@orrn/ui/components/button";
import { useMutation } from "@tanstack/react-query";
import { useRef, useState, type FormEvent, type Ref } from "react";

import { queryClient, trpc } from "@/shared/utils/trpc";

import { CodeField } from "../code-field";
import { FormAlert } from "../form-alert";
import { pinChangeErrorKey } from "../auth-errors";
import { StepHeading } from "./step-heading";

/** Signed in with a temporary PIN: the person chooses their own (`auth.changeInitialPin`), which opens the rest. */
export function PinStep({ onDone, headingRef }: { onDone(): void; headingRef?: Ref<HTMLHeadingElement> }) {
  const { t } = useT();
  const [pin, setPin] = useState("");
  const [again, setAgain] = useState("");
  const [errors, setErrors] = useState<{ pin?: MessageKey; again?: MessageKey; form?: MessageKey }>({});
  const pinRef = useRef<HTMLInputElement>(null);
  const againRef = useRef<HTMLInputElement>(null);
  const change = useMutation(trpc.auth.changeInitialPin.mutationOptions());

  async function submit(second = again) {
    if (change.isPending) return;
    if (pin.length !== 6) {
      setErrors({ pin: "auth.pin.sixDigits" });
      return pinRef.current?.focus();
    }
    if (second !== pin) {
      setErrors({ again: "welcome.pin.mismatch" });
      setAgain("");
      return againRef.current?.focus();
    }
    setErrors({});
    try {
      await change.mutateAsync({ pin });
    } catch (error) {
      const { field, key } = pinChangeErrorKey(error);
      // The first answer may have been lost on the way: then the new PIN is saved already.
      if (field === "form") {
        const me = await queryClient.fetchQuery({ ...trpc.auth.me.queryOptions(), staleTime: 0 }).catch(() => null);
        if (me && !me.user.mustChangePin) return onDone();
      }
      setErrors({ [field]: key });
      if (field === "pin") {
        setPin("");
        setAgain("");
        pinRef.current?.focus();
      }
      return;
    }
    await queryClient.invalidateQueries(trpc.auth.me.queryFilter());
    onDone();
  }

  return (
    <div className="flex flex-col gap-6">
      <StepHeading headingRef={headingRef} title={t("welcome.pin.title")} body={t("welcome.pin.body")} />
      <form
        noValidate
        className="flex flex-col gap-5"
        aria-busy={change.isPending || undefined}
        onSubmit={(e: FormEvent) => {
          e.preventDefault();
          void submit();
        }}
      >
        <CodeField ref={pinRef} secret label={t("settings.team.pin.new")} value={pin} onValueChange={setPin} onComplete={() => againRef.current?.focus()} error={errors.pin && t(errors.pin)} />
        <CodeField ref={againRef} secret label={t("welcome.pin.again")} value={again} onValueChange={setAgain} onComplete={(full) => void submit(full)} error={errors.again && t(errors.again)} />
        {errors.form ? <FormAlert>{t(errors.form)}</FormAlert> : null}
        <Button type="submit" size="lg" loading={change.isPending} className="w-full">
          {change.isPending ? t("welcome.password.submitting") : t("welcome.pin.submit")}
        </Button>
      </form>
    </div>
  );
}
