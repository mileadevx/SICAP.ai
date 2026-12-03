import { headers } from "next/headers";
import { after } from "next/server";

import type { SearchNoticeReason } from "@/components/search-notice";
import { type ReadReservation, reserveAccountRead, settleAccountRead } from "@/lib/account-limit";
import { type AccountReadVia, listRequestId, requestIp } from "@/lib/account-read";
import { auth } from "@/lib/auth";
import { checkDepth, type LimitReached } from "@/lib/limit-grant";
import { isDepthOk, isFreeSearch, listPerPage, parsePage, parsePerPage } from "@/utils/params";

type RawParam = string | string[] | number | undefined | null;

export interface ListAccessInput {
  /** Raw `p` and `perPage` from the URL. */
  page: RawParam;
  perPage: RawParam;
  /** True when the request narrows the results beyond the words. Lists pass false. */
  filtered: boolean;
  /** `search` for `/cauta`, `page` for the paged lists on firm, authority and CPV pages. */
  via: Extract<AccountReadVia, "search" | "page">;
  /** What the request id is hashed from, with the effective page and page size added. */
  request: { query: string; filters: unknown };
  /** False skips the signed-in counting, for a request that runs no query. Defaults to true. */
  count?: boolean;
}

export interface ListAccess {
  page: number;
  /** The page size to query and show: forced to `ANON_PAGE_SIZE` when not signed in. */
  perPage: number;
  signedIn: boolean;
  /** Render `<SearchNotice reason={notice} />` in place of the list and run no query. */
  notice: SearchNoticeReason | null;
  /** Render `<LimitScreen limit={limit} />` in place of the list and run no query. */
  limit: LimitReached | null;
  /**
   * Settles the signed-in reservation with the number of items the query returns, or refunds all
   * of it when the query throws. Call it with the query promise before awaiting that promise. A
   * no-op when nothing was reserved.
   */
  settle: (query: Promise<{ items: readonly unknown[] }>) => void;
}

const noSettle: ListAccess["settle"] = () => {};

// The signed-in account behind the request, or null. Most anonymous traffic carries no session
// cookie, so it skips the session read and the limiter.
async function viewer(): Promise<{ userId: string; ip: string } | null> {
  try {
    const reqHeaders = await headers();
    if (!(reqHeaders.get("cookie")?.includes("session_token") ?? false)) {
      return null;
    }
    const session = await auth.api.getSession({ headers: reqHeaders });
    return session?.user?.id ? { userId: session.user.id, ip: requestIp(reqHeaders) } : null;
  } catch {
    // a failed session read counts as anonymous
    return null;
  }
}

/**
 * Decides what a search or a paged list may show to this viewer, and reserves the rows of a
 * signed-in read in the daily counter. Past the depth a viewer may open, or when the limiter
 * denies the read, `notice` or `limit` is set and the caller renders it in place of the list.
 */
export async function listAccess(input: ListAccessInput): Promise<ListAccess> {
  const page = parsePage(input.page);
  const account = await viewer();
  const signedIn = account !== null;
  const perPage = listPerPage(parsePerPage(input.perPage), signedIn);
  const base = { page, perPage, signedIn, settle: noSettle };

  if (!account) {
    return { ...base, notice: isDepthOk(page, perPage, false) ? null : "signin", limit: null };
  }

  // The list key ignores the page and its size, so a depth grant covers every page of the list.
  const scope = listRequestId({ ...input.request, page: 0, perPage: 0 });
  const results = page * perPage;
  if (!isDepthOk(page, perPage, true)) {
    const limit = await checkDepth({ userId: account.userId, scope, results });
    if (limit) {
      return { ...base, notice: null, limit };
    }
  }
  if (input.count === false) {
    return { ...base, notice: null, limit: null };
  }

  // The limiter fails open, so it never breaks the page.
  const decision = await reserveAccountRead({
    userId: account.userId,
    ip: account.ip,
    kind: "list",
    id: listRequestId({ ...input.request, page, perPage }),
    via: input.via,
    rows: perPage,
    free: isFreeSearch({ page, perPage, filtered: input.filtered }),
    depth: { results, scope },
  });
  if (!decision.allowed) {
    return decision.reason === "blocked"
      ? { ...base, notice: "blocked", limit: null }
      : { ...base, notice: null, limit: decision.limit };
  }
  const reservation: ReadReservation | null = decision.reservation;
  if (!reservation) {
    return { ...base, notice: null, limit: null };
  }

  return {
    ...base,
    notice: null,
    limit: null,
    // Registered as a promise before the query is awaited, so the reservation is settled even
    // when the client disconnects mid-request. A failed query refunds all of it. A free read
    // holds no rows and settles to its log line.
    settle: (query) => {
      after(
        query.then(
          (found) => settleAccountRead(reservation, found.items.length),
          () => settleAccountRead(reservation, 0),
        ),
      );
    },
  };
}
