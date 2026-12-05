import { integer, sqliteTable, text, index } from "drizzle-orm/sqlite-core";
import { drizzle } from "drizzle-orm/libsql";

import { env } from "@/lib/env";

export const db = drizzle({
  connection: {
    url: env.DATABASE_URL,
    authToken: env.DATABASE_AUTH_TOKEN,
  },
});

export const user = sqliteTable("user", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  email: text("email").notNull().unique(),
  emailVerified: integer("email_verified", { mode: "boolean" }).default(false).notNull(),
  image: text("image"),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
});

export const session = sqliteTable(
  "session",
  {
    id: text("id").primaryKey(),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
    token: text("token").notNull().unique(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
  },
  (t) => ({
    userIdIndex: index("session__user_id__idx").on(t.userId),
  }),
);

export const account = sqliteTable(
  "account",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id").notNull(),
    providerId: text("provider_id").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    accessToken: text("access_token"),
    refreshToken: text("refresh_token"),
    idToken: text("id_token"),
    accessTokenExpiresAt: integer("access_token_expires_at", { mode: "timestamp_ms" }),
    refreshTokenExpiresAt: integer("refresh_token_expires_at", { mode: "timestamp_ms" }),
    scope: text("scope"),
    password: text("password"),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => ({
    userIdIndex: index("account__user_id__idx").on(t.userId),
  }),
);

export const verification = sqliteTable(
  "verification",
  {
    id: text("id").primaryKey(),
    identifier: text("identifier").notNull(),
    value: text("value").notNull(),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => ({
    identifierIndex: index("verification__identifier__idx").on(t.identifier),
  }),
);

export const oauthApplication = sqliteTable(
  "oauth_application",
  {
    id: text("id").primaryKey(),
    name: text("name"),
    icon: text("icon"),
    metadata: text("metadata"),
    clientId: text("client_id").unique(),
    clientSecret: text("client_secret"),
    redirectUrls: text("redirect_urls"),
    type: text("type"),
    disabled: integer("disabled", { mode: "boolean" }).default(false),
    userId: text("user_id").references(() => user.id, { onDelete: "cascade" }),
    createdAt: integer("created_at", { mode: "timestamp_ms" }),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }),
  },
  (t) => ({
    userIdIndex: index("oauth_application__user_id__idx").on(t.userId),
  }),
);

export const oauthAccessToken = sqliteTable(
  "oauth_access_token",
  {
    id: text("id").primaryKey(),
    accessToken: text("access_token").unique(),
    refreshToken: text("refresh_token").unique(),
    accessTokenExpiresAt: integer("access_token_expires_at", { mode: "timestamp_ms" }),
    refreshTokenExpiresAt: integer("refresh_token_expires_at", { mode: "timestamp_ms" }),
    clientId: text("client_id").references(() => oauthApplication.clientId, {
      onDelete: "cascade",
    }),
    userId: text("user_id").references(() => user.id, { onDelete: "cascade" }),
    scopes: text("scopes"),
    createdAt: integer("created_at", { mode: "timestamp_ms" }),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }),
  },
  (t) => ({
    clientIdIndex: index("oauth_access_token__client_id__idx").on(t.clientId),
    userIdIndex: index("oauth_access_token__user_id__idx").on(t.userId),
  }),
);

export const oauthConsent = sqliteTable(
  "oauth_consent",
  {
    id: text("id").primaryKey(),
    clientId: text("client_id").references(() => oauthApplication.clientId, {
      onDelete: "cascade",
    }),
    userId: text("user_id").references(() => user.id, { onDelete: "cascade" }),
    scopes: text("scopes"),
    createdAt: integer("created_at", { mode: "timestamp_ms" }),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }),
    consentGiven: integer("consent_given", { mode: "boolean" }),
  },
  (t) => ({
    clientIdIndex: index("oauth_consent__client_id__idx").on(t.clientId),
    userIdIndex: index("oauth_consent__user_id__idx").on(t.userId),
  }),
);

export const mcpRateLimit = sqliteTable(
  "mcp_rate_limit",
  {
    id: text("id").primaryKey(), // `${userId}:${windowStart}`
    userId: text("user_id").notNull(),
    windowStart: integer("window_start").notNull(), // epoch minute
    count: integer("count").notNull().default(0),
  },
  (t) => ({
    userIdIndex: index("mcp_rate_limit__user_id__idx").on(t.userId),
  }),
);

// Per-account overrides for the signed-in limits, edited by hand (Drizzle Studio or SQL). A null
// column falls back to the default; 0 or less refuses everything that limit covers.
export const accountLimit = sqliteTable("account_limit", {
  userId: text("user_id")
    .primaryKey()
    .references(() => user.id, { onDelete: "cascade" }),
  blocked: integer("blocked", { mode: "boolean" }).notNull().default(false),
  dayRows: integer("day_rows"), // replaces the SEARCH_ROWS_DAY setting for this account
  listResults: integer("list_results"), // replaces the depth of one search or list
  contractsDay: integer("contracts_day"), // replaces the CONTRACTS_DAY setting for this account
  mcpDayCredits: integer("mcp_day_credits"), // replaces the MCP's credits a UTC day
  mcpMonthCredits: integer("mcp_month_credits"), // replaces the MCP's credits a UTC month
  mcpUntil: integer("mcp_until", { mode: "timestamp_ms" }), // the two MCP values end then
  note: text("note"),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }),
});

// One extra tranche of a limit, confirmed by the account on the limit screen. At most one per
// account, kind and Bucharest month: the id is `${userId}:${kind}:${month}`. It doubles the limit
// only on `day`, the Bucharest day it was made.
export const limitGrant = sqliteTable(
  "limit_grant",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(), // rows, depth or contracts
    month: integer("month").notNull(), // YYYYMM in Europe/Bucharest
    day: integer("day").notNull(), // YYYYMMDD in Europe/Bucharest
    scope: text("scope"), // depth only: the key of the one list the grant applies to
    createdAt: integer("created_at", { mode: "timestamp_ms" }),
  },
  (t) => ({
    userIdIndex: index("limit_grant__user_id__idx").on(t.userId),
  }),
);
