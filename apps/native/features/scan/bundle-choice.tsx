import { formatKg, gToKg } from "@orrn/domain";
import { useT } from "@orrn/i18n";
import { View } from "react-native";

import { Chip } from "@/components/ui/chip";
import { ListRow } from "@/components/ui/list-row";
import { useFormat } from "@/lib/use-format";
import { useLengthUnit } from "@/utils/length";

import { choiceStatus, type Candidate } from "./scan-flow";

/**
 * The bundles one code could be, each with what a person tells them apart by: section, weight, pieces,
 * length, packed day, and In stock or Sold. The printed number is shown, never the code that opens it.
 */
export function CandidateList({ label, candidates, onPick }: { label: string; candidates: readonly Candidate[]; onPick: (c: Candidate) => void }) {
  const { t } = useT();
  const fmt = useFormat();
  const lu = useLengthUnit();
  return (
    <View accessibilityLabel={label} className="gap-2">
      {candidates.map((c) => {
        const title = c.serial ?? c.number;
        const day = c.packedAt === undefined ? null : fmt.day(c.packedAt);
        // An older server sends only the number and the year.
        const facts =
          c.weightG === undefined
            ? c.year > 0
              ? [t("scan.madeIn", { year: c.year })]
              : []
            : [
                `${formatKg(gToKg(c.weightG))} kg`,
                c.pieces === undefined ? null : t("scan.choice.pieces", { count: c.pieces }),
                c.lengthMm === undefined ? null : lu.formatLength(c.lengthMm),
                day ? t("scan.choice.packed", { date: day }) : null,
              ];
        const status = c.status ? choiceStatus(c.status) : null;
        const statusText = status ? t(status.key) : null;
        const subtitle = [c.section, ...facts].filter(Boolean).join(", ");
        return (
          <ListRow
            key={c.bundleId}
            title={title}
            subtitle={subtitle || undefined}
            trailing={status && statusText ? <Chip tone={status.tone} label={statusText} /> : undefined}
            accessibilityLabel={[title, statusText, subtitle].filter(Boolean).join(", ")}
            onPress={() => onPick(c)}
          />
        );
      })}
    </View>
  );
}
