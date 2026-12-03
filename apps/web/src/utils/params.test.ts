import { describe, expect, it, vi } from "vitest";

// The index names are read from the environment when `@sicap/api` loads.
vi.hoisted(() => {
  process.env.NEXT_PUBLIC_ES_INDEX_PUBLIC = "idx-public";
  process.env.NEXT_PUBLIC_ES_INDEX_DIRECT = "idx-direct";
  process.env.NEXT_PUBLIC_ES_INDEX_OFFLINE = "idx-offline";
});

import {
  ANON_PAGE_SIZE,
  hasDisallowedSegmentChars,
  hasFilterValue,
  isDepthOk,
  isFilteredSearch,
  isFreeSearch,
  isQueryLengthOk,
  lastValue,
  listPerPage,
  parsePage,
  parsePerPage,
} from "./params";

describe("lastValue", () => {
  it("returns the last entry of a repeated key", () => {
    expect(lastValue(["a", "b"])).toBe("b");
  });
  it("returns single values and undefined unchanged", () => {
    expect(lastValue("a")).toBe("a");
    expect(lastValue(undefined)).toBeUndefined();
  });
});

describe("parsePerPage", () => {
  it("defaults to 20", () => {
    expect(parsePerPage(undefined)).toBe(20);
    expect(parsePerPage("abc")).toBe(20);
    expect(parsePerPage("")).toBe(20);
  });
  it("floors at 1 and caps at 100", () => {
    expect(parsePerPage("0")).toBe(1);
    expect(parsePerPage("-5")).toBe(1);
    expect(parsePerPage("100000")).toBe(100);
  });
  it("keeps offered sizes and truncates decimals", () => {
    expect(parsePerPage("50")).toBe(50);
    expect(parsePerPage("10.9")).toBe(10);
    expect(parsePerPage(["10", "50"])).toBe(50);
  });
});

describe("parsePage", () => {
  it("is an integer of at least 1", () => {
    expect(parsePage(undefined)).toBe(1);
    expect(parsePage("0")).toBe(1);
    expect(parsePage("-3")).toBe(1);
    expect(parsePage("x")).toBe(1);
    expect(parsePage("3.7")).toBe(3);
    expect(parsePage(["1", "4"])).toBe(4);
  });
});

describe("isQueryLengthOk", () => {
  it("accepts up to 2000 characters", () => {
    expect(isQueryLengthOk(undefined)).toBe(true);
    expect(isQueryLengthOk("a".repeat(2000))).toBe(true);
    expect(isQueryLengthOk("a".repeat(2001))).toBe(false);
  });
});

describe("listPerPage", () => {
  it("keeps the asked size when signed in and forces the anonymous size otherwise", () => {
    expect(listPerPage(100, true)).toBe(100);
    expect(listPerPage(10, true)).toBe(10);
    expect(listPerPage(100, false)).toBe(ANON_PAGE_SIZE);
    expect(listPerPage(10, false)).toBe(20);
  });
});

describe("isDepthOk", () => {
  it("allows a signed-in viewer the first 200 results", () => {
    expect(isDepthOk(1, 100, true)).toBe(true);
    expect(isDepthOk(2, 100, true)).toBe(true);
    expect(isDepthOk(3, 100, true)).toBe(false);
    expect(isDepthOk(10, 20, true)).toBe(true);
    expect(isDepthOk(11, 20, true)).toBe(false);
    expect(isDepthOk(4, 50, true)).toBe(true);
    expect(isDepthOk(5, 50, true)).toBe(false);
  });
  it("allows an anonymous viewer five pages of 20", () => {
    expect(isDepthOk(1, 20, false)).toBe(true);
    expect(isDepthOk(5, 20, false)).toBe(true);
    expect(isDepthOk(6, 20, false)).toBe(false);
    expect(isDepthOk(1, 100, false)).toBe(false);
  });
});

describe("isFilteredSearch", () => {
  it("is false for words only, blank filters and every index", () => {
    expect(isFilteredSearch({})).toBe(false);
    expect(isFilteredSearch({ dateFrom: "", supplier: "  ", euFunds: "false" })).toBe(false);
    expect(isFilteredSearch({ db: ["idx-public", "idx-direct", "idx-offline"] })).toBe(false);
    expect(isFilteredSearch({ db: "idx-public,idx-direct,idx-offline" })).toBe(false);
    expect(isFilteredSearch({ db: "unknown" })).toBe(false);
  });
  it("is true for any set filter", () => {
    for (const key of [
      "dateFrom",
      "dateTo",
      "cpv",
      "valueFrom",
      "valueTo",
      "authority",
      "localityAuthority",
      "countyAuthority",
      "supplier",
      "localitySupplier",
      "countySupplier",
    ]) {
      expect(isFilteredSearch({ [key]: "x" })).toBe(true);
    }
    expect(isFilteredSearch({ cpv: ["", "45000000"] })).toBe(true);
  });
  it("is true for EU funds and for a choice of fewer indexes", () => {
    expect(isFilteredSearch({ euFunds: "true" })).toBe(true);
    expect(isFilteredSearch({ db: "idx-public" })).toBe(true);
    expect(isFilteredSearch({ db: ["idx-public", "idx-direct"] })).toBe(true);
  });
});

describe("isFreeSearch", () => {
  it("is free for a plain search on the first pages at the default size", () => {
    expect(isFreeSearch({ page: 1, perPage: 20, filtered: false })).toBe(true);
    expect(isFreeSearch({ page: 5, perPage: 20, filtered: false })).toBe(true);
    expect(isFreeSearch({ page: 3, perPage: 10, filtered: false })).toBe(true);
  });
  it("is counted with a filter, a later page or a larger page", () => {
    expect(isFreeSearch({ page: 1, perPage: 20, filtered: true })).toBe(false);
    expect(isFreeSearch({ page: 6, perPage: 20, filtered: false })).toBe(false);
    expect(isFreeSearch({ page: 1, perPage: 21, filtered: false })).toBe(false);
    expect(isFreeSearch({ page: 1, perPage: 100, filtered: false })).toBe(false);
  });
});

describe("hasFilterValue", () => {
  it("ignores missing and blank values", () => {
    expect(hasFilterValue([])).toBe(false);
    expect(hasFilterValue([undefined, null, "", "  "])).toBe(false);
  });
  it("sees a set value", () => {
    expect(hasFilterValue([undefined, "2024-01-01"])).toBe(true);
  });
});

describe("hasDisallowedSegmentChars", () => {
  it("flags quotes and angle brackets, also when percent-encoded", () => {
    for (const s of ["a'b", 'a"b', "a<b", "a>b", "a%27b", "a%22b", "%3Cb%3E"]) {
      expect(hasDisallowedSegmentChars(s)).toBe(true);
    }
  });
  it("accepts irregular real ids", () => {
    for (const s of [
      "RO 12345678901",
      "RO12345678901",
      "123",
      "A-1.2(3);",
      "ab%20cd",
      "%E0%A4%A",
    ]) {
      expect(hasDisallowedSegmentChars(s)).toBe(false);
    }
  });
});
