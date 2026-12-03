import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type InsertCall = { id: string; userId: string; windowStart: number; count: unknown };

const hoisted = vi.hoisted(() => ({
  insertCalls: [] as InsertCall[],
  deletes: 0,
  batches: [] as number[],
  batchResults: [] as unknown[][],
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
  accountLimit: {
    userId: "user_id",
    blocked: "blocked",
    dayRows: "day_rows",
    listResults: "list_results",
    contractsDay: "contracts_day",
  },
  limitGrant: { id: "id", day: "day", scope: "scope" },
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
      return hoisted.batchResults.shift() ?? [];
    },
  },
}));

import {
  type ContractView,
  contractsDaySetting,
  logContractView,
  reserveContractView,
} from "./contract-limit";

const NOW = Date.parse("2026-11-23T18:30:15Z");
const DAY = 20261123;
// A test value. The real one is a server setting and is not written in this repository.
const LIMIT = 30;

const view = (over: Partial<ContractView> = {}): ContractView => ({
  userId: "u1",
  ip: "81.196.28.146",
  index: "licitatii",
  id: "100420420",
  now: NOW,
  ...over,
});

// What the batch returns: the prune, the mark (a row when this request made it, none when the
// contract was already opened today), the day counter after the addition, the override row and
// the contracts grant for this month.
const batch = (s: {
  repeat?: boolean;
  opened: number;
  contractsDay?: number | null;
  grantDay?: number;
}) => [
  {},
  s.repeat ? [] : [{ count: 7 }],
  [{ count: s.opened }],
  s.contractsDay === undefined
    ? []
    : [{ blocked: false, dayRows: null, listResults: null, contractsDay: s.contractsDay }],
  s.grantDay === undefined ? [] : [{ day: s.grantDay, scope: null }],
];

const CONTRACTS_LIMIT = { kind: "contracts", confirmable: true, scope: null };

