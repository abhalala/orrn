import { plPartChoices, type PackingListSnapshot, type PlPart } from "@orrn/documents/packing-list/model";
import { plSameParts, plSaveHide, plWithPart } from "@orrn/domain";
import { useT } from "@orrn/i18n";
import { Button } from "@orrn/ui/components/button";
import { Checkbox } from "@orrn/ui/components/checkbox";
import { Dialog } from "@orrn/ui/components/dialog";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { toast } from "sonner";

import { trpc } from "@/shared/utils/trpc";

import { dispatchErrorText } from "./errors";
import { useCan } from "./hooks";

/**
 * The switches: the parts staff may leave off a packing list. The rows, their order and which ones can be
 * changed come from `plPartChoices`, which the phone uses too. No list yet (a dispatch being loaded, a
 * client's defaults): every part can be chosen.
 */
function PartSwitches({
  pl,
  code,
  hide,
  onChange,
  disabled,
}: {
  pl: PackingListSnapshot | null;
  code: string | null;
  hide: readonly PlPart[];
  onChange: (hide: PlPart[]) => void;
  disabled: boolean;
}) {
  const { t } = useT();
  return (
    <fieldset className="m-0 min-w-0 border-0 p-0" data-testid="pl-parts">
      <legend className="sr-only">{t("packingList.parts.title")}</legend>
      {plPartChoices(pl, code, hide).map((c) => {
        const hint = c.hint ? t(`packingList.parts.${c.hint}`, c.vars) : null;
        return (
          <label key={c.part} className="flex min-h-11 min-w-0 items-start gap-3 py-2.5 text-[15px] font-medium" data-part={c.part}>
            <Checkbox
              className="mt-0.5"
              aria-describedby={hint ? `pl-part-${c.part}` : undefined}
              aria-label={t(`packingList.parts.${c.part}`)}
              checked={c.on}
              disabled={disabled || c.locked}
              onCheckedChange={(on) => onChange(plWithPart(hide, c.part, on === true))}
            />
            <span className="flex min-w-0 flex-col">
              {t(`packingList.parts.${c.part}`)}
              {hint ? (
                <span id={`pl-part-${c.part}`} className="text-[13px] font-normal text-muted-foreground break-words">
                  {hint}
                </span>
              ) : null}
            </span>
          </label>
        );
      })}
    </fieldset>
  );
}

/**
 * The popup with the switches, used for one packing list and for a client's defaults. It starts from what
 * applies now; `onSave` gets the parts left out, or null to go back to what applies without this choice.
 */
