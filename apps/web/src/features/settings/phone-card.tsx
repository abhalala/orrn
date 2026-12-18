import { useT, type MessageKey } from "@orrn/i18n";
import { Button } from "@orrn/ui/components/button";
import { Dialog } from "@orrn/ui/components/dialog";
import { Field, TextInput } from "@orrn/ui/components/field";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useId, useState, type FormEvent } from "react";
import { toast } from "sonner";

import { phoneRequestErrorKey } from "@/features/auth/auth-errors";
import { CodeField } from "@/features/auth/code-field";
import { RESEND_SECONDS, useCountdown } from "@/features/auth/phone-sign-in";
import { MethodError } from "@/features/auth/sign-in-again";
import { INLINE_ERROR_META } from "@/shared/lib/query-errors";
import { queryClient, trpc } from "@/shared/utils/trpc";

import { MethodCard } from "./method-card";
import { Note } from "./ui";

const refresh = () => queryClient.invalidateQueries(trpc.auth.phone.mine.queryFilter());

/**
 * The person's own number for sign-in with a WhatsApp code (docs/WHATSAPP_OTP.md). Not there at all until a plant of
 * theirs has it switched on, or while a number is still saved (so it can always be removed). A code sent to the number
 * proves it; the number an admin typed on the Team tab only fills the field in.
 */
export function PhoneCard({ next }: { next: string }) {
  const { t } = useT();
  const mine = useQuery({ ...trpc.auth.phone.mine.queryOptions(), meta: INLINE_ERROR_META });
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState(false);
  if (!mine.data || (!mine.data.available && !mine.data.phone)) return null;
  const { phone, suggested, available } = mine.data;
  return (
    <MethodCard testId="sign-in-phone" title={t("settings.signIn.phone")} hint={t("settings.signIn.phoneHint")}>
      {phone ? <p className="m-0 text-[15px] font-semibold tabular-nums">{phone}</p> : null}
      {phone && !available ? <Note>{t("settings.signIn.phoneOff")}</Note> : null}
      <div className="flex flex-wrap gap-2">
        {available ? (
          <Button variant={phone ? "secondary" : "primary"} onClick={() => setAdding(true)} data-testid="phone-add">
            {phone ? t("settings.signIn.phoneChange") : t("settings.signIn.phoneAdd")}
          </Button>
        ) : null}
        {phone ? (
          <Button variant="secondary" onClick={() => setRemoving(true)} aria-label={`${t("common.remove")}: ${phone}`}>
            {t("common.remove")}
          </Button>
        ) : null}
      </div>
      {adding ? <AddDialog initial={phone ? "" : (suggested ?? "")} next={next} onClose={() => setAdding(false)} /> : null}
      {removing ? <RemoveDialog onClose={() => setRemoving(false)} /> : null}
    </MethodCard>
  );
}

function AddDialog({ initial, next, onClose }: { initial: string; next: string; onClose(): void }) {
  const { t } = useT();
  const formId = useId();
  const [phone, setPhone] = useState(initial);
  const [code, setCode] = useState("");
  const [sentTo, setSentTo] = useState<string | null>(null);
  const [fieldError, setFieldError] = useState<MessageKey | null>(null);
  const [error, setError] = useState<MessageKey | null>(null);
  const [wait, startWait] = useCountdown();

  const fail = (thrown: unknown) => {
    const key = phoneRequestErrorKey(thrown);
    if (key === "auth.errors.phoneInvalid" && !sentTo) setFieldError(key);
    else setError(key);
  };
  const start = useMutation({
    ...trpc.auth.phone.startVerify.mutationOptions(),
    onSuccess: (sent) => {
      setCode("");
      setSentTo(sent.phone);
      startWait(RESEND_SECONDS);
    },
    onError: fail,
  });
  const confirm = useMutation({
    ...trpc.auth.phone.confirmVerify.mutationOptions(),
    onSuccess: async () => {
      await refresh();
      toast.success(t("settings.signIn.phoneAdded"));
      onClose();
    },
    onError: (thrown) => {
      if (thrown.data?.code !== "BAD_REQUEST") return fail(thrown);
      setCode("");
      setFieldError("auth.errors.phoneCodeWrong");
    },
  });
  const pending = start.isPending || confirm.isPending;

  const send = () => {
    if (pending) return;
    setError(null);
    if (!phone.trim()) return setFieldError("auth.phone.numberRequired");
    setFieldError(null);
    start.mutate({ phone: sentTo ?? phone });
  };
  const check = (value = code) => {
    if (pending || !sentTo) return;
    setError(null);
    if (value.length !== 6) return setFieldError("auth.totp.codeRequired");
    setFieldError(null);
    confirm.mutate({ phone: sentTo, code: value });
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => (open ? undefined : onClose())}
      title={t("settings.signIn.phone")}
      description={sentTo ? t("settings.signIn.phoneSent", { phone: sentTo }) : t("settings.signIn.phoneHint")}
      actions={
        <>
          <Button variant="secondary" onClick={onClose}>
            {t("common.cancel")}
          </Button>
          <Button type="submit" form={formId} loading={sentTo ? confirm.isPending : start.isPending}>
            {sentTo ? t("settings.signIn.phoneConfirm") : t("auth.phone.send")}
          </Button>
        </>
      }
    >
      <form
        id={formId}
        noValidate
        className="flex flex-col gap-4"
        onSubmit={(e: FormEvent) => {
          e.preventDefault();
          if (sentTo) check();
          else send();
        }}
      >
        {sentTo ? (
          <>
            <CodeField label={t("auth.phone.code")} value={code} onValueChange={setCode} onComplete={check} error={fieldError ? t(fieldError) : undefined} />
            <Button type="button" variant="ghost" disabled={wait > 0 || pending} onClick={send}>
              {wait > 0 ? t("auth.phone.resendIn", { seconds: wait }) : t("auth.phone.resend")}
            </Button>
          </>
        ) : (
          <Field label={t("auth.phone.number")} hint={t("auth.phone.numberHint")} error={fieldError ? t(fieldError) : undefined}>
            <TextInput type="tel" inputMode="tel" autoComplete="tel" maxLength={24} value={phone} onChange={(e) => setPhone(e.currentTarget.value)} />
          </Field>
        )}
        {error ? <MethodError error={error} next={next} /> : null}
      </form>
    </Dialog>
  );
}

function RemoveDialog({ onClose }: { onClose(): void }) {
  const { t } = useT();
  const [error, setError] = useState<MessageKey | null>(null);
  const remove = useMutation({
    ...trpc.auth.phone.remove.mutationOptions(),
    onSuccess: async () => {
      await refresh();
      toast.success(t("settings.signIn.phoneRemoved"));
      onClose();
    },
    onError: (thrown) => setError(phoneRequestErrorKey(thrown)),
  });
  return (
    <Dialog
      open
      onOpenChange={(open) => (open ? undefined : onClose())}
      title={t("settings.signIn.phoneRemoveTitle")}
      description={t("settings.signIn.phoneRemoveBody")}
      actions={
        <>
          <Button variant="secondary" onClick={onClose}>
            {t("common.cancel")}
          </Button>
          <Button variant="danger" loading={remove.isPending} onClick={() => remove.mutate()}>
            {t("common.remove")}
          </Button>
        </>
      }
    >
      {error ? <MethodError error={error} next="/settings?tab=sign-in" /> : null}
    </Dialog>
  );
}
