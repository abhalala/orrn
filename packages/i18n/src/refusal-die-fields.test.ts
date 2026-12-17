import { describe, expect, test } from "bun:test";

import { createI18n, LOCALES } from "./index";
import { mapSentence, SERVER_REFUSALS } from "./refusal";
import { sentencesOf } from "./refusal-sentences";

/**
 * The die fields (size, number, owner, back to the party): each refusal of the two new server files, and the
 * sentences the older files gained, is said in en, hi and gu with its own words, never the generic line.
 */
const EXTRA = [
  "Type a number for this die",
  "A die number has letters, numbers, dots and hyphens, no spaces, up to 40",
  "orrn numbers the dies of this plant; the next one is S-1-2",
  "Pick a die size from the list",
  "Pick the owner, or mark the name to fill in later, not both",
  "This die belongs to a customer; fill in the owner before sharing its drawing",
  "Only a bolster has a list of dies",
  "S-1 is already a section number; type another number for this die",
  "S-1 is already the number of another die; type another number for this die",
  "S-1 was returned to its party; record it in again before logging work",
  "S-1 was returned to its party; it cannot be issued",
  "S-1 was returned to its party",
];

const sentences = [...new Set([...sentencesOf("routers/diePartyReturn.ts"), ...sentencesOf("lib/dieNaming.ts"), ...EXTRA])]
  // `is ${status}`: a status the file has no words for; it cannot be reached with today's statuses.
  .filter((s) => s !== "7 7" && !/^is 7$/.test(s) && s.trim() !== "");

describe("die field refusals", () => {
  test("the reader finds the sentences of the two new files", () => {
    expect(sentences).toContain("Type a number for this die");
    expect(sentences).toContain("It cannot come back before it was returned");
    expect(sentences.length).toBeGreaterThan(18);
  });

  for (const locale of LOCALES) {
    test(`every sentence is said in ${locale}`, () => {
      const { t } = createI18n(locale);
      for (const s of sentences) {
        const hit = mapSentence(s, t);
        expect({ s, known: hit !== null }).toEqual({ s, known: true });
        const said = t(hit!.key, hit!.vars);
        expect(said).not.toContain("refusal.");
        expect(said).not.toMatch(/\{\w+\}/);
      }
    });
  }

  test("a customer's die without a name is not read as a customer called 'a customer'", () => {
    const { t } = createI18n("en");
    const hit = mapSentence("This die belongs to a customer; fill in the owner before sharing its drawing", t)!;
    expect(t(hit.key, hit.vars)).toBe("This die belongs to a customer. Fill in the owner before sharing its drawing.");
    const other = mapSentence("This die belongs to another party; it goes back to its owner", t)!;
    expect(other.key).toBe("refusal.backToOwnerOnly");
    for (const locale of LOCALES) {
      const unnamed = mapSentence("This die belongs to a customer whose name is not filled in", createI18n(locale).t)!;
      expect(unnamed.key).toBe("refusal.ownedOther");
    }
    expect(mapSentence("This die belongs to Test Party", t)!.vars).toEqual({ name: "Test Party" });
  });

  test("both clashing numbers keep their code", () => {
    const { t } = createI18n("en");
    const hit = mapSentence("S-1 is already a section number; type another number for this die", t)!;
    expect(hit.vars).toEqual({ code: "S-1" });
    expect(SERVER_REFUSALS.filter((e) => e.id === "dieNumberSection")).toHaveLength(1);
  });
});
