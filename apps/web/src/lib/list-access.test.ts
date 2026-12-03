import { beforeEach, describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => ({
  cookie: null as string | null,
  session: null as { user: { id: string } } | null,
  sessionFails: false,
  getSession: vi.fn(),
  reserve: vi.fn(),
  checkDepth: vi.fn(),
  settle: vi.fn(async () => {}),
  after: vi.fn(),
}));

vi.mock("next/headers", () => ({
  headers: async () => ({
    get: (name: string) => {
      if (name === "cookie") {
        return hoisted.cookie;
      }
      return name === "x-real-ip" ? "81.196.28.146" : null;
    },
  }),
}));

vi.mock("next/server", () => ({ after: hoisted.after }));

vi.mock("@/lib/auth", () => ({ auth: { api: { getSession: hoisted.getSession } } }));

vi.mock("@/lib/account-limit", () => ({
  reserveAccountRead: hoisted.reserve,
  settleAccountRead: hoisted.settle,
}));

vi.mock("@/lib/limit-grant", () => ({ checkDepth: hoisted.checkDepth }));

// The real module opens the database; only its pure helpers are needed here.
vi.mock("@/lib/account-read", () => ({
  listRequestId: (parts: { filters: unknown; page: number; perPage: number }) =>
    `${JSON.stringify(parts.filters)}#${parts.page}x${parts.perPage}`,
  requestIp: (h: { get(name: string): string | null }) => h.get("x-real-ip") ?? "",
}));

import { type ListAccessInput, listAccess } from "./list-access";

const RESERVATION = { held: 20 };
const SCOPE = '{"list":"firma/123"}#0x0';
const DEPTH = { kind: "depth", confirmable: true, scope: SCOPE };

const list = (over: Partial<ListAccessInput> = {}): ListAccessInput => ({
  page: "1",
  perPage: "20",
  filtered: false,
  via: "page",
  request: { query: "", filters: { list: "firma/123" } },
  ...over,
});

const signIn = () => {
  hoisted.cookie = "__Secure-better-auth.session_token=abc";
  hoisted.session = { user: { id: "u1" } };
};

beforeEach(() => {
  hoisted.cookie = null;
  hoisted.session = null;
  hoisted.sessionFails = false;
  hoisted.getSession.mockReset().mockImplementation(async () => {
    if (hoisted.sessionFails) {
      throw new Error("db down");
    }
    return hoisted.session;
  });
  hoisted.reserve
    .mockReset()
    .mockResolvedValue({ allowed: true, reservation: RESERVATION } as never);
  hoisted.checkDepth.mockReset().mockResolvedValue(DEPTH);
  hoisted.settle.mockClear();
  hoisted.after.mockReset();
});

describe("listAccess, not signed in", () => {
  it("reads no session and runs no limiter without a session cookie", async () => {
    const access = await listAccess(list({ page: "5", perPage: "100" }));
    expect(hoisted.getSession).not.toHaveBeenCalled();
    expect(hoisted.reserve).not.toHaveBeenCalled();
    expect(access).toMatchObject({
      page: 5,
      perPage: 20,
      signedIn: false,
      notice: null,
      limit: null,
    });
  });

  it("shows the sign-in notice past five pages", async () => {
    const access = await listAccess(list({ page: "6" }));
    expect(access.notice).toBe("signin");
    expect(access.limit).toBeNull();
    expect(hoisted.reserve).not.toHaveBeenCalled();
    expect(hoisted.checkDepth).not.toHaveBeenCalled();
  });

  it("counts a cookie with no valid session, or a failed session read, as anonymous", async () => {
    hoisted.cookie = "better-auth.session_token=stale";
    expect((await listAccess(list({ page: "6" }))).notice).toBe("signin");
    hoisted.sessionFails = true;
    expect((await listAccess(list())).signedIn).toBe(false);
    expect(hoisted.reserve).not.toHaveBeenCalled();
  });

  it("settles nothing", async () => {
    const access = await listAccess(list());
    access.settle(Promise.resolve({ items: [1, 2] }));
    expect(hoisted.after).not.toHaveBeenCalled();
  });
});

