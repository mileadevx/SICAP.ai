import { beforeEach, describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => ({
  batches: [] as number[],
  batchResult: [] as unknown[],
  batchFails: false,
  where: [] as unknown[],
}));

vi.mock("@/db/schema", () => ({
  accountLimit: {
    userId: "user_id",
    blocked: "blocked",
    dayRows: "day_rows",
    listResults: "list_results",
    contractsDay: "contracts_day",
  },
  limitGrant: { id: "id", day: "day", scope: "scope" },
  db: {
    select: () => ({
      from: () => ({
        where: (w: unknown) => {
          hoisted.where.push(w);
          return { kind: "select" };
        },
      }),
    }),
    batch: async (statements: unknown[]) => {
      hoisted.batches.push(statements.length);
      if (hoisted.batchFails) {
        throw new Error("db down");
      }
      return hoisted.batchResult;
    },
  },
}));

import {
  checkDepth,
  depthLimit,
  effectiveLimit,
  grantId,
  limitReached,
  monthOfDay,
} from "./limit-grant";

const DAY = 20261123;
const NOW = Date.parse("2026-11-23T18:30:15Z");
const SCOPE = "aaaabbbbccccdddd";

const override = (listResults: number | null) => ({
  blocked: false,
  dayRows: null,
  listResults,
  contractsDay: null,
});

beforeEach(() => {
  hoisted.batches.length = 0;
  hoisted.batchResult = [];
  hoisted.batchFails = false;
  hoisted.where.length = 0;
});

describe("grant keys", () => {
  it("takes the month from a day", () => {
    expect(monthOfDay(DAY)).toBe(202611);
    expect(monthOfDay(20270101)).toBe(202701);
  });

  it("names one grant per account, kind and month", () => {
    expect(grantId("u1", "depth", 202611)).toBe("u1:depth:202611");
  });
});

describe("effectiveLimit", () => {
  it("keeps a missing limit missing, grant or not", () => {
    expect(effectiveLimit(null, undefined, DAY)).toBeNull();
    expect(effectiveLimit(null, { day: DAY, scope: null }, DAY)).toBeNull();
  });

  it("is the base without a grant", () => {
    expect(effectiveLimit(40, undefined, DAY)).toBe(40);
  });

  it("doubles only on the day of the grant", () => {
    expect(effectiveLimit(40, { day: DAY, scope: null }, DAY)).toBe(80);
    expect(effectiveLimit(40, { day: DAY - 1, scope: null }, DAY)).toBe(40);
  });

  it("doubles a depth only for the list the grant names", () => {
    expect(effectiveLimit(40, { day: DAY, scope: SCOPE }, DAY, SCOPE)).toBe(80);
    expect(effectiveLimit(40, { day: DAY, scope: SCOPE }, DAY, "ffffeeeeddddcccc")).toBe(40);
    // A grant with a scope never doubles a limit that has none, and the reverse.
    expect(effectiveLimit(40, { day: DAY, scope: SCOPE }, DAY)).toBe(40);
    expect(effectiveLimit(40, { day: DAY, scope: null }, DAY, SCOPE)).toBe(40);
  });

  it("leaves 0 at 0", () => {
    expect(effectiveLimit(0, { day: DAY, scope: null }, DAY)).toBe(0);
  });
});

describe("depthLimit", () => {
  it("is the default depth without an override", () => {
    expect(depthLimit(undefined, undefined, DAY, SCOPE)).toBe(200);
    expect(depthLimit(override(null), undefined, DAY, SCOPE)).toBe(200);
  });

  it("uses list_results and doubles it for the granted list", () => {
    expect(depthLimit(override(500), undefined, DAY, SCOPE)).toBe(500);
    expect(depthLimit(override(500), { day: DAY, scope: SCOPE }, DAY, SCOPE)).toBe(1000);
    expect(depthLimit(override(0), undefined, DAY, SCOPE)).toBe(0);
  });
});

describe("checkDepth", () => {
  const input = (results: number) => ({ userId: "u1", scope: SCOPE, results, now: NOW });

  it("reads the override and this month's depth grant in one batch", async () => {
    hoisted.batchResult = [[], []];
    await checkDepth(input(300));
    expect(hoisted.batches).toEqual([2]);
    expect(JSON.stringify(hoisted.where)).toContain("u1:depth:202611");
  });

  it("refuses past the default depth and offers the confirmation", async () => {
    hoisted.batchResult = [[], []];
    await expect(checkDepth(input(300))).resolves.toEqual({
      kind: "depth",
      confirmable: true,
      scope: SCOPE,
    });
  });

  it("leaves a blocked account to the limiter", async () => {
    hoisted.batchResult = [[{ ...override(null), blocked: true }], []];
    await expect(checkDepth(input(300))).resolves.toBeNull();
  });

  it("offers no button when list_results is zero", async () => {
    hoisted.batchResult = [[override(0)], []];
    await expect(checkDepth(input(300))).resolves.toEqual({
      kind: "depth",
      confirmable: false,
      scope: SCOPE,
    });
  });

  it("offers no button for a page a grant could not open", async () => {
    hoisted.batchResult = [[], []];
    await expect(checkDepth(input(400))).resolves.toMatchObject({ confirmable: true });
    await expect(checkDepth(input(420))).resolves.toEqual({
      kind: "depth",
      confirmable: false,
      scope: SCOPE,
    });
    hoisted.batchResult = [[override(500)], []];
    await expect(checkDepth(input(1000))).resolves.toMatchObject({ confirmable: true });
    await expect(checkDepth(input(1020))).resolves.toMatchObject({ confirmable: false });
  });

  it("allows within a higher list_results", async () => {
    hoisted.batchResult = [[override(500)], []];
    await expect(checkDepth(input(300))).resolves.toBeNull();
  });

  it("allows twice the depth for the granted list, today only", async () => {
    hoisted.batchResult = [[], [{ day: DAY, scope: SCOPE }]];
    await expect(checkDepth(input(400))).resolves.toBeNull();
    await expect(checkDepth(input(420))).resolves.toMatchObject({ confirmable: false });
    hoisted.batchResult = [[], [{ day: DAY - 3, scope: SCOPE }]];
    await expect(checkDepth(input(300))).resolves.toMatchObject({ confirmable: false });
  });

  it("is not confirmable once another list used this month's grant", async () => {
    hoisted.batchResult = [[], [{ day: DAY, scope: "ffffeeeeddddcccc" }]];
    await expect(checkDepth(input(300))).resolves.toEqual({
      kind: "depth",
      confirmable: false,
      scope: SCOPE,
    });
  });

  it("falls back to the default depth on a database error", async () => {
    hoisted.batchFails = true;
    await expect(checkDepth(input(200))).resolves.toBeNull();
    await expect(checkDepth(input(300))).resolves.toMatchObject({
      kind: "depth",
      confirmable: true,
    });
    await expect(checkDepth(input(420))).resolves.toMatchObject({ confirmable: false });
  });
});

describe("limitReached", () => {
  it("offers the button while no grant exists this month", () => {
    expect(limitReached("rows", undefined)).toEqual({
      kind: "rows",
      confirmable: true,
      scope: null,
    });
    expect(limitReached("contracts", undefined, null, 50).confirmable).toBe(true);
  });

  it("offers no button once a grant exists or when the account's own limit is zero", () => {
    const grant = { day: DAY, scope: null };
    expect(limitReached("rows", grant).confirmable).toBe(false);
    expect(limitReached("rows", undefined, null, 0).confirmable).toBe(false);
    expect(limitReached("contracts", undefined, null, -1).confirmable).toBe(false);
  });
});
