import { useT, type Translate } from "@orrn/i18n";
import { useRouter } from "expo-router";
import { Alert } from "react-native";

import { Button } from "@/components/ui/button";

import type { Session } from "./each-session";
import { ProblemNote } from "./problem-note";
import type { SaveProblem } from "./review-step";

/** Under "Try again" when a save stays without a clear answer, so the packer is never stuck on it. */
export function WaysOut({ onStartNew }: { onStartNew: () => void }) {
  const { t } = useT();
  const router = useRouter();
  return (
    <>
      {/* Closes this screen, the draft stays: two open screens would share one draft file. */}
      <Button size="lg" variant="secondary" testID="check-list" label={t("pack.each.checkList")} onPress={() => router.dismissTo("/pack")} />
      <Button size="lg" variant="secondary" testID="start-new" label={t("pack.each.startNew")} onPress={onStartNew} />
    </>
  );
}

/** Why the session did not finish. Rejects with no clear answer don't hold it up: it can finish without them. */
export function FinishNote({ problem, busy, onSkip, testID }: { problem: SaveProblem; busy: boolean; onSkip: () => void; testID?: string }) {
  const { t } = useT();
  return (
    <>
      <ProblemNote problem={problem} testID={testID} />
      {problem.kind === "unsure" ? <Button variant="secondary" testID="skip-rejects" label={t("pack.each.skipRejects")} disabled={busy} onPress={onSkip} /> : null}
    </>
  );
}

/** The last word before the stuck session is let go: it may be saved, so look before packing it again. */
export function askStartNew(t: Translate, s: Session, onYes: () => void) {
  const open = s.pending?.whole ? s.bundles.length : 1;
  // Typed behind the stuck one and never sent.
  const unsent = s.pending?.whole ? 0 : s.bundles.filter((b) => !b.saved && b.key !== s.pending?.bundle.key).length;
  const body = [
    t("pack.each.startNewBody", { count: open }),
    ...(unsent > 0 ? [t("pack.each.startNewUnsent", { count: unsent })] : []),
    ...(s.rejects.length > 0 ? [t("pack.each.startNewRejects")] : []),
  ].join(" ");
  ask(t, t("pack.each.startNewTitle"), body, t("pack.each.startNew"), onYes);
}

export function askSkipRejects(t: Translate, onYes: () => void) {
  ask(t, t("pack.each.skipRejectsTitle"), t("pack.each.skipRejectsBody"), t("pack.each.skipRejects"), onYes);
}

function ask(t: Translate, title: string, body: string, yes: string, onYes: () => void) {
  Alert.alert(title, body, [
    { text: t("common.cancel"), style: "cancel" },
    { text: yes, style: "destructive", onPress: onYes },
  ]);
}
