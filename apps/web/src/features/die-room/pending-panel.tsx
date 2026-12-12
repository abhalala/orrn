import { useT } from "@orrn/i18n";
import { Button } from "@orrn/ui/components/button";
import { Dialog } from "@orrn/ui/components/dialog";
import { Field } from "@orrn/ui/components/field";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { toast } from "sonner";

import { FieldTextArea } from "@/features/catalog/field-text-area";
import { Can } from "@/shared/components/can";
import { trpc } from "@/shared/utils/trpc";

import type { CardData } from "./types";
import { useRefreshDieRoom, useRefusal } from "./use-die-room";

/** Imported placeholder card: production stays off until the server accepts the reviewed fields. */
export function PendingPanel({ card }: { card: CardData }) {
  const { t } = useT();
  const refresh = useRefreshDieRoom();
  const refusal = useRefusal();
  const { instance } = card;
  const [releasing, setReleasing] = useState(false);
  const [reviewNote, setReviewNote] = useState("");
  const [error, setError] = useState<string | null>(null);

  const release = useMutation({
    ...trpc.dieInstance.releasePending.mutationOptions(),
    onSuccess: async () => {
      await refresh();
      setReleasing(false);
      setReviewNote("");
      setError(null);
      toast.success(t("dieRoom.pending.releasedToast", { code: instance.code }));
    },
    onError: (e) => setError(refusal(e)),
  });

  if (instance.status !== "pending") return null;
  return (
    <section
      aria-labelledby="pending-title"
      data-testid="pending-panel"
      className="flex min-w-0 flex-col gap-3 rounded-card border border-border bg-tone-amber-tint p-4 text-foreground"
    >
      <h2 id="pending-title" className="m-0 text-[17px] leading-6 font-semibold tracking-[-0.01em]">
        {t("dieRoom.pending.title")}
      </h2>
      <p className="m-0 text-[14px] leading-6">{t("dieRoom.pending.body")}</p>
      {instance.notes ? <p className="m-0 text-[14px] leading-6 whitespace-pre-wrap">{instance.notes}</p> : null}
      <div className="flex flex-wrap gap-2">
        <Can do="masters.publish">
          <Button variant="secondary" onClick={() => setReleasing(true)} data-testid="pending-release">
            {t("dieRoom.pending.release")}
          </Button>
        </Can>
      </div>

      <Dialog
        open={releasing}
        onOpenChange={(open) => {
          if (!open && !release.isPending) setReleasing(false);
        }}
        title={t("dieRoom.pending.releaseTitle", { code: instance.code })}
        description={t("dieRoom.pending.releaseBody")}
        actions={
          <>
            <Button variant="secondary" disabled={release.isPending} onClick={() => setReleasing(false)}>
              {t("common.cancel")}
            </Button>
            <Button
              loading={release.isPending}
              onClick={() => {
                if (reviewNote.trim().length < 3) return setError(t("dieRoom.pending.reasonRequired"));
                setError(null);
                release.mutate({ id: instance.id, reviewNote: reviewNote.trim() });
              }}
              data-testid="pending-release-confirm"
            >
              {t("dieRoom.pending.releaseConfirm")}
            </Button>
          </>
        }
      >
        <Field label={t("dieRoom.pending.reviewNote")} error={error === t("dieRoom.pending.reasonRequired") ? error : undefined}>
          <FieldTextArea value={reviewNote} onChangeText={setReviewNote} rows={3} maxLength={500} />
        </Field>
        {error ? (
          <p role="alert" className={error === t("dieRoom.pending.reasonRequired") ? "sr-only" : "m-0 mt-2 text-[14px] leading-5 font-medium text-destructive"}>
            {error}
          </p>
        ) : null}
      </Dialog>
    </section>
  );
}
