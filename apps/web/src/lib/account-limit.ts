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

// Set well above normal signed-in use. See docs/architecture.md, "Signed-in search limits".
export const ACCOUNT_TEN_MIN_ROWS = 1500;
export const ACCOUNT_DAY_ROWS = 3000;
// Several accounts behind one address (an office, a newsroom) share a higher ceiling.
export const IP_FACTOR = 3;
const IP_DAY_ROWS = ACCOUNT_DAY_ROWS * IP_FACTOR;
const IP_TEN_MIN_ROWS = ACCOUNT_TEN_MIN_ROWS * IP_FACTOR;

export type ReadDenial = "blocked" | "day" | "10m" | "ip_day" | "ip_10m";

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
  ipKey: string | null;
  /** True when the account has a custom allowance, which also lifts the IP ceiling. */
  ipExempt: boolean;
  day: number;
  bucket: number;
  /** Account counters including this reservation. */
  nDay: number;
  n10m: number;
}

export type ReadDecision =
  // `reservation` is null when the limiter failed open.
  { allowed: true; reservation: ReadReservation | null } | { allowed: false; reason: ReadDenial };

const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;

/**
 * Key for the per-IP counters. IPv6 is keyed on its /64, the block one subscriber usually
 * gets, so rotating through addresses in it does not reset the ceiling.
 */
export function ipKey(ip: string | null | undefined): string | null {
  let raw = ip?.trim().toLowerCase() ?? "";
  // Some proxies send "[v6]:port" or "v4:port".
  const bracketed = raw.match(/^\[([^\]]+)\]/);
  if (bracketed?.[1]) {
    raw = bracketed[1];
  } else if (/^\d{1,3}(\.\d{1,3}){3}:\d+$/.test(raw)) {
    raw = raw.slice(0, raw.lastIndexOf(":"));
  }
  raw = raw.split("%")[0] ?? "";
  if (!raw) {
    return null;
  }
  if (raw.startsWith("::ffff:") && IPV4.test(raw.slice(7))) {
    return raw.slice(7);
  }
  if (!raw.includes(":")) {
    return raw;
  }
  const [head = "", tail] = raw.split("::");
  const split = (part: string) => (part ? part.split(":") : []);
  // A dotted IPv4 tail fills two groups.
  const width = (groups: string[]) => groups.length + (groups.at(-1)?.includes(".") ? 1 : 0);
  const left = split(head);
  const right = tail === undefined ? [] : split(tail);
  const zeros =
    tail === undefined ? [] : Array(Math.max(0, 8 - width(left) - width(right))).fill("0");
  // Leading zeros dropped, so "0001" and "1" share a key.
  const groups = [...left, ...zeros, ...right]
    .slice(0, 4)
    .map((g) => (/^[0-9a-f]{1,4}$/.test(g) ? Number.parseInt(g, 16).toString(16) : g));
  return groups.join(":");
}

// Row ids in `mcp_rate_limit`. The account ids are the ones `recordAccountRead` writes, so MCP
// reads and search reads add up in the same counters.
function countersFor(owner: string, day: number, bucket: number) {
  return {
    day: { id: `${owner}:r:d:${day}`, windowStart: day },
    bucket: { id: `${owner}:r:t:${bucket}`, windowStart: bucket },
    previousId: `${owner}:r:t:${bucket - 1}`,
  };
}

const ipOwner = (key: string) => `ip:${key}`;

const addTo = (owner: string, row: { id: string; windowStart: number }, amount: number) =>
  db
    .insert(mcpRateLimit)
    .values({ id: row.id, userId: owner, windowStart: row.windowStart, count: amount })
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
    .select({
      blocked: accountLimit.blocked,
      dayRows: accountLimit.dayRows,
      tenMinRows: accountLimit.tenMinRows,
    })
    .from(accountLimit)
    .where(sql`${accountLimit.userId} = ${userId}`);

type AddStatement = ReturnType<typeof addTo>;