beforeEach(() => {
  hoisted.insertCalls.length = 0;
  hoisted.deletes = 0;
  hoisted.batches.length = 0;
  hoisted.batchResults = [];
  hoisted.batchFails = false;
  hoisted.info.mockClear();
  hoisted.error.mockClear();
  vi.stubEnv("CONTRACTS_DAY", String(LIMIT));
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("contractsDaySetting", () => {
  it("reads a positive whole number and is null otherwise", () => {
    expect(contractsDaySetting()).toBe(LIMIT);
    for (const value of ["", "0", "-1", "2.5", "x"]) {
      vi.stubEnv("CONTRACTS_DAY", value);
      expect(contractsDaySetting()).toBeNull();
    }
  });
});

describe("reserveContractView", () => {
  it("counts a new contract and returns its log line", async () => {
    hoisted.batchResults = [batch({ opened: 12 })];
    const decision = await reserveContractView(view());
    expect(decision).toEqual({
      allowed: true,
      line: "account_read site=sicap.ai userId=u1 plan= kind=contract id=licitatii%3A100420420 n=1 via=page ip=81.196.28.146 nDay=12 n10m=0 threshold=- action=log",
    });
    expect(hoisted.batches).toEqual([5]);
    expect(hoisted.deletes).toBe(1);
    const [mark, counter] = hoisted.insertCalls;
    expect(mark).toMatchObject({ userId: "u1:v", windowStart: DAY });
    expect(mark?.id).toMatch(new RegExp(`^u1:v:${DAY}:[0-9a-f]{24}$`));
    expect(mark?.count).toBeGreaterThan(0);
    expect(counter).toMatchObject({ id: `u1:v:d:${DAY}`, userId: "u1", windowStart: DAY });
  });

  it("marks the same id on another index as a different contract", async () => {
    hoisted.batchResults = [batch({ opened: 1 }), batch({ opened: 2 })];
    await reserveContractView(view());
    await reserveContractView(view({ index: "achizitii" }));
    expect(hoisted.insertCalls[0]?.id).not.toBe(hoisted.insertCalls[2]?.id);
  });

  it("allows the contract that reaches the limit", async () => {
    hoisted.batchResults = [batch({ opened: LIMIT })];
    await expect(reserveContractView(view())).resolves.toMatchObject({ allowed: true });
  });

  it("refuses a new contract past the limit and takes the count back", async () => {
    hoisted.batchResults = [batch({ opened: LIMIT + 1 })];
    const decision = await reserveContractView(view());
    expect(decision.allowed).toBe(false);
    expect(decision.line).toContain(` n=0 via=page ip=81.196.28.146 nDay=${LIMIT} `);
    expect(decision.line).toMatch(/ threshold=contracts action=block$/);
    expect(decision.allowed === false && decision.limit).toEqual(CONTRACTS_LIMIT);
    expect(hoisted.batches).toEqual([5, 2]);
    expect(hoisted.insertCalls[2]).toMatchObject({ id: `u1:v:d:${DAY}`, count: -1 });
    expect(hoisted.deletes).toBe(2);
  });

  it("shows a contract already opened today, also at the limit, and logs nothing", async () => {
    hoisted.batchResults = [batch({ repeat: true, opened: LIMIT })];
    await expect(reserveContractView(view())).resolves.toEqual({ allowed: true, line: null });
    expect(hoisted.batches).toEqual([5]);
  });

  it("refuses a repeat while the counter is past the limit", async () => {
    // What a parallel request for the same new contract leaves behind before it is refused.
    hoisted.batchResults = [batch({ repeat: true, opened: LIMIT + 1 })];
    const decision = await reserveContractView(view());
    expect(decision.allowed).toBe(false);
    expect(decision.line).toContain(` n=0 via=page ip=81.196.28.146 nDay=${LIMIT + 1} `);
    // Nothing was counted, so nothing is taken back.
    expect(hoisted.batches).toHaveLength(1);
  });

  it("shows a repeat without the setting whatever the counter says", async () => {
    vi.stubEnv("CONTRACTS_DAY", "");
    hoisted.batchResults = [batch({ repeat: true, opened: 100_000 })];
    await expect(reserveContractView(view())).resolves.toEqual({ allowed: true, line: null });
  });

  it("has no limit without the setting but still counts", async () => {
    vi.stubEnv("CONTRACTS_DAY", "");
    hoisted.batchResults = [batch({ opened: 100_000 })];
    const decision = await reserveContractView(view());
    expect(decision.allowed).toBe(true);
    expect(decision.line).toContain(" nDay=100000 ");
  });

  it("uses the account's own allowance in place of the setting", async () => {
    hoisted.batchResults = [batch({ opened: LIMIT + 10, contractsDay: 100 })];
    await expect(reserveContractView(view())).resolves.toMatchObject({ allowed: true });
    hoisted.batchResults = [batch({ opened: 6, contractsDay: 5 })];
    await expect(reserveContractView(view())).resolves.toMatchObject({ allowed: false });
    vi.stubEnv("CONTRACTS_DAY", "");
    hoisted.batchResults = [batch({ opened: 1, contractsDay: 0 })];
    await expect(reserveContractView(view())).resolves.toMatchObject({ allowed: false });
  });

  it("doubles the limit on the day of a grant only", async () => {
    hoisted.batchResults = [batch({ opened: LIMIT + 5, grantDay: DAY })];
    await expect(reserveContractView(view())).resolves.toMatchObject({ allowed: true });
    hoisted.batchResults = [batch({ opened: 2 * LIMIT + 1, grantDay: DAY })];
    await expect(reserveContractView(view())).resolves.toMatchObject({
      allowed: false,
      limit: { ...CONTRACTS_LIMIT, confirmable: false },
    });
    hoisted.batchResults = [batch({ opened: LIMIT + 5, grantDay: DAY - 1 })];
    await expect(reserveContractView(view())).resolves.toMatchObject({
      allowed: false,
      limit: { ...CONTRACTS_LIMIT, confirmable: false },
    });
  });

  it("fails open", async () => {
    hoisted.batchFails = true;
    await expect(reserveContractView(view())).resolves.toEqual({ allowed: true, line: null });
    expect(hoisted.error).toHaveBeenCalledWith("account_read.failed", { message: "db down" });
  });
});

describe("logContractView", () => {
  it("writes the line when there is one", async () => {
    await logContractView({ allowed: true, line: "account_read x" });
    expect(hoisted.info).toHaveBeenCalledWith("account_read x");
    hoisted.info.mockClear();
    await logContractView({ allowed: true, line: null });
    expect(hoisted.info).not.toHaveBeenCalled();
  });
});
