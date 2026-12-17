import { plPartChoices, type PackingListSnapshot, type PlPart } from "@orrn/documents/packing-list/model";
import { useT } from "@orrn/i18n";
import { Checkbox } from "@orrn/ui/components/checkbox";

/**
 * "What to print": the parts staff may leave off this copy of the packing list. The rows, their order and
 * which ones can be changed come from `plPartChoices`, which the phone uses too.
 */
export function PrintParts({
  pl,
  code,
  hide,
  onChange,
  disabled,
}: {
  pl: PackingListSnapshot;
  code: string;
  hide: readonly PlPart[];
  onChange: (hide: PlPart[]) => void;
  disabled: boolean;
}) {
  const { t } = useT();
  return (
    <fieldset className="m-0 min-w-0 border-0 p-0" aria-describedby="pl-parts-hint" data-testid="pl-parts">
      <legend className="p-0 text-[15px] font-semibold">{t("packingList.parts.title")}</legend>
      <p id="pl-parts-hint" className="m-0 text-[13px] text-muted-foreground">
        {t("packingList.parts.hint")}
      </p>
      <div className="mt-1 grid min-w-0 gap-x-6 sm:grid-cols-2 lg:grid-cols-3">
        {plPartChoices(pl, code, hide).map((c) => {
          const hint = c.hint ? t(`packingList.parts.${c.hint}`, c.vars) : null;
          return (
            <label key={c.part} className="flex min-h-11 min-w-0 items-start gap-2 py-2 text-[14px] font-medium" data-part={c.part}>
              <Checkbox
                className="mt-0.5"
                aria-describedby={hint ? `pl-part-${c.part}` : undefined}
                aria-label={t(`packingList.parts.${c.part}`)}
                checked={c.on}
                disabled={disabled || c.locked}
                onCheckedChange={(on) => onChange(on === true ? hide.filter((p) => p !== c.part) : [...hide, c.part])}
              />
              <span className="flex min-w-0 flex-col">
                {t(`packingList.parts.${c.part}`)}
                {hint ? (
                  <span id={`pl-part-${c.part}`} className="text-[13px] font-normal text-muted-foreground break-words">
                    {hint}
                  </span>
                ) : null}
              </span>
            </label>
          );
        })}
      </div>
    </fieldset>
  );
}