// Subtracts `account` rows from the account counters and `ip` rows from the IP counters.
async function refund(
  target: { userId: string; ipKey: string | null; day: number; bucket: number },
  account: number,
  ip: number,
): Promise<void> {
  const statements: AddStatement[] = [];
  if (account > 0) {
    const rows = countersFor(target.userId, target.day, target.bucket);
    statements.push(addTo(target.userId, rows.day, -account));
    statements.push(addTo(target.userId, rows.bucket, -account));
  }
  if (target.ipKey && ip > 0) {
    const owner = ipOwner(target.ipKey);
    const rows = countersFor(owner, target.day, target.bucket);
    statements.push(addTo(owner, rows.day, -ip));
    statements.push(addTo(owner, rows.bucket, -ip));
  }
  const [first, ...rest] = statements;
  if (first) {
    await db.batch([first, ...rest]);
  }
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
 * them to the account and IP counters (day and current ten-minute bucket) and reads the
 * previous buckets and the account's override row. The request is denied when the account is
 * blocked or a counter was already at its limit before this request, so parallel requests see
 * each other and an account ends a window at most one page over. Never throws: on a database
 * error the request is allowed with a null reservation.
 */
export async function reserveAccountRead(request: ReadRequest): Promise<ReadDecision> {
  try {
    const { userId, rows } = request;
    const now = request.now ?? Date.now();
    const day = bucharestDay(new Date(now));
    const bucket = Math.floor(now / BUCKET_MS);
    const key = ipKey(request.ip);
    const account = countersFor(userId, day, bucket);
    const accountPart = [
      addTo(userId, account.day, rows),
      addTo(userId, account.bucket, rows),
      read(account.previousId),
      readOverride(userId),
    ] as const;

    const owner = key ? ipOwner(key) : null;
    const ip = owner ? countersFor(owner, day, bucket) : null;
    const [dayRows, bucketRows, previousRows, overrideRows, ipDayRows, ipBucketRows, ipPrevious] =
      owner && ip
        ? await db.batch([
            ...accountPart,
            addTo(owner, ip.day, rows),
            addTo(owner, ip.bucket, rows),
            read(ip.previousId),
          ])
        : [...(await db.batch(accountPart)), null, null, null];

    const override = overrideRows[0];
    const ipExempt = override?.dayRows != null || override?.tenMinRows != null;
    const nDay = dayRows[0]?.count ?? rows;
    const n10m = (bucketRows[0]?.count ?? rows) + (previousRows[0]?.count ?? 0);
    const dayBefore = nDay - rows;
    const tenMinBefore = n10m - rows;
    // The IP ceiling applies when there is an IP and the account has no custom allowance.
    const ipChecked = ipDayRows && ipBucketRows && ipPrevious && !ipExempt;
    const ipDayBefore = ipChecked ? (ipDayRows[0]?.count ?? rows) - rows : 0;
    const ipTenMinBefore = ipChecked
      ? (ipBucketRows[0]?.count ?? rows) - rows + (ipPrevious[0]?.count ?? 0)
      : 0;

    let reason: ReadDenial | null = null;
    if (override?.blocked) {
      reason = "blocked";
    } else if (dayBefore >= (override?.dayRows ?? ACCOUNT_DAY_ROWS)) {
      reason = "day";
    } else if (ipChecked && ipDayBefore >= IP_DAY_ROWS) {
      reason = "ip_day";
    } else if (tenMinBefore >= (override?.tenMinRows ?? ACCOUNT_TEN_MIN_ROWS)) {
      reason = "10m";
    } else if (ipChecked && ipTenMinBefore >= IP_TEN_MIN_ROWS) {
      reason = "ip_10m";
    }

    if (reason) {
      // Best effort: a reservation that stays behind only makes the window a page tighter.
      await refund({ userId, ipKey: key, day, bucket }, rows, rows).catch(() => {});
      await writeLine(
        formatAccountReadLine({
          ...request,
          n: 0,
          nDay: dayBefore,
          n10m: tenMinBefore,
          threshold: reason,
          action: "block",
        }),
      );
      return { allowed: false, reason };
    }

    return {
      allowed: true,
      reservation: { request, ipKey: key, ipExempt, day, bucket, nDay, n10m },
    };
  } catch (err) {
    await logFailure(err);
    return { allowed: true, reservation: null };
  }
}

/**
 * Settles a reservation once the search has returned `actualRows`: refunds the rows it did not
 * use (all of the IP reservation for an exempt account) and writes the `account_read` line.
 * Pass 0 when the search failed. Never throws.
 */
export async function settleAccountRead(
  reservation: ReadReservation,
  actualRows: number,
): Promise<void> {
  try {
    const { request } = reservation;
    const unused = Math.max(0, request.rows - Math.max(0, actualRows));
    await refund(
      {
        userId: request.userId,
        ipKey: reservation.ipKey,
        day: reservation.day,
        bucket: reservation.bucket,
      },
      unused,
      reservation.ipExempt ? request.rows : unused,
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
