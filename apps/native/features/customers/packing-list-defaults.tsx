import { readPlHide, type PlPart } from "@orrn/domain";
import { useT } from "@orrn/i18n";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { Text, View } from "react-native";

import { Can } from "@/components/can";
import { Button } from "@/components/ui/button";
import { PartsSheet, useNotPrinted } from "@/features/dispatch/packing-list-parts";
import { announce } from "@/lib/a11y";
import { feedback } from "@/lib/feedback";
import { saveErrorText } from "@/lib/save-error";
import { queryClient, trpc } from "@/utils/trpc";

/**
 * What this client's new packing lists print unless one is given its own choice. Everybody sees it; changing a
 * default is for the people who publish masters.
 */
export function PackingListDefaults({ customer }: { customer: { id: string; name: string; plHide?: unknown } }) {
  const { t } = useT();
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const saved = readPlHide(customer.plHide);
  const update = useMutation(trpc.customer.setPackingListParts.mutationOptions());
  const notPrinted = useNotPrinted(saved ?? []);

  const save = async (hide: PlPart[] | null) => {
    setError(null);
    try {
      await update.mutateAsync({ id: customer.id, hide });
      await queryClient.invalidateQueries(trpc.customer.get.queryFilter({ id: customer.id }));
      void queryClient.invalidateQueries(trpc.packingList.printParts.pathFilter());
      feedback.success();
      announce(t("packingList.parts.defaults.saved"));
      setOpen(false);
    } catch (err) {
      feedback.error();
      setError(saveErrorText(t, err).body);
    }
  };

  return (
    <View className="gap-3 rounded-card border border-hairline bg-surface p-5" testID="packing-list-defaults">
      <Text accessibilityRole="header" className="font-display-bold text-[17px] text-ink">
        {t("packingList.parts.defaults.title")}
      </Text>
      <Text className="font-sans text-[15px] leading-6 text-ink">{notPrinted ?? t("packingList.parts.defaults.all")}</Text>
      <Can do="masters.publish">
        <Button
          variant="secondary"
          label={t("packingList.parts.defaults.edit")}
          onPress={() => {
            setError(null);
            setOpen(true);
          }}
        />
        <PartsSheet
          visible={open}
          onClose={() => setOpen(false)}
          title={t("packingList.parts.defaults.title")}
          description={t("packingList.parts.defaults.hint", { name: customer.name })}
          own={saved}
          start={saved ?? []}
          fallback={[]}
          backLabel={t("packingList.parts.printAll")}
          saveLabel={t("common.save")}
          saving={update.isPending}
          error={error}
          onSave={(hide) => void save(hide)}
        />
      </Can>
    </View>
  );
}
