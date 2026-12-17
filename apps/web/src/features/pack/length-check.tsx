import { useT } from "@orrn/i18n";
import { Button } from "@orrn/ui/components/button";
import { Dialog } from "@orrn/ui/components/dialog";
import { useEffect, useRef, useState, type ReactNode } from "react";

import { feetInchesText, lengthDoubt, lengthMmOf, type LengthDoubt, type LengthTyped } from "./length-three";

/**
 * Asks the packer to confirm a cut length that is very short, or that replaced another length typed in another box
 * (11 in Feet, then 6 in Inch). Each box holds the whole length here; the phone app and the order lines add feet and
 * inches, so the two added up is offered as one tap when it makes sense.
 *
 * `pass(v, acceptedMm, go)` is true when the length needs no question; otherwise it asks, and calls `go` on Yes.
 */
export function useLengthCheck(opts: { onUse(v: LengthTyped): void; focusLength(): void }): {
  pass(v: LengthTyped, acceptedMm: number, go: () => void): boolean;
  dialog: ReactNode;
} {
  const { t } = useT();
  const [asked, setAsked] = useState<(LengthDoubt & { go(): void }) | null>(null);
  const confirmed = useRef(0);
  // Run after the dialog has gone: closing it gives focus back to the button that opened it, then this moves on.
  const next = useRef<(() => void) | null>(null);
  useEffect(() => {
    if (asked || !next.current) return;
    const run = next.current;
    next.current = null;
    const id = setTimeout(run, 0);
    return () => clearTimeout(id);
  }, [asked]);

  const close = (then: () => void) => {
    next.current = then;
    setAsked(null);
  };

  const pass = (v: LengthTyped, acceptedMm: number, go: () => void) => {
    const doubt = lengthDoubt(v, acceptedMm);
    if (!doubt || confirmed.current === doubt.mm) return true;
    setAsked({ ...doubt, go });
    return false;
  };

  const length = asked ? feetInchesText(asked.mm) : "";
  const sumMm = asked?.sum ? lengthMmOf(asked.sum) : null;
  const dialog = asked ? (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close(opts.focusLength);
      }}
      title={t("pack.new.lengthCheckTitle", { length })}
      description={
        asked.firstMm !== null
          ? t("pack.new.lengthCheckReplaced", { first: feetInchesText(asked.firstMm), length })
          : t("pack.new.lengthCheckShort")
      }
      actions={
        <>
          <Button variant="ghost" size="lg" onClick={() => close(opts.focusLength)}>
            {t("pack.new.lengthCheckChange")}
          </Button>
          <Button
            variant={sumMm === null ? "primary" : "secondary"}
            size="lg"
            onClick={() => {
              confirmed.current = asked.mm;
              close(asked.go);
            }}
          >
            {t("pack.new.lengthCheckYes", { length })}
          </Button>
          {asked.sum && sumMm !== null ? (
            <Button
              size="lg"
              onClick={() => {
                opts.onUse(asked.sum!);
                close(opts.focusLength);
              }}
            >
              {t("pack.new.lengthCheckUse", { length: feetInchesText(sumMm) })}
            </Button>
          ) : null}
        </>
      }
    />
  ) : null;
  return { pass, dialog };
}
