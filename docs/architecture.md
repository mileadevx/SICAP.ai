# Architecture deep dives

Detailed mechanics that don't belong in the scannable `CLAUDE.md`. Link here from there.

## MCP Server

Lets authenticated users query the procurement data from Claude (claude.ai, Desktop, Code) and other MCP-capable agents (Cursor, VS Code) via an OAuth-authenticated, remote MCP server hosted inside the Next.js app. The data is public; auth exists for one-click distribution, per-user identity, rate limiting, and usage analytics.

Design spec: `docs/superpowers/specs/2026-05-26-mcp-server-design.md`. Implementation plan: `docs/superpowers/plans/2026-05-26-mcp-server.md`.

### How it fits together

```
Claude / agent
  │  discover  → GET /.well-known/oauth-authorization-server   (oAuthDiscoveryMetadata)
  │            → GET /.well-known/oauth-protected-resource     (oAuthProtectedResourceMetadata)
  │  register  → Dynamic Client Registration (open) → oauthApplication row
  │  authorize → /autentificare (Google) → /oauth/consent → code
  │  token     → access + refresh tokens (oauthAccessToken)
  │  call      → POST /api/mcp  (Authorization: Bearer <token>)
  ▼
withMcpAuth(auth, (req, session) => createMcpHandler(...)(req))   // session = { userId, scopes, accessToken }
  ▼
enforceRateLimit(userId, maxCredits) → tool handler → packages/api fn → Elasticsearch → chargeCredits(userId, reservation, n)
  ▼
compact JSON  +  Axiom "mcp.tool" event { userId, tool, query, n, credits, latencyMs, status }
```

### Auth

`apps/web/src/lib/auth.ts` enables the Better Auth `mcp` plugin (`loginPage: "/autentificare"`, `oidcConfig.consentPage: "/oauth/consent"`). This turns the app into an OAuth 2.0 provider with open Dynamic Client Registration. The three OAuth tables (`oauthApplication`, `oauthAccessToken`, `oauthConsent`) are registered in the drizzle adapter `schema` and were generated from `@better-auth/cli generate` (authoritative field names for the installed version).

A `hooks.before` in `auth.ts` shapes the flow: `/mcp/authorize` always runs with `prompt=consent`, so every authorization shows the consent screen, and `/mcp/register` and `/mcp/authorize` accept only redirect URIs that parse as a single `https:`, `http:`, `claude:` or `cursor:` URL (`lib/auth-checks.ts`; add a scheme there when a new client needs one). `/mcp/token` redeems a code only after consent was given, and `/oauth2/consent` takes the `consent_code` from the request body for the signed-in user who started the request. Better Auth endpoints the app never calls are listed in `disabledPaths`; in-process `auth.api.*` calls are unaffected.

### Transport & files

Self-hosted via Docker (long-lived Node), so the server uses the stateless **Streamable HTTP** transport — no Redis.

| Path | File | Purpose |
|------|------|---------|
| `POST /api/mcp` (+ `[transport]`) | `apps/web/src/app/api/[transport]/route.ts` | `withMcpAuth` + `createMcpHandler` (`mcp-handler`), `basePath: "/api"`; exports `GET/POST/DELETE` |
| `/.well-known/oauth-authorization-server` | `apps/web/src/app/.well-known/.../route.ts` | `oAuthDiscoveryMetadata(auth)` |
| `/.well-known/oauth-protected-resource` | `apps/web/src/app/.well-known/.../route.ts` | `oAuthProtectedResourceMetadata(auth)` |
| `/oauth/consent` | `apps/web/src/app/(main)/oauth/consent/` | Styled consent screen; shows the client name, redirect host and scopes of the pending request stored under `consent_code`, and posts `{ accept, consent_code }` to `/api/auth/oauth2/consent` |
| `/mcp` | `apps/web/src/app/(main)/mcp/page.tsx` | Public connector docs + setup snippets |
| helpers | `apps/web/src/lib/mcp/` | `format.ts` (compact projection), `index-map.ts` (ES index ↔ slug), `contracts.ts` (dispatch), `rate-limit.ts` |

