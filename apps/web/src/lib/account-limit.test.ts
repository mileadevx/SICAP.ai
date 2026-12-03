import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type InsertCall = { id: string; userId: string; windowStart: number; count: number };

const hoisted = vi.hoisted(() => ({
  insertCalls: [] as InsertCall[],
  batches: [] as number[],
  batchResult: [] as unknown[],
  batchFails: false,
  info: vi.fn(),
  error: vi.fn(),
  flush: vi.fn(async () => {}),
}));

vi.mock("next-axiom", () => ({
  Logger: class {
    info = hoisted.info;
    error = hoisted.error;
    flush = hoisted.flush;
  },
}));

vi.mock("@/db/schema", () => ({
  mcpRateLimit: { id: "id", count: "count" },
  accountLimit: { userId: "user_id", blocked: "blocked", dayRows: "day_rows" },
  db: {
    insert: () => ({
      values: (v: InsertCall) => {
        hoisted.insertCalls.push(v);
        return { onConflictDoUpdate: () => ({ returning: () => ({ kind: "insert" }) }) };
      },
    }),
    select: () => ({ from: () => ({ where: () => ({ kind: "select" }) }) }),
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
  dayRowsSetting,
  type ReadRequest,
  type ReadReservation,
  reserveAccountRead,
  settleAccountRead,
} from "./account-limit";

const NOW = Date.parse("2026-11-23T18:30:15Z");
const DAY = 20261123;
const BUCKET = Math.floor(NOW / 600_000);
const IP = "81.196.28.146";
// A test value. The real one is a server setting and is not written in this repository.
const LIMIT = 1000;

const request = (over: Partial<ReadRequest> = {}): ReadRequest => ({
  userId: "u1",
  ip: IP,
  kind: "list",
  id: "abc",
  via: "search",
  rows: 100,
  now: NOW,
  ...over,
});

// What the reserve batch returns: the day counter and the ten-minute bucket after this request's
// addition, the previous bucket, then the override row. A row that does not exist yet reads as
// an empty list.
const state = (s: {
  day?: number;
  bucket?: number;
  prev?: number;
  override?: { blocked?: boolean; dayRows?: number | null };
}) => [
  [{ count: s.day ?? 100 }],
  [{ count: s.bucket ?? 100 }],
  s.prev === undefined ? [] : [{ count: s.prev }],
  s.override === undefined ? [] : [{ blocked: false, dayRows: null, ...s.override }],
];

const row = (key: "day" | "bucket", count: number): InsertCall =>
  key === "day"
    ? { id: `u1:r:d:${DAY}`, userId: "u1", windowStart: DAY, count }
    : { id: `u1:r:t:${BUCKET}`, userId: "u1", windowStart: BUCKET, count };

const reservation = (over: Partial<ReadReservation> = {}): ReadReservation => ({
  request: request(),
  day: DAY,
  bucket: BUCKET,
  nDay: 500,
  n10m: 300,
  ...over,
});

beforeEach(() => {
  hoisted.insertCalls.length = 0;
  hoisted.batches.length = 0;
  hoisted.batchResult = [];
  hoisted.batchFails = false;
  hoisted.info.mockClear();
  hoisted.error.mockClear();
  vi.stubEnv("SEARCH_ROWS_DAY", String(LIMIT));
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("dayRowsSetting", () => {
  it("reads a positive whole number", () => {
    expect(dayRowsSetting()).toBe(LIMIT);
    vi.stubEnv("SEARCH_ROWS_DAY", " 250 ");
    expect(dayRowsSetting()).toBe(250);
  });

  it("is null without a usable value", () => {
    for (const value of ["", "0", "-5", "12.5", "1e3", "many"]) {
      vi.stubEnv("SEARCH_ROWS_DAY", value);
      expect(dayRowsSetting()).toBeNull();
    }
    vi.unstubAllEnvs();
    delete process.env.SEARCH_ROWS_DAY;
    expect(dayRowsSetting()).toBeNull();
  });
});

describe("reserveAccountRead", () => {
  it("allows under the limit", async () => {
    hoisted.batchResult = state({});
    const decision = await reserveAccountRead(request());
    expect(decision).toEqual({
      allowed: true,
      reservation: { request: request(), day: DAY, bucket: BUCKET, nDay: 100, n10m: 100 },
    });
    expect(hoisted.batches).toEqual([4]);
    expect(hoisted.insertCalls).toEqual([row("day", 100), row("bucket", 100)]);
    expect(hoisted.info).not.toHaveBeenCalled();
  });

  it("allows the page that crosses the limit", async () => {
    hoisted.batchResult = state({ day: LIMIT + 99 });
    const decision = await reserveAccountRead(request());
    expect(decision.allowed).toBe(true);
  });

  it("denies when the counter was already at the limit", async () => {
    hoisted.batchResult = state({ day: LIMIT + 100, bucket: 140 });
    const decision = await reserveAccountRead(request());
    expect(decision).toEqual({ allowed: false, reason: "day" });
    expect(hoisted.batches).toEqual([4, 2]);
    expect(hoisted.insertCalls.slice(2)).toEqual([row("day", -100), row("bucket", -100)]);
    expect(hoisted.info).toHaveBeenCalledTimes(1);
    const line = hoisted.info.mock.calls[0]?.[0] as string;
    expect(line).toContain(" n=0 ");
    expect(line).toContain(` nDay=${LIMIT} n10m=40 `);
    expect(line).toMatch(/ threshold=day action=block$/);
  });

  it("has no daily limit without the setting", async () => {
    vi.stubEnv("SEARCH_ROWS_DAY", "");
    hoisted.batchResult = state({ day: 1_000_000 });
    const decision = await reserveAccountRead(request());
    expect(decision.allowed).toBe(true);
    // The read is still counted.
    expect(hoisted.insertCalls).toEqual([row("day", 100), row("bucket", 100)]);
  });

  it("does not limit the ten-minute figure", async () => {
    hoisted.batchResult = state({ day: 500, bucket: 300, prev: 100_000 });
    const decision = await reserveAccountRead(request());
    expect(decision.allowed && decision.reservation?.n10m).toBe(100_300);
  });

  it("denies a blocked account", async () => {
    hoisted.batchResult = state({ override: { blocked: true } });
    await expect(reserveAccountRead(request())).resolves.toEqual({
      allowed: false,
      reason: "blocked",
    });
    vi.stubEnv("SEARCH_ROWS_DAY", "");
    await expect(reserveAccountRead(request())).resolves.toEqual({
      allowed: false,
      reason: "blocked",
    });
  });

  it("uses the account's own allowance in place of the setting", async () => {
    hoisted.batchResult = state({ day: 5100, override: { dayRows: 20000 } });
    await expect(reserveAccountRead(request())).resolves.toMatchObject({ allowed: true });
    hoisted.batchResult = state({ day: 350, override: { dayRows: 250 } });
    await expect(reserveAccountRead(request())).resolves.toEqual({
      allowed: false,
      reason: "day",
    });
  });

  it("applies the account's own allowance without the setting", async () => {
    vi.stubEnv("SEARCH_ROWS_DAY", "");
    hoisted.batchResult = state({ day: 350, override: { dayRows: 250 } });
    await expect(reserveAccountRead(request())).resolves.toEqual({
      allowed: false,
      reason: "day",
    });
  });

  it("writes no counters for the address", async () => {
    hoisted.batchResult = state({});
    await reserveAccountRead(request());
    expect(hoisted.insertCalls.every((c) => c.userId === "u1")).toBe(true);
  });

  it("fails open", async () => {
    hoisted.batchFails = true;
    await expect(reserveAccountRead(request())).resolves.toEqual({
      allowed: true,
      reservation: null,
    });
    expect(hoisted.error).toHaveBeenCalledWith("account_read.failed", { message: "db down" });
  });
});

describe("settleAccountRead", () => {
  it("refunds the unused rows", async () => {
    await settleAccountRead(reservation(), 3);
    expect(hoisted.batches).toEqual([2]);
    expect(hoisted.insertCalls).toEqual([row("day", -97), row("bucket", -97)]);
    expect(hoisted.info).toHaveBeenCalledTimes(1);
    expect(hoisted.info.mock.calls[0]?.[0]).toBe(
      `account_read site=sicap.ai userId=u1 plan= kind=list id=abc n=3 via=search ip=${IP} nDay=403 n10m=203 threshold=- action=log`,
    );
  });

  it("runs no batch for a full page", async () => {
    await settleAccountRead(reservation(), 100);
    expect(hoisted.batches).toEqual([]);
    expect(hoisted.info).toHaveBeenCalledTimes(1);
    expect(hoisted.info.mock.calls[0]?.[0]).toContain(" n=100 ");
  });

  it("refunds everything and logs nothing for zero rows", async () => {
    await settleAccountRead(reservation(), 0);
    expect(hoisted.insertCalls.map((c) => c.count)).toEqual([-100, -100]);
    expect(hoisted.info).not.toHaveBeenCalled();
  });

  it("never throws", async () => {
    hoisted.batchFails = true;
    await expect(settleAccountRead(reservation(), 3)).resolves.toBeUndefined();
    expect(hoisted.error).toHaveBeenCalled();
  });
});
