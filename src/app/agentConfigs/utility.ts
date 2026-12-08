import { DOCS_GAP_REMINDER } from "@/app/lib/outcomes"

const UNAVAILABLE = { error: "The Vercel docs search is unavailable right now." }

/**
 * Realtime tool implementation: query the shared Vercel docs retrieval route.
 * Returns passages and source URLs for the model to ground its spoken answer.
 * The tool dispatcher records telemetry for every call, success or failure.
 */
export async function searchVercelDocsUtil(query: string) {
    try {
        const response = await fetch(`/api/docs/search?q=${encodeURIComponent(query)}`, {
            signal: AbortSignal.timeout(25000),
        })
        if (!response.ok) return UNAVAILABLE
        const retrieval: { index: string; documents?: { rank: number; title: string; url: string | null; passages: string[] }[] } =
            await response.json()
        return {
            result: {
                index: retrieval.index,
                results: (retrieval.documents ?? []).map(({ rank, title, url, passages }) => ({
                    rank,
                    title,
                    url,
                    content: passages.join("\n\n"),
                })),
            },
            next: DOCS_GAP_REMINDER,
        }
    } catch (error) {
        console.error("[searchVercelDocs] search failed:", error)
        return UNAVAILABLE
    }
}
