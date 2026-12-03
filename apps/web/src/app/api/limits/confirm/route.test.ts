import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => ({
  session: null as { user: { id: string } } | null,
  inserted: [] as Record<string, unknown>[],
  // What the insert returns: a row when it made the grant, none when it already existed.
  insertResult: [] as unknown[],
  insertFails: false,
  info: vi.fn(),
  error: vi.fn(),
}));

vi.mock("next-axiom", () => ({
  Logger: class {
    info = hoisted.info;
    error = hoisted.error;
    flush = async () => {};
  },
}));

vi.mock("@/lib/auth", () => ({
  auth: { api: { getSession: async () => hoisted.session } },
}));

vi.mock("@/db/schema", () => ({
  limitGrant: { id: "id" },
  db: {
    insert: () => ({
      values: (v: Record<string, unknown>) => {
        hoisted.inserted.push(v);
        return {
          onConflictDoNothing: () => ({
            returning: async () => {
              if (hoisted.insertFails) {
                throw new Error("db down");
              }
              return hoisted.insertResult;
            },
          }),
        };
      },
    }),
  },
}));

import { POST } from "./route";

const SAME_SITE = { origin: "https://sicap.ai", host: "sicap.ai", "sec-fetch-site": "same-origin" };

const post = (body: unknown, headers: Record<string, string> = SAME_SITE) =>
  POST({
    headers: new Headers(headers),
    json: async () => body,
  } as unknown as Request);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  // Still 30 November in UTC, already 00:30 on 1 December in Bucharest.
  vi.setSystemTime(new Date("2026-11-30T22:30:00Z"));
  hoisted.session = { user: { id: "u1" } };
  hoisted.inserted.length = 0;
  hoisted.insertResult = [{ id: "x" }];
  hoisted.insertFails = false;
  hoisted.info.mockClear();
  hoisted.error.mockClear();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("POST /api/limits/confirm", () => {
  it("rejects a cross-site post before reading the session", async () => {
    const res = await post({ kind: "rows" }, { origin: "https://evil.example", host: "sicap.ai" });
    expect(res.status).toBe(403);
    const noOrigin = await post({ kind: "rows" }, { host: "sicap.ai" });
    expect(noOrigin.status).toBe(403);
    expect(hoisted.inserted).toEqual([]);
  });

  it("requires a session", async () => {
    hoisted.session = null;
    const res = await post({ kind: "rows" });
    expect(res.status).toBe(401);
    expect(hoisted.inserted).toEqual([]);
  });

  it("validates the kind and the scope", async () => {
    for (const body of [{ kind: "x" }, { kind: "depth" }, { kind: "rows", scope: "ab" }, null]) {
      expect((await post(body)).status).toBe(400);
    }
    expect(hoisted.inserted).toEqual([]);
  });

  it("records the grant for the Bucharest day and month and logs it", async () => {
    const res = await post({ kind: "rows" });
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ granted: true });
    expect(hoisted.inserted).toEqual([
      {
        id: "u1:rows:202612",
        userId: "u1",
        kind: "rows",
        month: 202612,
        day: 20261201,
        scope: null,
        createdAt: new Date("2026-11-30T22:30:00Z"),
      },
    ]);
    expect(hoisted.info).toHaveBeenCalledWith(
      "limit_grant site=sicap.ai userId=u1 kind=rows granted=true",
    );
  });

  it("keeps the list key of a depth grant", async () => {
    await post({ kind: "depth", scope: "aaaabbbbccccdddd" });
    expect(hoisted.inserted[0]).toMatchObject({
      id: "u1:depth:202612",
      kind: "depth",
      scope: "aaaabbbbccccdddd",
    });
  });

  it("grants once a month: a second confirmation answers granted false", async () => {
    hoisted.insertResult = [];
    const res = await post({ kind: "contracts" });
    await expect(res.json()).resolves.toEqual({ granted: false });
    expect(hoisted.info).toHaveBeenCalledWith(
      "limit_grant site=sicap.ai userId=u1 kind=contracts granted=false",
    );
  });

  it("answers 503 on a database error", async () => {
    hoisted.insertFails = true;
    const res = await post({ kind: "rows" });
    expect(res.status).toBe(503);
    expect(hoisted.error).toHaveBeenCalledWith("account_read.failed", { message: "db down" });
  });
});
