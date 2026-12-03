import Link from "next/link";

/** The daily, depth and contract limits render `LimitScreen` instead. */
export type SearchNoticeReason = "blocked" | "signin";

export const SEARCH_NOTICES: Record<SearchNoticeReason, string> = {
  blocked:
    "Accesul la căutare și la liste este suspendat pentru acest cont. Scrie-ne la contact@sicap.ai.",
  signin: "Autentifică-te pentru a vedea mai multe rezultate.",
};

// Splits the copy around URLs and e-mail addresses, which render as links.
const LINK = /(https:\/\/\S+|[\w.-]+@[\w-]+(?:\.[\w-]+)+)/;

/** Shown in place of the search results or a list to a blocked account or a visitor. */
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
      {reason === "signin" && (
        <>
          {" "}
          {/* Same label as the sign-in entry in the account menu. */}
          <Link href="/autentificare" className="text-primary hover:underline">
            Autentificare
          </Link>
        </>
      )}
    </div>
  );
}
