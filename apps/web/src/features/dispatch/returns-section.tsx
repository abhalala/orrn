import { useT } from "@orrn/i18n";
import { Button } from "@orrn/ui/components/button";
import { Field } from "@orrn/ui/components/field";
import { Sheet } from "@orrn/ui/components/sheet";
import { Undo2 } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { toast } from "sonner";

import { FieldTextArea } from "@/features/catalog/field-text-area";
import { Can } from "@/shared/components/can";
import { useFmt } from "@/shared/lib/fmt";
import { bookDateText, kgGrouped2 } from "@/shared/lib/fmt-text";
import { trpcClient } from "@/shared/utils/trpc";

import type { DispatchItem } from "./group-items";
import { BundleTicks, ReturnSheet } from "./return-sheet";
import { returnErrorText, type Picked, type ReturnBundle } from "./returns";

type Sum = { bundles: number; weightG: number };

/** A row of `getDispatch().returns`: what was recorded, and which of its bundles are still back. */
export type DispatchReturnRow = {
  id: string;
  returnedOn: string;
  reason: string;
  bundles: number;
  weightG: number;
  createdByName: string | null;
  undoneAt: string | Date | null;
  undoneByName: string | null;
  undoReason: string | null;
  items: ReturnBundle[];
};

/**
 * What came back after a completed dispatch. The hero above counts what stayed with the customer; here is what
 * left and what came back, each return with its day, reason and bundles, and the way to undo a wrong one.
 * The packing list below is the paper that went with the truck and never changes.
 */
export function ReturnsSection({
  dispatch,
  items,
  sent,
  returned,
  returns,
  onChanged,
}: {
  dispatch: { id: string; code: string; leftOn: string | null };
  items: readonly DispatchItem[];
  sent: Sum;
  returned: Sum;
  returns: readonly DispatchReturnRow[];
  onChanged(): void;
}) {
  const { t } = useT();
  const fmt = useFmt();
  const [open, setOpen] = useState(false);
  const [undoing, setUndoing] = useState<DispatchReturnRow | null>(null);
  const out = useMemo(
    () => items.filter((i) => !i.returnId).map(({ bundleId, serial, weightG }) => ({ bundleId, serial, weightG })).sort((a, b) => a.serial.localeCompare(b.serial, "en", { numeric: true })),
    [items],
  );
  const back = useMemo(() => new Set(items.filter((i) => i.returnId).map((i) => i.bundleId)), [items]);
  const left = sent.bundles > returned.bundles;

  const button = (
    <Can do="dispatch.return">
      <Button variant="secondary" onClick={() => setOpen(true)} aria-haspopup="dialog" data-testid="record-return">
        <Undo2 aria-hidden="true" strokeWidth={2} />
        {t("dispatch.returns.button")}
      </Button>
    </Can>
  );

  return (
    <>
      {returns.length === 0 ? (
        <div className="flex">{left ? button : null}</div>
      ) : (
        <section aria-labelledby="dispatch-returns" data-testid="dispatch-returns" className="flex min-w-0 flex-col gap-3 rounded-card border border-border bg-card p-4 sm:p-5">
          <div className="flex min-w-0 flex-wrap items-start justify-between gap-3">
            <div className="flex min-w-0 flex-col gap-0.5">
              <h2 id="dispatch-returns" className="m-0 font-display text-[19px] font-bold tracking-[-0.02em]">
                {t("dispatch.returns.section.title")}
              </h2>
              {returned.bundles > 0 ? (
                <p className="m-0 text-[15px] leading-6 tabular-nums" data-testid="returns-summary">
                  {t("dispatch.returns.section.sent", { count: sent.bundles, kg: kgGrouped2(fmt, sent.weightG) })}.{" "}
                  {t("dispatch.returns.section.back", { count: returned.bundles, kg: kgGrouped2(fmt, returned.weightG) })}.
                </p>
              ) : null}
            </div>
            {left ? button : null}
          </div>
          <ul className="m-0 flex list-none flex-col divide-y divide-border p-0">
            {returns.map((r) => {
              const undone = r.undoneAt !== null;
              const partly = !undone && r.items.length < r.bundles;
              return (
                <li key={r.id} data-return={undone ? "undone" : "back"} className="flex min-w-0 flex-wrap items-start justify-between gap-x-4 gap-y-2 py-3">
                  <div className="flex min-w-0 flex-1 basis-60 flex-col gap-0.5">
                    <p className={`m-0 text-[15px] font-semibold tabular-nums ${undone ? "text-muted-foreground line-through" : ""}`}>
                      {t("dispatch.returns.section.row", { count: r.bundles, kg: kgGrouped2(fmt, r.weightG), date: bookDateText(fmt, r.returnedOn) })}
                    </p>
                    <p className="m-0 text-[15px] leading-6 break-words">{r.reason}</p>
                    {r.items.length > 0 ? <p className="m-0 font-mono text-[13px] leading-5 break-words text-muted-foreground">{r.items.map((i) => i.serial).join(", ")}</p> : null}
                    {r.createdByName ? <p className="m-0 text-[13px] text-muted-foreground">{t("dispatch.returns.section.by", { name: r.createdByName })}</p> : null}
                    {partly ? <p className="m-0 text-[14px] text-muted-foreground">{t("dispatch.returns.section.partly", { count: r.bundles - r.items.length })}</p> : null}
                    {undone ? (
                      <p className="m-0 text-[14px] break-words text-muted-foreground">
                        {r.undoneByName
                          ? t("dispatch.returns.section.undoneBy", { name: r.undoneByName, reason: r.undoReason ?? "" })
                          : t("dispatch.returns.section.undone", { reason: r.undoReason ?? "" })}
                      </p>
                    ) : null}
                  </div>
                  {!undone ? (
                    <Can do="dispatch.return">
                      <Button variant="ghost" className="-mr-2 shrink-0" onClick={() => setUndoing(r)} aria-haspopup="dialog" data-testid="undo-return">
                        {t("dispatch.returns.undo.button")}
                      </Button>
                    </Can>
                  ) : null}
                </li>
              );
            })}
          </ul>
          {returned.bundles > 0 ? <p className="m-0 text-[14px] leading-5 text-muted-foreground">{t("dispatch.returns.invoiceNote")}</p> : null}
        </section>
      )}
      <Can do="dispatch.return">
        <ReturnSheet open={open} onOpenChange={setOpen} dispatch={dispatch} bundles={out} back={back} onSaved={onChanged} />
        <UndoReturnSheet row={undoing} onClose={() => setUndoing(null)} onSaved={onChanged} />
      </Can>
    </>
  );
}

