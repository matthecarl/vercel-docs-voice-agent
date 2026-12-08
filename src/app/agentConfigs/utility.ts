import { DOCS_GAP_REMINDER } from "@/app/lib/outcomes"

/**
 * Realtime tool implementation: query the shared Vercel docs retrieval route.
 * Returns passages and source URLs for the model to ground its spoken answer.
 */
export async function searchVercelDocsUtil(query: string) {
    try {
        const response = await fetch(`/api/docs/search?q=${encodeURIComponent(query)}`, {
            method: "GET",
            signal: AbortSignal.timeout(25000),
        })
        if (!response.ok) {
            return { error: "The Vercel docs search is unavailable right now." }
        }
        const retrieval = await response.json()
        return {
            result: {
                index: retrieval.index,
                results: (retrieval.documents ?? []).map((doc: { rank: number; title: string; url: string | null; passages: string[] }) => ({
                    rank: doc.rank,
                    title: doc.title,
                    url: doc.url,
                    content: doc.passages.join("\n\n"),
                })),
            },
            next: DOCS_GAP_REMINDER,
        }
    } catch (error) {
        console.error("[searchVercelDocs] search failed:", error)
        return { error: "The Vercel docs search is unavailable right now.", results: [] }
    }
}
