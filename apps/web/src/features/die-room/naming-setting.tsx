import { DIE_NAMING_SCHEMES, type DieNamingScheme } from "@orrn/domain";
import { useT } from "@orrn/i18n";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";

import { Can } from "@/shared/components/can";
import { INLINE_ERROR_META } from "@/shared/lib/query-errors";
import { trpc } from "@/shared/utils/trpc";

import { useRefusal } from "./use-die-room";

/**
 * How a new die gets its number (`settings.dieRoom.naming`): the next oblique number, or the number the
 * plant types. New dies only; nothing is renamed. Owner and admin (`settings.update`).
 */
export function NamingSetting() {
  const { t } = useT();
  const queryClient = useQueryClient();
  const refusal = useRefusal();
  const settings = useQuery({ ...trpc.company.getSettings.queryOptions(), meta: INLINE_ERROR_META, staleTime: 30_000 });
  const naming = settings.data?.dieRoom.naming;
  const save = useMutation({
    ...trpc.company.updateSettings.mutationOptions(),
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: trpc.company.getSettings.queryKey() }),
        queryClient.invalidateQueries({ queryKey: trpc.dieInstance.nextCode.queryKey() }),
      ]);
      toast.success(t("dieRoom.naming.saved"));
    },
    onError: (e) => toast.error(refusal(e)),
  });
  if (naming === undefined) return null;
  return (
    <Can do="settings.update">
      <fieldset className="m-0 flex min-w-0 flex-col gap-3 rounded-card border border-border bg-card p-4" data-testid="naming-setting">
        <legend className="sr-only">{t("dieRoom.naming.title")}</legend>
        <div className="flex flex-col gap-0.5">
          <h2 className="m-0 text-[15px] leading-6 font-semibold">{t("dieRoom.naming.title")}</h2>
          <p className="m-0 text-[13px] leading-5 text-muted-foreground">{t("dieRoom.naming.body")}</p>
        </div>
        {DIE_NAMING_SCHEMES.map((scheme: DieNamingScheme) => (
          <label key={scheme} className="flex min-h-11 min-w-0 items-start gap-3">
            <input
              type="radio"
              name="die-naming"
              value={scheme}
              checked={naming === scheme}
              disabled={save.isPending}
              onChange={() => save.mutate({ dieRoom: { naming: scheme } })}
              className="mt-1 size-5 shrink-0 accent-foreground"
              data-testid={`naming-${scheme}`}
            />
            <span className="flex min-w-0 flex-col gap-0.5">
              <span className="text-[15px] leading-6 font-medium">{t(`dieRoom.naming.${scheme}`)}</span>
              <span className="text-[13px] leading-5 text-muted-foreground">{t(`dieRoom.naming.${scheme}Hint`)}</span>
            </span>
          </label>
        ))}
      </fieldset>
    </Can>
  );
}
