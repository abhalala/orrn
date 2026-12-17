import { DIE_COPY_HAND_STATUSES } from "@orrn/domain";
import { useT } from "@orrn/i18n";
import { Combobox, type ComboboxOption } from "@orrn/ui/components/combobox";
import { Field, NumberInput, TextInput } from "@orrn/ui/components/field";
import { NativeSelect } from "@orrn/ui/components/native-select";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { toast } from "sonner";

import {
  BolsterField,
  copyFieldsDraft,
  copyFieldsInput,
  CopyOwnerFields,
  DieNumberField,
  dieNumberError,
  DieSizeFields,
  EMPTY_COPY_FIELDS,
  needsDieNumber,
  useNextDieCode,
  type CopyFieldsDraft,
} from "@/features/die-room/copy-fields";
import { useRefusal } from "@/features/die-room/use-die-room";
import { dieOwnerText } from "@/shared/components/die-owner-tag";
import { can, useMe } from "@/shared/lib/me";
import { trpc } from "@/shared/utils/trpc";

import {
  DIE_CARD_EDITORS,
  DIE_COPY_STATUSES,
  kgPer12ftInput,
  parseKgPer12ftMilli,
  parseWholeNumber,
  type DieCopyStatus,
} from "./masters-model";
import { MasterSheet } from "./masters-ui";
import { useInvalidate, type DieCopyRow } from "./use-masters";
import { PlantInput } from "@/shared/components/plant-input";
import { SECTION_KG12, WHOLE_KG } from "@/shared/lib/plant-input";

type HandStatus = (typeof DIE_COPY_HAND_STATUSES)[number];
const isHandStatus = (s: DieCopyStatus): s is HandStatus => (DIE_COPY_HAND_STATUSES as readonly string[]).includes(s);

/**
 * Section picker (ARIA combobox) over `die.list` search: code, series and name. Server search, so
 * a catalogue of hundreds of sections is never cut short before filtering. Archived sections are
 * left out when adding copies (`activeOnly`).
 */
export function SectionPicker({
  value,
  valueLabel,
  onChange,
  placeholder,
  activeOnly = false,
}: {
  value: string | null;
  valueLabel?: string;
  onChange(id: string, label: string): void;
  placeholder: string;
  activeOnly?: boolean;
}) {
  const { t } = useT();
  const queryClient = useQueryClient();
  const labels = useRef(new Map<string, string>());
  return (
    <Combobox<string>
      value={value}
      valueLabel={valueLabel}
      placeholder={placeholder}
      onChange={(id) => onChange(id, labels.current.get(id) ?? "")}
      search={async (q) => {
        const res = await queryClient.fetchQuery(trpc.die.list.queryOptions({ search: q.trim() || undefined, limit: 30, offset: 0 }));
        return res.items
          .filter((d) => !activeOnly || d.status === "active")
          .map((d): ComboboxOption<string> => {
            labels.current.set(d.id, d.sectionCode);
            return { value: d.id, label: d.sectionCode, hint: [d.series, d.name, dieOwnerText(t, d)].filter(Boolean).join(", ") };
          });
      }}
    />
  );
}

/**
 * Add a die copy of a section, or edit its card (die room or masters publisher, ruling RP7). The
 * code (`{section}-{n}`) comes from the server; a tier may be given once when adding, and every
 * later change goes through the die room's approval (PL-W5), so editing shows it read-only.
 */
