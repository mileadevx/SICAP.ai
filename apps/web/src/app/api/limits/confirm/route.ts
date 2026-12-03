import { db, limitGrant } from "@/db/schema";
import { logFailure, writeLine } from "@/lib/account-limit";
import { bucharestDay } from "@/lib/account-read";
import { auth } from "@/lib/auth";
import { grantId, monthOfDay } from "@/lib/limit-grant";
import { isSameOrigin, parseConfirm } from "@/lib/limit-screen";

/**
 * Records the monthly confirmation from the limit screen: one `limit_grant` row per account,
 * kind and Bucharest month, valid today. Answers `{ granted }`, false when this month's grant of
 * that kind already exists.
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
  const body = parseConfirm(await request.json().catch(() => null));
  if (!body) {
    return Response.json({ error: "invalid" }, { status: 400 });
  }

  const now = new Date();
  const day = bucharestDay(now);
  const month = monthOfDay(day);
  let granted: boolean;
  try {
    const rows = await db
      .insert(limitGrant)
      .values({
        id: grantId(userId, body.kind, month),
        userId,
        kind: body.kind,
        month,
        day,
        scope: body.scope,
        createdAt: now,
      })
      .onConflictDoNothing()
      .returning({ id: limitGrant.id });
    granted = rows.length > 0;
  } catch (err) {
    await logFailure(err);
    return Response.json({ error: "unavailable" }, { status: 503 });
  }

  await writeLine(
    `limit_grant site=sicap.ai userId=${encodeURIComponent(userId)} kind=${body.kind} granted=${granted}`,
  );
  return Response.json({ granted });
}
