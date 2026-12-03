import { headers } from "next/headers";
import { after } from "next/server";
import { auth } from "@/lib/auth";
import { type ReadReservation, reserveAccountRead, settleAccountRead } from "@/lib/account-limit";
import { listRequestId, requestIp } from "@/lib/account-read";
import { formatNumber } from "@/utils";
import {
  hasFilterValue,
  isDepthOk,
  isFreeSearch,
  isQueryLengthOk,
  lastValue,
  parsePage,
  parsePerPage,
} from "@/utils/params";
import type { IndexName } from "@sicap/api";
import { normalizeIndexes, searchContracts } from "@sicap/api";

import { ListItem } from "./list-item";
import { Pagination } from "./pagination";
import { PerPage } from "./per-page";
import { FilterDetails } from "./filter-details";
import { CSVDownload } from "./csv-download";
import { SearchNotice } from "./search-notice";

export interface SearchParams {
  q: string;
  p: number;
  perPage: number;
  db: string;
  dateFrom: string;
  dateTo: string;
  valueFrom: string;
  valueTo: string;
  authority: string;
  cpv: string;
  localityAuthority: string;
  countyAuthority: string;
  supplier: string;
  localitySupplier: string;
  countySupplier: string;
  isFiscal?: string;
  euFunds?: string;
}

interface SearchListProps {
  searchParams: SearchParams;
}

export async function SearchList({ searchParams }: SearchListProps) {
  const query = lastValue(searchParams.q) ?? "";
  const page = parsePage(searchParams.p);
  const perPage = parsePerPage(searchParams.perPage);
  const db = searchParams.db as string | string[] | undefined;
  const dateFrom = lastValue(searchParams.dateFrom);
  const dateTo = lastValue(searchParams.dateTo);
  const valueFrom = lastValue(searchParams.valueFrom);
  const valueTo = lastValue(searchParams.valueTo);
  const authority = lastValue(searchParams.authority);
  const cpv = lastValue(searchParams.cpv);
  const localityAuthority = lastValue(searchParams.localityAuthority);
  const countyAuthority = lastValue(searchParams.countyAuthority);
  const supplier = lastValue(searchParams.supplier);
  const localitySupplier = lastValue(searchParams.localitySupplier);
  const countySupplier = lastValue(searchParams.countySupplier);
  const euFunds = lastValue(searchParams.euFunds);

  if (!isDepthOk(page, perPage)) {
    return <SearchNotice reason="depth" />;
  }

  const filters = {
    // Index selection is normalized inside searchContracts.
    db: (db === undefined ? undefined : Array.isArray(db) ? db : [db]) as IndexName[] | undefined,
    dateFrom,
    dateTo,
    cpv,
    valueFrom,
    valueTo,
    authority,
    localityAuthority,
    countyAuthority,
    supplier,
    localitySupplier,
    countySupplier,
    euFunds: euFunds === "true",
  };

  const queryOk = isQueryLengthOk(query);
  // Anything that narrows the results beyond the words, a choice of indexes included.
  const filtered =
    euFunds === "true" ||
    normalizeIndexes(db).length < normalizeIndexes(undefined).length ||
    hasFilterValue([
      dateFrom,
      dateTo,
      cpv,
      valueFrom,
      valueTo,
      authority,
      localityAuthority,
      countyAuthority,
      supplier,
      localitySupplier,
      countySupplier,
    ]);

  let userId: string | null = null;
  let ip = "";
  try {
    const reqHeaders = await headers();
    const session = await auth.api.getSession({ headers: reqHeaders });
    if (session?.user?.id) {
      userId = session.user.id;
      ip = requestIp(reqHeaders);
    }
  } catch {
    // a failed session read counts as anonymous
  }

  // Signed-in reads only. The limiter fails open, so it never breaks the page.
  let reservation: ReadReservation | null = null;
  if (userId && queryOk) {
    const id = listRequestId({ query, filters, page, perPage });
    const decision = await reserveAccountRead({
      userId,
      ip,
      kind: "list",
      id,
      via: "search",
      rows: perPage,
      free: isFreeSearch({ page, perPage, filtered }),
    });
    if (!decision.allowed) {
      return <SearchNotice reason={decision.reason} />;
    }
    reservation = decision.reservation;
  }

  const search = queryOk ? searchContracts({ query, page, perPage, filters }) : null;
  if (search && reservation) {
    const held = reservation;
    // Registered as a promise before the search is awaited, so the reservation is settled even
    // when the client disconnects mid-request. A failed search refunds all of it. A free read
    // holds no rows and settles to its log line.
    after(
      search.then(
        (found) => settleAccountRead(held, found.items.length),
        () => settleAccountRead(held, 0),
      ),
    );
  }
  const results = search ? await search : { items: [], total: 0 };

  return (
    <div className="flex flex-col gap-4">
      <h3 className="text-sm">
        Pagina {page} din {formatNumber(results.total)} rezultate pentru <b>{query}</b>
      </h3>
      <div className="flex items-center gap-4 justify-between">
        <FilterDetails searchParams={searchParams} />
        <div className="flex gap-2">
          <CSVDownload items={results.items} />
          <PerPage total={perPage} />
        </div>
      </div>
      <div className="flex flex-col gap-4">
        {results.items.map((item) => (
          <ListItem key={item.id!} fields={item.fields} id={item.id!} index={item.index} />
        ))}
      </div>
      <Pagination
        page={page}
        hasPreviousPage={page > 1}
        hasNextPage={page * perPage < results.total && isDepthOk(page + 1, perPage)}
      />
    </div>
  );
}
