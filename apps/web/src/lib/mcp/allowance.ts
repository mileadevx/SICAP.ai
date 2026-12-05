import { sql } from "drizzle-orm";
import { Logger } from "next-axiom";
import { accountLimit, db } from "@/db/schema";
import { DEFAULT_MCP_ALLOWANCE, type McpAllowance } from "./rate-limit";

/**
 * The MCP columns of an `account_limit` row, as the driver returns them. The columns are edited
 * by hand and SQLite keeps text that does not look like a number as text, so a figure may be a
 * string and a date may be an invalid `Date`.
 */
export interface McpOverrideRow {
  mcpDayCredits: unknown;
  mcpMonthCredits: unknown;
  mcpUntil: unknown;
}

export type McpColumn = "mcp_day_credits" | "mcp_month_credits" | "mcp_until";

/** What a row gives at `now`, and what was wrong with it, for the log. */
export interface AllowanceRead {
  allowance: McpAllowance;
  /** Columns that hold something other than null and cannot be read. */
  invalid: McpColumn[];
  /** The row has figures and its `mcp_until` has passed. */
  lapsed: boolean;
}

const isSet = (value: unknown): boolean => value !== null && value !== undefined;

/**
 * Reads a row. No row or a null column gives the default. A figure that is not a finite number
 * gives the default, and one that is not an integer is rounded down. A `mcp_until` that cannot
 * be read counts as ended, as does one in the past: the account is back on the defaults, so a
 * bad hand edit never gives more than was meant. A figure of 0 or less refuses every call.
 */
export function readAllowance(row: McpOverrideRow | undefined, now: number): AllowanceRead {
  const invalid: McpColumn[] = [];
  if (!row) {
    return { allowance: { ...DEFAULT_MCP_ALLOWANCE }, invalid, lapsed: false };
  }
  const figure = (value: unknown, column: McpColumn, fallback: number): number => {
    if (!isSet(value)) {
      return fallback;
    }
    if (typeof value === "number" && Number.isFinite(value)) {
      return Math.floor(value);
    }
    invalid.push(column);
    return fallback;
  };
  const day = figure(row.mcpDayCredits, "mcp_day_credits", DEFAULT_MCP_ALLOWANCE.day);
  const month = figure(row.mcpMonthCredits, "mcp_month_credits", DEFAULT_MCP_ALLOWANCE.month);

  let ended = false;
  let lapsed = false;
  if (isSet(row.mcpUntil)) {
    const until = row.mcpUntil instanceof Date ? row.mcpUntil.getTime() : Number.NaN;
    if (!Number.isFinite(until)) {
      invalid.push("mcp_until");
      ended = true;
    } else if (!(until > now)) {
      ended = true;
      lapsed = isSet(row.mcpDayCredits) || isSet(row.mcpMonthCredits);
    }
  }
  const allowance = ended ? { ...DEFAULT_MCP_ALLOWANCE } : { day, month };
  return { allowance, invalid, lapsed };
}

/** The allowance a row gives at `now`. See `readAllowance`. */
export function allowanceFrom(row: McpOverrideRow | undefined, now: number): McpAllowance {
  return readAllowance(row, now).allowance;
}

/**
 * The one place the MCP learns an account's allowance. Today the source is the hand-set
 * `mcp_day_credits`, `mcp_month_credits` and `mcp_until` of `account_limit`; an automatic source
 * (the account's API plan) would be read here too. A read that fails gives the default and logs
 * `mcp.allowance_failed`, so a database error never hands out more than the free allowance. Once
 * per read, columns that cannot be read log `mcp.allowance_invalid` with their names, and a row
 * whose `mcp_until` has passed logs `mcp.allowance_lapsed`. The logs carry the account id, never
 * a value.
 */
export async function getMcpAllowance(userId: string, now = Date.now()): Promise<McpAllowance> {
  const log = new Logger();
  try {
    const rows = await db
      .select({
        mcpDayCredits: accountLimit.mcpDayCredits,
        mcpMonthCredits: accountLimit.mcpMonthCredits,
        mcpUntil: accountLimit.mcpUntil,
      })
      .from(accountLimit)
      .where(sql`${accountLimit.userId} = ${userId}`);
    const read = readAllowance(rows[0], now);
    if (read.invalid.length > 0) {
      log.warn("mcp.allowance_invalid", { userId, columns: read.invalid });
    }
    if (read.lapsed) {
      log.warn("mcp.allowance_lapsed", { userId });
    }
    if (read.invalid.length > 0 || read.lapsed) {
      await log.flush();
    }
    return read.allowance;
  } catch (err) {
    log.error("mcp.allowance_failed", { userId, message: (err as Error).message });
    await log.flush();
    return { ...DEFAULT_MCP_ALLOWANCE };
  }
}
