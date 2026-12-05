import { beforeEach, describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => ({
  rows: [] as unknown[],
  fails: false,
  error: vi.fn(),
  warn: vi.fn(),
  flush: vi.fn(async () => {}),
}));

vi.mock("next-axiom", () => ({
  Logger: class {
    error = hoisted.error;
    warn = hoisted.warn;
    flush = hoisted.flush;
  },
}));

vi.mock("@/db/schema", () => ({
  mcpRateLimit: { id: "id", count: "count" },
  accountLimit: {
    userId: "user_id",
    mcpDayCredits: "mcp_day_credits",
    mcpMonthCredits: "mcp_month_credits",
    mcpUntil: "mcp_until",
  },
  db: {
    select: () => ({
      from: () => ({
        where: async () => {
          if (hoisted.fails) {
            throw new Error("no such column: mcp_day_credits");
          }
          return hoisted.rows;
        },
      }),
    }),
  },
}));

import { allowanceFrom, getMcpAllowance, readAllowance } from "./allowance";

const NOW = Date.parse("2026-12-05T10:00:00Z");
const row = (
  day: number | null,
  month: number | null,
  until: number | null = null,
): { mcpDayCredits: number | null; mcpMonthCredits: number | null; mcpUntil: Date | null } => ({
  mcpDayCredits: day,
  mcpMonthCredits: month,
  mcpUntil: until === null ? null : new Date(until),
});

beforeEach(() => {
  hoisted.rows = [];
  hoisted.fails = false;
  hoisted.error.mockClear();
  hoisted.warn.mockClear();
});

describe("allowanceFrom", () => {
  it("gives 100 a day and 1000 a month to an account with no row", () => {
    expect(allowanceFrom(undefined, NOW)).toEqual({ day: 100, month: 1000 });
  });

  it("gives the defaults when the MCP columns are null", () => {
    expect(allowanceFrom(row(null, null), NOW)).toEqual({ day: 100, month: 1000 });
  });

  it("gives the account's own figures", () => {
    expect(allowanceFrom(row(1000, 20_000), NOW)).toEqual({ day: 1000, month: 20_000 });
  });

  it("falls back per column", () => {
    expect(allowanceFrom(row(1000, null), NOW)).toEqual({ day: 1000, month: 1000 });
  });

  it("keeps the figures until mcp_until and drops them from then", () => {
    expect(allowanceFrom(row(1000, 20_000, NOW + 1), NOW)).toEqual({ day: 1000, month: 20_000 });
    expect(allowanceFrom(row(1000, 20_000, NOW), NOW)).toEqual({ day: 100, month: 1000 });
  });

  it("keeps 0, which refuses every call", () => {
    expect(allowanceFrom(row(0, 0), NOW)).toEqual({ day: 0, month: 0 });
  });

  it("rounds a figure that is not an integer down", () => {
    expect(allowanceFrom(row(999.9, 20_000.5), NOW)).toEqual({ day: 999, month: 20_000 });
  });
});

// The shapes the driver returns for malformed hand edits: SQLite keeps '1,000' as text in an
// integer column, and drizzle turns a text date into an invalid Date.
describe("readAllowance on malformed hand edits", () => {
  const malformed = (day: unknown, month: unknown, until: unknown) => ({
    mcpDayCredits: day,
    mcpMonthCredits: month,
    mcpUntil: until,
  });

  it("gives the default for a figure stored as text, and names the column", () => {
    expect(readAllowance(malformed("1,000", "20,000", null), NOW)).toEqual({
      allowance: { day: 100, month: 1000 },
      invalid: ["mcp_day_credits", "mcp_month_credits"],
      lapsed: false,
    });
  });

  it("falls back per column when only one figure is text", () => {
    expect(readAllowance(malformed(1000, "20,000", null), NOW).allowance).toEqual({
      day: 1000,
      month: 1000,
    });
  });

  it("gives the default for a figure that is not finite", () => {
    expect(readAllowance(malformed(Number.NaN, Number.POSITIVE_INFINITY, null), NOW)).toEqual({
      allowance: { day: 100, month: 1000 },
      invalid: ["mcp_day_credits", "mcp_month_credits"],
      lapsed: false,
    });
  });

  it("treats a date that cannot be read as ended", () => {
    expect(readAllowance(malformed(1000, 20_000, new Date("31.12.2026")), NOW)).toEqual({
      allowance: { day: 100, month: 1000 },
      invalid: ["mcp_until"],
      lapsed: false,
    });
    expect(readAllowance(malformed(1000, 20_000, "2027-01-31"), NOW).invalid).toEqual([
      "mcp_until",
    ]);
  });

  it("reports a row whose date has passed, such as one written in seconds", () => {
    const seconds = Math.floor(Date.parse("2027-01-31T00:00:00Z") / 1000);
    expect(readAllowance(malformed(1000, 20_000, new Date(seconds)), NOW)).toEqual({
      allowance: { day: 100, month: 1000 },
      invalid: [],
      lapsed: true,
    });
  });

  it("does not report a lapsed date on a row with no figures", () => {
    expect(readAllowance(malformed(null, null, new Date(NOW - 1)), NOW).lapsed).toBe(false);
  });
});

describe("getMcpAllowance", () => {
  it("reads the account's row", async () => {
    hoisted.rows = [row(1000, 20_000)];
    await expect(getMcpAllowance("u1", NOW)).resolves.toEqual({ day: 1000, month: 20_000 });
  });

  it("logs the unreadable columns once, with the account id and no value", async () => {
    hoisted.rows = [{ mcpDayCredits: "1,000", mcpMonthCredits: "20,000", mcpUntil: null }];
    await expect(getMcpAllowance("u1", NOW)).resolves.toEqual({ day: 100, month: 1000 });
    expect(hoisted.warn).toHaveBeenCalledTimes(1);
    expect(hoisted.warn).toHaveBeenCalledWith("mcp.allowance_invalid", {
      userId: "u1",
      columns: ["mcp_day_credits", "mcp_month_credits"],
    });
  });

  it("logs a lapsed date once, with the account id only", async () => {
    hoisted.rows = [row(1000, 20_000, NOW - 1)];
    await expect(getMcpAllowance("u1", NOW)).resolves.toEqual({ day: 100, month: 1000 });
    expect(hoisted.warn).toHaveBeenCalledTimes(1);
    expect(hoisted.warn).toHaveBeenCalledWith("mcp.allowance_lapsed", { userId: "u1" });
  });

  it("logs nothing for a good row", async () => {
    hoisted.rows = [row(1000, 20_000, NOW + 1)];
    await getMcpAllowance("u1", NOW);
    expect(hoisted.warn).not.toHaveBeenCalled();
  });

  it("gives the defaults and logs when the read fails", async () => {
    hoisted.fails = true;
    await expect(getMcpAllowance("u1", NOW)).resolves.toEqual({ day: 100, month: 1000 });
    expect(hoisted.error).toHaveBeenCalledWith(
      "mcp.allowance_failed",
      expect.objectContaining({ userId: "u1" }),
    );
  });
});
