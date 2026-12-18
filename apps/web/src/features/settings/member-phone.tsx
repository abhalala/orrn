import { useT } from "@orrn/i18n";
import { Button } from "@orrn/ui/components/button";
import { Dialog } from "@orrn/ui/components/dialog";
import { Field, TextInput } from "@orrn/ui/components/field";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useId, useState, type FormEvent } from "react";
import { toast } from "sonner";

import { Can } from "@/shared/components/can";
import { trpc } from "@/shared/utils/trpc";

type Row = { id: string; phone: string | null };

/**
 * A member's WhatsApp number in this plant (`company.membersSetPhone`, `users.manage`), so the plant can reach them.
 * It is typed, not proved: it never signs anybody in. `locked`: an owner's row for somebody who is not an owner.
 */
export function MemberPhone({ member, name, locked }: { member: Row; name: string; locked: boolean }) {
  const { t } = useT();
  const [open, setOpen] = useState(false);
  const shown = member.phone ? <span className="whitespace-nowrap tabular-nums">{member.phone}</span> : null;
  if (locked) return shown;
  const action = member.phone ? t("settings.team.phoneChange") : t("settings.team.phoneAdd");
  return (
    <Can do="users.manage" fallback={shown}>
      <div className="flex min-w-0 flex-col items-start gap-1">
        {shown}
        <Button variant="secondary" size="sm" aria-label={`${action}: ${name}`} onClick={() => setOpen(true)} data-testid="member-phone">
          {action}
        </Button>
      </div>
      {open ? <PhoneDialog member={member} name={name} onClose={() => setOpen(false)} /> : null}
    </Can>
  );
}

function PhoneDialog({ member, name, onClose }: { member: Row; name: string; onClose(): void }) {
  const { t } = useT();
  const queryClient = useQueryClient();
  const formId = useId();
  const [value, setValue] = useState(member.phone ?? "");
  const [error, setError] = useState<string | undefined>();
  const save = useMutation({
    ...trpc.company.membersSetPhone.mutationOptions(),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: trpc.company.membersList.queryKey() });
      toast.success(t("settings.team.phoneSaved"));
      onClose();
    },
    onError: (e) => {
      const code = e.data?.code;
      setError(code === "CONFLICT" ? t("settings.team.phoneTaken") : code === "BAD_REQUEST" ? t("auth.errors.phoneInvalid") : t("settings.team.phoneFailed"));
    },
  });
  return (
    <Dialog
      open
      onOpenChange={(open) => (open ? undefined : onClose())}
      title={t("settings.team.phoneTitle", { name })}
      actions={
        <>
          <Button variant="secondary" onClick={onClose}>
            {t("common.cancel")}
          </Button>
          <Button type="submit" form={formId} loading={save.isPending}>
            {t("common.save")}
          </Button>
        </>
      }
    >
      <form
        id={formId}
        noValidate
        onSubmit={(e: FormEvent) => {
          e.preventDefault();
          setError(undefined);
          save.mutate({ membershipId: member.id, phone: value.trim() || null });
        }}
      >
        <Field label={t("settings.team.phone")} hint={t("settings.team.phoneHint")} error={error}>
          <TextInput type="tel" inputMode="tel" autoComplete="off" maxLength={24} value={value} onChange={(e) => setValue(e.currentTarget.value)} />
        </Field>
      </form>
    </Dialog>
  );
}
