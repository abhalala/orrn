import type { StatusTone } from "@orrn/domain";
import type { HTMLAttributes, ReactNode } from "react";

import { cn } from "@orrn/ui/lib/utils";

import type { ToneName } from "../tokens";
import { PALETTE_CLASSES } from "./badge";

export type ChipProps = Omit<HTMLAttributes<HTMLSpanElement>, "children"> & {
  /** A status tone; `violet` is for Godseye only (staff, support sessions). */
  tone: StatusTone | Extract<ToneName, "violet">;
  /** The status word ("In stock", "Held", "Void"). Colour is never the only signal. */
  children: ReactNode;
  /**
   * `false` for a status that must always read in full (touch users cannot
   * hover for the title): no ellipsis, marked `data-no-truncate` so the e2e
   * layout guard checks it. The layout must give the chip room (for example
   * `ResponsiveListColumn.phoneWide`).
   */
  truncate?: boolean;
  /**
   * `false` leaves out the leading dot, for a chip whose content carries its own mark (a check icon). One mark per
   * chip: the word is still there, so colour is never the only signal.
   */
  dot?: boolean;
};

/**
 * Status chip: soft tint with tone ink (>= 4.5:1 in both themes, checked in
 * tokens.test.ts). A small dot in the ink colour leads the word so the chip
 * still reads as a status in greyscale. It never shrinks next to text
 * (`shrink-0`); the text beside it takes `min-w-0 flex-1`.
 */
export function Chip({ tone, children, className, title, truncate = true, dot = true, ...rest }: ChipProps) {
  return (
    <span
      data-slot="chip"
      data-tone={tone}
      data-no-truncate={truncate ? undefined : ""}
      className={cn(
        "inline-flex min-h-6 max-w-full shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 py-0.5 text-xs font-semibold leading-none",
        PALETTE_CLASSES[tone],
        className,
      )}
      // Full word on hover if a narrow column ever truncates it.
      title={title ?? (typeof children === "string" ? children : undefined)}
      {...rest}
    >
      {dot ? <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-current" /> : null}
      {/* Its own line height: at the chip's `leading-none` the cut-off also trims Hindi and Gujarati vowel marks. */}
      <span className={truncate ? "truncate leading-5" : undefined}>{children}</span>
    </span>
  );
}
