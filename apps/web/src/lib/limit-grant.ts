import { sql } from "drizzle-orm";
import { accountLimit, db, limitGrant } from "@/db/schema";
import { SIGNED_IN_DEPTH } from "@/utils/params";
import { bucharestDay } from "./account-read";
import type { LimitKind, LimitReached } from "./limit-screen";

export type { LimitKind, LimitReached };

/** A grant row as the limiters read it, or undefined when the account has none this month. */
export type GrantRow = { day: number; scope: string | null } | undefined;

/** The override columns the limiters read, or undefined when the account has no row. */
export type OverrideRow =
  | {
      blocked: boolean;
      dayRows: number | null;
      listResults: number | null;
      contractsDay: number | null;
    }
  | undefined;

/** Bucharest month as a YYYYMM number, from a YYYYMMDD day. */
export const monthOfDay = (day: number): number => Math.floor(day / 100);

/** Primary key of a grant: one per account, kind and Bucharest month. */
export const grantId = (userId: string, kind: LimitKind, month: number): string =>
  `${userId}:${kind}:${month}`;

/** Selects the account's override row, for a `db.batch`. */
export const readOverride = (userId: string) =>
  db
    .select({
      blocked: accountLimit.blocked,
      dayRows: accountLimit.dayRows,
      listResults: accountLimit.listResults,
      contractsDay: accountLimit.contractsDay,
    })
    .from(accountLimit)
    .where(sql`${accountLimit.userId} = ${userId}`);

/** Selects the account's grant of `kind` for the month of `day`, for a `db.batch`. */
export const readGrant = (userId: string, kind: LimitKind, day: number) =>
  db
    .select({ day: limitGrant.day, scope: limitGrant.scope })
    .from(limitGrant)
    .where(sql`${limitGrant.id} = ${grantId(userId, kind, monthOfDay(day))}`);

/**
 * The limit in force today: `base`, doubled when the account's grant was made today and, for a
 * depth grant, names this list. Null stays null: a limit with no value never denies.
 */
export function effectiveLimit(
  base: number | null,
  grant: GrantRow,
  today: number,
  scope?: string,
): number | null {
  if (base === null) {
    return null;
  }
  const applies = grant !== undefined && grant.day === today && (scope ?? null) === grant.scope;
  return applies ? base * 2 : base;
}

/**
 * Results one search or list may page to for this account today: `list_results`, else
 * `SIGNED_IN_DEPTH`, doubled by a depth grant made today for the list `scope`.
 */
export const depthLimit = (
  override: OverrideRow,
  grant: GrantRow,
  today: number,
  scope: string,
): number => effectiveLimit(override?.listResults ?? SIGNED_IN_DEPTH, grant, today, scope) ?? 0;

/**
 * Checks a page deeper than `SIGNED_IN_DEPTH` against the account's own depth. One batch reads
 * the override row and the depth grant. Returns null when the page is within the depth or the
 * account is blocked, else the limit screen data. On a database error the default depth applies.
 */
export async function checkDepth(input: {
  userId: string;
  scope: string;
  results: number;
  now?: number;
}): Promise<LimitReached | null> {
  const day = bucharestDay(new Date(input.now ?? Date.now()));
  try {
    const [overrideRows, grantRows] = await db.batch([
      readOverride(input.userId),
      readGrant(input.userId, "depth", day),
    ]);
    const override = overrideRows[0];
    if (override?.blocked) {
      // The limiter reports the block; a blocked account gets no confirmation button.
      return null;
    }
    const grant = grantRows[0];
    return input.results > depthLimit(override, grant, day, input.scope)
      ? depthReached(override, grant, input.scope, input.results)
      : null;
  } catch {
    // The confirmation route reports its own failure, so the button stays on offer.
    return input.results > SIGNED_IN_DEPTH
      ? { kind: "depth", confirmable: input.results <= SIGNED_IN_DEPTH * 2, scope: input.scope }
      : null;
  }
}

/**
 * The limit screen data for a page past the depth. A grant doubles the depth, so the button is
 * offered only when the page asked for lies within twice the account's depth. Deeper than that,
 * a confirmation would be spent without opening the page.
 */
export const depthReached = (
  override: OverrideRow,
  grant: GrantRow,
  scope: string,
  results: number,
): LimitReached => {
  const reached = limitReached("depth", grant, scope, override?.listResults);
  const base = override?.listResults ?? SIGNED_IN_DEPTH;
  return { ...reached, confirmable: reached.confirmable && results <= base * 2 };
};

/**
 * The limit screen data for a denial, given the grant row read for this month. `base` is the
 * account's own limit when it has one: at 0 or less a grant changes nothing, so the button is
 * not offered.
 */
export const limitReached = (
  kind: LimitKind,
  grant: GrantRow,
  scope: string | null = null,
  base: number | null = null,
): LimitReached => ({
  kind,
  confirmable: grant === undefined && !(base !== null && base <= 0),
  scope,
});
