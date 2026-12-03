import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type InsertCall = { id: string; userId: string; windowStart: number; count: unknown };

const hoisted = vi.hoisted(() => ({
  insertCalls: [] as InsertCall[],
  deletes: 0,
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
  mcpRateLimit: { id: "id", userId: "user_id", windowStart: "window_start", count: "count" },
  accountLimit: { userId: "user_id", blocked: "blocked", dayRows: "day_rows" },
  db: {
    insert: () => ({
      values: (v: InsertCall) => {
        hoisted.insertCalls.push(v);
        const returning = () => ({ kind: "insert" });
        return {
          onConflictDoUpdate: () => ({ returning }),
          onConflictDoNothing: () => ({ returning }),
        };
      },
    }),
    delete: () => ({
      where: () => {
        hoisted.deletes += 1;
        return { kind: "delete" };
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

type Override = { blocked?: boolean; dayRows?: number | null };
const overrideRows = (o: Override | undefined) =>
  o === undefined ? [] : [{ blocked: false, dayRows: null, ...o }];
const counter = (count: number | undefined) => (count === undefined ? [] : [{ count }]);

// What the batch of a counted read returns: the prune, the page claim (a row when this request
// took it, none for a repeat), the day counter and the ten-minute bucket after the addition,
// the previous bucket, then the override row.
const counted = (s: {
  repeat?: boolean;
  day?: number;
  bucket?: number;
  prev?: number;
  override?: Override;
}) => [
  {},
  s.repeat ? [] : [{ windowStart: NOW }],
  [{ count: s.day ?? 100 }],
  [{ count: s.bucket ?? 100 }],
  counter(s.prev),
  overrideRows(s.override),
];

// What the batch of a free read returns: the three counters as they are, then the override row.
const free = (s: { day?: number; bucket?: number; prev?: number; override?: Override }) => [
  counter(s.day),
  counter(s.bucket),
  counter(s.prev),
  overrideRows(s.override),
];

const dayRow = { id: `u1:r:d:${DAY}`, userId: "u1", windowStart: DAY };
const bucketRow = { id: `u1:r:t:${BUCKET}`, userId: "u1", windowStart: BUCKET };
const pageRow = { id: "u1:p:abc", userId: "u1:p", windowStart: NOW };

const reservation = (over: Partial<ReadReservation> = {}): ReadReservation => ({
  request: request(),
  day: DAY,
  bucket: BUCKET,
  held: 100,
  claim: 7,
  nDay: 500,
  n10m: 300,
  ...over,
});

beforeEach(() => {
  hoisted.insertCalls.length = 0;
  hoisted.deletes = 0;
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

describe("reserveAccountRead, counted read", () => {
  it("allows under the limit and holds the rows", async () => {
    hoisted.batchResult = counted({});
    const decision = await reserveAccountRead(request());
    expect(decision).toEqual({
      allowed: true,
      reservation: {
        request: request(),
        day: DAY,
        bucket: BUCKET,
        held: 100,
        claim: expect.any(Number),
        nDay: 100,
        n10m: 100,
      },
    });
    expect(hoisted.batches).toEqual([6]);
    expect(hoisted.insertCalls[0]).toMatchObject(pageRow);
    // The page mark carries the token the reservation keeps.
    expect(decision.allowed && decision.reservation?.claim).toBe(hoisted.insertCalls[0]?.count);
    expect(hoisted.insertCalls[0]?.count).toBeGreaterThan(0);
    expect(hoisted.insertCalls.slice(1)).toMatchObject([dayRow, bucketRow]);
    expect(hoisted.deletes).toBe(1);
    expect(hoisted.info).not.toHaveBeenCalled();
  });

  it("allows the page that crosses the limit", async () => {
    hoisted.batchResult = counted({ day: LIMIT + 99 });
    const decision = await reserveAccountRead(request());
    expect(decision.allowed).toBe(true);
  });

  it("denies when the counter was already at the limit", async () => {
    hoisted.batchResult = counted({ day: LIMIT + 100, bucket: 140 });
    const decision = await reserveAccountRead(request());
    expect(decision).toEqual({ allowed: false, reason: "day" });
    // The refund takes the rows back and forgets the page.
    expect(hoisted.batches).toEqual([6, 3]);
    expect(hoisted.insertCalls.slice(3)).toEqual([
      { ...dayRow, count: -100 },
      { ...bucketRow, count: -100 },
    ]);
    expect(hoisted.deletes).toBe(2);
    expect(hoisted.info).toHaveBeenCalledTimes(1);
    const line = hoisted.info.mock.calls[0]?.[0] as string;
    expect(line).toContain(" n=0 ");
    expect(line).toContain(` nDay=${LIMIT} n10m=40 `);
    expect(line).toMatch(/ threshold=day action=block$/);
  });

  it("serves a repeat of a counted page without holding rows, also at the limit", async () => {
    hoisted.batchResult = counted({ repeat: true, day: LIMIT + 99, bucket: 300 });
    const decision = await reserveAccountRead(request());
    expect(decision).toMatchObject({
      allowed: true,
      reservation: { held: 0, claim: null, nDay: LIMIT + 99, n10m: 300 },
    });
    expect(hoisted.batches).toEqual([6]);
  });

  it("denies a repeat while the counter is a full page past the limit", async () => {
    // What a parallel request for the same new page leaves behind before it is denied.
    hoisted.batchResult = counted({ repeat: true, day: LIMIT + 100, bucket: 300 });
    const decision = await reserveAccountRead(request());
    expect(decision).toEqual({ allowed: false, reason: "day" });
    // Nothing was held, so nothing is refunded.
    expect(hoisted.batches).toEqual([6]);
    expect(hoisted.info.mock.calls[0]?.[0]).toContain(
      ` n=0 via=search ip=${IP} nDay=${LIMIT + 100} `,
    );
  });

  it("has no daily limit without the setting", async () => {
    vi.stubEnv("SEARCH_ROWS_DAY", "");
    hoisted.batchResult = counted({ day: 1_000_000 });
    const decision = await reserveAccountRead(request());
    expect(decision).toMatchObject({ allowed: true, reservation: { held: 100 } });
  });

  it("does not limit the ten-minute figure", async () => {
    hoisted.batchResult = counted({ day: 500, bucket: 300, prev: 100_000 });
    const decision = await reserveAccountRead(request());
    expect(decision.allowed && decision.reservation?.n10m).toBe(100_300);
  });

  it("denies a blocked account", async () => {
    hoisted.batchResult = counted({ override: { blocked: true } });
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
    hoisted.batchResult = counted({ day: 5100, override: { dayRows: 20000 } });
    await expect(reserveAccountRead(request())).resolves.toMatchObject({ allowed: true });
    hoisted.batchResult = counted({ day: 350, override: { dayRows: 250 } });
    await expect(reserveAccountRead(request())).resolves.toEqual({
      allowed: false,
      reason: "day",
    });
  });

  it("applies the account's own allowance without the setting", async () => {
    vi.stubEnv("SEARCH_ROWS_DAY", "");
    hoisted.batchResult = counted({ day: 350, override: { dayRows: 250 } });
    await expect(reserveAccountRead(request())).resolves.toEqual({
      allowed: false,
      reason: "day",
    });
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

describe("reserveAccountRead, free read", () => {
  it("writes nothing and holds no rows", async () => {
    hoisted.batchResult = free({ day: 240, bucket: 60, prev: 20 });
    const decision = await reserveAccountRead(request({ free: true }));
    expect(decision).toEqual({
      allowed: true,
      reservation: {
        request: request({ free: true }),
        day: DAY,
        bucket: BUCKET,
        held: 0,
        claim: null,
        nDay: 240,
        n10m: 80,
      },
    });
    expect(hoisted.batches).toEqual([4]);
    expect(hoisted.insertCalls).toEqual([]);
    expect(hoisted.deletes).toBe(0);
  });

  it("is allowed at the limit", async () => {
    hoisted.batchResult = free({ day: LIMIT + 500 });
    await expect(reserveAccountRead(request({ free: true }))).resolves.toMatchObject({
      allowed: true,
    });
  });

  it("reads missing counters as zero", async () => {
    hoisted.batchResult = free({});
    await expect(reserveAccountRead(request({ free: true }))).resolves.toMatchObject({
      reservation: { nDay: 0, n10m: 0 },
    });
  });

  it("is denied for a blocked account, with nothing to refund", async () => {
    hoisted.batchResult = free({ day: 240, override: { blocked: true } });
    await expect(reserveAccountRead(request({ free: true }))).resolves.toEqual({
      allowed: false,
      reason: "blocked",
    });
    expect(hoisted.batches).toEqual([4]);
    expect(hoisted.info.mock.calls[0]?.[0]).toContain(" nDay=240 ");
  });
});

describe("settleAccountRead", () => {
  it("refunds the unused rows", async () => {
    await settleAccountRead(reservation(), 3);
    expect(hoisted.batches).toEqual([2]);
    expect(hoisted.insertCalls).toEqual([
      { ...dayRow, count: -97 },
      { ...bucketRow, count: -97 },
    ]);
    expect(hoisted.deletes).toBe(0);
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

  it("refunds everything, forgets the page and logs nothing for zero rows", async () => {
    await settleAccountRead(reservation(), 0);
    expect(hoisted.batches).toEqual([3]);
    expect(hoisted.insertCalls.map((c) => c.count)).toEqual([-100, -100]);
    expect(hoisted.deletes).toBe(1);
    expect(hoisted.info).not.toHaveBeenCalled();
  });

  it("logs a free read and a repeat as free, with the counters untouched", async () => {
    await settleAccountRead(reservation({ held: 0, claim: null }), 20);
    expect(hoisted.batches).toEqual([]);
    expect(hoisted.info.mock.calls[0]?.[0]).toBe(
      `account_read site=sicap.ai userId=u1 plan= kind=list id=abc n=20 via=search ip=${IP} nDay=500 n10m=300 threshold=- action=free`,
    );
  });

  it("writes nothing for a free read that returned nothing", async () => {
    await settleAccountRead(reservation({ held: 0, claim: null }), 0);
    expect(hoisted.batches).toEqual([]);
    expect(hoisted.info).not.toHaveBeenCalled();
  });

  it("never throws", async () => {
    hoisted.batchFails = true;
    await expect(settleAccountRead(reservation(), 3)).resolves.toBeUndefined();
    expect(hoisted.error).toHaveBeenCalled();
  });
});
