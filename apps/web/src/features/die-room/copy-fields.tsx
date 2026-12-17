import { normalizeDieCode } from "@orrn/domain";
import { useT, type MessageKey } from "@orrn/i18n";
import { Button } from "@orrn/ui/components/button";
import { Checkbox } from "@orrn/ui/components/checkbox";
import { Field, TextInput } from "@orrn/ui/components/field";
import { useQuery } from "@tanstack/react-query";
import { useId } from "react";

import { Can } from "@/shared/components/can";
import { DieOwnerTag } from "@/shared/components/die-owner-tag";
import { FieldSelect } from "@/features/maintenance/field-controls";
import { MasterPicker } from "@/shared/components/master-picker";
import { INLINE_ERROR_META } from "@/shared/lib/query-errors";
import { trpc } from "@/shared/utils/trpc";

import { CustomerSearchPicker } from "./pickers";

/**
 * The die fields shared by the three forms that add or edit a physical die (the card, the section's "Add
 * copy" and Masters > Die copies): size, die plate, bolster, owner and the die's number. One draft, one
 * place that turns it into the server's input, so the three forms can never drift apart.
 */
export type CopyFieldsDraft = {
  dieSizeId: string | null;
  diePlate: "" | "yes" | "no";
  bolster: string;
  ownerId: string | null;
  ownerName: string;
  ownerUnknown: boolean;
};

export const EMPTY_COPY_FIELDS: CopyFieldsDraft = { dieSizeId: null, diePlate: "", bolster: "", ownerId: null, ownerName: "", ownerUnknown: false };

/** What a stored copy holds (`dieInstance.get().instance`), plus its own owner's name. */
export function copyFieldsDraft(
  c: { dieSizeId: string | null; diePlate: boolean | null; bolster: string | null; ownerCustomerId: string | null; ownerUnknown: boolean },
  ownerName: string | null,
): CopyFieldsDraft {
  return {
    dieSizeId: c.dieSizeId,
    diePlate: c.diePlate == null ? "" : c.diePlate ? "yes" : "no",
    bolster: c.bolster ?? "",
    ownerId: c.ownerCustomerId,
    ownerName: c.ownerCustomerId ? (ownerName ?? "") : "",
    ownerUnknown: c.ownerUnknown,
  };
}

/**
 * The server input: only what changed from `was`, so a role that may not set the owner never sends one,
 * and an untouched card keeps its values.
 */
export function copyFieldsInput(d: CopyFieldsDraft, was: CopyFieldsDraft, canSetOwner: boolean) {
  const bolster = d.bolster.trim();
  return {
    ...(d.dieSizeId !== was.dieSizeId ? { dieSizeId: d.dieSizeId } : {}),
    ...(d.diePlate !== was.diePlate ? { diePlate: d.diePlate === "" ? null : d.diePlate === "yes" } : {}),
    ...(bolster !== was.bolster.trim() ? { bolster: bolster || null } : {}),
    ...(canSetOwner && (d.ownerId !== was.ownerId || d.ownerUnknown !== was.ownerUnknown)
      ? d.ownerUnknown
        ? { ownerUnknown: true }
        : { ownerCustomerId: d.ownerId, ownerUnknown: false }
      : {}),
  };
}

type Props = { draft: CopyFieldsDraft; onChange(patch: Partial<CopyFieldsDraft>): void };

/** Die size and die plate, side by side. */
export function DieSizeFields({ draft, onChange }: Props) {
  const { t } = useT();
  return (
    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
      <Field label={t("dieRoom.card.dieSize")} hint={t("dieRoom.card.dieSizeHint")}>
        <MasterPicker kind="die_size" value={draft.dieSizeId} emptyLabel={t("dieRoom.card.diePlateUnset")} onChange={(dieSizeId) => onChange({ dieSizeId })} data-testid="die-size" />
      </Field>
      <Field label={t("dieRoom.card.diePlate")} hint={t("dieRoom.card.diePlateHint")}>
        <FieldSelect density="compact" value={draft.diePlate} onChange={(e) => onChange({ diePlate: e.currentTarget.value as CopyFieldsDraft["diePlate"] })} data-testid="die-plate">
          <option value="">{t("dieRoom.card.diePlateUnset")}</option>
          <option value="yes">{t("dieRoom.card.diePlateYes")}</option>
          <option value="no">{t("dieRoom.card.diePlateNo")}</option>
        </FieldSelect>
      </Field>
    </div>
  );
}

/** Bolster number: the plant's bolsters are offered, a number not on the list yet can still be typed. */
export function BolsterField({ draft, onChange }: Props) {
  const { t } = useT();
  const listId = `bolsters-${useId().replace(/:/g, "")}`;
  const bolsters = useQuery({ ...trpc.toolRoom.tooling.list.queryOptions({ type: "bolster" }), meta: INLINE_ERROR_META });
  return (
    <Field label={t("dieRoom.card.bolster")} hint={t("dieRoom.card.bolsterHint")}>
      <TextInput value={draft.bolster} onChangeText={(bolster) => onChange({ bolster })} maxLength={40} list={listId} autoComplete="off" className="font-mono" data-testid="die-bolster" />
      <datalist id={listId}>
        {(bolsters.data ?? []).map((b) => (
          <option key={b.id} value={b.code}>
            {b.size ?? ""}
          </option>
        ))}
      </datalist>
    </Field>
  );
}

