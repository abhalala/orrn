import { useT } from "@orrn/i18n";
import { Button } from "@orrn/ui/components/button";
import { Chip } from "@orrn/ui/components/chip";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";

import { Can } from "@/shared/components/can";
import { trpc } from "@/shared/utils/trpc";

import type { CompanyDetail } from "./types";
import { errorText, Panel } from "./ui";

/** Sign-in with a WhatsApp code for one plant (docs/WHATSAPP_OTP.md). Off until Godseye turns it on here. */
export function CompanyWhatsappLogin({ company }: { company: CompanyDetail["company"] }) {
  const { t } = useT();
  const qc = useQueryClient();
  const { on, ready } = company.whatsappLogin;
  const save = useMutation({
    ...trpc.platform.companiesSetWhatsappLogin.mutationOptions(),
    onSuccess: async (saved) => {
      toast.success(saved.on ? t("admin.plan.whatsappOn") : t("admin.plan.whatsappOff"));
      await qc.invalidateQueries({ queryKey: trpc.platform.companiesGet.queryKey({ id: company.id }) });
    },
    onError: (error) => toast.error(errorText(t, error, { PRECONDITION_FAILED: t("admin.plan.whatsappNotReady") })),
  });
  return (
    <Panel className="mt-4 flex flex-col gap-3 p-5 sm:p-6" data-testid="company-whatsapp-login">
      <div className="flex min-w-0 flex-wrap items-start justify-between gap-2">
        <h2 className="m-0 text-[14px] font-semibold text-foreground">{t("admin.plan.whatsappTitle")}</h2>
        <Chip tone={on ? "green" : "neutral"}>{on ? t("settings.modules.on") : t("settings.modules.off")}</Chip>
      </div>
      <p className="m-0 text-[13px] leading-5 text-muted-foreground">{t("admin.plan.whatsappBody")}</p>
      {!ready ? <p className="m-0 text-[13px] leading-5 text-muted-foreground">{t("admin.plan.whatsappNotReady")}</p> : null}
      <Can do="platform.company.manage">
        <Button
          variant="secondary"
          className="self-start"
          disabled={!on && !ready}
          loading={save.isPending}
          onClick={() => save.mutate({ companyId: company.id, on: !on })}
        >
          {on ? t("admin.plan.whatsappTurnOff") : t("admin.plan.whatsappTurnOn")}
        </Button>
      </Can>
    </Panel>
  );
}