### Tools (read-only)

All wrap `packages/api`. Results are compact JSON; `search_contracts` returns ≤50 rows (default 10) projected to `{ id, type, object, authority, supplier, value, date, cpv, url }` + `totalCount`; detail tools return the full document.

| Tool | Backing fn(s) |
|------|---------------|
| `search_contracts` | `searchContracts` |
| `get_contract` | `getContractLicitatii` / `getContractAchizitii` / `getContractAchizitiiOffline` (via `getContractBySlug`) |
| `get_company` | `getCompanyByNationalId` + `getCompanyTopAuthorities` |
| `get_authority` | `getAuthorityByNationalId` + `getAuthorityTopSuppliers` |
| `get_locality_stats` | `getLocalityStats` + top authorities/companies/CPV |
| `get_totals` | `getTotal` |

The dataset discriminator is the slug `licitatii | achizitii | achizitii-offline`. `IndexName` from `@sicap/api` is the **raw ES index name**, so the route maps index → slug (`indexToSlug`) for output and slug → index (`slugToIndex`) for the `db` filter, reusing the app's `databases` table in `@/utils`.

### Rate limiting & telemetry

`lib/mcp/rate-limit.ts` limits each user in three windows on `mcp_rate_limit`: 60 calls per minute, 100 credits per UTC day and 1,000 credits per UTC month. A credit is one contract returned, with a minimum of one per call (`creditsFor`), the unit https://api.sicap.ai/pricing sells. `search_contracts` costs one credit per row. `get_company` and `get_authority` cost one credit per contract in the profile's `items` (up to 20). `get_contract`, `get_locality_stats` and `get_totals` cost one. The default allowances, `DEFAULT_MCP_ALLOWANCE` in that file, equal the free API plan. An account can have its own (see below).

`enforceRateLimit(userId, maxCredits)` runs before the tool with the most the call can cost (`clampPerPage(perPage)` for a search, 20 for `get_company` and `get_authority`, 1 otherwise). The day row (`${userId}:c:d:${day}`) and the month row (`${userId}:c:m:${year * 12 + month}`) hold settled credits only. Credits of calls still running are held in a per-minute row (`${userId}:c:h:${minute}`). One `db.batch` adds one to the minute row (`${userId}:${minute}`), adds the hold, and reads the hold of the minute before and the day and month rows. The adds are `INSERT ... ON CONFLICT DO UPDATE ... RETURNING` upserts, so parallel calls see each other. The call is rejected in this order: month used up, day used up, more than 60 calls this minute, then `busy` when the settled credits plus the holds of other calls reach the day or month allowance. Otherwise it passes, so an account can end a window at most one response over (49 credits). A rejected call drops its hold and charges nothing, so retries do not use up the month.

After the tool returns, `chargeCredits` adds the real cost to the day and month rows and drops the hold. If the tool throws, the route drops the hold with `releaseCredits` and logs `mcp.release_failed` if that write fails. A failed drop after a rejection is not logged. Either way the hold stops counting within two minutes. Charges go to the day and month of the call's start, and the reset times in the messages are computed from the same timestamp. A hold that is never dropped (a process killed mid-call) stops counting after two minutes, because only the current and the previous minute's hold rows are read.

`busy` is a transient rejection, not a used-up allowance: its message and `instructions` ask the agent to wait 3 seconds and retry, one call at a time, and do not mention the API plans. It depends on what other calls hold, not on how close the account is to the limit: a search holds its full `perPage` until it returns, so on a fresh account the third of three parallel 50-row searches gets `busy` while the first two run. With the default `perPage` of 10, ten can run at once.

