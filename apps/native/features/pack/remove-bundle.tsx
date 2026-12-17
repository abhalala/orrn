import { useT } from "@orrn/i18n";
import { useState } from "react";
import { Text } from "react-native";

import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { Sheet } from "@/components/ui/sheet";

import { ProblemNote } from "./problem-note";
import type { SaveProblem } from "./review-step";

/** Removing a saved bundle voids it: it asks first, and says why (the server keeps the reason). */
export function RemoveBundle({ serial, busy, problem, onRemove, onClose }: { serial: string; busy: boolean; problem: SaveProblem | null; onRemove: (reason: string) => void; onClose: () => void }) {
  const { t } = useT();
  const [reason, setReason] = useState("");
  const [missing, setMissing] = useState(false);
  const submit = () => {
    if (busy) return;
    const text = reason.trim();
    setMissing(!text);
    if (text) onRemove(text);
  };
  return (
    <Sheet
      visible
      onClose={() => {
        if (!busy) onClose();
      }}
      title={t("pack.each.removeTitle", { serial })}
    >
      <Text className="font-sans text-[15px] leading-6 text-ink-muted">{t("pack.each.removeBody")}</Text>
      {problem ? <ProblemNote problem={problem} /> : null}
      <Field label={t("bundle.reason")} value={reason} onChangeText={setReason} maxLength={500} autoComplete="off" error={missing ? t("bundle.reasonRequired") : null} />
      <Button size="lg" variant="danger" label={t("pack.new.removeBundle")} loading={busy} onPress={submit} />
      <Button variant="ghost" label={t("common.cancel")} disabled={busy} onPress={onClose} />
    </Sheet>
  );
}
