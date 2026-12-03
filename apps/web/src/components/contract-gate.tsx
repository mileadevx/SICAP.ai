import { headers } from "next/headers";
import { after } from "next/server";
import type { ReactNode } from "react";

import { requestIp } from "@/lib/account-read";
import { auth } from "@/lib/auth";
import { type ContractIndex, logContractView, reserveContractView } from "@/lib/contract-limit";

import { LimitScreen } from "./limit-screen";

interface ContractGateProps {
  index: ContractIndex;
  id: string;
  children: ReactNode;
}

/**
 * Counts the contract page for a signed-in account and shows the limit screen in place of the
 * contract once the account is at its daily limit. Anonymous requests pass straight through.
 */
export async function ContractGate({ index, id, children }: ContractGateProps) {
  let userId: string | null = null;
  let ip = "";
  try {
    const reqHeaders = await headers();
    // Most contract traffic carries no session cookie and skips the session read.
    const signedIn = reqHeaders.get("cookie")?.includes("session_token") ?? false;
    const session = signedIn ? await auth.api.getSession({ headers: reqHeaders }) : null;
    if (session?.user?.id) {
      userId = session.user.id;
      ip = requestIp(reqHeaders);
    }
  } catch {
    // a failed session read counts as anonymous
  }

  if (userId) {
    const decision = await reserveContractView({ userId, ip, index, id });
    after(() => logContractView(decision));
    if (!decision.allowed) {
      return <LimitScreen limit={decision.limit} />;
    }
  }
  return children;
}
