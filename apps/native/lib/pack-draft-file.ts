import * as FileSystem from "expo-file-system/legacy";

import { createLine } from "@/features/pack/each-session";
import { parseDraft, serializeDraft, type PackDraft } from "@/features/pack/draft-store";

/**
 * The open packing session lives in one small file in the app's document
 * folder, so an OS kill mid-session (a call, the camera) does not lose typed
 * bundles. (De)serialisation and the owner check are pure, in
 * features/pack/draft-store.ts. Every call fails quietly: a missing draft is
 * the normal case and a write that fails must never block packing.
 */
const FILE = "pack-draft.json";

/**
 * Reads, writes and deletes go one at a time, in the order asked: an older write never lands on top of a
 * newer one, and a screen opened again reads what the last one wrote, not a file half way.
 */
const inLine = createLine();

function uri(): string | null {
  const dir = FileSystem.documentDirectory;
  return dir ? `${dir}${FILE}` : null;
}

/** Written first and then renamed over the draft, so the draft is always a whole one, also if the app is killed. */
const newer = (target: string) => `${target}.new`;

async function textOf(target: string): Promise<string | null> {
  const info = await FileSystem.getInfoAsync(target);
  return info.exists ? FileSystem.readAsStringAsync(target) : null;
}

/** The stored draft if it belongs to `owner` and is valid; else null. */
export async function readPackDraft(owner: string): Promise<PackDraft | null> {
  const target = uri();
  if (!target) return null;
  try {
    // iOS removes the old file before it renames: killed between the two, only the new one is left.
    const text = await inLine(async () => (await textOf(target)) ?? (await textOf(newer(target))));
    return parseDraft(text, owner);
  } catch {
    return null;
  }
}

export async function writePackDraft(draft: PackDraft): Promise<void> {
  const target = uri();
  if (!target) return;
  try {
    await inLine(async () => {
      await FileSystem.writeAsStringAsync(newer(target), serializeDraft(draft));
      await FileSystem.moveAsync({ from: newer(target), to: target });
    });
  } catch {
    // Keep packing; the next change writes again.
  }
}

export async function clearPackDraft(): Promise<void> {
  const target = uri();
  if (!target) return;
  try {
    await inLine(async () => {
      // The new one first: left alone it would come back as the draft.
      await FileSystem.deleteAsync(newer(target), { idempotent: true });
      await FileSystem.deleteAsync(target, { idempotent: true });
    });
  } catch {
    // Nothing to remove.
  }
}
