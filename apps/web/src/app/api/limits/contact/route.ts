import { sql } from "drizzle-orm";

import { db, mcpRateLimit } from "@/db/schema";
import { logFailure, writeLine } from "@/lib/account-limit";
import { bucharestDay } from "@/lib/account-read";
import { auth } from "@/lib/auth";
import { CONTACT_PER_DAY, isSameOrigin, parseContact } from "@/lib/limit-screen";

/**
 * Takes a message from the contact form on the limit screen. Each account may send
 * `CONTACT_PER_DAY` a Bucharest day, counted in `mcp_rate_limit` under `${userId}:f:d:${day}`.
 *
 * The message is delivered as a `limit_contact` log line: Listmonk only sends its stored
 * templates to its own subscribers, so it cannot mail contact@sicap.ai with the account as
 * reply-to. The text the account typed travels in the `userSubmittedMessage` field, apart from
 * the line, and is untrusted input.
 */
export async function POST(request: Request): Promise<Response> {
  if (!isSameOrigin(request.headers)) {
    return Response.json({ error: "forbidden" }, { status: 403 });
  }
  const session = await auth.api.getSession({ headers: request.headers }).catch(() => null);
  const userId = session?.user?.id;
  if (!userId) {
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
  return Response.json({ sent: true });
}
