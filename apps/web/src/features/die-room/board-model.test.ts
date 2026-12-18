import { describe, expect, test } from "bun:test";

import {
  boardKindParam,
  boardListInput,
  boardOwnerParam,
  boardSortParam,
  boardTileParam,
  copyListInput,
  hasBoardFilters,
  tileCount,
  tilePatch,
} from "./board-model";
import { statusTone } from "./die-room-model";

describe("board URL params", () => {
  test("only known values pass; anything else is the default", () => {
    expect(boardTileParam("on_trial")).toBe("on_trial");
    expect(boardTileParam("pending")).toBe("pending");
    expect(boardTileParam("none")).toBe("none");
    expect(boardTileParam("retired")).toBeUndefined();
    expect(boardTileParam(3)).toBeUndefined();
    expect(boardSortParam("band")).toBe("band");
    expect(boardSortParam("drift")).toBeUndefined();
    expect(boardKindParam("hollow")).toBe("hollow");
    expect(boardKindParam("round")).toBeUndefined();
    expect(boardOwnerParam("customer")).toBe("customer");
    expect(boardOwnerParam("unnamed")).toBe("unnamed");
    expect(boardOwnerParam("")).toBeUndefined();
  });
});

describe("board list input", () => {
  test("a status tile asks for sections with a copy in that status", () => {
    expect(boardListInput({ q: "", tile: "on_trial", sort: "newest" }, { limit: 50, offset: 0 })).toEqual({
      copyStatus: "on_trial",
      sort: "newest",
      limit: 50,
      offset: 0,
    });
  });

  test("the no-copies tile, search, kind, owner and sort all travel to the server", () => {
    expect(boardListInput({ q: "12170", tile: "none", kind: "hollow", owner: "customer", sort: "copies" }, { limit: 50, offset: 100 })).toEqual({
      search: "12170",
      copies: "none",
      profileKind: "hollow",
      owner: "customer",
      sort: "copies",
      limit: 50,
      offset: 100,
    });
  });
});

describe("a copy-status tile lists copies, so the list total is the tile's count", () => {
  test("a status tile asks dieInstance.list for the copies in that status, with the search and page", () => {
    expect(copyListInput({ q: "13090", tile: "on_trial", sort: "newest" }, { limit: 50, offset: 50 })).toEqual({
      status: "on_trial",
      search: "13090",
      limit: 50,
      offset: 50,
    });
    expect(copyListInput({ q: "", tile: "at_maker", kind: "hollow", owner: "plant", sort: "band" }, { limit: 50, offset: 0 })).toEqual({
      status: "at_maker",
      owner: "plant",
      limit: 50,
      offset: 0,
    });
  });

  test("no tile, or the dies-without-copies tile, lists sections (null here)", () => {
    expect(copyListInput({ q: "", sort: "newest" }, { limit: 50, offset: 0 })).toBeNull();
    expect(copyListInput({ q: "", tile: "none", sort: "newest" }, { limit: 50, offset: 0 })).toBeNull();
  });

  test("a copy search longer than the server takes is cut, never refused", () => {
    const input = copyListInput({ q: "x".repeat(60), tile: "available", sort: "newest" }, { limit: 50, offset: 0 });
    expect(input?.search).toHaveLength(40);
  });
});

describe("tiles", () => {
  test("a tile pressed again clears it; pressing another replaces it; either goes back to page one", () => {
    expect(tilePatch(undefined, "on_trial")).toEqual({ tile: "on_trial", offset: undefined });
    expect(tilePatch("on_trial", "on_trial")).toEqual({ tile: undefined, offset: undefined });
    expect(tilePatch("on_trial", "available")).toEqual({ tile: "available", offset: undefined });
  });

  test("counts come from the server: copies by status, dies without copies", () => {
    const counts = {
      sectionsWithoutCopies: 4,
      copies: { available: 10, in_use: 2, at_nitriding: 1, at_maker: 0, retired: 3, on_trial: 5, pending: 7, returned_to_party: 0 },
      customerOwned: {
        sectionsWithoutCopies: 1,
        copies: { available: 3, in_use: 0, at_nitriding: 0, at_maker: 0, retired: 0, on_trial: 0, pending: 0, returned_to_party: 2 },
      },
    };
    expect(tileCount("on_trial", counts)).toEqual({ own: 5, customers: 0 });
    expect(tileCount("none", counts)).toEqual({ own: 4, customers: 1 });
    expect(tileCount("available", counts)).toEqual({ own: 10, customers: 3 });
    expect(tileCount("pending", counts)).toEqual({ own: 7, customers: 0 });
    expect(tileCount("returned_to_party", counts)).toEqual({ own: 0, customers: 2 });
  });

  test("filters are on when any is set or the sort is not the default", () => {
    expect(hasBoardFilters({ q: "x", sort: "newest" })).toBe(false);
    expect(hasBoardFilters({ q: "", sort: "code" })).toBe(true);
    expect(hasBoardFilters({ q: "", tile: "none", sort: "newest" })).toBe(true);
  });

  test("on trial and pending review read as warning tones, like a copy at the maker", () => {
    expect(statusTone("on_trial")).toBe("amber");
    expect(statusTone("pending")).toBe("amber");
  });
});
