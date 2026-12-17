import { useT } from "@orrn/i18n";
import { Button } from "@orrn/ui/components/button";
import { Dialog } from "@orrn/ui/components/dialog";
import { Field, TextInput } from "@orrn/ui/components/field";
import { useId, useState, type FormEvent } from "react";

import { SaveErrorNotice } from "./save-error-notice";
import type { SaveProblem } from "./use-pack-each";

/** Removing a saved bundle voids it: it asks first, and says why (the server keeps the reason). */
export function RemoveBundle({ serial, busy, problem, onRemove, onClose }: { serial: string; busy: boolean; problem: SaveProblem | null; onRemove(reason: string): void; onClose(): void }) {
  const { t } = useT();
  const formId = useId();
  const [reason, setReason] = useState("");
  const [missing, setMissing] = useState(false);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setMissing(!reason.trim());
    if (reason.trim()) onRemove(reason.trim());
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
      title={t("pack.each.removeTitle", { serial })}
      description={t("pack.each.removeBody")}
      actions={
        <>
          <Button variant="secondary" onClick={onClose} disabled={busy}>
            {t("common.cancel")}
          </Button>
          <Button type="submit" form={formId} variant="danger" loading={busy}>
            {t("pack.new.removeBundle")}
          </Button>
        </>
      }
    >
      <form id={formId} onSubmit={submit} noValidate className="flex flex-col gap-4">
        {problem ? <SaveErrorNotice problem={problem.kind === "unsure" ? { kind: "failed" } : problem} /> : null}
        <Field label={t("bundle.reason")} error={missing ? t("bundle.reasonRequired") : undefined}>
          <TextInput value={reason} onChangeText={setReason} maxLength={500} autoComplete="off" aria-required />
        </Field>
      </form>
    </Dialog>
  );
}