export function DieCopySheet({
  open,
  onOpenChange,
  row,
  defaultSection,
}: {
  open: boolean;
  onOpenChange(open: boolean): void;
  row?: DieCopyRow;
  /** Pre-picked section when adding from a filtered list. */
  defaultSection?: { id: string; label: string } | null;
}) {
  const { t } = useT();
  const invalidate = useInvalidate();
  const uid = useId().replace(/:/g, "");
  const formId = `die-copy-form-${uid}`;
  const statusId = `die-copy-status-${uid}`;
  const sectionId = `die-copy-section-${uid}`;

  const [section, setSection] = useState<{ id: string; label: string } | null>(null);
  const [supplier, setSupplier] = useState("");
  const [trial, setTrial] = useState("");
  const [hardness, setHardness] = useState("");
  const [life, setLife] = useState("");
  const [ftr, setFtr] = useState("");
  const [tier, setTier] = useState("");
  const [status, setStatus] = useState<DieCopyStatus>("available");
  const [notes, setNotes] = useState("");
  const { data: me } = useMe();
  const refusal = useRefusal();
  const [was, setWas] = useState<CopyFieldsDraft>(EMPTY_COPY_FIELDS);
  const [extra, setExtra] = useState<CopyFieldsDraft>(EMPTY_COPY_FIELDS);
  const setField = (patch: Partial<CopyFieldsDraft>) => setExtra((f) => ({ ...f, ...patch }));
  const [number, setNumber] = useState("");
  const [errors, setErrors] = useState<Partial<Record<"section" | "number" | "trial" | "hardness" | "life" | "tier", string>>>({});

  const create = useMutation(trpc.dieInstance.create.mutationOptions());
  const update = useMutation(trpc.dieInstance.update.mutationOptions());
  const busy = create.isPending || update.isPending;
  // FTR and notes are on the die card only (not in the list rows).
  const detail = useQuery({ ...trpc.dieInstance.get.queryOptions({ id: row?.id ?? "", includeReturned: true }), enabled: open && Boolean(row) });
  const card = detail.data?.instance;
  const next = useNextDieCode(section?.id ?? null, open && !row);
  // A section that belongs to a customer says so for all its dies, so the owner is not asked again.
  const picked = useQuery({ ...trpc.die.get.queryOptions({ id: section?.id ?? "" }), enabled: open && Boolean(section) });

  useEffect(() => {
    if (!open) return;
    setSection(row ? { id: row.sectionId, label: row.sectionCode } : (defaultSection ?? null));
    setSupplier(row?.supplier ?? "");
    setTrial(kgPer12ftInput(row?.trialKgPer12ftMilli ?? null));
    setHardness(row?.hardness ? String(row.hardness) : "");
    setLife(row?.lifeG ? String(Math.round(row.lifeG / 1000)) : "");
    setFtr("");
    setTier("");
    setStatus((row?.status as DieCopyStatus) ?? "available");
    setNotes("");
    setWas(EMPTY_COPY_FIELDS);
    setExtra(EMPTY_COPY_FIELDS);
    setNumber("");
    setErrors({});
    create.reset();
    update.reset();
    // Only when the sheet opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, row?.id]);

  useEffect(() => {
    if (!open || !card) return;
    setFtr(card.ftr ?? "");
    setNotes(card.notes ?? "");
    const stored = copyFieldsDraft(card, detail.data?.owner?.source === "copy" ? detail.data.owner.name : null);
    setWas(stored);
    setExtra(stored);
    // Fill once per card; a refetch must not wipe what is being typed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, card?.id]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    const trialP = parseKgPer12ftMilli(trial);
    const hardP = parseWholeNumber(hardness, { min: 1, max: 5_000 });
    const lifeP = parseWholeNumber(life, { min: 1, max: 100_000_000 });
    const tierP = parseWholeNumber(tier, { min: 1, max: 99 });
    const typed = !row && needsDieNumber(next.data);
    const numberBad = typed ? dieNumberError(number) : null;
    const found = {
      number: numberBad ? t(numberBad) : undefined,
      section: !row && !section ? t("masters.dieCopies.form.sectionRequired") : undefined,
      trial: trialP.ok ? undefined : t("masters.dieCopies.form.trialInvalid"),
      hardness: hardP.ok ? undefined : t("masters.dieCopies.form.hardnessInvalid"),
      life: lifeP.ok ? undefined : t("masters.dieCopies.form.lifeInvalid"),
      tier: tierP.ok ? undefined : t("masters.dieCopies.form.tierInvalid"),
    };
    setErrors(found);
    if (found.section) return document.getElementById(sectionId)?.focus();
    if (found.number || !trialP.ok || !hardP.ok || !lifeP.ok || !tierP.ok) return;
    const fields = {
      ...copyFieldsInput(extra, was, !picked.data?.customerOwned && can(me, "masters.publish")),
      supplier: supplier.trim() || null,
      trialKgPer12ftMilli: trialP.value,
      hardness: hardP.value,
      // Only the statuses set by hand travel (W1-DR-S): in_use / at_maker move by issue and maker steps.
      ...(isHandStatus(status) ? { status } : {}),
    };
    const text = (v: string) => v.trim() || null;
    // Send FTR/notes when they changed from the card (or, before it loads, when typed).
    const changed = (v: string, was: string | null | undefined) => (card ? text(v) !== (was ?? null) : text(v) !== null);
    try {
      if (row) {
        await update.mutateAsync({
          id: row.id,
          ...fields,
          lifeG: lifeP.value === null ? null : lifeP.value * 1000,
          ...(changed(ftr, card?.ftr) ? { ftr: text(ftr) } : {}),
          ...(changed(notes, card?.notes) ? { notes: text(notes) } : {}),
        });
        toast.success(t("masters.saved", { name: row.code }));
      } else {
        const res = await create.mutateAsync({
          sectionId: section!.id,
          ...(typed ? { code: number.trim() } : {}),
          ...fields,
          ...(lifeP.value !== null ? { lifeG: lifeP.value * 1000 } : {}),
          ...(ftr.trim() ? { ftr: ftr.trim() } : {}),
          ...(notes.trim() ? { notes: notes.trim() } : {}),
          ...(tierP.value !== null ? { tierRank: tierP.value } : {}),
        });
        toast.success(t("masters.dieCopies.form.added", { code: res.code }));
      }
      await invalidate.dieCopies();
      onOpenChange(false);
    } catch {
      // Shown in the sheet. The next number may have been taken meanwhile: ask for it again.
      if (!row) void next.refetch();
    }
  };

  return (
    <MasterSheet
      open={open}
      onOpenChange={onOpenChange}
      title={row ? t("masters.dieCopies.form.editTitle", { code: row.code }) : t("masters.dieCopies.form.addTitle")}
      description={row ? t("masters.dieCopies.form.sectionFixed", { code: row.sectionCode }) : undefined}
      formId={formId}
      onSubmit={(e) => void submit(e)}
      busy={busy || (!row && Boolean(section) && next.isPending) || (Boolean(row) && detail.isPending)}
      error={null}
      saveLabel={t("masters.dieCopies.form.save")}
      editors={DIE_CARD_EDITORS}
    >
      {row ? null : (
        <Field label={t("masters.dieCopies.form.section")} error={errors.section} id={sectionId}>
          <SectionPicker
            activeOnly
            value={section?.id ?? null}
            valueLabel={section?.label}
            placeholder={t("masters.dieCopies.form.sectionPlaceholder")}
            onChange={(id, label) => {
              setSection({ id, label });
              setErrors((x) => ({ ...x, section: undefined }));
            }}
          />
        </Field>
      )}
      {row ? null : <DieNumberField next={next.data} value={number} onChange={setNumber} error={errors.number} />}
      {section ? <CopyOwnerFields draft={extra} onChange={setField} section={picked.data} /> : null}
      <DieSizeFields draft={extra} onChange={setField} />
      <BolsterField draft={extra} onChange={setField} />
      <Field label={t("masters.dieCopies.form.supplier")}>
        <TextInput value={supplier} maxLength={200} autoComplete="off" onChangeText={setSupplier} />
      </Field>
      <div className="grid grid-cols-1 gap-5 sm:grid-cols-2">
        <Field label={t("masters.dieCopies.form.trial")} hint={t("masters.dieCopies.form.trialHint")} error={errors.trial}>
          <PlantInput spec={SECTION_KG12} value={trial} onValueChange={setTrial} />
        </Field>
        <Field label={t("masters.dieCopies.form.hardness")} hint={t("masters.dieCopies.form.hardnessHint")} error={errors.hardness}>
          <NumberInput value={hardness} onValueChange={setHardness} decimal={false} />
        </Field>
      </div>
      <Field label={t("masters.dieCopies.form.life")} hint={t("masters.dieCopies.form.lifeHint")} error={errors.life}>
        <PlantInput spec={WHOLE_KG} value={life} onValueChange={setLife} decimal={false} />
      </Field>
      <Field label={t("masters.dieCopies.form.status")} id={statusId}>
        <NativeSelect id={statusId} value={status} onChange={(e) => setStatus(e.currentTarget.value as DieCopyStatus)}>
          {DIE_COPY_STATUSES.filter((s) => isHandStatus(s) || s === status).map((s) => (
            <option key={s} value={s}>
              {t(`masters.dieCopies.status.${s}`)}
            </option>
          ))}
        </NativeSelect>
      </Field>
      {row ? (
        <div className="flex flex-col gap-1 rounded-card border border-border bg-surface-sunken/50 px-4 py-3">
          <p className="m-0 text-[14px] font-semibold">
            {row.tierRank ? t("masters.dieCopies.tier", { rank: row.tierRank }) : t("masters.dieCopies.notRanked")}
          </p>
          <p className="m-0 text-[13px] leading-5 text-muted-foreground">{t("masters.dieCopies.form.tierLocked")}</p>
        </div>
      ) : (
        <Field label={t("masters.dieCopies.form.tier")} hint={t("masters.dieCopies.form.tierHint")} error={errors.tier}>
          <NumberInput value={tier} onValueChange={setTier} decimal={false} />
        </Field>
      )}
      <Field label={t("masters.dieCopies.form.ftr")} hint={t("masters.dieCopies.form.ftrHint")}>
        <TextInput value={ftr} maxLength={200} autoComplete="off" onChangeText={setFtr} />
      </Field>
      <Field label={t("masters.dieCopies.form.notes")}>
        <TextInput value={notes} maxLength={500} autoComplete="off" onChangeText={setNotes} />
      </Field>
      {create.error || update.error ? (
        <p role="alert" className="m-0 rounded-card bg-tone-red-tint px-4 py-3 text-[14px] font-medium text-tone-red-ink break-words">
          {refusal(create.error ?? update.error)}
        </p>
      ) : null}
    </MasterSheet>
  );
}
