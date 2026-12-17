import { cleanUsername, PIN_ROLES, USERNAME, type PinRole } from "@orrn/domain";
import { useT, type MessageKey } from "@orrn/i18n";
import { Button } from "@orrn/ui/components/button";
import { Field, TextInput } from "@orrn/ui/components/field";
import { FormActions } from "@orrn/ui/components/form-actions";
import { NativeSelect } from "@orrn/ui/components/native-select";
import { Sheet } from "@orrn/ui/components/sheet";
import { useQueryClient } from "@tanstack/react-query";
import { useState, type FormEvent } from "react";
import { toast } from "sonner";

import { CodeField } from "@/features/auth/code-field";
import { useOnceMutation } from "@/shared/lib/once-mutation";
import { trpc } from "@/shared/utils/trpc";

import { operatorPinErrorKey } from "./operator-pin-errors";

export type PinMember = { id: string; role: string; user: { name: string; email: string }; pin: { username: string; locked: boolean } | null };

/**
 * "Add operator" (a floor login with no email or Google account) or, given a member, "Set PIN": their username and a new
 * PIN, which also unlocks one that wrong tries ended. The PIN shows while it is typed, to tell the person.
 */
export function OperatorPinSheet({ open, member, onClose }: { open: boolean; member: PinMember | null; onClose(): void }) {
  const { t } = useT();
  const title = member ? t("settings.team.pin.setTitle", { name: member.user.name || member.user.email }) : t("settings.team.pin.addTitle");
  return (
    <Sheet
      open={open}
      onOpenChange={(next) => !next && onClose()}
      title={title}
      footer={
        <FormActions sticky={false}>
          <Button type="button" variant="secondary" onClick={onClose}>
            {t("common.cancel")}
          </Button>
          <Button type="submit" form="operator-pin-form" data-testid="operator-pin-save">
            {t("common.save")}
          </Button>
        </FormActions>
      }
    >
      {open ? <OperatorPinForm key={member?.id ?? "new"} member={member} onClose={onClose} /> : null}
    </Sheet>
  );
}

function OperatorPinForm({ member, onClose }: { member: PinMember | null; onClose(): void }) {
  const { t } = useT();
  const queryClient = useQueryClient();
  const [name, setName] = useState("");
  const [role, setRole] = useState<PinRole>("operator");
  const [username, setUsername] = useState(member?.pin?.username ?? "");
  const [pin, setPin] = useState("");
  const [temporary, setTemporary] = useState(true);
  const [error, setError] = useState<{ field: "name" | "username" | "pin"; key: MessageKey } | null>(null);

  const done = {
    onSuccess: () => {
      toast.success(t(member ? "settings.team.pin.saved" : "settings.team.pin.added"));
      void queryClient.invalidateQueries({ queryKey: trpc.company.membersList.queryKey() });
      onClose();
    },
    onError: (failure: unknown) => {
      const key = operatorPinErrorKey(failure);
      setError({ field: key === "settings.team.pin.taken" ? "username" : "pin", key });
    },
  };
  const add = useOnceMutation(trpc.company.membersAddOperator.mutationOptions(done));
  const set = useOnceMutation(trpc.company.membersSetPin.mutationOptions(done));

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (add.isPending || set.isPending) return;
    const cleaned = cleanUsername(username);
    if (!member && !name.trim()) return setError({ field: "name", key: "settings.team.pin.nameNeeded" });
    if (!USERNAME.test(cleaned)) return setError({ field: "username", key: "settings.team.pin.usernameRule" });
    if (pin.length !== 6) return setError({ field: "pin", key: "auth.pin.sixDigits" });
    setError(null);
    if (member) set.mutate({ membershipId: member.id, username: cleaned, pin, temporary });
    else add.mutate({ name: name.trim(), role, username: cleaned, pin, temporary });
  };
  const errorFor = (field: "name" | "username" | "pin") => (error?.field === field ? t(error.key) : undefined);

  return (
    <form id="operator-pin-form" onSubmit={submit} className="flex min-w-0 flex-col gap-4" noValidate aria-busy={add.isPending || set.isPending || undefined}>
      {member ? null : (
        <>
          <Field label={t("settings.team.name")} error={errorFor("name")}>
            <TextInput value={name} onChangeText={setName} autoComplete="off" maxLength={100} data-testid="operator-name" />
          </Field>
          <Field id="operator-role-select" label={t("settings.team.role")} hint={t(`settings.team.roleHints.${role}`)}>
            <NativeSelect id="operator-role-select" value={role} onChange={(e) => setRole(e.target.value as PinRole)} data-testid="operator-role">
              {PIN_ROLES.map((r) => (
                <option key={r} value={r}>
                  {t(`roles.${r}`)}
                </option>
              ))}
            </NativeSelect>
          </Field>
        </>
      )}
      <Field label={t("auth.pin.username")} hint={t("settings.team.pin.usernameRule")} error={errorFor("username")}>
        <TextInput value={username} onChangeText={setUsername} autoComplete="off" autoCapitalize="none" autoCorrect="off" spellCheck={false} maxLength={32} data-testid="operator-username" />
      </Field>
      <CodeField label={t("settings.team.pin.new")} hint={t("settings.team.pin.newHint")} value={pin} onValueChange={setPin} autoComplete="off" error={errorFor("pin")} />
      <label className="flex min-h-11 cursor-pointer items-start gap-3 text-[15px] leading-5 text-foreground">
        <input
          type="checkbox"
          checked={temporary}
          onChange={(e) => setTemporary(e.currentTarget.checked)}
          className="size-5 shrink-0 cursor-pointer accent-[var(--ink)]"
          data-testid="operator-pin-temporary"
        />
        <span className="flex min-w-0 flex-col gap-1">
          {t("settings.team.pin.temporary")}
          <span className="text-[13px] leading-5 text-muted-foreground">{t("settings.team.pin.temporaryHint")}</span>
        </span>
      </label>
    </form>
  );
}
