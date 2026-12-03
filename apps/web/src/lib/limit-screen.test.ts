import { describe, expect, it } from "vitest";

import { isSameOrigin, parseConfirm, parseContact } from "./limit-screen";

const headers = (values: Record<string, string>) => ({
  get: (name: string) => values[name] ?? null,
});

describe("parseConfirm", () => {
  it("accepts rows and contracts without a scope", () => {
    expect(parseConfirm({ kind: "rows" })).toEqual({ kind: "rows", scope: null });
    expect(parseConfirm({ kind: "contracts", scope: null })).toEqual({
      kind: "contracts",
      scope: null,
    });
  });

  it("refuses a scope on rows and contracts", () => {
    expect(parseConfirm({ kind: "rows", scope: "aaaabbbbccccdddd" })).toBeNull();
  });

  it("requires a 16 hex character scope for depth", () => {
    expect(parseConfirm({ kind: "depth", scope: "aaaabbbbccccdddd" })).toEqual({
      kind: "depth",
      scope: "aaaabbbbccccdddd",
    });
    for (const scope of [undefined, null, "", "AAAABBBBCCCCDDDD", "aaaabbbbccccddd", 12]) {
      expect(parseConfirm({ kind: "depth", scope })).toBeNull();
    }
  });

  it("refuses other kinds and bodies", () => {
    for (const body of [null, "rows", [], {}, { kind: "blocked" }]) {
      expect(parseConfirm(body)).toBeNull();
    }
  });
});

describe("parseContact", () => {
  const body = { kind: "rows", purpose: "press", message: "  O anchetă despre spitale.  " };

  it("accepts a valid submission and trims the message", () => {
    expect(parseContact(body)).toEqual({ ...body, message: "O anchetă despre spitale." });
  });

  it("refuses a missing or unknown purpose or kind", () => {
    expect(parseContact({ ...body, purpose: "other" })).toBeNull();
    expect(parseContact({ ...body, purpose: undefined })).toBeNull();
    expect(parseContact({ ...body, kind: "blocked" })).toBeNull();
  });

  it("refuses an empty message and one over 2,000 characters", () => {
    expect(parseContact({ ...body, message: "   " })).toBeNull();
    expect(parseContact({ ...body, message: 5 })).toBeNull();
    expect(parseContact({ ...body, message: "a".repeat(2000) })).not.toBeNull();
    expect(parseContact({ ...body, message: "a".repeat(2001) })).toBeNull();
  });
});

describe("isSameOrigin", () => {
  it("accepts an origin that names the request host", () => {
    expect(isSameOrigin(headers({ origin: "https://sicap.ai", host: "sicap.ai" }))).toBe(true);
    expect(
      isSameOrigin(
        headers({
          origin: "https://devsicap:3042",
          host: "127.0.0.1:3042",
          "x-forwarded-host": "devsicap:3042",
          "sec-fetch-site": "same-origin",
        }),
      ),
    ).toBe(true);
  });

  it("refuses a missing, malformed or foreign origin", () => {
    expect(isSameOrigin(headers({ host: "sicap.ai" }))).toBe(false);
    expect(isSameOrigin(headers({ origin: "null", host: "sicap.ai" }))).toBe(false);
    expect(isSameOrigin(headers({ origin: "https://evil.example", host: "sicap.ai" }))).toBe(false);
    expect(isSameOrigin(headers({ origin: "https://api.sicap.ai", host: "sicap.ai" }))).toBe(false);
  });

  it("refuses a request the browser marks as cross-site", () => {
    expect(
      isSameOrigin(
        headers({ origin: "https://sicap.ai", host: "sicap.ai", "sec-fetch-site": "cross-site" }),
      ),
    ).toBe(false);
  });
});
