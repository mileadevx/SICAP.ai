import { createHash, randomInt } from "node:crypto";
import { sql } from "drizzle-orm";
import { db, mcpRateLimit } from "@/db/schema";
import { limitSetting, logFailure, writeLine } from "./account-limit";
import { bucharestDay, formatAccountReadLine } from "./account-read";
import {
  effectiveLimit,
  type LimitReached,
  limitReached,
  readGrant,
  readOverride,
} from "./limit-grant";

/** The three contract page families, named by their URL segment. */
export type ContractIndex = "licitatii" | "achizitii" | "achizitii-offline";

export interface ContractView {
  userId: string;
  ip?: string | null;
  index: ContractIndex;
  id: string;
  now?: number;
}

export type ContractDecision =
  // `line` is the usage log line to write, null when there is nothing to log. `limit` is what the
  // limit screen shows.
  { allowed: true; line: string | null } | { allowed: false; line: string; limit: LimitReached };

/**
 * Different contracts an account may open per Bucharest day, from the `CONTRACTS_DAY` server
 * setting. Null means no limit.
 */
export const contractsDaySetting = (): number | null => limitSetting("CONTRACTS_DAY");

// Rows in `mcp_rate_limit`. The counter holds the number of different contracts opened that day.
// Each of them also has a mark, owned by `${userId}:v`, with `windowStart` the day and `count` a
// random token of the request that counted it.
const counterId = (userId: string, day: number) => `${userId}:v:d:${day}`;
const markOwner = (userId: string) => `${userId}:v`;
const markId = (userId: string, day: number, view: ContractView) => {
  const key = createHash("sha256").update(`${view.index}:${view.id}`).digest("hex").slice(0, 24);
  return `${userId}:v:${day}:${key}`;
};

const addToCounter = (userId: string, day: number, amount: number | ReturnType<typeof sql>) =>
  db
    .insert(mcpRateLimit)
    .values({ id: counterId(userId, day), userId, windowStart: day, count: amount })
    .onConflictDoUpdate({
      target: mcpRateLimit.id,
      set: { count: sql`${mcpRateLimit.count} + ${amount}` },
    })
    .returning({ count: mcpRateLimit.count });

/**
 * Counts a contract page opened by a signed-in account and says whether to show it. One batch
 * drops the account's marks from earlier days, marks this contract for today unless it is
 * already marked, adds one to the day counter only when the mark was made, and reads the
 * account's override row and its `contracts` grant for this month. The same contract opened
 * again that day is not counted again and is shown unless the counter is past the limit. A new contract is refused when the
 * counter was already at the daily limit: `contracts_day`, else the setting, doubled on the day
 * of a grant. Never throws: on a database error the page is shown.
 */
export async function reserveContractView(view: ContractView): Promise<ContractDecision> {
  try {
    const { userId } = view;
    const day = bucharestDay(new Date(view.now ?? Date.now()));
    const mark = markId(userId, day, view);
    const token = randomInt(1, 2 ** 47);
    const [, claimRows, counterRows, overrideRows, grantRows] = await db.batch([
      db
        .delete(mcpRateLimit)
        .where(
          sql`${mcpRateLimit.userId} = ${markOwner(userId)} AND ${mcpRateLimit.windowStart} < ${day}`,
        ),
      db
        .insert(mcpRateLimit)
        .values({ id: mark, userId: markOwner(userId), windowStart: day, count: token })
        .onConflictDoNothing()
        .returning({ count: mcpRateLimit.count }),
      addToCounter(
        userId,
        day,
        sql`CASE WHEN (SELECT count FROM mcp_rate_limit WHERE id = ${mark}) = ${token} THEN 1 ELSE 0 END`,
      ),
      readOverride(userId),
      readGrant(userId, "contracts", day),
    ]);

    const claimed = claimRows.length > 0;
    const opened = counterRows[0]?.count ?? (claimed ? 1 : 0);
    const grant = grantRows[0];
    // The account's own allowance replaces the setting; a grant made today doubles it.
    const limit = effectiveLimit(
      overrideRows[0]?.contractsDay ?? contractsDaySetting(),
      grant,
      day,
    );
    // A contract already marked today is shown again. The exception is a counter past the limit:
    // that is the state a parallel request for the same new contract leaves behind between
    // counting it and being refused, and a repeat must not slip through in that gap.
    if (!claimed && (limit === null || opened <= limit)) {
      return { allowed: true, line: null };
    }
    const fields = {
      userId,
      kind: "contract" as const,
      id: `${view.index}:${view.id}`,
      via: "page" as const,
      ip: view.ip,
      n10m: 0,
    };
    if (!claimed) {
      return {
        allowed: false,
        line: formatAccountReadLine({
          ...fields,
          n: 0,
          nDay: opened,
          threshold: "contracts",
          action: "block",
        }),
        limit: limitReached("contracts", grant, null, overrideRows[0]?.contractsDay),
      };
    }
    if (limit !== null && opened - 1 >= limit) {
      // Best effort: when this fails the counter stays one past the limit and repeats are refused
      // for the rest of the day.
      await db
        .batch([
          addToCounter(userId, day, -1),
          db
            .delete(mcpRateLimit)
            .where(sql`${mcpRateLimit.id} = ${mark} AND ${mcpRateLimit.count} = ${token}`),
        ])
        .catch(() => {});
      return {
        allowed: false,
        line: formatAccountReadLine({
          ...fields,
          n: 0,
          nDay: opened - 1,
          threshold: "contracts",
          action: "block",
        }),
        limit: limitReached("contracts", grant, null, overrideRows[0]?.contractsDay),
      };
    }
    return { allowed: true, line: formatAccountReadLine({ ...fields, n: 1, nDay: opened }) };
  } catch (err) {
    await logFailure(err);
    return { allowed: true, line: null };
  }
}

/** Writes the usage log line of a decision. Never throws. */
export async function logContractView(decision: ContractDecision): Promise<void> {
  if (decision.line) {
    await writeLine(decision.line);
  }
}
