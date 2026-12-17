import { useId, type ReactNode } from "react";

/** One method: its name, what it is, its state, then what can be done with it. */
export function MethodCard({
  title,
  hint,
  status,
  testId,
  children,
}: {
  title: string;
  hint: string;
  status?: ReactNode;
  testId: string;
  children: ReactNode;
}) {
  const titleId = useId();
  return (
    <section aria-labelledby={titleId} data-testid={testId} className="flex min-w-0 flex-col gap-3 rounded-card border border-border bg-card p-4 sm:p-5">
      <div className="flex min-w-0 flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1 basis-56">
          <h3 id={titleId} className="m-0 text-[15px] leading-6 font-semibold break-words">
            {title}
          </h3>
          <p className="m-0 text-[13px] leading-5 text-muted-foreground break-words">{hint}</p>
        </div>
        {status}
      </div>
      {children}
    </section>
  );
}
