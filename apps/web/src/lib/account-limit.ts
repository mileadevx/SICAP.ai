import { randomInt } from "node:crypto";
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
  /** True for a read that does not use the daily allowance. Only a block refuses it. */
  free?: boolean;
  now?: number;
}

export interface ReadReservation {
  request: ReadRequest;
  day: number;
  bucket: number;
  /** Rows held against the counters: 0 for a free read and for a repeat of a counted page. */
  held: number;
  /** The token this request wrote when it marked its page as counted, null when it did not. */
  claim: number | null;
  /** Account counters including the rows held. */
  nDay: number;
  n10m: number;
}

export type ReadDecision =
  // `reservation` is null when the limiter failed open.
  { allowed: true; reservation: ReadReservation | null } | { allowed: false; reason: ReadDenial };

/**
 * A limit kept in a server setting. Null means no limit: the setting is absent or is not a
 * positive whole number. Read on every call and outside `lib/env.ts`, so a mistyped value never
 * fails the build.
 */
export function limitSetting(name: string): number | null {
  const raw = process.env[name]?.trim() ?? "";
  if (!/^\d+$/.test(raw)) {
    return null;
  }
  const value = Number(raw);
  return value > 0 ? value : null;
}

/** Rows an account may read per Bucharest day, from the `SEARCH_ROWS_DAY` server setting. */
export const dayRowsSetting = (): number | null => limitSetting("SEARCH_ROWS_DAY");

/** A counted page asked for again within this time is served without being counted again. */
export const REPEAT_MS = 300_000;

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

// One row per counted page, owned by `${userId}:p`: `windowStart` is the time it was counted and
// `count` a random token of the request that counted it. The token, not the time, tells that
// request apart from one that asked for the same page in the same millisecond.
const pageOwner = (userId: string) => `${userId}:p`;
const pageId = (userId: string, id: string) => `${userId}:p:${id}`;

const prunePages = (userId: string, now: number) =>
  db
    .delete(mcpRateLimit)
    .where(
      sql`${mcpRateLimit.userId} = ${pageOwner(userId)} AND ${mcpRateLimit.windowStart} <= ${now - REPEAT_MS}`,
    );

// Returns a row only when the page was not counted in the last `REPEAT_MS`.
const claimPage = (userId: string, id: string, now: number, token: number) =>
  db
    .insert(mcpRateLimit)
    .values({ id: pageId(userId, id), userId: pageOwner(userId), windowStart: now, count: token })
    .onConflictDoNothing()
    .returning({ windowStart: mcpRateLimit.windowStart });

const releasePage = (userId: string, id: string, token: number) =>
  db
    .delete(mcpRateLimit)
    .where(sql`${mcpRateLimit.id} = ${pageId(userId, id)} AND ${mcpRateLimit.count} = ${token}`);

// Adds `amount` only when the claim made with `token` earlier in the same batch took the page.
const addIfClaimed = (
  userId: string,
  row: { id: string; windowStart: number },
  amount: number,
  page: { id: string; token: number },
) => {
  const counted = sql`CASE WHEN (SELECT count FROM mcp_rate_limit WHERE id = ${pageId(userId, page.id)}) = ${page.token} THEN ${amount} ELSE 0 END`;
  return db
    .insert(mcpRateLimit)
    .values({ id: row.id, userId, windowStart: row.windowStart, count: counted })
    .onConflictDoUpdate({
      target: mcpRateLimit.id,
      set: { count: sql`${mcpRateLimit.count} + ${counted}` },
    })
    .returning({ count: mcpRateLimit.count });
};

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

// Subtracts `rows` from the account's day and ten-minute counters. With `page`, also forgets
// that the page was counted, so asking for it again is counted.
async function refund(
  target: { userId: string; day: number; bucket: number },
  rows: number,
  page?: { id: string; token: number },
): Promise<void> {
  const counters = countersFor(target.userId, target.day, target.bucket);
  const forget = page ? releasePage(target.userId, page.id, page.token) : null;
  if (rows > 0) {
    const subtract = [
      addTo(target.userId, counters.day, -rows),
      addTo(target.userId, counters.bucket, -rows),
    ] as const;
    await db.batch(forget ? [...subtract, forget] : subtract);
  } else if (forget) {
    await db.batch([forget]);
  }
}

export async function writeLine(line: string): Promise<void> {
  const log = new Logger();
  try {
    log.info(line);
    await log.flush();
  } catch {
    // logging must never break the caller
  }
}

export async function logFailure(err: unknown): Promise<void> {
  const log = new Logger();
  try {
    log.error("account_read.failed", { message: (err as Error).message });
    await log.flush();
  } catch {
    // logging must never break the caller
  }
}

