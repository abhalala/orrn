import { readPlHide } from "@orrn/domain";
import { useT } from "@orrn/i18n";
import { Button } from "@orrn/ui/components/button";
import { Card, CardContent, CardHeader, CardTitle } from "@orrn/ui/components/card";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { toast } from "sonner";

import { PartsDialog, useNotPrinted } from "@/features/dispatch/packing-list-parts";
import { Can } from "@/shared/components/can";
import { trpc } from "@/shared/utils/trpc";

/**
 * What this client's new packing lists print unless one is given its own choice. Everybody sees it; changing a
 * default is for the people who publish masters.
 */
export function PackingListDefaultsCard({ customer }: { customer: { id: string; name: string; plHide?: unknown } }) {
  const { t } = useT();
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const saved = readPlHide(customer.plHide);
  const update = useMutation(trpc.customer.setPackingListParts.mutationOptions());
  const notPrinted = useNotPrinted(saved ?? []);
  return (
    <Card data-slot="packing-list-defaults">
      <CardHeader>
        <CardTitle>{t("packingList.parts.defaults.title")}</CardTitle>
      </CardHeader>
      <CardContent>
        <p className="m-0 text-[15px] break-words" data-testid="packing-list-defaults">
          {notPrinted ?? t("packingList.parts.defaults.all")}
        </p>
        <Can do="masters.publish">
          <Button variant="secondary" className="self-start" aria-haspopup="dialog" onClick={() => setOpen(true)}>
            {t("packingList.parts.defaults.edit")}
          </Button>
          <PartsDialog
            open={open}
            onOpenChange={setOpen}
            title={t("packingList.parts.defaults.title")}
            description={t("packingList.parts.defaults.hint", { name: customer.name })}
            own={saved}
            start={saved ?? []}
            fallback={[]}
            backLabel={t("packingList.parts.printAll")}
            saveLabel={t("common.save")}
            saving={update.isPending}
            onSave={(hide) =>
              update.mutate(
                { id: customer.id, hide },
                {
                  onSuccess: async () => {
                    await queryClient.invalidateQueries({ queryKey: trpc.customer.get.queryKey({ id: customer.id }) });
                    void queryClient.invalidateQueries({ queryKey: trpc.packingList.printParts.pathKey() });
                    toast.success(t("packingList.parts.defaults.saved"));
                    setOpen(false);
                  },
                  onError: (err) => toast.error(err.data?.code === "FORBIDDEN" ? t("errors.forbidden") : t("errors.generic")),
                },
              )
            }
          />
        </Can>
      </CardContent>
    </Card>
  );
}