/** Supplier: the names already on this plant's dies are offered, a new name can still be typed. */
export function SupplierField({ value, onChange }: { value: string; onChange(value: string): void }) {
  const { t } = useT();
  const listId = `suppliers-${useId().replace(/:/g, "")}`;
  const suppliers = useQuery({ ...trpc.dieInstance.suppliers.queryOptions(), meta: INLINE_ERROR_META });
  return (
    <Field label={t("dieRoom.card.supplier")}>
      <TextInput value={value} onChangeText={onChange} maxLength={200} list={listId} autoComplete="off" data-testid="die-supplier" />
      <datalist id={listId}>
        {(suppliers.data ?? []).map((name) => (
          <option key={name} value={name} />
        ))}
      </datalist>
    </Field>
  );
}

/**
 * Whose die it is. A section that belongs to a customer says so for all its dies, so only the tag shows
 * then. Masters publishers only, like the section's own owner.
 */
export function CopyOwnerFields({ draft, onChange, section }: Props & { section?: { customerOwned?: boolean; ownerName?: string | null } | null }) {
  const { t } = useT();
  const id = useId();
  if (section?.customerOwned) return <DieOwnerTag die={section} className="self-start" />;
  return (
    <Can do="masters.publish">
      <div className="flex min-w-0 flex-col gap-2" data-testid="copy-owner">
        {draft.ownerUnknown ? null : (
          <CustomerSearchPicker
            label={t("dieRoom.copies.owner")}
            value={draft.ownerId}
            valueLabel={draft.ownerName || undefined}
            placeholder={t("dies.form.ownerSearch")}
            hint={t("dies.form.ownerHint")}
            onChange={(party) => onChange({ ownerId: party.id, ownerName: party.name, ownerUnknown: false })}
          />
        )}
        {draft.ownerId ? (
          <Button type="button" variant="ghost" className="self-start px-3" onClick={() => onChange({ ownerId: null, ownerName: "" })}>
            {t("dies.form.ownerClear")}
          </Button>
        ) : (
          <OwnerUnknownBox id={id} checked={draft.ownerUnknown} onChange={(ownerUnknown) => onChange({ ownerUnknown })} />
        )}
      </div>
    </Can>
  );
}

/** "A customer's die, name to fill in later": it counts as a customer's die from now on. */
export function OwnerUnknownBox({ id, checked, onChange }: { id: string; checked: boolean; onChange(on: boolean): void }) {
  const { t } = useT();
  return (
    <div className="flex min-w-0 items-start gap-3">
      <Checkbox id={id} checked={checked} onCheckedChange={(v) => onChange(v === true)} className="mt-0.5" data-testid="owner-unknown" />
      <label htmlFor={id} className="flex min-w-0 flex-col gap-0.5">
        <span className="text-[14px] leading-5 font-semibold">{t("dieRoom.owner.unknownLabel")}</span>
        <span className="text-[13px] leading-5 text-muted-foreground">{t("dieRoom.owner.unknownHint")}</span>
      </label>
    </div>
  );
}

/** What `dieInstance.nextCode` answers for a section. */
export type NextDieCode = { naming: "oblique" | "typed"; code: string | null };

/** True when the person has to type this die's number: the plant types its numbers. orrn's own next number skips taken ones. */
export const needsDieNumber = (next: NextDieCode | undefined): boolean => next?.naming === "typed";

/** The first thing wrong with a typed die number, as a message key; null when it can be sent. */
export function dieNumberError(text: string): MessageKey | null {
  if (text.trim() === "") return "dieRoom.naming.numberRequired";
  return normalizeDieCode(text) === null ? "dieRoom.naming.numberInvalid" : null;
}

export function useNextDieCode(sectionId: string | null, enabled: boolean) {
  return useQuery({ ...trpc.dieInstance.nextCode.queryOptions({ sectionId: sectionId ?? "" }), enabled: enabled && Boolean(sectionId), meta: INLINE_ERROR_META, staleTime: 0 });
}

/** The number the new die will get, or the box to type it in. */
export function DieNumberField({ next, value, onChange, error }: { next: NextDieCode | undefined; value: string; onChange(v: string): void; error?: string }) {
  const { t } = useT();
  if (!next) return null;
  if (!needsDieNumber(next)) {
    return (
      <p className="m-0 text-[14px] leading-5 font-semibold" data-testid="next-die-code">
        {t("dieRoom.naming.next", { code: next.code ?? "" })}
      </p>
    );
  }
  return (
    <Field label={t("dieRoom.naming.number")} hint={t("dieRoom.naming.numberHint")} error={error}>
      <TextInput value={value} onChangeText={onChange} maxLength={60} autoComplete="off" autoCapitalize="characters" className="font-mono" required data-testid="die-number" />
    </Field>
  );
}
