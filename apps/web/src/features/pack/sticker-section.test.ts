import { expect, test } from "bun:test";

import { stickerSection } from "./label-sheet-model";

test("a section whose series is its own number prints once on the A4 sticker, not twice", () => {
  expect(stickerSection({ sectionCode: "T100", series: "T100" })).toBe("T100");
  expect(stickerSection({ sectionCode: "T100", series: "t100 " })).toBe("T100");
  expect(stickerSection({ sectionCode: "T100", series: "" })).toBe("T100");
  expect(stickerSection({ sectionCode: "T100", series: "Slim" })).toBe("T100 Slim");
});
