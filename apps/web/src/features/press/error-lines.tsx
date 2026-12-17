import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from "react";

/** One failure. A new object each time, so the same words twice are still two failures. */
export type PressError = { message: string };

/** The error of a press form: `setError(text)` is a new failure each time, `setError(null)` clears it. */
export function usePressError() {
  const [error, set] = useState<PressError | null>(null);
  const setError = useCallback((message: string | null) => set(message === null ? null : { message }), []);
  return [error, setError] as const;
}

/**
 * Brings a message into sight each time `failure` changes. Forms say what went wrong just above their buttons, which
 * on a phone (the pinned Save bar) and in a long sheet is out of sight. It scrolls no further than it must, and
 * stops above a pinned bar of the same form (`data-sticky-bar`), which scrolling alone does not know about.
 */
export function useReveal(ref: RefObject<HTMLElement | null>, failure: unknown) {
  useLayoutEffect(() => {
    const el = ref.current;
    if (!failure || !el) return;
    const bar = [...document.querySelectorAll("[data-sticky-bar]")].find(
      (b) => b.parentElement?.contains(el) && getComputedStyle(b).position === "sticky",
    );
    // The page already keeps clear of the tab bar (scroll-padding in globals.css); add only the rest.
    const kept = Number.parseFloat(getComputedStyle(document.documentElement).scrollPaddingBottom) || 0;
    const needed = bar ? window.innerHeight - bar.getBoundingClientRect().top + 8 : 0;
    el.style.scrollMarginBottom = `${Math.max(0, needed - kept)}px`;
    el.scrollIntoView?.({ block: "nearest" });
  }, [ref, failure]);
}

/**
 * An error message from `pressErrorText`: the sentence in the person's language, and (only for a
 * refusal this build does not know) the server's own text as a smaller second line.
 */
export function ErrorLines({ error, className }: { error: PressError; className?: string }) {
  const ref = useRef<HTMLParagraphElement>(null);
  useReveal(ref, error);
  const [text, ...rest] = error.message.split("\n");
  const detail = rest.join("\n");
  return (
    <p ref={ref} role="alert" className={className}>
      {text}
      {detail ? (
        <span data-slot="error-detail" className="mt-0.5 block text-[13px] font-normal text-muted-foreground">
          {detail}
        </span>
      ) : null}
    </p>
  );
}