This is an approximation of the public API's credit ledger, not a shared wallet. A paid API plan does not raise the MCP allowance by itself: the allowance comes from `getMcpAllowance` only. The `${userId}:d:${day}` rows from the earlier 500 calls a day limit are no longer read. The day, month and minute messages are in Romanian and print the account's own figures. On the default allowance, the day and month messages add that the MCP does not take an API subscription's limits by itself and that a subscriber can write to contact@sicap.ai. Better Auth's own limiter can't see MCP-adapter traffic, so tools enforce this directly. Each call logs an Axiom `mcp.tool` event with `userId`, `tool`, args (incl. query text), `n`, `credits`, `limitReached` (set on the call that uses up a day or month), `latencyMs`, and `status` (`ok` / `rate_limited` / `error`).

Tool failures return an MCP tool error (`isError: true`) with the same `{ error }` JSON text; rate-limit errors also carry `retryAfter` in seconds. They also carry `instructions`, English text from `limitInstructions` written for the calling agent: for the day and month windows it says to stop calling and to tell the user the allowance, with the account's figures, is used up and when it resets. On the default allowance it adds the same note about API subscriptions and the paid plans at https://api.sicap.ai/pricing. For the minute and `busy` rejections it only says how long to wait. The successful call whose charge crosses an allowance gets the day or month text as a second content block (`chargeCredits` reports the window in `reached`, on that one call only, from the settled counters), so the user hears about it even if the agent makes no further call. An expired access token gets the same 401 and `WWW-Authenticate` response as a missing one, so clients refresh the token. Signed-in `/cauta` results and MCP tool calls write one `account_read` usage log line each (`lib/account-limit.ts` for search, `lib/account-read.ts` for MCP), with per-account read counters for the Bucharest calendar day and a ten-minute window kept in `mcp_rate_limit`. The site's reads count under `${userId}:r:d:${day}` and `${userId}:r:t:${bucket}`, and signed-in search enforces limits on them (see [Signed-in search limits](#signed-in-search-limits)). MCP reads count under `${userId}:m:d:${day}` and `${userId}:m:t:${bucket}`, are logged only, and use none of the site's allowance: `nDay` in a `kind=mcp` line is the account's MCP rows that day.

### MCP allowance per account

`getMcpAllowance(userId)` in `lib/mcp/allowance.ts` is the one place the MCP learns an account's day and month credits. The route calls it before `enforceRateLimit` and passes the result through: the limiter, the reservation, `chargeCredits`, `RateLimitError` and `limitInstructions` all use the account's figures. Today it reads `mcp_day_credits`, `mcp_month_credits` and `mcp_until` from the account's `account_limit` row. No row, a null column or a past `mcp_until` gives the defaults (100 and 1,000). A read that fails gives the defaults and logs `mcp.allowance_failed`, so a database error never hands out more than the free allowance.

A bad hand edit never gives more than was meant. SQLite keeps text that does not look like a number as text, so `'1,000'` in a figure comes back as a string: a figure that is not a finite number gives the default for that column, and one that is not an integer is rounded down. A `mcp_until` that cannot be read as a date counts as ended, so the account is back on 100 and 1,000. Each read logs `mcp.allowance_invalid` with the account id and the names of the unreadable columns, and `mcp.allowance_lapsed` with the account id when a row has figures and its `mcp_until` has passed, which also catches a date typed in seconds. Neither log carries a value. A day or month of 0 or less refuses every call with a plain message: no figure, no reset time, no `retryAfter`, and nothing about plans.

The counters stay the MCP's own: an account with its API plan's figures here has that allowance on the API and the same again on the MCP. Nothing is shared with or taken from the API account.

The values are set by hand, only by someone with database access. An account cannot set them. Match the account by an address that is verified on both sides, and give the subscription's period end as `mcp_until` so a cancelled plan does not keep the allowance. Write the figures as plain integers with no separators (`20000`, never `20.000` or `20,000`: SQLite reads `20.000` as 20) and the date as `unixepoch('2027-01-31') * 1000`:

```sql
-- find the account; go on only if email_verified is 1
SELECT id, email, email_verified FROM user WHERE email = '<address>' COLLATE NOCASE;

-- give it the Professional plan's figures until the end of its paid period
INSERT INTO account_limit (user_id, mcp_day_credits, mcp_month_credits, mcp_until, note, updated_at)
VALUES ('<user id>', 1000, 20000, unixepoch('<period end, YYYY-MM-DD>') * 1000,
  'API Professional on the MCP', unixepoch() * 1000)
ON CONFLICT (user_id) DO UPDATE SET mcp_day_credits = excluded.mcp_day_credits,
  mcp_month_credits = excluded.mcp_month_credits, mcp_until = excluded.mcp_until,
  note = excluded.note, updated_at = excluded.updated_at;

-- back to the defaults
UPDATE account_limit SET mcp_day_credits = NULL, mcp_month_credits = NULL, mcp_until = NULL,
  updated_at = unixepoch() * 1000
WHERE user_id = '<user id>';
```

The API plans today: Starter 200 a day and 3,000 a month, Professional 1,000 and 20,000, Professional Plus 5,000 and 100,000 (`convex/config/pricing.ts` in `sicap-pro/public-api`). A new value applies from the account's next tool call.

Rollout: apply migration `0004` (`pnpm db:migrate`) before the deploy. It adds the three nullable columns to `account_limit`. The other order is safe too: until the migration runs, every MCP call gets the defaults and logs `mcp.allowance_failed`.

### Gotchas

- **BotID:** `next.config.ts` wraps the app in `withBotId`, but it only blocks where code calls `checkBot()`. The MCP route deliberately does **not** call it — MCP clients are bots and must not be blocked.
- **`mcp-handler`, not `@vercel/mcp-adapter`:** the latter is now a deprecated empty stub; the live package is `mcp-handler` (same `createMcpHandler` API).
- **tsc OOM:** the MCP SDK's generic `server.tool()` overloads trigger TS2589 ("type instantiation excessively deep") and exhaust tsc's heap. The route registers tools through a minimal local `McpToolServer` interface (generic over the handler's `Args`) so the compiler skips that inference; Zod still validates inputs at runtime.
- **Migrations:** `0001_woozy_mauler.sql` (the OAuth + rate-limit tables) must be applied with `pnpm db:migrate` against the target database. It is additive only.

## Search and page inputs

`apps/web/src/utils/params.ts` holds the shared parsing for URL input. Page size is an integer from 1 to 100 (default 20, matching the largest option in `components/per-page.tsx`) on `/cauta` and on the company and authority lists; the MCP tools keep their own cap of 50 (`clampPerPage`). A repeated query key is read as its last value. `db` is a list by design: `normalizeIndexes` in `packages/api/src/es/search-contracts.ts` splits it on commas, keeps the three search indexes and falls back to all three when none is given. A visitor who is not signed in always gets pages of 20 (`ANON_PAGE_SIZE`, applied by `listPerPage`) and no page-size selector. A search text longer than 2,000 characters returns no results without querying Elasticsearch. Entity and contract pages answer not-found for an id segment that contains a quote or an angle bracket; ids are otherwise free-form (`RO` prefixes, foreign ids with dots, hyphens and parentheses all occur).

## Signed-in search limits

`lib/account-limit.ts` caps the search rows a signed-in account reads on `/cauta` and on the paged lists (see [List pages](#list-pages)) in one Bucharest calendar day. A row is one search result returned. Anonymous requests run no limiter query.

Not every page uses the allowance. A plain search (words only) is free on its first 5 pages at up to 20 results a page (`isFreeSearch` in `utils/params.ts`). A search is counted when it has a filter, when the page is 6 or later, or when the page size is above 20. A filter is any of the date, value, CPV, authority, supplier, locality and county fields with a non-blank value, the EU funds switch, or a choice of fewer than all indexes (`isFilteredSearch` in `utils/params.ts`). The same function sends a visitor who is not signed in from a filtered `/cauta` to `/autentificare`. A counted page asked for again by the same account within five minutes (`REPEAT_MS`) is served without being counted again.

The daily allowance is the `SEARCH_ROWS_DAY` server setting, a positive whole number. Its value is kept in the hosting settings and is not written in this repository. With the setting absent, or set to anything that is not a positive whole number, there is no daily limit: reads are still counted and logged, and blocked accounts are still refused. The setting is read on every request (`dayRowsSetting`), outside `lib/env.ts`, so a mistyped value never fails a build.

Paging depth depends on the viewer (`isDepthOk` in `utils/params.ts`). A signed-in account sees the first 200 results of a search or a list (`SIGNED_IN_DEPTH`, `page * perPage <= 200`). A visitor who is not signed in sees 5 pages of 20 (`ANON_PAGES`, `ANON_PAGE_SIZE`). An account's own `list_results` replaces the 200 (see [Per-account overrides](#per-account-overrides)). A deeper page runs no query and renders something in place of the list: the sign-in notice with a link to `/autentificare` for a visitor, the [limit screen](#limit-screen-and-monthly-confirmation) for an account. The next-page link stays visible whenever more results exist (`page * perPage < total`), so the notice is what a reader meets at the cap.

`lib/list-access.ts` holds the shared entry point, `listAccess`, used by `SearchList` and the paged lists. It parses `p` and `perPage`, skips the session read when the request carries no session cookie, applies the depth check, and for a signed-in account calls `reserveAccountRead` with `rows: perPage`, `free` and `depth` (the deepest result of the page and the list key) before the Elasticsearch query. A signed-in page past 200 results first goes through `checkDepth` in `lib/limit-grant.ts`, one batch that reads the `account_limit` row and the account's depth grant for the month; on a database error the default 200 applies. `listAccess` returns the page, the page size, whether the viewer is signed in, the `SearchNotice` reason (`blocked` or `signin`) or null, the limit screen data or null, and a `settle` hook the caller passes the query promise to.

- A counted read runs one `db.batch`. It deletes the account's page marks older than five minutes, inserts a mark for this page (`${userId}:p:${id}`, owner `${userId}:p`, `window_start` the time in milliseconds, `count` a random token of the request, `id` the `listRequestId` hash of the query, filters, page and page size), adds `perPage` to the account's day row and ten-minute bucket row (`${userId}:r:d:${day}`, `${userId}:r:t:${bucket}`) only when the mark carries this request's token, reads the previous bucket, reads the account's `account_limit` row and reads its `rows` and `depth` grants for the month from `limit_grant` (by primary key). When the mark already existed the request is a repeat: it holds no rows. A repeat is denied only while the day counter is a full page past the allowance, the state a parallel request for the same new page leaves behind between counting it and being denied.
- A free read runs one batch of reads: the three counters, the `account_limit` row and the two grants. It writes nothing.

The request is denied when the account is blocked (`blocked`), free or not, when the page is deeper than the account's `list_results` (`depth`, free or not), or when a counted read finds the day counter already at the allowance before this request (`day`). The allowance is `day_rows`, else `SEARCH_ROWS_DAY`, doubled on the day of a `rows` grant. Parallel requests see each other through the upserts, and an account ends a day at most one page over. The ten-minute figure is logged as `n10m` and is not limited. A denied request refunds its rows and removes its page mark. A `blocked` or `day` denial logs one `account_read` line with `n=0`, `threshold=<reason>` and `action=block`; a `depth` denial logs nothing, like the depth check in `listAccess`. A block renders `SearchNotice` in place of the results; `day` and `depth` render the limit screen. An allowed request runs the search, then `settleAccountRead` refunds the held rows minus the rows returned and, when rows came back, logs the usual line with `threshold=-` and `action=log`, or `action=free` for a free read or a repeat. `nDay` and `n10m` in the line are counted rows. A search that throws or returns nothing refunds the whole reservation and removes the page mark. The settle is passed to `after` as a promise before the search is awaited, so it also runs when the client disconnects mid-request.

### List pages

The paged lists on `/licitatii/[slug]/[id]`, `/achizitii/[slug]/[id]`, `/achizitii-offline/[slug]/[id]`, `/firma/[nationalId]` and `/autoritate/[nationalId]` go through `listAccess` like `/cauta`, with `via=page` and `kind=list`, and use the same daily counter. A list has no filters, so pages 1 to 5 at up to 20 results are free and later or larger pages are counted. The request id is the `listRequestId` hash of an empty query, a `list` key naming the route and its id (for example `firma/123`; the offline list adds `isFiscal`), the page and the page size. Past the depth, or when the limiter refuses the read, the notice or the limit screen replaces the whole component, including the profile header, the chart and, on `/firma` and `/autoritate`, the profile data above the list. `generateMetadata` on these pages runs its own first-page query and is not limited.

MCP reads are counted apart (`recordAccountRead`, keys `:m:`), so they use none of this allowance. MCP has its own limits, described under the MCP server.

The limiter fails open. Any database error, including a missing `account_limit` table, lets the search through and logs `account_read.failed`.

### Per-account overrides

`account_limit` holds one optional row per account, edited by hand. A null column falls back to the default.

- `blocked` refuses every search and list for the account. It does not apply to contract pages, and the account keeps its MCP allowance.
- `day_rows` replaces `SEARCH_ROWS_DAY` for the account, and applies even with no setting.
- `list_results` replaces the depth of 200 results for one search or list.
- `contracts_day` replaces `CONTRACTS_DAY` for the account, and applies even with no setting.
- `mcp_day_credits` and `mcp_month_credits` replace the MCP's 100 credits a UTC day and 1,000 a UTC month for the account. `mcp_until` (epoch ms) ends both: from that instant the account is back on the defaults. Null means no end. Plain integers with no separators, and `unixepoch('2027-01-31') * 1000` for the date. See [MCP allowance per account](#mcp-allowance-per-account).
- `note` and `updated_at` are for the person editing the row.

A value of 0 or less in `day_rows`, `list_results`, `contracts_day`, `mcp_day_credits` or `mcp_month_credits` refuses everything that limit covers, and a monthly confirmation does not lift it (twice 0 is 0). This is unlike the settings, where 0 means no limit. Leave a column null to fall back to the default. Edit rows in Drizzle Studio or with SQL:

```sql
-- block an account
INSERT INTO account_limit (user_id, blocked, note, updated_at)
VALUES ('<user id>', 1, 'manual block', unixepoch() * 1000)
ON CONFLICT (user_id) DO UPDATE SET blocked = 1, note = excluded.note, updated_at = excluded.updated_at;

-- give an account its own daily rows, depth and daily contracts
INSERT INTO account_limit (user_id, day_rows, list_results, contracts_day, note, updated_at)
VALUES ('<user id>', <rows per day>, <results per list>, <contracts per day>, 'research project',
  unixepoch() * 1000)
ON CONFLICT (user_id) DO UPDATE SET day_rows = excluded.day_rows,
  list_results = excluded.list_results, contracts_day = excluded.contracts_day,
  note = excluded.note, updated_at = excluded.updated_at;

-- back to the defaults for one limit
UPDATE account_limit SET list_results = NULL, updated_at = unixepoch() * 1000
WHERE user_id = '<user id>';
```

Rollout: add `SEARCH_ROWS_DAY` to the hosting settings before the deploy. Without it nothing but the block flag and the per-account values is enforced.

## Signed-in contract page limit

`lib/contract-limit.ts` caps how many different contracts a signed-in account opens in one Bucharest calendar day on the three contract pages (`/licitatii/contract/[id]`, `/achizitii/contract/[id]`, `/achizitii-offline/contract/[id]`). The allowance is the account's `contracts_day` override, else the `CONTRACTS_DAY` server setting, read like `SEARCH_ROWS_DAY`: its value is kept in the hosting settings only, and with no usable value there is no limit and views are only counted. Anonymous requests are not counted and not limited here.

Each page wraps its content in `ContractGate` (`components/contract-gate.tsx`). The gate skips requests with no session cookie, reads the session, and calls `reserveContractView`. One `db.batch` deletes the account's contract marks from earlier days, inserts a mark for this contract (`${userId}:v:${day}:${hash}`, owner `${userId}:v`, `window_start` the day, `count` a random token of the request, `hash` the first 24 hex characters of SHA-256 over `<index>:<id>`), adds one to the day counter (`${userId}:v:d:${day}`) only when the mark carries this request's token, and reads the `account_limit` row and the account's `contracts` grant for the month. A grant made today doubles the allowance. A contract already marked today is shown again without being counted, also at the limit. It is refused only while the counter is past the allowance, the state a parallel request for the same new contract leaves behind between counting it and being refused. A new contract is refused when the counter was already at the allowance: the count and the mark are taken back, the [limit screen](#limit-screen-and-monthly-confirmation) is rendered in place of the contract, and the log line is `account_read ... kind=contract id=<index>:<id> n=0 via=page ... threshold=contracts action=block`. A counted view logs `n=1` with `nDay` the number of different contracts opened that day. Repeat views log nothing. The line is written in `after`.

The gate runs when the page content renders. A full page load and a client-side navigation each count once; a router prefetch does not render the content, so it is not counted and returns no contract. A contract id that does not exist is counted like any other. The limiter fails open: a database error shows the contract and logs `account_read.failed`. `account_limit.blocked` does not apply to contract pages.

Rollout: add `CONTRACTS_DAY` to the hosting settings before the deploy.

## Limit screen and monthly confirmation

`LimitScreen` (`components/limit-screen.tsx`) replaces the content when an account reaches its daily rows (`kind: "rows"`), the depth of a search or list (`depth`) or its daily contracts (`contracts`). It is the same screen for the three, rendered by `SearchList`, the five list components and `ContractGate` from the first display. It names the limit that was reached and never shows a limit value. For rows and contracts it says the limit resets tomorrow at 00:00, Romanian time; depth does not reset daily. It links to the API pricing page (`PRICING_URL` in `lib/pricing.ts`) and carries a short contact form. A block and the sign-in prompt keep `SearchNotice`.

The limiters return what the screen needs as `LimitReached` (`lib/limit-screen.ts`): `kind`, `confirmable` and, for depth, `scope`, the list key. The key is `listRequestId` over the query and filters with page and page size set to 0, so it is the same for every page of one list.

Once per kind and Bucharest calendar month an account can confirm, with one button, that it is not a robot and does not use the data commercially. There is no CAPTCHA. The button posts `{ kind, scope }` to `POST /api/limits/confirm`, which inserts a `limit_grant` row with the id `${userId}:${kind}:${month}` (`month` YYYYMM, `day` YYYYMMDD, both in Europe/Bucharest) and `ON CONFLICT DO NOTHING`, answers `{ granted }`, and logs `limit_grant site=sicap.ai userId=<id> kind=<kind> granted=<true|false>`. The page then refreshes its route, and the request that was refused runs again. A grant gives one extra tranche equal to the account's own limit on the day it was made:

- `rows` doubles the daily rows allowance for that day.
- `contracts` doubles the daily contracts allowance for that day.
- `depth` lets the one list named by `scope` page to twice the account's depth for that day. One depth grant per month covers one list, not one per list.

The three kinds are independent. `confirmable` is true while no grant of that kind exists for the account this month; after that the screen says the button returns on the 1st of next month. For depth it is also false when the page asked for lies beyond twice the account's depth (`depthReached` in `lib/limit-grant.ts`): a grant could not open that page, so the button is not offered and the month's confirmation is kept. A limit with no value never denies, so it never needs a grant. The limiters read the grant in the batch they already run, by primary key. On a database error the rows and contracts limiters let the request through, and the depth check falls back to 200 results and keeps the button on offer.

The route requires a session (401), takes `kind` among `rows`, `depth` and `contracts`, and takes `scope` only for depth, as 16 hex characters (400 otherwise).

The contact form posts `{ kind, purpose, message }` to `POST /api/limits/contact`: `purpose` is `press` (press, NGO or research) or `business`, and `message` is required, at most 2,000 characters after trimming. The route requires a session and allows three submissions per account and Bucharest day, counted in `mcp_rate_limit` under `${userId}:f:d:${day}` (429 past that). The route always logs the submission: the line `limit_contact site=sicap.ai userId=<id> kind=<kind> purpose=<purpose> length=<characters>` carries no text, and the message travels in the separate `userSubmittedMessage` field of the same Axiom event. Treat that field as untrusted input. When the `LIMIT_CONTACT_EMAIL` setting and `LISTMONK_API_KEY` are both present, the route also mails the submission to that address after the response (`sendLimitContact` in `lib/listmonk.ts`, Listmonk's transactional API, template `limitContact`). The address must be an enabled subscriber in Listmonk. The mail carries the account's name, e-mail and id, the kind, the purpose and the message as template data, and the account's e-mail as `Reply-To`, so a reply goes to the sender. A second line, `limit_contact_mail site=sicap.ai userId=<id> sent=<true|false>`, says whether Listmonk accepted it; on `sent=false` the log line is the record, and the account's e-mail is in the `user` table under `userId`.

Both routes refuse cross-site posts with 403 (`isSameOrigin` in `lib/limit-screen.ts`): the `Origin` header must be present and its host must equal the `Host` or `X-Forwarded-Host` of the request, and a `Sec-Fetch-Site` other than `same-origin` is refused. The Better Auth session cookie is `SameSite=Lax`, which already keeps it off a cross-site `fetch` POST; the origin check does not depend on that.

Rollout: apply migration `0003` (`pnpm db:migrate`) before the deploy. It creates `limit_grant`, adds `list_results` and `contracts_day` to `account_limit` and drops the unused `ten_min_rows`. Code from before this change reads only columns that remain, so the migration can go first.

## OG images

`/og/[id]/[token]?title=` renders the social preview image. The token is an HMAC over `{ id, title }` with `OG_SECRET` (`apps/web/src/utils/og.ts`), so the image shows only the title the page was built with. Tokens issued before the title was part of the signature cover the id alone; they still resolve and render a generic site title.

## harta-firmelor.ro links

sicap.ai and [harta-firmelor.ro](https://harta-firmelor.ro) share an owner and the ONRC data. sicap links out to harta on purpose, with plain anchors that carry link equity (issue #82, harta#1176). The rules:

- `apps/web/src/lib/harta-firmelor.ts` owns the origin and the URL builders. `isEmbeddableCui` gates everything: a bare 4 to 10 digit CUI gets a link, anything else (consortium ids, legacy ids) gets nothing, because harta answers 404 for those.
- `components/harta-firmelor-link.tsx` is the one anchor to `https://harta-firmelor.ro/firma/<cui>`, rendered in server HTML. `rel="noopener"` only. Never add `nofollow` or `sponsored`.
- Both firm pages render it. `/firma/[nationalId]` gets it under the framed card (`harta-firmelor-card.tsx`), and `/achizitii/firma/[id]` (`company-achizitii.tsx`, the URL the sitemap advertises and search engines rank) gets it without the frame, plus a link to `/firma/<cui>`. That route's `[id]` is e-licitatie's supplier entityId, not a CUI, so both links come from `supplier.numericFiscalNumber` in the query result.
- The framed card loads harta's `/embed/.../bare` variant, which harta serves `noindex, nofollow`. That is why the anchor lives outside the frame. The card stays on the company page only; `harta-firmelor-isolation.test.ts` greps the import graph and the JSX to keep it off the authority page and pins the anchor rules above.
- The footer links the harta home through `HARTA_FIRMELOR_ORIGIN`, and `/despre` carries one sentence with the same link.
- No link to harta's `/adresa/...` pages yet: that URL ends in harta's `address_key`, which sicap's ONRC index does not carry.
