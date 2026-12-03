import { sql } from "drizzle-orm";
import { after } from "next/server";

import { db, mcpRateLimit } from "@/db/schema";
import { logFailure, writeLine } from "@/lib/account-limit";
import { bucharestDay } from "@/lib/account-read";
import { auth } from "@/lib/auth";
import { env } from "@/lib/env";
import { CONTACT_PER_DAY, type ContactBody, isSameOrigin, parseContact } from "@/lib/limit-screen";
import { sendLimitContact } from "@/lib/listmonk";

// A reply-to goes into a mail header, so it must be one plain address.
const PLAIN_EMAIL = /^[^\s<>,;]+@[^\s<>,;]+$/;

/**
 * Mails a submission to the site's inbox and logs whether Listmonk took it. Never throws: the
 * `limit_contact` line written before it already holds the message.
 */
async function mailContact(input: {
  to: string;
  userId: string;
  email: string;
  name: string;
  body: ContactBody;
}): Promise<void> {
  let sent = false;
  try {
    sent = await sendLimitContact({
      to: input.to,
      replyTo: PLAIN_EMAIL.test(input.email) ? input.email : undefined,
      data: {
        name: input.name,
        email: input.email,
        userId: input.userId,
        kind: input.body.kind,
        purpose: input.body.purpose,
        message: input.body.message,
      },
    });
  } catch {
    sent = false;
  }
  await writeLine(
    [
      "limit_contact_mail",
      "site=sicap.ai",
      `userId=${encodeURIComponent(input.userId)}`,
      `sent=${sent}`,
    ].join(" "),
  );
}

/**
 * Takes a message from the contact form on the limit screen. Each account may send
 * `CONTACT_PER_DAY` a Bucharest day, counted in `mcp_rate_limit` under `${userId}:f:d:${day}`.
 *
 * Every message is written as a `limit_contact` log line. The text the account typed travels in
 * the `userSubmittedMessage` field, apart from the line, and is untrusted input. When the
 * `LIMIT_CONTACT_EMAIL` setting and the Listmonk key are present, the message is also mailed to
 * that address after the response, with the account's e-mail as reply-to, and a
 * `limit_contact_mail` line says whether Listmonk accepted it.
 */
export async function POST(request: Request): Promise<Response> {
  if (!isSameOrigin(request.headers)) {
    return Response.json({ error: "forbidden" }, { status: 403 });
  }
  const session = await auth.api.getSession({ headers: request.headers }).catch(() => null);
  const user = session?.user;
  const userId = user?.id;
  if (!user || !userId) {
    return Response.json({ error: "unauthorized" }, { status: 401 });
  }
  const body = parseContact(await request.json().catch(() => null));
  if (!body) {
    return Response.json({ error: "invalid" }, { status: 400 });
  }

  const day = bucharestDay(new Date());
  let sent: number;
  try {
    const rows = await db
      .insert(mcpRateLimit)
      .values({ id: `${userId}:f:d:${day}`, userId, windowStart: day, count: 1 })
      .onConflictDoUpdate({
        target: mcpRateLimit.id,
        set: { count: sql`${mcpRateLimit.count} + 1` },
      })
      .returning({ count: mcpRateLimit.count });
    sent = rows[0]?.count ?? 1;
  } catch (err) {
    await logFailure(err);
    return Response.json({ error: "unavailable" }, { status: 503 });
  }
  if (sent > CONTACT_PER_DAY) {
    return Response.json({ error: "too_many" }, { status: 429 });
  }

  await writeLine(
    [
      "limit_contact",
      "site=sicap.ai",
      `userId=${encodeURIComponent(userId)}`,
      `kind=${body.kind}`,
      `purpose=${body.purpose}`,
      `length=${body.message.length}`,
    ].join(" "),
    { userSubmittedMessage: body.message },
  );
  const to = env.LIMIT_CONTACT_EMAIL;
  if (to && env.LISTMONK_API_KEY) {
    const email = user.email ?? "";
    after(() => mailContact({ to, userId, email, name: user.name ?? email, body }));
  }
  return Response.json({ sent: true });
}
