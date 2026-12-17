import { Text, View } from "react-native";

import type { SaveProblem } from "./review-step";

/** Why a bundle, a change or the session's rejects did not save, in the packer's words. */
export function ProblemNote({ problem, testID }: { problem: SaveProblem; testID?: string }) {
  return (
    <View accessibilityLiveRegion="polite" testID={testID} className="gap-1 rounded-card bg-tone-red-tint p-4">
      <Text className="font-sans-semibold text-base text-tone-red-ink">{problem.title}</Text>
      {problem.body ? <Text className="font-sans text-[15px] leading-6 text-tone-red-ink">{problem.body}</Text> : null}
    </View>
  );
}