/**
 * Reserves `rows` search rows for a signed-in account before the search runs.
 *
 * A counted read runs one batch: it marks the page as counted unless the same page was counted
 * in the last `REPEAT_MS`, adds the rows to the account's day counter and current ten-minute
 * bucket when the mark was made, and reads the previous bucket and the account's override row.
 * It is denied when the day counter was already at the daily limit before this request, so
 * parallel requests see each other and an account ends a day at most one page over. A repeat
 * holds no rows and is denied only when the counter is a full page past the limit.
 *
 * A free read (`request.free`) only reads the counters and the override row.
 *
 * A blocked account is denied either way. The ten-minute figure is logged, not limited. Never
 * throws: on a database error the request is allowed with a null reservation.
 */
export async function reserveAccountRead(request: ReadRequest): Promise<ReadDecision> {
  try {
    const { userId, rows } = request;
    const now = request.now ?? Date.now();
    const day = bucharestDay(new Date(now));
    const bucket = Math.floor(now / BUCKET_MS);
    const counters = countersFor(userId, day, bucket);

    let held = 0;
    let claim: number | null = null;
    let nDay: number;
    let n10m: number;
    let override: { blocked: boolean; dayRows: number | null } | undefined;
    if (request.free) {
      const [dayRows, bucketRows, previousRows, overrideRows] = await db.batch([
        read(counters.day.id),
        read(counters.bucket.id),
        read(counters.previousId),
        readOverride(userId),
      ]);
      nDay = dayRows[0]?.count ?? 0;
      n10m = (bucketRows[0]?.count ?? 0) + (previousRows[0]?.count ?? 0);
      override = overrideRows[0];
    } else {
      const token = randomInt(1, 2 ** 47);
      const page = { id: request.id, token };
      const [, claimRows, dayRows, bucketRows, previousRows, overrideRows] = await db.batch([
        prunePages(userId, now),
        claimPage(userId, request.id, now, token),
        addIfClaimed(userId, counters.day, rows, page),
        addIfClaimed(userId, counters.bucket, rows, page),
        read(counters.previousId),
        readOverride(userId),
      ]);
      if (claimRows.length > 0) {
        held = rows;
        claim = token;
      }
      nDay = dayRows[0]?.count ?? held;
      n10m = (bucketRows[0]?.count ?? held) + (previousRows[0]?.count ?? 0);
      override = overrideRows[0];
    }

    // The account's own allowance replaces the setting.
    const dayLimit = override?.dayRows ?? dayRowsSetting();

    let reason: ReadDenial | null = null;
    if (override?.blocked) {
      reason = "blocked";
    } else if (!request.free && dayLimit !== null && nDay - rows >= dayLimit) {
      // A repeat holds no rows, so for it this asks whether the counter is a full page past the
      // limit. That is the state a parallel request for the same new page leaves behind between
      // counting it and being denied, and a repeat must not slip through in that gap.
      reason = "day";
    }

    if (reason) {
      // Best effort: a reservation that stays behind only makes the day a page tighter.
      await refund(
        { userId, day, bucket },
        held,
        claim === null ? undefined : { id: request.id, token: claim },
      ).catch(() => {});
      await writeLine(
        formatAccountReadLine({
          ...request,
          n: 0,
          nDay: nDay - held,
          n10m: n10m - held,
          threshold: reason,
          action: "block",
        }),
      );
      return { allowed: false, reason };
    }

    return {
      allowed: true,
      reservation: { request, day, bucket, held, claim, nDay, n10m },
    };
  } catch (err) {
    await logFailure(err);
    return { allowed: true, reservation: null };
  }
}

/**
 * Settles a reservation once the search has returned `actualRows`: refunds the held rows it did
 * not use and writes the `account_read` line, with `action=free` when no rows were held. A
 * counted page that returned nothing is forgotten, so asking for it again is counted. Pass 0
 * when the search failed. Never throws.
 */
export async function settleAccountRead(
  reservation: ReadReservation,
  actualRows: number,
): Promise<void> {
  try {
    const { request, held, claim } = reservation;
    const unused = Math.max(0, held - Math.max(0, actualRows));
    await refund(
      { userId: request.userId, day: reservation.day, bucket: reservation.bucket },
      unused,
      claim !== null && actualRows <= 0 ? { id: request.id, token: claim } : undefined,
    );
    if (actualRows > 0) {
      await writeLine(
        formatAccountReadLine({
          ...request,
          n: actualRows,
          nDay: reservation.nDay - unused,
          n10m: reservation.n10m - unused,
          action: held > 0 ? "log" : "free",
        }),
      );
    }
  } catch (err) {
    await logFailure(err);
  }
}
