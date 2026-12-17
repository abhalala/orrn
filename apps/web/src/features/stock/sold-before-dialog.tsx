import { useT, type MessageKey } from "@orrn/i18n";
import type { AppRouter } from "@orrn/server/routers/index";
import { Button } from "@orrn/ui/components/button";
import { Dialog } from "@orrn/ui/components/dialog";
import { Field, TextInput } from "@orrn/ui/components/field";
import { useMutation, useQuery } from "@tanstack/react-query";
import type { inferRouterOutputs } from "@trpc/server";
import { AlertCircle, History } from "lucide-react";
import { useId, useRef, useState, type FormEvent } from "react";
import { toast } from "sonner";

import { requestIdFor, sendOnce } from "@/features/dispatch/request-key";
import { renderScanMessage } from "@/features/scan/scan-outcome";
import { trpc, trpcClient } from "@/shared/utils/trpc";

import { transitionError } from "./format";
import { isSettleable, SALE_BLOCK_KEYS, soldBeforeErrorKey } from "./sale";

type Check = inferRouterOutputs<AppRouter>["legacy"]["soldBeforeCheck"];
const REASON_MIN = 3;

/**
 * "Mark as sold before orrn", for one bundle that came over from the old system but had already been sold.
 * The server says whether this bundle qualifies (`legacy.soldBeforeCheck`), so a bundle packed in orrn never
 * shows the button. Mount it inside `<Can do="bundle.soldBefore">`: the check needs the same action.
 */
export function SoldBeforeAction({ bundleId, onDone }: { bundleId: string; onDone(): void }) {
  const { t } = useT();
  const [open, setOpen] = useState(false);
  const check = useQuery({ ...trpc.legacy.soldBeforeCheck.queryOptions({ bundleIds: [bundleId] }), retry: false });
  const row = check.data?.rows[0];
  // Not from the old system, or already gone: nothing to mark.
  if (!check.data || !row || (row.blocked && !isSettleable(row.blocked))) return null;
  return (
    <>
      <Button variant="secondary" onClick={() => setOpen(true)} aria-haspopup="dialog" data-testid="sold-before">
        <History aria-hidden="true" strokeWidth={2} />
        {t("bundle.sale.action")}
      </Button>
      {open ? (
        <SoldBeforeDialog
          bundleId={bundleId}
          check={check.data}
          onClose={() => setOpen(false)}
          onChanged={() => {
            void check.refetch();
            onDone();
          }}
        />
      ) : null}
    </>
  );
}

function SoldBeforeDialog({ bundleId, check, onClose, onChanged }: { bundleId: string; check: Check; onClose(): void; onChanged(): void }) {
  const { t } = useT();
  const formId = useId();
  const [reason, setReason] = useState("");
  const [soldOn, setSoldOn] = useState("");
  const [customer, setCustomer] = useState("");
  const [invoice, setInvoice] = useState("");
  const [tried, setTried] = useState(false);
  const [dayError, setDayError] = useState<MessageKey | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const reasonRef = useRef<HTMLInputElement>(null);
  const sent = useRef<{ id: string; body: string } | null>(null);

  const blocked = check.rows[0]?.blocked;
  const stopped = blocked && isSettleable(blocked) ? SALE_BLOCK_KEYS[blocked] : null;
  const missing = reason.trim().length < REASON_MIN;

  const mark = useMutation({
    mutationFn: () => {
      const body = {
        reason: reason.trim(),
        rows: [{ bundleId, soldOn: soldOn || null, customer: customer.trim() || null, invoice: invoice.trim() || null }],
        expect: check.total,
      };
      sent.current = requestIdFor(sent.current, body);
      return sendOnce((clientRequestId) => trpcClient.legacy.markSoldBefore.mutate({ ...body, clientRequestId }), sent.current.id);
    },
    onSuccess: () => {
      toast.success(t("bundle.sale.done"));
      onClose();
      onChanged();
    },
    onError: (error) => {
      const key = soldBeforeErrorKey(error);
      if (key === "bundle.sale.inFuture" || key === "bundle.sale.beforePacked") {
        setDayError(key);
        return;
      }
      if (key) {
        // It moved since the page loaded: close and show where it is now.
        toast.error(t(key));
        onClose();
        onChanged();
        return;
      }
      setFailure(renderScanMessage(t, transitionError(error)));
    },
  });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (stopped || mark.isPending) return;
    setTried(true);
    setFailure(null);
    setDayError(null);
    if (missing) {
      reasonRef.current?.focus();
      return;
    }
    mark.mutate();
  };

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next && !mark.isPending) onClose();
      }}
      title={t("bundle.sale.askTitle")}
      description={t("bundle.sale.askBody")}
      actions={
        <>
          <Button variant="secondary" disabled={mark.isPending} onClick={onClose}>
            {t("common.cancel")}
          </Button>
          {stopped ? null : (
            <Button type="submit" form={formId} variant="danger" loading={mark.isPending}>
              {t("bundle.sale.confirm")}
            </Button>
          )}
        </>
      }
    >
      {stopped ? (
        <p role="alert" className="m-0 rounded-card bg-tone-amber-tint px-4 py-3 text-[14px] leading-6 font-medium text-tone-amber-ink">
          {t(stopped)}
        </p>
      ) : (
        <form id={formId} onSubmit={submit} noValidate className="flex flex-col gap-4">
          {failure ? (
            <p
              role="alert"
              className="m-0 flex items-start gap-2 rounded-card border border-destructive px-3.5 py-3 text-[14px] font-medium leading-5 text-destructive"
            >
              <AlertCircle aria-hidden="true" className="mt-0.5 size-4 shrink-0" strokeWidth={2} />
              <span>{failure}</span>
            </p>
          ) : null}
          <Field label={t("bundle.reason")} hint={t("bundle.sale.reasonHint")} error={tried && missing ? t("bundle.sale.reasonNeeded") : undefined}>
            <TextInput ref={reasonRef} value={reason} onChangeText={setReason} maxLength={500} autoComplete="off" aria-required data-testid="sold-before-reason" />
          </Field>
          <p className="m-0 text-[14px] text-muted-foreground">{t("bundle.sale.factsHint")}</p>
          <Field label={`${t("bundle.sale.soldOn")} (${t("common.optional")})`} error={dayError ? t(dayError) : undefined}>
            <TextInput
              type="date"
              value={soldOn}
              onChangeText={(next) => {
                setSoldOn(next);
                setDayError(null);
              }}
              data-testid="sold-before-day"
            />
          </Field>
          <Field label={`${t("bundle.sale.soldTo")} (${t("common.optional")})`}>
            <TextInput value={customer} onChangeText={setCustomer} maxLength={200} autoComplete="off" data-testid="sold-before-customer" />
          </Field>
          <Field label={`${t("bundle.sale.invoice")} (${t("common.optional")})`}>
            <TextInput value={invoice} onChangeText={setInvoice} maxLength={100} autoComplete="off" data-testid="sold-before-invoice" />
          </Field>
        </form>
      )}
    </Dialog>
  );
}
