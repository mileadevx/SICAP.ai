import { beforeEach, describe, expect, it, vi } from "vitest";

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
  accountLimit: {
    userId: "user_id",
    blocked: "blocked",
    dayRows: "day_rows",
    tenMinRows: "ten_min_rows",
  },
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
  ipKey,
  type ReadRequest,
  type ReadReservation,
  reserveAccountRead,
  settleAccountRead,
} from "./account-limit";

const NOW = Date.parse("2026-11-23T18:30:15Z");
const DAY = 20261123;
const BUCKET = Math.floor(NOW / 600_000);
const IP = "81.196.28.146";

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

// What the reserve batch returns: account day and bucket after this request's addition, the
// account's previous bucket, the override row, then the same three counters for the IP.
// A row that does not exist yet reads as an empty list.
const state = (s: {
  day?: number;
  bucket?: number;
  prev?: number;
  override?: { blocked?: boolean; dayRows?: number | null; tenMinRows?: number | null };
  ip?: boolean;
  ipDay?: number;
  ipBucket?: number;
  ipPrev?: number;
}) => {
  const account = [
    [{ count: s.day ?? 100 }],
    [{ count: s.bucket ?? 100 }],
    s.prev === undefined ? [] : [{ count: s.prev }],
    s.override === undefined
      ? []
      : [{ blocked: false, dayRows: null, tenMinRows: null, ...s.override }],
  ];
  if (s.ip === false) {
    return account;
  }
  return [
    ...account,
    [{ count: s.ipDay ?? 100 }],
    [{ count: s.ipBucket ?? 100 }],
    s.ipPrev === undefined ? [] : [{ count: s.ipPrev }],
  ];
};

const accountRow = (key: "day" | "bucket", count: number): InsertCall =>
  key === "day"
    ? { id: `u1:r:d:${DAY}`, userId: "u1", windowStart: DAY, count }
    : { id: `u1:r:t:${BUCKET}`, userId: "u1", windowStart: BUCKET, count };

const ipRow = (key: "day" | "bucket", count: number): InsertCall =>
  key === "day"
    ? { id: `ip:${IP}:r:d:${DAY}`, userId: `ip:${IP}`, windowStart: DAY, count }
    : { id: `ip:${IP}:r:t:${BUCKET}`, userId: `ip:${IP}`, windowStart: BUCKET, count };

const reservation = (over: Partial<ReadReservation> = {}): ReadReservation => ({
  request: request(),
  ipKey: IP,
  ipExempt: false,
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
});

