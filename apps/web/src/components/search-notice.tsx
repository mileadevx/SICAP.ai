import type { ReadDenial } from "@/lib/account-limit";

export type SearchNoticeReason = ReadDenial | "depth" | "contracts";

export const SEARCH_NOTICES: Record<SearchNoticeReason, string> = {
  day: "Ai atins limita zilnică de rezultate pentru contul tău. Poți căuta din nou de mâine. Pentru volume mai mari folosește API-ul SICAP.ai: https://api.sicap.ai/pricing",
  contracts:
    "Ai atins limita zilnică de contracte pentru contul tău. Poți deschide alte contracte de mâine. Pentru volume mai mari folosește API-ul SICAP.ai: https://api.sicap.ai/pricing",
  blocked: "Căutarea este suspendată pentru acest cont. Scrie-ne la contact@sicap.ai.",
  depth:
    "Căutarea afișează cel mult primele 1.000 de rezultate. Restrânge căutarea cu filtre (perioadă, autoritate, CPV) pentru a ajunge la restul.",
};

// Splits the copy around URLs and e-mail addresses, which render as links.
const LINK = /(https:\/\/\S+|[\w.-]+@[\w-]+(?:\.[\w-]+)+)/;

/** Shown in place of the search results or of a contract when a limit is reached. */
export function SearchNotice({ reason }: { reason: SearchNoticeReason }) {
  const parts = SEARCH_NOTICES[reason].split(LINK);
  return (
    // biome-ignore lint/a11y/useSemanticElements: <output> belongs to forms; this is a page notice
    <div role="status" className="rounded-lg border bg-card p-6 text-sm">
      {parts.map((part, i) => {
        if (i % 2 === 0) {
          return part;
        }
        const href = part.startsWith("https://") ? part : `mailto:${part}`;
        return (
          <a key={i} href={href} className="text-primary hover:underline">
            {part}
          </a>
        );
      })}
    </div>
  );
}
