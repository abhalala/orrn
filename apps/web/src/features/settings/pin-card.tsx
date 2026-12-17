import { useT, type MessageKey } from "@orrn/i18n";
import { Button } from "@orrn/ui/components/button";
import { Chip } from "@orrn/ui/components/chip";
import { useMutation } from "@tanstack/react-query";
import { useState, type FormEvent } from "react";
import { toast } from "sonner";

import { CodeField } from "@/features/auth/code-field";
import { MethodError } from "@/features/auth/sign-in-again";
import { freshSignInNeeded } from "@/shared/lib/strong-sign-in";
import { queryClient, trpc } from "@/shared/utils/trpc";

import { MethodCard } from "./method-card";
import { Note } from "./ui";

const codeOf = (error: unknown) => (error as { data?: { code?: string } | null } | null)?.data?.code;

/** Settings > Sign-in: the person's own PIN. Shown where their plant takes PINs, or to remove one left over. */
export function PinCard({ pin, next }: { pin: { set: boolean; locked: boolean; allowed: boolean }; next: string }) {
  const { t } = useT();
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState("");
  const [error, setError] = useState<MessageKey | null>(null);
  const refresh = () => queryClient.invalidateQueries(trpc.auth.signInMethods.queryFilter());
  const onError = (failure: unknown) =>
    setError(freshSignInNeeded(failure) ? "auth.errors.signInAgain" : codeOf(failure) === "BAD_REQUEST" ? "settings.signIn.pinWeak" : "errors.generic");

  const save = useMutation(
    trpc.auth.setPin.mutationOptions({
      onSuccess: () => {
        setEditing(false);
        toast.success(t("settings.signIn.pinSaved"));
        void refresh();
      },
      onError,
      onSettled: () => setValue(""),
    }),
  );
  const remove = useMutation(
    trpc.auth.removePin.mutationOptions({
      onSuccess: () => {
        toast.success(t("settings.signIn.pinRemoved"));
        void refresh();
      },
      onError,
    }),
  );
  if (!pin.allowed && !pin.set) return null;

  return (
    <MethodCard
      testId="sign-in-pin"
      title={t("settings.signIn.pin")}
      hint={t("settings.signIn.pinHint")}
      status={
        <Chip tone={pin.set && !pin.locked ? "green" : "neutral"}>
          {t(pin.locked ? "settings.signIn.pinLocked" : pin.set ? "settings.signIn.passwordSet" : "settings.signIn.passwordNotSet")}
        </Chip>
      }
    >
      {pin.locked ? <Note>{t("settings.signIn.pinLockedHint")}</Note> : null}
      {editing ? (
        <form
          className="flex max-w-xs flex-col gap-3"
          onSubmit={(e: FormEvent) => {
            e.preventDefault();
            if (value.length !== 6) return setError("auth.pin.sixDigits");
            setError(null);
            save.mutate({ pin: value });
          }}
        >
          {/* Shown while it is chosen: there is no second field to catch a slip. */}
          <CodeField label={t("settings.signIn.pinNew")} value={value} onValueChange={setValue} autoComplete="off" />
          <div className="flex flex-wrap gap-2">
            <Button type="submit" loading={save.isPending}>
              {t("common.save")}
            </Button>
            <Button
              type="button"
              variant="secondary"
              onClick={() => {
                setEditing(false);
                setValue("");
                setError(null);
              }}
            >
              {t("common.cancel")}
            </Button>
          </div>
        </form>
      ) : (
        <div className="flex flex-wrap gap-2">
          {pin.allowed ? (
            <Button variant="secondary" onClick={() => setEditing(true)}>
              {t(pin.set ? "settings.signIn.pinChange" : "settings.signIn.pinSet")}
            </Button>
          ) : null}
          {pin.set ? (
            <Button variant="secondary" loading={remove.isPending} onClick={() => remove.mutate()} aria-label={`${t("common.remove")}: ${t("settings.signIn.pin")}`}>
              {t("common.remove")}
            </Button>
          ) : null}
        </div>
      )}
      {error ? <MethodError error={error} next={next} /> : null}
    </MethodCard>
  );
}