describe("reserveAccountRead", () => {
  it("allows under the limits", async () => {
    hoisted.batchResult = state({ ip: false });
    const decision = await reserveAccountRead(request({ ip: null }));
    expect(decision).toEqual({
      allowed: true,
      reservation: {
        request: request({ ip: null }),
        ipKey: null,
        ipExempt: false,
        day: DAY,
        bucket: BUCKET,
        nDay: 100,
        n10m: 100,
      },
    });
    expect(hoisted.batches).toEqual([4]);
    expect(hoisted.insertCalls).toEqual([accountRow("day", 100), accountRow("bucket", 100)]);

    hoisted.insertCalls.length = 0;
    hoisted.batches.length = 0;
    hoisted.batchResult = state({});
    const withIp = await reserveAccountRead(request());
    expect(withIp.allowed).toBe(true);
    expect(hoisted.batches).toEqual([7]);
    expect(hoisted.insertCalls).toEqual([
      accountRow("day", 100),
      accountRow("bucket", 100),
      ipRow("day", 100),
      ipRow("bucket", 100),
    ]);
    expect(hoisted.info).not.toHaveBeenCalled();
  });

  it("allows the page that crosses the limit", async () => {
    hoisted.batchResult = state({ day: 3099 });
    const decision = await reserveAccountRead(request());
    expect(decision.allowed).toBe(true);
  });

  it("denies when the counter was already at the limit", async () => {
    hoisted.batchResult = state({ day: 3100, bucket: 140 });
    const decision = await reserveAccountRead(request());
    expect(decision).toEqual({ allowed: false, reason: "day" });
    expect(hoisted.batches).toEqual([7, 4]);
    expect(hoisted.insertCalls.slice(4)).toEqual([
      accountRow("day", -100),
      accountRow("bucket", -100),
      ipRow("day", -100),
      ipRow("bucket", -100),
    ]);
    expect(hoisted.info).toHaveBeenCalledTimes(1);
    const line = hoisted.info.mock.calls[0]?.[0] as string;
    expect(line).toContain(" n=0 ");
    expect(line).toContain(" nDay=3000 n10m=40 ");
    expect(line).toMatch(/ threshold=day action=block$/);
  });

  it("counts the previous bucket", async () => {
    hoisted.batchResult = state({ bucket: 600, prev: 1000 });
    await expect(reserveAccountRead(request())).resolves.toEqual({
      allowed: false,
      reason: "10m",
    });
  });

  it("denies a blocked account", async () => {
    hoisted.batchResult = state({ override: { blocked: true } });
    await expect(reserveAccountRead(request())).resolves.toEqual({
      allowed: false,
      reason: "blocked",
    });
  });

  it("allows a custom allowance", async () => {
    hoisted.batchResult = state({ day: 5100, override: { dayRows: 20000 } });
    const decision = await reserveAccountRead(request());
    expect(decision.allowed).toBe(true);
  });

  it("custom allowance skips the IP check", async () => {
    hoisted.batchResult = state({ day: 5100, override: { dayRows: 20000 }, ipDay: 9100 });
    const decision = await reserveAccountRead(request());
    expect(decision.allowed).toBe(true);
    expect(decision.allowed && decision.reservation?.ipExempt).toBe(true);
  });

  it("applies the ip ceilings", async () => {
    hoisted.batchResult = state({ ipDay: 9100 });
    await expect(reserveAccountRead(request())).resolves.toEqual({
      allowed: false,
      reason: "ip_day",
    });
    hoisted.batchResult = state({ ipBucket: 2600, ipPrev: 2000 });
    await expect(reserveAccountRead(request())).resolves.toEqual({
      allowed: false,
      reason: "ip_10m",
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

describe("settleAccountRead", () => {
  it("refunds the unused rows", async () => {
    await settleAccountRead(reservation(), 3);
    expect(hoisted.batches).toEqual([4]);
    expect(hoisted.insertCalls).toEqual([
      accountRow("day", -97),
      accountRow("bucket", -97),
      ipRow("day", -97),
      ipRow("bucket", -97),
    ]);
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
    expect(hoisted.insertCalls.map((c) => c.count)).toEqual([-100, -100, -100, -100]);
    expect(hoisted.info).not.toHaveBeenCalled();
  });

  it("refunds the whole IP reservation of an exempt account", async () => {
    await settleAccountRead(reservation({ ipExempt: true }), 40);
    expect(hoisted.insertCalls).toEqual([
      accountRow("day", -60),
      accountRow("bucket", -60),
      ipRow("day", -100),
      ipRow("bucket", -100),
    ]);
  });

  it("never throws", async () => {
    hoisted.batchFails = true;
    await expect(settleAccountRead(reservation(), 3)).resolves.toBeUndefined();
    expect(hoisted.error).toHaveBeenCalled();
  });
});

describe("ipKey", () => {
  it("returns null without an address", () => {
    expect(ipKey("")).toBeNull();
    expect(ipKey("  ")).toBeNull();
    expect(ipKey(undefined)).toBeNull();
    expect(ipKey(null)).toBeNull();
  });

  it("keeps IPv4 and unwraps IPv4-mapped IPv6", () => {
    expect(ipKey("81.196.28.146")).toBe("81.196.28.146");
    expect(ipKey("::ffff:81.196.28.146")).toBe("81.196.28.146");
  });

  it("keys IPv6 on the /64", () => {
    expect(ipKey("2a02:2f0e:1:2:aaaa:bbbb:cccc:dddd")).toBe("2a02:2f0e:1:2");
    expect(ipKey("2A02:2F0E:1:2::1")).toBe("2a02:2f0e:1:2");
    expect(ipKey("2a02:2f0e::1")).toBe("2a02:2f0e:0:0");
    expect(ipKey("81.196.28.146:5678")).toBe("81.196.28.146");
    expect(ipKey("[2a02:2f0e:1:2::1]")).toBe("2a02:2f0e:1:2");
    expect(ipKey("[2a02:2f0e:1:2::1]:443")).toBe("2a02:2f0e:1:2");
  });
});
