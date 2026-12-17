import { describe, expect, test } from "bun:test";

import { en } from "./en";
import { gu } from "./gu";
import { getGuide } from "./guides";
import { hi } from "./hi";

/**
 * Who voids and who brings back (`bundle.void`, `bundle.restore` in packages/server/src/lib/permissions.ts,
 * pinned by plant-roles.test.ts): a packer voids an in-stock bundle with a reason; only a supervisor, manager,
 * admin or owner restores it. The guide and the void dialog say so in all three languages.
 */
const LOCALES = [
  { locale: "en", words: en, packer: /packer/i, supervisor: /supervisor/i, reason: /reason/i, ownText: /[a-z]/ },
  { locale: "hi", words: hi, packer: /पैकर/, supervisor: /सुपरवाइज़र/, reason: /कारण/, ownText: /[ऀ-ॿ]/ },
  { locale: "gu", words: gu, packer: /પૅકર/, supervisor: /સુપરવાઇઝર/, reason: /કારણ/, ownText: /[઀-૿]/ },
] as const;

describe("void-bundle guide", () => {
  test("is for the roles that can void: not the floor operator", () => {
    for (const { locale } of LOCALES) {
      expect([...getGuide("void-bundle", locale).roles].sort()).toEqual(["admin", "manager", "owner", "packer", "supervisor"]);
    }
  });

  for (const { locale, words, packer, supervisor, reason, ownText } of LOCALES) {
    const w = words as typeof en;
    const guide = getGuide("void-bundle", locale);

    test(`${locale}: the void step names the packer and the reason`, () => {
      const step = guide.steps.find((s) => s.body.includes(`"${w.bundle.void}"`));
      expect(step?.body).toMatch(packer);
      expect(step?.body).toMatch(reason);
      expect(guide.title).toMatch(ownText);
    });

    test(`${locale}: the restore step and the wrong-void answer send a packer to the supervisor`, () => {
      const step = guide.steps.find((s) => s.body.includes(`"${w.bundle.restore}"`));
      const answer = guide.problems.find((p) => p.fix.includes(`"${w.bundle.restore}"`));
      for (const text of [step?.body, answer?.fix]) {
        expect(text).toMatch(packer);
        expect(text).toMatch(supervisor);
      }
    });

    test(`${locale}: the void dialog does not promise the reader they can restore`, () => {
      expect(w.bundle.voidBody).toMatch(supervisor);
    });
  }
});
