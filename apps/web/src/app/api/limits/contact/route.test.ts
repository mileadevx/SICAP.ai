import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => ({
  session: null as { user: { id: string; email: string } } | null,
  inserted: [] as Record<string, unknown>[],
  // Submissions already counted today, before this one.
  sentToday: 0,
  insertFails: false,
  info: vi.fn(),
  error: vi.fn(),
  env: {} as { LIMIT_CONTACT_EMAIL?: string; LISTMONK_API_KEY?: string },
  // Work passed to `after`, run by the test.
  deferred: [] as (() => Promise<void>)[],
  sendLimitContact: vi.fn(),
}));

vi.mock("next/server", () => ({
  after: (work: () => Promise<void>) => {
    hoisted.deferred.push(work);
  },
}));

vi.mock("@/lib/env", () => ({ env: hoisted.env }));

vi.mock("@/lib/listmonk", () => ({ sendLimitContact: hoisted.sendLimitContact }));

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
  hoisted.env.LIMIT_CONTACT_EMAIL = undefined;
  hoisted.env.LISTMONK_API_KEY = undefined;
  hoisted.deferred.length = 0;
  hoisted.sendLimitContact.mockReset();
});

const mailOn = () => {
  hoisted.env.LIMIT_CONTACT_EMAIL = "inbox@example.com";
  hoisted.env.LISTMONK_API_KEY = "key";
};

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

  it("mails nothing without the inbox setting or the Listmonk key", async () => {
    expect((await post(BODY)).status).toBe(200);
    hoisted.env.LIMIT_CONTACT_EMAIL = "inbox@example.com";
    expect((await post(BODY)).status).toBe(200);
    expect(hoisted.deferred).toEqual([]);
    expect(hoisted.sendLimitContact).not.toHaveBeenCalled();
  });

  it("mails the submission after the response, with the account as reply-to", async () => {
    mailOn();
    hoisted.sendLimitContact.mockResolvedValue(true);
    expect((await post(BODY)).status).toBe(200);
    expect(hoisted.sendLimitContact).not.toHaveBeenCalled();
    await hoisted.deferred[0]?.();
    expect(hoisted.sendLimitContact).toHaveBeenCalledWith({
      to: "inbox@example.com",
      replyTo: "ana@example.com",
      data: {
        name: "ana@example.com",
        email: "ana@example.com",
        userId: "u1",
        kind: "rows",
        purpose: "press",
        message: BODY.message,
      },
    });
    expect(hoisted.info).toHaveBeenLastCalledWith(
      "limit_contact_mail site=sicap.ai userId=u1 sent=true",
    );
  });

  it("logs a failed send and still answers 200", async () => {
    mailOn();
    hoisted.sendLimitContact.mockRejectedValueOnce(new Error("listmonk down"));
    expect((await post(BODY)).status).toBe(200);
    await hoisted.deferred[0]?.();
    expect(hoisted.info).toHaveBeenLastCalledWith(
      "limit_contact_mail site=sicap.ai userId=u1 sent=false",
    );
    hoisted.sendLimitContact.mockResolvedValueOnce(false);
    expect((await post(BODY)).status).toBe(200);
    await hoisted.deferred[1]?.();
    expect(hoisted.info).toHaveBeenLastCalledWith(
      "limit_contact_mail site=sicap.ai userId=u1 sent=false",
    );
  });

  it("sets no reply-to from an address that is not plain", async () => {
    mailOn();
    hoisted.session = { user: { id: "u1", email: "ana@example.com\r\nBcc: x@example.com" } };
    hoisted.sendLimitContact.mockResolvedValue(true);
    await post(BODY);
    await hoisted.deferred[0]?.();
    expect(hoisted.sendLimitContact.mock.calls[0]?.[0]).toMatchObject({ replyTo: undefined });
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