/** A return recorded by mistake: all its bundles, or the ones that never came back, go on the dispatch again. */
function UndoReturnSheet({ row, onClose, onSaved }: { row: DispatchReturnRow | null; onClose(): void; onSaved(): void }) {
  const { t } = useT();
  const fmt = useFmt();
  const [shown, setShown] = useState(row);
  const [picked, setPicked] = useState<Picked>(new Map());
  const [reason, setReason] = useState("");
  const [tried, setTried] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!row) return; // keep the last one while the sheet closes
    setShown(row);
    setPicked(new Map(row.items.map((b) => [b.bundleId, b])));
    setReason("");
    setTried(false);
    setError(undefined);
  }, [row]);
  const noReason = reason.trim().length < 3;

  const undo = async () => {
    setTried(true);
    if (!shown || picked.size === 0) return;
    if (noReason) {
      document.getElementById("undo-reason")?.focus();
      return;
    }
    setBusy(true);
    setError(undefined);
    try {
      const done = await trpcClient.dispatch.returns.undo.mutate({ returnId: shown.id, bundleIds: [...picked.keys()], reason: reason.trim() });
      toast.success(t("dispatch.returns.undo.done", { count: done.bundles }));
      onClose();
    } catch (err) {
      setError(returnErrorText(t, err, (d) => bookDateText(fmt, d)));
    } finally {
      setBusy(false);
      onSaved();
    }
  };

  return (
    <Sheet
      open={row !== null}
      dismissible={!busy}
      onOpenChange={(next) => !next && !busy && onClose()}
      title={t("dispatch.returns.undo.title")}
      description={t("dispatch.returns.undo.body")}
      footer={
        <>
          <Button variant="secondary" size="lg" disabled={busy} onClick={onClose}>
            {t("common.cancel")}
          </Button>
          <Button size="lg" loading={busy} onClick={() => void undo()} data-testid="confirm-undo-return">
            {t("dispatch.returns.undo.submit")}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-5 pt-1">
        <BundleTicks
          label={t("dispatch.returns.chip")}
          bundles={shown?.items ?? []}
          picked={picked}
          onChange={setPicked}
          disabled={busy}
          error={tried && picked.size === 0 ? t("dispatch.returns.errors.pick") : undefined}
        />
        <Field id="undo-reason" label={t("dispatch.returns.undo.reason")} error={tried && noReason ? t("dispatch.returns.errors.noReason") : undefined}>
          <FieldTextArea id="undo-reason" value={reason} onChangeText={setReason} rows={2} maxLength={500} aria-invalid={tried && noReason ? true : undefined} />
        </Field>
        {error ? (
          <p role="alert" className="m-0 text-[15px] font-medium text-destructive">
            {error}
          </p>
        ) : null}
      </div>
    </Sheet>
  );
}
