import { parseScan } from "@orrn/domain";
import { useT } from "@orrn/i18n";
import { Button } from "@orrn/ui/components/button";
import { Checkbox } from "@orrn/ui/components/checkbox";
import { Field, TextInput } from "@orrn/ui/components/field";
import { Sheet } from "@orrn/ui/components/sheet";
import { ScanLine } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";

import { FieldTextArea } from "@/features/catalog/field-text-area";
import { todayIn } from "@/features/customers/period";
import { FieldSelect } from "@/features/maintenance/field-controls";
import { useYards } from "@/features/pack/use-yards";
import { ScanInputs } from "@/features/scan/scan-sheet";
import { useFmt } from "@/shared/lib/fmt";
import { bookDateText, kgGrouped2, massUnit } from "@/shared/lib/fmt-text";
import { trpcClient } from "@/shared/utils/trpc";

import { useCompanyTimeZone } from "./hooks";
import { requestIdFor, sendOnce } from "./request-key";
import { returnErrorText, returnProblem, RETURN_MAX, SCAN_KEY, togglePicked, type MatchOutcome, type Picked, type ReturnBundle, type ReturnProblem } from "./returns";

const NONE: Picked = new Map();

/** The bundles with a tick box each; the whole row ticks. Shared by the return and its undo. */
export function BundleTicks({
  label,
  bundles,
  picked,
  onChange,
  disabled,
  error,
}: {
  label: string;
  bundles: readonly ReturnBundle[];
  picked: Picked;
  onChange(next: Picked): void;
  disabled?: boolean;
  error?: string;
}) {
  const { t } = useT();
  const fmt = useFmt();
  const all = bundles.length > 0 && bundles.every((b) => picked.has(b.bundleId));
  let weightG = 0;
  for (const b of picked.values()) weightG += b.weightG;
  return (
    <section aria-label={label} className="flex min-w-0 flex-col gap-2">
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-3">
        <h3 className="m-0 text-[15px] font-semibold">{label}</h3>
        <Button
          variant="ghost"
          size="sm"
          className="-mr-2 min-h-11"
          disabled={disabled}
          onClick={() => onChange(all ? NONE : new Map([...picked, ...bundles.map((b) => [b.bundleId, b] as const)]))}
          data-testid="return-select-all"
        >
          {all ? t("dispatch.returns.clearAll") : t("dispatch.returns.selectAll")}
        </Button>
      </div>
      <ul className="m-0 flex max-h-[320px] list-none flex-col divide-y divide-border overflow-y-auto rounded-card border border-border p-0">
        {bundles.map((b) => (
          <li key={b.bundleId}>
            <label className="flex min-h-12 min-w-0 cursor-pointer items-center gap-3 px-3.5 py-2" data-serial={b.serial}>
              <Checkbox checked={picked.has(b.bundleId)} disabled={disabled} onCheckedChange={() => onChange(togglePicked(picked, b))} />
              <span className="min-w-0 flex-1 font-mono text-[15px] font-semibold [overflow-wrap:anywhere]">{b.serial}</span>
              <span className="shrink-0 font-mono text-[14px] text-muted-foreground tabular-nums">
                {kgGrouped2(fmt, b.weightG)} {massUnit(fmt)}
              </span>
            </label>
          </li>
        ))}
      </ul>
      <p role="status" className="m-0 text-[14px] font-medium text-muted-foreground tabular-nums" data-testid="return-picked">
        {t("dispatch.returns.picked", { count: picked.size, kg: kgGrouped2(fmt, weightG) })}
      </p>
      {error ? (
        <p role="alert" className="m-0 text-[14px] font-medium text-destructive">
          {error}
        </p>
      ) : null}
    </section>
  );
}

/**
 * Bundles of a completed dispatch that came back (`dispatch.returns.create`): tick or scan them, the day, why,
 * and the yard. They are stock again; the packing list, the invoice and GST stay as they are, and the sheet says so.
 */
