import { useT } from "@orrn/i18n";
import { Button } from "@orrn/ui/components/button";
import { Dialog } from "@orrn/ui/components/dialog";
import { Link } from "@tanstack/react-router";

import type { PackDraft } from "./use-pack-draft";

/** Next to "Try again" when a save stays without a clear answer, so the packer is never stuck on it. */
export function WaysOut({ onStartNew }: { onStartNew(): void }) {
  const { t } = useT();
  return (
    <>
      <Button asChild variant="secondary" size="lg">
        <Link to="/pack">{t("pack.each.checkList")}</Link>
      </Button>
      <Button variant="secondary" size="lg" onClick={onStartNew}>
        {t("pack.each.startNew")}
      </Button>
    </>
  );
}

/** What the packer is about to leave: the whole stuck session, or only its rejects. */
export type Leaving = "session" | "rejects";

/** The last word before the screen stops trying: it may be saved, so look before packing it again. */
export function LeaveDialog({ leaving, draft, onLeave, onClose }: { leaving: Leaving; draft: PackDraft; onLeave(): void; onClose(): void }) {
  const { t } = useT();
  const session = leaving === "session";
  const p = draft.pending;
  const open = p?.whole ? draft.bundles.length : 1;
  // Rows typed before saves were one by one, behind the stuck one: these were never sent.
  const unsent = draft.bundles.filter((b, i) => !b.saved && !p?.whole && i !== p?.at).length;
  const body = session
    ? [
        t("pack.each.startNewBody", { count: open }),
        ...(unsent > 0 ? [t("pack.each.startNewUnsent", { count: unsent })] : []),
        ...((draft.rejects?.length ?? 0) > 0 ? [t("pack.each.startNewRejects")] : []),
      ].join(" ")
    : t("pack.each.skipRejectsBody");
  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      title={t(session ? "pack.each.startNewTitle" : "pack.each.skipRejectsTitle")}
      description={body}
      actions={
        <>
          <Button variant="secondary" onClick={onClose}>
            {t("common.cancel")}
          </Button>
          <Button variant="danger" onClick={onLeave}>
            {t(session ? "pack.each.startNew" : "pack.each.skipRejects")}
          </Button>
        </>
      }
    />
  );
}
