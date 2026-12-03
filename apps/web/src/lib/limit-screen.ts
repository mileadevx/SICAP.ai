// What the limit screen, its client form and the `/api/limits/*` routes share. No server imports
// here: the form is a client component.

/** The three limits an account can confirm past once a month, one tranche each. */
export const LIMIT_KINDS = ["rows", "depth", "contracts"] as const;
export type LimitKind = (typeof LIMIT_KINDS)[number];

/** What the limit screen needs to know about a limit an account has reached. */
export interface LimitReached {
  kind: LimitKind;
  /** True while the account has not confirmed this kind in the current Bucharest month. */
  confirmable: boolean;
  /** Depth only: the key of the list that was cut off, sent back with the confirmation. */
  scope: string | null;
}

/** A list key: the first 16 hex characters of `listRequestId`. */
const SCOPE = /^[0-9a-f]{16}$/;

const isKind = (value: unknown): value is LimitKind => LIMIT_KINDS.includes(value as LimitKind);

/**
 * The body of `POST /api/limits/confirm`, or null when invalid. A depth confirmation names its
 * list in `scope`; the other kinds carry no scope.
 */
export function parseConfirm(body: unknown): { kind: LimitKind; scope: string | null } | null {
  if (!body || typeof body !== "object") {
    return null;
  }
  const { kind, scope } = body as Record<string, unknown>;
  if (!isKind(kind)) {
    return null;
  }
  if (kind === "depth") {
    return typeof scope === "string" && SCOPE.test(scope) ? { kind, scope } : null;
  }
  return scope === undefined || scope === null ? { kind, scope: null } : null;
}

export const CONTACT_PURPOSES = ["press", "business"] as const;
export type ContactPurpose = (typeof CONTACT_PURPOSES)[number];

/** Longest message the contact form accepts, in characters. */
export const CONTACT_MESSAGE_MAX = 2000;

/** Contact submissions an account may send per Bucharest day. */
export const CONTACT_PER_DAY = 3;

export interface ContactBody {
  kind: LimitKind;
  purpose: ContactPurpose;
  message: string;
}

/** The body of `POST /api/limits/contact` with the message trimmed, or null when invalid. */
export function parseContact(body: unknown): ContactBody | null {
  if (!body || typeof body !== "object") {
    return null;
  }
  const { kind, purpose, message } = body as Record<string, unknown>;
  if (!isKind(kind) || !CONTACT_PURPOSES.includes(purpose as ContactPurpose)) {
    return null;
  }
  if (typeof message !== "string") {
    return null;
  }
  const text = message.trim();
  if (text.length === 0 || text.length > CONTACT_MESSAGE_MAX) {
    return null;
  }
  return { kind, purpose: purpose as ContactPurpose, message: text };
}

/**
 * True for a POST sent by a page of this site. The `Origin` header must be present and name the
 * host the request was sent to, and `Sec-Fetch-Site`, when the browser sends it, must not say
 * the request came from another site. A cross-site page cannot set either header.
 */
export function isSameOrigin(headers: { get(name: string): string | null }): boolean {
  const site = headers.get("sec-fetch-site");
  if (site && site !== "same-origin") {
    return false;
  }
  const origin = headers.get("origin");
  if (!origin) {
    return false;
  }
  let originHost: string;
  try {
    originHost = new URL(origin).host;
  } catch {
    return false;
  }
  const hosts = [headers.get("host"), headers.get("x-forwarded-host")?.split(",")[0]?.trim()];
  return hosts.some((host) => host && host === originHost);
}
