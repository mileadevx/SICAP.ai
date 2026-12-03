import { normalizeIndexes } from "@sicap/api";

export const DEFAULT_PER_PAGE = 20;
export const MAX_PER_PAGE = 100;
export const MAX_QUERY_LENGTH = 2000;
/** Deepest result a signed-in search or list can page to. Narrower filters reach the rest. */
export const SIGNED_IN_DEPTH = 200;
/** Pages a visitor who is not signed in can open in a search or a list. */
export const ANON_PAGES = 5;
/** Page size for a visitor who is not signed in, whatever `perPage` asks for. */
export const ANON_PAGE_SIZE = 20;

type ParamValue = string | string[] | number | undefined | null;

/** Returns the last value when a query key is repeated, otherwise the value itself. */
export function lastValue<T>(value: T | T[] | undefined): T | undefined {
  return Array.isArray(value) ? value.at(-1) : value;
}

function toInt(value: ParamValue): number | undefined {
  const single = lastValue(value as string | number | undefined | null);
  if (single === undefined || single === null || single === "") {
    return undefined;
  }
  const n = typeof single === "number" ? single : Number(single);
  return Number.isFinite(n) ? Math.trunc(n) : undefined;
}

/** Page size as an integer between 1 and 100, defaulting to 20. */
export function parsePerPage(value: ParamValue): number {
  const n = toInt(value);
  if (n === undefined) {
    return DEFAULT_PER_PAGE;
  }
  return Math.min(MAX_PER_PAGE, Math.max(1, n));
}

/** Page number as an integer of at least 1. */
export function parsePage(value: ParamValue): number {
  const n = toInt(value);
  return n === undefined ? 1 : Math.max(1, n);
}

/** True when the search text is within the supported length. */
export function isQueryLengthOk(query: string | undefined): boolean {
  return (query ?? "").length <= MAX_QUERY_LENGTH;
}

/** The page size a list is served at: the asked size when signed in, `ANON_PAGE_SIZE` otherwise. */
export function listPerPage(perPage: number, signedIn: boolean): number {
  return signedIn ? perPage : ANON_PAGE_SIZE;
}

/**
 * True when the page lies within what the viewer may open: the first `SIGNED_IN_DEPTH` results
 * when signed in, the first `ANON_PAGES` pages of `ANON_PAGE_SIZE` otherwise. Pass the page size
 * from `listPerPage`.
 */
export function isDepthOk(page: number, perPage: number, signedIn: boolean): boolean {
  if (signedIn) {
    return page * perPage <= SIGNED_IN_DEPTH;
  }
  return page <= ANON_PAGES && perPage <= ANON_PAGE_SIZE;
}

/** Pages of a plain search, at up to this page size, that do not use the daily allowance. */
export const FREE_SEARCH_PAGES = 5;
export const FREE_SEARCH_PAGE_SIZE = 20;

/**
 * True for a search that does not use the signed-in daily allowance: words only, one of the
 * first `FREE_SEARCH_PAGES` pages, at most `FREE_SEARCH_PAGE_SIZE` results a page.
 */
export function isFreeSearch(search: {
  page: number;
  perPage: number;
  filtered: boolean;
}): boolean {
  return (
    !search.filtered && search.page <= FREE_SEARCH_PAGES && search.perPage <= FREE_SEARCH_PAGE_SIZE
  );
}

/** True when any of the filter values is set. Blank strings do not count. */
export function hasFilterValue(values: readonly (string | undefined | null)[]): boolean {
  return values.some((value) => typeof value === "string" && value.trim() !== "");
}

/** Search keys that narrow the results when set to a non-blank value. */
export const SEARCH_FILTER_KEYS = [
  "dateFrom",
  "dateTo",
  "cpv",
  "valueFrom",
  "valueTo",
  "authority",
  "localityAuthority",
  "countyAuthority",
  "supplier",
  "localitySupplier",
  "countySupplier",
] as const;

type SearchFilterInput = Partial<
  Record<(typeof SEARCH_FILTER_KEYS)[number] | "euFunds" | "db", ParamValue>
>;

/**
 * True when a `/cauta` request narrows the results beyond the words: a non-blank filter value,
 * `euFunds=true`, or a `db` choice of fewer than all indexes. It decides both the sign-in
 * redirect and whether a signed-in search is counted.
 */
export function isFilteredSearch(params: SearchFilterInput): boolean {
  const db = params.db as string | string[] | undefined | null;
  return (
    lastValue(params.euFunds as string | string[] | undefined) === "true" ||
    normalizeIndexes(db).length < normalizeIndexes(undefined).length ||
    hasFilterValue(
      SEARCH_FILTER_KEYS.map((key) => lastValue(params[key] as string | string[] | undefined)),
    )
  );
}

const DISALLOWED_SEGMENT_CHARS = /['"<>]/;

/** True when the URL-decoded path segment contains a quote or an angle bracket. */
export function hasDisallowedSegmentChars(segment: string): boolean {
  let decoded = segment;
  try {
    decoded = decodeURIComponent(segment);
  } catch {
    // keep the raw segment when it is not valid percent-encoding
  }
  return DISALLOWED_SEGMENT_CHARS.test(decoded) || DISALLOWED_SEGMENT_CHARS.test(segment);
}