export function PartsDialog({
  open,
  onOpenChange,
  title,
  description,
  source,
  pl = null,
  code = null,
  own,
  start,
  fallback,
  backLabel,
  saveLabel,
  saving = false,
  onSave,
}: {
  open: boolean;
  onOpenChange(open: boolean): void;
  title: string;
  description: string;
  /** Where the choice on show comes from. */
  source?: string;
  pl?: PackingListSnapshot | null;
  code?: string | null;
  own: PlPart[] | null;
  start: readonly PlPart[];
  /** What applies without `own`: the client's defaults, or everything. */
  fallback: readonly PlPart[];
  backLabel: string;
  saveLabel: string;
  saving?: boolean;
  onSave(hide: PlPart[] | null): void;
}) {
  const { t } = useT();
  const [draft, setDraft] = useState<PlPart[]>([...start]);
  const [back, setBack] = useState(false);
  // Every open starts from what applies now; a refetch while it is open never undoes a tick.
  useEffect(() => {
    if (!open) return;
    setDraft([...start]);
    setBack(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const save = () => {
    const next = plSaveHide({ own, start }, draft, back);
    if (next === undefined) onOpenChange(false);
    else onSave(next);
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => !saving && onOpenChange(next)}
      title={title}
      description={description}
      actions={
        <>
          <Button variant="secondary" disabled={saving} onClick={() => onOpenChange(false)}>
            {t("common.cancel")}
          </Button>
          <Button loading={saving} onClick={save} data-testid="pl-parts-save">
            {saveLabel}
          </Button>
        </>
      }
    >
      <div className="flex min-w-0 flex-col gap-2">
        {source && !back ? (
          <p className="m-0 text-[14px] font-semibold break-words" data-testid="pl-parts-source">
            {source}
          </p>
        ) : null}
        <PartSwitches
          pl={pl}
          code={code}
          hide={draft}
          disabled={saving}
          onChange={(next) => {
            setDraft(next);
            setBack(false);
          }}
        />
        {own && !back && !plSameParts(draft, fallback) ? (
          <Button
            variant="ghost"
            className="-ml-3 self-start"
            disabled={saving}
            onClick={() => {
              setDraft([...fallback]);
              setBack(true);
            }}
          >
            {backLabel}
          </Button>
        ) : null}
      </div>
    </Dialog>
  );
}

export type PlRef = { dispatchId: string } | { listId: string };

/**
 * The parts one packing list prints, as the server has them (`packingList.printParts`). A person who may not
 * change the dispatch can still choose for the copy in hand; that choice lives on this screen only.
 */
export function usePrintParts(ref: PlRef | null) {
  const saved = useQuery({ ...trpc.packingList.printParts.queryOptions(ref ?? { dispatchId: "" }), enabled: ref !== null });
  const key = ref ? JSON.stringify(ref) : "";
  const [copy, setCopy] = useState<{ key: string; hide: PlPart[] } | null>(null);
  const forCopy = copy?.key === key ? copy.hide : null;
  return {
    saved,
    /** Undefined until the saved choice is read: nothing may print before that. */
    hide: forCopy ?? saved.data?.hide,
    forCopy,
    setForCopy: (hide: PlPart[] | null) => setCopy(hide ? { key, hide } : null),
  };
}

/** "What to print" for one packing list, issued or still to come. */
export function PrintPartsDialog({
  open,
  onOpenChange,
  target,
  parts,
  pl = null,
  code = null,
}: {
  open: boolean;
  onOpenChange(open: boolean): void;
  target: PlRef;
  parts: ReturnType<typeof usePrintParts>;
  pl?: PackingListSnapshot | null;
  code?: string | null;
}) {
  const { t } = useT();
  const queryClient = useQueryClient();
  const maySave = useCan()("dispatch.update");
  const update = useMutation(trpc.packingList.setPrintParts.mutationOptions());
  const data = parts.saved.data;
  if (!data) return null;
  const source =
    data.source === "own"
      ? t("packingList.parts.sourceOwn")
      : data.source === "customer"
        ? t("packingList.parts.sourceCustomer", { name: data.customerName ?? "" })
        : t("packingList.parts.sourceFull");
  return (
    <PartsDialog
      open={open}
      onOpenChange={onOpenChange}
      title={t("packingList.parts.title")}
      description={t(maySave ? "packingList.parts.forList" : "packingList.parts.forCopy")}
      source={parts.forCopy ? undefined : source}
      pl={pl}
      code={code}
      own={maySave ? data.own : parts.forCopy}
      start={parts.hide ?? data.hide}
      fallback={maySave ? (data.customerDefault ?? []) : data.hide}
      backLabel={t(data.customerDefault ? "packingList.parts.useDefaults" : "packingList.parts.printAll")}
      saveLabel={t(maySave ? "common.save" : "packingList.parts.useCopy")}
      saving={update.isPending}
      onSave={(hide) => {
        if (!maySave) {
          parts.setForCopy(hide);
          onOpenChange(false);
          return;
        }
        update.mutate(
          { ...target, hide },
          {
            onSuccess: async () => {
              await queryClient.invalidateQueries({ queryKey: trpc.packingList.printParts.pathKey() });
              toast.success(t("packingList.parts.saved"));
              onOpenChange(false);
            },
            onError: (err) => toast.error(dispatchErrorText(t, err)),
          },
        );
      }}
    />
  );
}

/** "Not printed: PO numbers, Notes", or null when everything prints. */
export function useNotPrinted(hide: readonly PlPart[]): string | null {
  const { t } = useT();
  const off = plPartChoices(null, null, hide).filter((c) => !c.on);
  return off.length > 0 ? t("packingList.parts.notPrinted", { parts: off.map((c) => t(`packingList.parts.${c.part}`)).join(", ") }) : null;
}
