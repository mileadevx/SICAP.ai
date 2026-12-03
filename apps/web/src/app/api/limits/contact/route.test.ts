import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => ({
  session: null as { user: { id: string; email: string } } | null,
  inserted: [] as Record<string, unknown>[],
  // Submissions already counted today, before this one.
  sentToday: 0,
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
  mcpRateLimit: { id: "id", count: "count" },
  db: {
    insert: () => ({
      values: (v: Record<string, unknown>) => {
        hoisted.inserted.push(v);
        return {
          onConflictDoUpdate: () => ({
            returning: async () => {
              if (hoisted.insertFails) {
                throw new Error("db down");
              }
              hoisted.sentToday += 1;
              return [{ count: hoisted.sentToday }];
            },
          }),
        };
      },
    }),
  },
}));

import { POST } from "./route";

const SAME_SITE = { origin: "https://sicap.ai", host: "sicap.ai" };
const BODY = { kind: "rows", purpose: "press", message: "Scriu un articol despre spitale." };

const post = (body: unknown, headers: Record<string, string> = SAME_SITE) =>
  POST({
    headers: new Headers(headers),
    json: async () => body,
  } as unknown as Request);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-23T10:00:00Z"));
  hoisted.session = { user: { id: "u1", email: "ana@example.com" } };
  hoisted.inserted.length = 0;
  hoisted.sentToday = 0;
  hoisted.insertFails = false;
  hoisted.info.mockClear();
  hoisted.error.mockClear();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("POST /api/limits/contact", () => {
  it("rejects a cross-site post", async () => {
    const res = await post(BODY, {
      origin: "https://sicap.ai",
      host: "sicap.ai",
      "sec-fetch-site": "cross-site",
    });
    expect(res.status).toBe(403);
    expect(hoisted.inserted).toEqual([]);
  });

  it("requires a session", async () => {
    hoisted.session = null;
    expect((await post(BODY)).status).toBe(401);
    expect(hoisted.inserted).toEqual([]);
  });

  it("validates the body before counting it", async () => {
    for (const body of [
      { ...BODY, purpose: "x" },
      { ...BODY, message: "" },
      { ...BODY, message: "a".repeat(2001) },
      { ...BODY, kind: "blocked" },
    ]) {
      expect((await post(body)).status).toBe(400);
    }
    expect(hoisted.inserted).toEqual([]);
  });

  it("logs the submission with the message in its own field", async () => {
    const res = await post(BODY);
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ sent: true });
    expect(hoisted.inserted[0]).toMatchObject({
      id: "u1:f:d:20261123",
      userId: "u1",
      windowStart: 20261123,
      count: 1,
    });
    expect(hoisted.info).toHaveBeenCalledWith(
      `limit_contact site=sicap.ai userId=u1 kind=rows purpose=press length=${BODY.message.length}`,
      { userSubmittedMessage: BODY.message },
    );
    // The line itself never carries the message text or the account's e-mail.
    const line = hoisted.info.mock.calls[0]?.[0] as string;
    expect(line).not.toContain("spitale");
    expect(line).not.toContain("ana@example.com");
  });

  it("takes three submissions a day, then answers 429", async () => {
    for (let i = 0; i < 3; i += 1) {
      expect((await post(BODY)).status).toBe(200);
    }
    expect((await post(BODY)).status).toBe(429);
    expect(hoisted.info).toHaveBeenCalledTimes(3);
  });

  it("answers 503 on a database error", async () => {
    hoisted.insertFails = true;
    expect((await post(BODY)).status).toBe(503);
    expect(hoisted.info).not.toHaveBeenCalled();
  });
});
