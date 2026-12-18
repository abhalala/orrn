import { useT } from "@orrn/i18n";
import { Button } from "@orrn/ui/components/button";
import { useEffect, useRef } from "react";

/**
 * "Setting up": yes to sending bundles of a die whose owner has no name yet (`unknownOwnerAsk`). It comes after
 * a press on a button at the foot of a long sheet, so it brings itself into view with the question above it.
 */
export function UnknownOwnerButton({ customer, loading, onPress }: { customer: string; loading: boolean; onPress(): void }) {
  const { t } = useT();
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => ref.current?.scrollIntoView({ block: "nearest" }), []);
  return (
    <div ref={ref} className="flex flex-col">
      <Button type="button" variant="secondary" size="lg" loading={loading} onClick={onPress} data-testid="send-unknown-owner">
        {t("scan.continuous.sendUnknownOwner", { customer })}
      </Button>
    </div>
  );
}
