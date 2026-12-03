import { bucharestDay } from "@/lib/account-read";
import { monthOfDay } from "@/lib/limit-grant";
import type { LimitKind, LimitReached } from "@/lib/limit-screen";
import { PRICING_URL } from "@/lib/pricing";

import { ConfirmButton, ContactForm } from "./limit-actions";

const STATEMENTS: Record<LimitKind, string> = {
  rows: "Ai atins limita zilnică de rezultate pentru contul tău.",
  depth: "Ai ajuns la limita de rezultate afișate pentru o căutare sau o listă.",
  contracts: "Ai atins limita zilnică de contracte pentru contul tău.",
};

const MONTHS = [
  "ianuarie",
  "februarie",
  "martie",
  "aprilie",
  "mai",
  "iunie",
  "iulie",
  "august",
  "septembrie",
  "octombrie",
  "noiembrie",
  "decembrie",
];

/** Romanian name of the Bucharest month after the one of `day` (YYYYMMDD). */
export function nextMonthName(day: number): string {
  const month = monthOfDay(day) % 100;
  return MONTHS[month % 12] ?? "";
}

/**
 * Rendered in place of the search results, a list or a contract when the account reaches its
 * daily rows, its depth or its daily contracts. It never shows a limit value. While the account
 * has not confirmed this kind of limit this month, it offers the confirmation that adds one
 * tranche for today.
 */
export function LimitScreen({ limit }: { limit: LimitReached }) {
  const returnsOn = nextMonthName(bucharestDay(new Date()));
  return (
    <section
      aria-labelledby="limit-screen-title"
      className="max-w-2xl space-y-6 rounded-lg border bg-card p-6 text-sm shadow-sm"
    >
      <div className="space-y-2">
        <h2 id="limit-screen-title" className="text-base font-semibold">
          {STATEMENTS[limit.kind]}
        </h2>
        {limit.kind !== "depth" && (
          <p className="text-muted-foreground">Limita se resetează mâine la 00:00, ora României.</p>
        )}
        {!limit.confirmable && (
          <p className="text-muted-foreground">
            Ai folosit deja confirmarea pentru luna aceasta. Butonul revine pe 1 {returnsOn}.
          </p>
        )}
      </div>

      {limit.confirmable && <ConfirmButton kind={limit.kind} scope={limit.scope} />}

      <p>
        <a href={PRICING_URL} className="font-medium text-primary hover:underline">
          Vezi prețurile pentru API și MCP
        </a>
      </p>

      <ContactForm kind={limit.kind} />
    </section>
  );
}