export function ReturnSheet({
  open,
  onOpenChange,
  dispatch,
  bundles,
  back,
  onSaved,
}: {
  open: boolean;
  onOpenChange(open: boolean): void;
  /** `leftOn` is the day the truck left (`YYYY-MM-DD`): a return cannot be before it. */
  dispatch: { id: string; code: string; leftOn: string | null };
  /** Bundles still out. */
  bundles: readonly ReturnBundle[];
  /** Ids already back: somebody else's return drops them from the ticks here. */
  back: ReadonlySet<string>;
  onSaved(): void;
}) {
  const { t } = useT();
  const fmt = useFmt();
  const today = todayIn(useCompanyTimeZone());
  const { yards } = useYards();
  const [picked, setPicked] = useState<Picked>(NONE);
  const [returnedOn, setReturnedOn] = useState(today);
  const [reason, setReason] = useState("");
  const [yard, setYard] = useState("");
  const [scanning, setScanning] = useState(false);
  const [scanLine, setScanLine] = useState<{ ok: boolean; text: string } | null>(null);
  const [problem, setProblem] = useState<ReturnProblem | null>(null);
  const [error, setError] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  const attempt = useRef<{ id: string; body: string } | null>(null);
  const scanField = useRef<HTMLInputElement>(null);
  /** Goes up each time the sheet opens or closes: a scan still waiting on the server belongs to the sheet it was made in. */
  const session = useRef(0);

  useEffect(() => {
    session.current += 1;
    if (!open) return;
    setPicked(NONE);
    setReturnedOn(today);
    setReason("");
    setYard("");
    setScanning(false);
    setScanLine(null);
    setProblem(null);
    setError(undefined);
    attempt.current = null;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- a fresh form per open; the day rolling over must not clear it
  }, [open]);

  useEffect(() => {
    setPicked((p) => ([...p.keys()].some((id) => back.has(id)) ? new Map([...p].filter(([id]) => !back.has(id))) : p));
  }, [back]);

  const change = (next: Picked) => {
    setPicked(next);
    setProblem((p) => (p?.field === "bundles" ? null : p));
    setError(undefined);
  };

  const scan = async (raw: string) => {
    const read = parseScan(raw);
    const code = read.kind === "serial" ? read.serial : raw.trim();
    const add = (b: ReturnBundle) => {
      setPicked((p) => new Map(p).set(b.bundleId, b));
      setProblem((p) => (p?.field === "bundles" ? null : p));
      setScanLine({ ok: true, text: t(SCAN_KEY.on_dispatch, { code: b.serial }) });
    };
    const mine = session.current;
    try {
      // Always the server: one bundle's serial can be another's party number, and only it sees both.
      const [hit] = await trpcClient.dispatch.returns.match.query({ dispatchId: dispatch.id, codes: [code] });
      if (session.current !== mine) return;
      if (hit?.outcome === "on_dispatch" && hit.bundleId && hit.serial) return add({ bundleId: hit.bundleId, serial: hit.serial, weightG: hit.weightG ?? 0 });
      setScanLine({ ok: false, text: t(SCAN_KEY[(hit?.outcome ?? "not_found") as MatchOutcome], { code: hit?.serial ?? code }) });
    } catch (err) {
      if (session.current !== mine) return;
      setScanLine({ ok: false, text: returnErrorText(t, err, (d) => bookDateText(fmt, d)) });
    }
  };

  const save = async () => {
    const found = returnProblem({ picked: picked.size, returnedOn, reason }, { leftOn: dispatch.leftOn, today });
    setProblem(found);
    if (found) {
      document.getElementById(found.field === "date" ? "return-date" : found.field === "reason" ? "return-reason" : "return-bundles")?.focus();
      return;
    }
    const body = {
      dispatchId: dispatch.id,
      bundleIds: [...picked.keys()].sort(),
      returnedOn,
      reason: reason.trim(),
      ...(yard ? { locationId: yard } : {}),
    };
    attempt.current = requestIdFor(attempt.current, body);
    setBusy(true);
    setError(undefined);
    try {
      const saved = await sendOnce((clientRequestId) => trpcClient.dispatch.returns.create.mutate({ ...body, clientRequestId }), attempt.current.id);
      attempt.current = null;
      toast.success(t("dispatch.returns.done", { count: saved.bundles }));
      onOpenChange(false);
      onSaved();
    } catch (err) {
      setError(returnErrorText(t, err, (d) => bookDateText(fmt, d)));
      onSaved();
    } finally {
      setBusy(false);
    }
  };

  const said = (field: ReturnProblem["field"]) =>
    problem?.field === field ? t(problem.key, { max: RETURN_MAX, date: dispatch.leftOn ? bookDateText(fmt, dispatch.leftOn) : "" }) : undefined;

  return (
    <Sheet
      open={open}
      dismissible={!busy}
      onOpenChange={(next) => !busy && onOpenChange(next)}
      title={t("dispatch.returns.title", { code: dispatch.code })}
      description={t("dispatch.returns.intro")}
      footer={
        <>
          <Button variant="secondary" size="lg" disabled={busy} onClick={() => onOpenChange(false)}>
            {t("common.cancel")}
          </Button>
          <Button size="lg" loading={busy} onClick={() => void save()} data-testid="save-return">
            {t("dispatch.returns.submit")}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-5 pt-1">
        <div className="flex flex-col gap-3">
          <Button variant="secondary" size="lg" aria-expanded={scanning} disabled={busy} onClick={() => setScanning((s) => !s)} data-testid="return-scan">
            <ScanLine aria-hidden="true" strokeWidth={2} />
            {scanning ? t("dispatch.returns.closeScan") : t("dispatch.returns.openScan")}
          </Button>
          {scanning ? <ScanInputs onScan={(raw) => void scan(raw)} active={open && scanning && !busy} fieldRef={scanField} feedback={null} /> : null}
          <p role="status" className={scanLine ? `m-0 text-[15px] font-semibold ${scanLine.ok ? "text-tone-green-ink" : "text-tone-red-ink"}` : "sr-only"} data-testid="return-scan-line">
            {scanLine?.text ?? ""}
          </p>
        </div>
        <div id="return-bundles" tabIndex={-1} className="focus:outline-none">
          <BundleTicks label={t("dispatch.returns.list")} bundles={bundles} picked={picked} onChange={change} disabled={busy} error={said("bundles")} />
        </div>
        <Field id="return-date" label={t("dispatch.returns.date")} error={said("date")}>
          <TextInput
            id="return-date"
            type="date"
            value={returnedOn}
            min={dispatch.leftOn ?? undefined}
            max={today}
            onChange={(e) => {
              setReturnedOn(e.currentTarget.value);
              setProblem(null);
            }}
            aria-invalid={problem?.field === "date" ? true : undefined}
          />
        </Field>
        <Field id="return-reason" label={t("dispatch.returns.reason")} hint={t("dispatch.returns.reasonHint")} error={said("reason")}>
          <FieldTextArea
            id="return-reason"
            value={reason}
            onChangeText={(v) => {
              setReason(v);
              setProblem(null);
            }}
            rows={2}
            maxLength={500}
            aria-invalid={problem?.field === "reason" ? true : undefined}
          />
        </Field>
        {yards.length > 0 ? (
          <Field id="return-yard" label={t("dispatch.returns.yard")}>
            <FieldSelect id="return-yard" value={yard} onChange={(e) => setYard(e.currentTarget.value)}>
              <option value="">{t("dispatch.returns.yardSame")}</option>
              {yards.map((y) => (
                <option key={y.id} value={y.id}>
                  {y.code}
                </option>
              ))}
            </FieldSelect>
          </Field>
        ) : null}
        <p className="m-0 rounded-card bg-tone-blue-tint px-4 py-3 text-[15px] leading-6 text-tone-blue-ink" data-testid="return-invoice-note">
          {t("dispatch.returns.invoiceNote")}
        </p>
        {error ? (
          <p role="alert" className="m-0 text-[15px] font-medium text-destructive">
            {error}
          </p>
        ) : null}
      </div>
    </Sheet>
  );
}
