import path from "node:path";
import { sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/libsql/migrator";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// The real schema and driver on an in-memory SQLite built from the repo's migrations, so the
// test sees what the driver returns for hand edits. Nothing is written outside the process.
const hoisted = vi.hoisted(() => ({
  error: vi.fn(),
  warn: vi.fn(),
  flush: vi.fn(async () => {}),
}));

vi.mock("@/lib/env", () => ({ env: { DATABASE_URL: ":memory:", DATABASE_AUTH_TOKEN: undefined } }));

vi.mock("next-axiom", () => ({
  Logger: class {
    error = hoisted.error;
    warn = hoisted.warn;
    flush = hoisted.flush;
  },
}));

import { db } from "@/db/schema";
import { getMcpAllowance } from "./allowance";
import { enforceRateLimit, RateLimitError } from "./rate-limit";

const NOW = Date.parse("2026-12-05T10:00:00Z");
const DAY = Math.floor(NOW / 86_400_000);
const MONTH = 2026 * 12 + 11;

const setRow = (day: string, month: string, until: string) =>
  db.run(
    sql.raw(
      `INSERT INTO account_limit (user_id, mcp_day_credits, mcp_month_credits, mcp_until)
       VALUES ('u1', ${day}, ${month}, ${until})
       ON CONFLICT (user_id) DO UPDATE SET mcp_day_credits = excluded.mcp_day_credits,
         mcp_month_credits = excluded.mcp_month_credits, mcp_until = excluded.mcp_until`,
    ),
  );

beforeAll(async () => {
  await migrate(db, { migrationsFolder: path.resolve(__dirname, "../../db/migrations") });
  await db.run(
    sql.raw(
      `INSERT INTO user (id, name, email, email_verified, created_at, updated_at)
       VALUES ('u1', 'Test', 'test@example.invalid', 1, ${NOW}, ${NOW})`,
    ),
  );
});

beforeEach(async () => {
  hoisted.warn.mockClear();
  await db.run(sql.raw("DELETE FROM mcp_rate_limit"));
});

describe("getMcpAllowance on a real SQLite", () => {
  it("reads plain integers and a date in epoch ms", async () => {
    await setRow("1000", "20000", String(NOW + 86_400_000));
    await expect(getMcpAllowance("u1", NOW)).resolves.toEqual({ day: 1000, month: 20_000 });
    expect(hoisted.warn).not.toHaveBeenCalled();
  });

  it("gives the defaults for figures typed with separators, and the limit holds", async () => {
    await setRow("'1,000'", "'20,000'", "NULL");
    const allowance = await getMcpAllowance("u1", NOW);
    expect(allowance).toEqual({ day: 100, month: 1000 });
    expect(hoisted.warn).toHaveBeenCalledWith("mcp.allowance_invalid", {
      userId: "u1",
      columns: ["mcp_day_credits", "mcp_month_credits"],
    });

    // The reviewer's case: far more than any allowance on the counters, and the call must stop.
    await db.run(
      sql.raw(
        `INSERT INTO mcp_rate_limit (id, user_id, window_start, count) VALUES
         ('u1:c:d:${DAY}', 'u1', ${DAY}, 999999), ('u1:c:m:${MONTH}', 'u1', ${MONTH}, 999999)`,
      ),
    );
    const err = await enforceRateLimit("u1", 1, NOW, allowance).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RateLimitError);
    expect((err as RateLimitError).message).toContain("maxim 1000 credite pe lună");
  });

  it("treats a date typed as text as ended", async () => {
    await setRow("1000", "20000", "'31.12.2026'");
    await expect(getMcpAllowance("u1", NOW)).resolves.toEqual({ day: 100, month: 1000 });
    expect(hoisted.warn).toHaveBeenCalledWith("mcp.allowance_invalid", {
      userId: "u1",
      columns: ["mcp_until"],
    });
  });

  it("logs a date written in seconds as lapsed", async () => {
    await setRow("1000", "20000", "unixepoch('2027-01-31')");
    await expect(getMcpAllowance("u1", NOW)).resolves.toEqual({ day: 100, month: 1000 });
    expect(hoisted.warn).toHaveBeenCalledWith("mcp.allowance_lapsed", { userId: "u1" });
  });

  it("reads the documented form of the date", async () => {
    await setRow("1000", "20000", "unixepoch('2027-01-31') * 1000");
    await expect(getMcpAllowance("u1", NOW)).resolves.toEqual({ day: 1000, month: 20_000 });
  });
});