describe("listAccess, signed in", () => {
  beforeEach(signIn);

  it("keeps the asked page size and shows the limit screen past 200 results", async () => {
    const ok = await listAccess(list({ page: "2", perPage: "100" }));
    expect(ok).toMatchObject({ page: 2, perPage: 100, signedIn: true, notice: null, limit: null });
    expect(hoisted.checkDepth).not.toHaveBeenCalled();
    hoisted.reserve.mockClear();
    const past = await listAccess(list({ page: "3", perPage: "100" }));
    expect(past).toMatchObject({ notice: null, limit: DEPTH });
    expect(hoisted.checkDepth).toHaveBeenCalledWith({ userId: "u1", scope: SCOPE, results: 300 });
    expect(hoisted.reserve).not.toHaveBeenCalled();
  });

  it("serves a deeper page when the account's depth allows it", async () => {
    hoisted.checkDepth.mockResolvedValueOnce(null);
    const access = await listAccess(list({ page: "3", perPage: "100" }));
    expect(access).toMatchObject({ notice: null, limit: null });
    expect(hoisted.reserve.mock.calls[0]?.[0].depth).toEqual({ results: 300, scope: SCOPE });
  });

  it("names the list by its key without the page or the page size", async () => {
    await listAccess(list({ page: "4", perPage: "50" }));
    await listAccess(list({ page: "1", perPage: "20" }));
    const scopes = hoisted.reserve.mock.calls.map(([r]) => r.depth.scope);
    expect(scopes).toEqual([SCOPE, SCOPE]);
  });

  it("reserves a free read for the first five pages of up to 20", async () => {
    await listAccess(list({ page: "5" }));
    expect(hoisted.reserve).toHaveBeenCalledWith({
      userId: "u1",
      ip: "81.196.28.146",
      kind: "list",
      id: '{"list":"firma/123"}#5x20',
      via: "page",
      rows: 20,
      free: true,
      depth: { results: 100, scope: SCOPE },
    });
  });

  it("counts later pages, larger pages and filtered searches", async () => {
    await listAccess(list({ page: "6" }));
    await listAccess(list({ perPage: "50" }));
    await listAccess(list({ filtered: true, via: "search" }));
    const calls = hoisted.reserve.mock.calls.map(([r]) => [r.free, r.rows, r.via]);
    expect(calls).toEqual([
      [false, 20, "page"],
      [false, 50, "page"],
      [false, 20, "search"],
    ]);
  });

  it("returns a limit denial as the limit screen and a block as the notice", async () => {
    const rows = { kind: "rows", confirmable: false, scope: null };
    hoisted.reserve.mockResolvedValueOnce({ allowed: false, reason: "day", limit: rows } as never);
    expect(await listAccess(list({ page: "6" }))).toMatchObject({ notice: null, limit: rows });
    hoisted.reserve.mockResolvedValueOnce({ allowed: false, reason: "blocked" } as never);
    expect(await listAccess(list({ page: "6" }))).toMatchObject({
      notice: "blocked",
      limit: null,
    });
  });

  it("skips the limiter when told not to count", async () => {
    const access = await listAccess(list({ count: false }));
    expect(access.notice).toBeNull();
    expect(hoisted.reserve).not.toHaveBeenCalled();
  });

  it("settles with the items returned, after the response", async () => {
    const access = await listAccess(list({ page: "6" }));
    access.settle(Promise.resolve({ items: [1, 2, 3] }));
    expect(hoisted.after).toHaveBeenCalledTimes(1);
    await hoisted.after.mock.calls[0][0];
    expect(hoisted.settle).toHaveBeenCalledWith(RESERVATION, 3);
  });

  it("refunds everything when the query throws", async () => {
    const access = await listAccess(list({ page: "6" }));
    const failed = Promise.reject(new Error("es down"));
    access.settle(failed);
    await failed.catch(() => {});
    await hoisted.after.mock.calls[0][0];
    expect(hoisted.settle).toHaveBeenCalledWith(RESERVATION, 0);
  });

  it("settles nothing when the limiter failed open", async () => {
    hoisted.reserve.mockResolvedValueOnce({ allowed: true, reservation: null } as never);
    const access = await listAccess(list({ page: "6" }));
    expect(access.notice).toBeNull();
    access.settle(Promise.resolve({ items: [1] }));
    expect(hoisted.after).not.toHaveBeenCalled();
  });
});
