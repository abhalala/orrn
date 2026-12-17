import { normalizeSerial } from "@orrn/domain";
import { useT } from "@orrn/i18n";
import { Button } from "@orrn/ui/components/button";
import { Chip } from "@orrn/ui/components/chip";
import { Field, TextInput } from "@orrn/ui/components/field";
import { Sheet } from "@orrn/ui/components/sheet";
import { Skeleton } from "@orrn/ui/components/skeleton";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Plus } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";

import { sendOnce } from "./request-key";
import { addOutcome, renderScanMessage, resultOutcome, scanErrorText, type AddBundlesReport } from "@/features/scan/scan-outcome";
import { can, useMe } from "@/shared/lib/me";
import { trpc, trpcClient } from "@/shared/utils/trpc";
import { useFmt } from "@/shared/lib/fmt";
import { kgGrouped2, massUnit } from "@/shared/lib/fmt-text";

type Props = {
  open: boolean;
  onOpenChange(open: boolean): void;
  dispatchId: string;
  /** Serials already on this dispatch (shown as added, not offered again). */
  inDispatch: ReadonlySet<string>;
  onAdded(report: AddBundlesReport): void;
};

/** Find in-stock bundles by part of a serial or PO and add them one by one; the sheet stays open. */
export function SearchAddSheet({ open, onOpenChange, dispatchId, inDispatch, onAdded }: Props) {
  const fmt = useFmt();
  const { t } = useT();
  const [text, setText] = useState("");
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState("");
  // A refusal that can be answered here: on no order (the office), or a die whose owner is not named yet
  // (`customer`, "Setting up"). The button sits in the sheet: a toast's button lies under the open sheet.
  const [ask, setAsk] = useState<{ serial: string; code: string; customer?: string } | null>(null);
  // Counts the times the sheet closed: an answer that comes after that leaves no line or button for the next open.
  const closed = useRef(0);

  useEffect(() => {
    const timer = setTimeout(() => setQuery(text.trim()), 250);
    return () => clearTimeout(timer);
  }, [text]);

  const results = useQuery({
    ...trpc.bundle.listBundles.queryOptions({ status: "available", search: query, limit: 20 }),
    enabled: open && query.length >= 2,
    placeholderData: keepPreviousData,
  });

  // The row's `code` goes to the server: a sold bundle may have the same number. The number is only shown.
  const add = async ({ id, serial, code = serial }: { id: string; serial: string; code?: string }) => {
    const opened = closed.current;
    const say = (line: string) => {
      if (closed.current === opened) setMessage(line);
    };
    setBusy(id);
    setAsk(null);
    try {
      const report = (await sendOnce((clientRequestId) => trpcClient.dispatch.scan.mutate({ id: dispatchId, serials: [code], clientRequestId }))) as AddBundlesReport;
      const outcome = report.results?.[0] ? resultOutcome(report.results[0]) : addOutcome(report, normalizeSerial(serial));
      if (outcome.kind === "added") {
        say(t("dispatch.build.added", { serial }));
        onAdded(report);
      } else if (outcome.kind === "already") {
        say(`${t("scan.continuous.already")}: ${serial}`);
      } else if (outcome.kind === "rejected") {
        const why = renderScanMessage(t, outcome.message);
        say(`${serial}: ${why}`);
        // The office may put a bundle that is not on any order on the load anyway (D12).
        if (outcome.code === "unassigned" && canAddAnyway && closed.current === opened) setAsk({ serial, code });
        else if (outcome.confirmFor && closed.current === opened) setAsk({ serial, code, customer: outcome.confirmFor });
        else toast.error(why, { description: serial });
      } else {
        say(`${serial}: ${t("scan.notFound")}`);
      }
    } catch (error) {
      toast.error(scanErrorText(t, error, "dispatch"));
    } finally {
      setBusy(null);
    }
  };

  const { data: me } = useMe();
  const canAddAnyway = can(me, "order.manage");
  const addAnyway = async ({ serial, code, customer }: { serial: string; code: string; customer?: string }) => {
    const opened = closed.current;
    setBusy("ask");
    try {
      const r = (await sendOnce((clientRequestId) =>
        customer
          ? trpcClient.dispatch.scan.mutate({ id: dispatchId, serials: [code], confirmUnknownOwner: true, clientRequestId })
          : trpcClient.dispatch.addBundlesBySerial.mutate({ id: dispatchId, serials: [code], allowUnassigned: true, clientRequestId }),
      )) as AddBundlesReport;
      if (r.added.length > 0) onAdded(r);
      const outcome = r.results?.[0] ? resultOutcome(r.results[0]) : addOutcome(r, normalizeSerial(serial));
      const line =
        outcome.kind === "rejected"
          ? `${serial}: ${renderScanMessage(t, outcome.message)}`
          : outcome.kind === "already"
            ? `${t("scan.continuous.already")}: ${serial}`
            : outcome.kind === "added"
              ? t(customer ? "dispatch.build.added" : "scan.continuous.addedNoOrder", { serial })
              : `${serial}: ${t("scan.notFound")}`;
      if (closed.current === opened) {
        setAsk(null);
        setMessage(line);
      } else if (outcome.kind === "rejected") toast.error(renderScanMessage(t, outcome.message), { description: serial });
    } catch (error) {
      toast.error(scanErrorText(t, error, "dispatch"));
    } finally {
      setBusy(null);
    }
  };

  // However it closes (Done, Escape, outside): the next open starts with an empty search,
  // no old results and no old "Added" line.
  const changeOpen = (next: boolean) => {
    onOpenChange(next);
    if (!next) {
      closed.current += 1;
      setText("");
      setQuery("");
      setMessage("");
      setAsk(null);
    }
  };

  const items = results.data?.items ?? [];
  return (
    <Sheet
      open={open}
      onOpenChange={changeOpen}
      title={t("dispatch.build.searchTitle")}
      footer={<Button onClick={() => changeOpen(false)}>{t("common.done")}</Button>}
    >
      <div className="flex flex-col gap-4 pt-1">
        <Field label={t("dispatch.build.searchLabel")} hint={t("dispatch.build.searchHint")}>
          <TextInput
            type="search"
            value={text}
            onChangeText={setText}
            autoFocus
            autoComplete="off"
            spellCheck={false}
            className="font-mono"
          />
        </Field>
        <p role="status" aria-live="polite" className="m-0 min-h-5 text-[14px] font-medium">
          {message}
        </p>
        {ask ? (
          <Button variant="secondary" className="w-full" loading={busy === "ask"} disabled={busy !== null} onClick={() => void addAnyway(ask)} data-testid={ask.customer ? "send-unknown-owner" : "add-anyway"}>
            {ask.customer ? t("scan.continuous.sendUnknownOwner", { customer: ask.customer }) : t("scan.continuous.addAnyway")}
          </Button>
        ) : null}
        {query.length < 2 ? (
          <p className="m-0 text-[14px] text-muted-foreground">{t("dispatch.build.searchStart")}</p>
        ) : results.isPending ? (
          <div className="flex flex-col gap-2" aria-hidden="true">
            <Skeleton className="h-14 w-full rounded-card" />
            <Skeleton className="h-14 w-full rounded-card" />
          </div>
        ) : results.isError ? (
          <div role="status" className="flex flex-col items-start gap-2">
            <p className="m-0 text-[14px] text-destructive">{t("errors.generic")}</p>
            <Button variant="secondary" onClick={() => void results.refetch()}>
              {t("common.retry")}
            </Button>
          </div>
        ) : items.length === 0 ? (
          <p className="m-0 text-[14px] text-muted-foreground">{t("dispatch.build.searchEmpty", { query })}</p>
        ) : (
          <ul
            aria-label={t("dispatch.build.searchTitle")}
            className="m-0 flex list-none flex-col divide-y divide-border rounded-card border border-border p-0"
          >
            {items.map((b) => {
              const added = inDispatch.has(b.serial);
              return (
                <li key={b.id} className="flex min-h-16 min-w-0 items-center gap-3 px-3.5 py-2">
                  <div className="flex min-w-0 flex-1 flex-col">
                    <span className="font-mono text-[15px] font-semibold [overflow-wrap:anywhere]">{b.serial}</span>
                    <span className="text-[13px] text-muted-foreground break-words">
                      {b.dieSectionCode} {b.dieSeries}
                      <span className="font-mono">
                        {" "}
                        {kgGrouped2(fmt, b.weightG)} {massUnit(fmt)}
                      </span>
                    </span>
                  </div>
                  {added ? (
                    <Chip tone="green">{t("dispatch.build.inDispatch")}</Chip>
                  ) : (
                    <Button
                      variant="secondary"
                      className="shrink-0 px-4"
                      loading={busy === b.id}
                      // One at a time: the line and the button above always speak of the last bundle tapped.
                      disabled={busy !== null}
                      onClick={() => void add(b)}
                    >
                      <Plus aria-hidden="true" strokeWidth={2} />
                      {t("dispatch.build.add")}
                      <span className="sr-only"> {b.serial}</span>
                    </Button>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </Sheet>
  );
}
