import { useT } from "@orrn/i18n";
import { IconButton } from "@orrn/ui/components/button";
import { AlertTriangle, X } from "lucide-react";

/** Bundles made void elsewhere before their label printed: their rows are gone, and packing goes on. */
export function VoidedNotice({ serials, onClose }: { serials: readonly string[]; onClose(): void }) {
  const { t } = useT();
  return (
    <div role="status" data-slot="pack-voided" className="flex items-start gap-3 rounded-card bg-tone-amber-tint px-4 py-3 text-[14px] leading-6 font-medium text-tone-amber-ink">
      <AlertTriangle aria-hidden="true" strokeWidth={2} className="mt-0.5 size-5 shrink-0" />
      <div className="min-w-0 flex-1">
        {serials.map((serial) => (
          <p key={serial} className="m-0">
            {t("pack.each.voided", { serial })}
          </p>
        ))}
      </div>
      <IconButton label={t("common.close")} icon={<X strokeWidth={2} />} onClick={onClose} />
    </div>
  );
}
