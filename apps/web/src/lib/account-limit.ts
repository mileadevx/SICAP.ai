import { sql } from "drizzle-orm";
import { Logger } from "next-axiom";
import { accountLimit, db, mcpRateLimit } from "@/db/schema";
import {
  type AccountReadKind,
  type AccountReadVia,
  BUCKET_MS,
  bucharestDay,
  formatAccountReadLine,
} from "./account-read";

export type ReadDenial = "blocked" | "day";

export interface ReadRequest {
  userId: string;
  ip?: string | null;
  kind: AccountReadKind;
  id: string;
  via: AccountReadVia;
  /** Rows to reserve: the most the request can return. */
  rows: number;
  now?: number;
}

export interface ReadReservation {
  request: ReadRequest;
  day: number;
  bucket: number;
  /** Account counters including this reservation. */
  nDay: number;
  n10m: number;
}

export type ReadDecision =
  // `reservation` is null when the limiter failed open.
  { allowed: true; reservation: ReadReservation | null } | { allowed: false; reason: ReadDenial };

/**
 * Rows an account may read per Bucharest day, from the `SEARCH_ROWS_DAY` server setting. Null
 * means no daily limit: the setting is absent or is not a positive whole number. Read on every
 * call and outside `lib/env.ts`, so a mistyped value never fails the build.
 */
export function dayRowsSetting(): number | null {
  const raw = process.env.SEARCH_ROWS_DAY?.trim() ?? "";
  if (!/^\d+$/.test(raw)) {
    return null;
  }
  const value = Number(raw);
  return value > 0 ? value : null;
}

// Row ids in `mcp_rate_limit`. They are the ones `recordAccountRead` writes, so MCP reads and
// search reads add up in the same counters.
function countersFor(userId: string, day: number, bucket: number) {
  return {
    day: { id: `${userId}:r:d:${day}`, windowStart: day },
    bucket: { id: `${userId}:r:t:${bucket}`, windowStart: bucket },
    previousId: `${userId}:r:t:${bucket - 1}`,
  };
}

const addTo = (userId: string, row: { id: string; windowStart: number }, amount: number) =>
  db
    .insert(mcpRateLimit)
    .values({ id: row.id, userId, windowStart: row.windowStart, count: amount })
    .onConflictDoUpdate({
      target: mcpRateLimit.id,
      set: { count: sql`${mcpRateLimit.count} + ${amount}` },
    })
    .returning({ count: mcpRateLimit.count });

const read = (id: string) =>
  db
    .select({ count: mcpRateLimit.count })
    .from(mcpRateLimit)
    .where(sql`${mcpRateLimit.id} = ${id}`);

const readOverride = (userId: string) =>
  db
    .select({ blocked: accountLimit.blocked, dayRows: accountLimit.dayRows })
    .from(accountLimit)
    .where(sql`${accountLimit.userId} = ${userId}`);

// Subtracts `rows` from the account's day and ten-minute counters.
async function refund(
  target: { userId: string; day: number; bucket: number },
  rows: number,
): Promise<void> {
  if (rows <= 0) {
    return;
  }
  const counters = countersFor(target.userId, target.day, target.bucket);
  await db.batch([
    addTo(target.userId, counters.day, -rows),
    addTo(target.userId, counters.bucket, -rows),
  ]);
}

async function writeLine(line: string): Promise<void> {
  const log = new Logger();
  try {
    log.info(line);
    await log.flush();
  } catch {
    // logging must never break the caller
  }
}

async function logFailure(err: unknown): Promise<void> {
  const log = new Logger();
  try {
    log.error("account_read.failed", { message: (err as Error).message });
    await log.flush();
  } catch {
    // logging must never break the caller
  }
}

/**
 * Reserves `rows` search rows for a signed-in account before the search runs. One batch adds
 * them to the account's day counter and current ten-minute bucket and reads the previous bucket
 * and the account's override row. The request is denied when the account is blocked or the day
 * counter was already at the daily limit before this request, so parallel requests see each
 * other and an account ends a day at most one page over. The ten-minute figure is logged, not
 * limited. Never throws: on a database error the request is allowed with a null reservation.
 */
export async function reserveAccountRead(request: ReadRequest): Promise<ReadDecision> {
  try {
    const { userId, rows } = request;
    const now = request.now ?? Date.now();
    const day = bucharestDay(new Date(now));
    const bucket = Math.floor(now / BUCKET_MS);
    const counters = countersFor(userId, day, bucket);
    const [dayRows, bucketRows, previousRows, overrideRows] = await db.batch([
      addTo(userId, counters.day, rows),
      addTo(userId, counters.bucket, rows),
      read(counters.previousId),
      readOverride(userId),
    ]);

    const override = overrideRows[0];
    const nDay = dayRows[0]?.count ?? rows;
    const n10m = (bucketRows[0]?.count ?? rows) + (previousRows[0]?.count ?? 0);
    const dayBefore = nDay - rows;
    // The account's own allowance replaces the setting.
    const dayLimit = override?.dayRows ?? dayRowsSetting();

    let reason: ReadDenial | null = null;
    if (override?.blocked) {
      reason = "blocked";
    } else if (dayLimit !== null && dayBefore >= dayLimit) {
      reason = "day";
    }

    if (reason) {
      // Best effort: a reservation that stays behind only makes the day a page tighter.
      await refund({ userId, day, bucket }, rows).catch(() => {});
      await writeLine(
        formatAccountReadLine({
          ...request,
          n: 0,
          nDay: dayBefore,
          n10m: n10m - rows,
          threshold: reason,
          action: "block",
        }),
      );
      return { allowed: false, reason };
    }

    return { allowed: true, reservation: { request, day, bucket, nDay, n10m } };
  } catch (err) {
    await logFailure(err);
    return { allowed: true, reservation: null };
  }
}

/**
 * Settles a reservation once the search has returned `actualRows`: refunds the rows it did not
 * use and writes the `account_read` line. Pass 0 when the search failed. Never throws.
 */
export async function settleAccountRead(
  reservation: ReadReservation,
  actualRows: number,
): Promise<void> {
  try {
    const { request } = reservation;
    const unused = Math.max(0, request.rows - Math.max(0, actualRows));
    await refund(
      { userId: request.userId, day: reservation.day, bucket: reservation.bucket },
      unused,
    );
    if (actualRows > 0) {
      await writeLine(
        formatAccountReadLine({
          ...request,
          n: actualRows,
          nDay: reservation.nDay - unused,
          n10m: reservation.n10m - unused,
        }),
      );
    }
  } catch (err) {
    await logFailure(err);
  }
}
