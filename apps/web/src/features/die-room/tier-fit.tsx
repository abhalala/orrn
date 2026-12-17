import { tierFitWords, type TierFit, type WasTier, type WeightTier } from "@orrn/domain";
import { useT, type Translate } from "@orrn/i18n";

import { useFmt } from "@/shared/lib/fmt";

import { rangeTitle } from "./die-room-model";

/** The server's `fit`: which of the section's tiers (weight ranges, lightest = tier 1) a measured weight falls in. */
export type Fit = TierFit & { count: number; ranges?: readonly WeightTier[] };

/** "Tier 2", "Lighter than tier 1", "Between tier 1 and tier 2", "No known weight range". Empty while there is no weight. */
export function fitText(t: Translate, fit: Fit | null | undefined): string {
  const words = fit ? tierFitWords(fit) : null;
  return words ? t(`dieRoom.fit.${words.key}`, words.vars) : "";
}

/**
 * The die has been lighter: an earlier weight of it was in a lighter tier, or (no such weight) its own range
 * is one. A plain line, never a warning: it may be a good die of the heavier tier. Empty when nothing shows it.
 */
export function wasTierText(t: Translate, was: WasTier | null | undefined): string {
  return was ? t(was.seen === "reading" ? "dieRoom.fit.wasReading" : "dieRoom.fit.wasRange", { tier: was.tier }) : "";
}

/**
 * One line under a measured weight. `detail` adds the wall and kg of every tier the weight matches (two
 * ranges may share their kg at two walls: both are named, none is picked). Never a gate, only words.
 */
export function TierFitText({
  fit,
  was,
  detail = false,
  className = "",
}: {
  fit: Fit | null | undefined;
  /** The server's `wasTier`, on the screens of one die or one bundle. */
  was?: WasTier | null;
  detail?: boolean;
  className?: string;
}) {
  const { t } = useT();
  const fmt = useFmt();
  const text = fitText(t, fit);
  if (!text) return null;
  const ranges = detail && fit?.state === "in" ? (fit.ranges ?? []) : [];
  return (
    <span data-testid="tier-fit" className={`inline-flex min-w-0 flex-col text-[14px] leading-5 ${className}`}>
      <span className="font-semibold">{text}</span>
      {ranges.map((r) => (
        <span key={r.id ?? "section"} className="font-mono text-[13px] font-medium tabular-nums text-muted-foreground">
          {rangeTitle(t, fmt, r)}
        </span>
      ))}
      {was ? (
        <span data-testid="was-tier" className="text-[13px] text-muted-foreground">
          {wasTierText(t, was)}
        </span>
      ) : null}
    </span>
  );
}
