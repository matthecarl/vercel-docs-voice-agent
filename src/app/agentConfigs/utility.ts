import { instrumentToolFunction } from "@/app/lib/openai-realtime-instrumentation"

/**
 * Realtime tool implementation: query the shared Vercel docs retrieval route.
 * Returns passages and source URLs for the model to ground its spoken answer.
 */
export const searchVercelDocsUtil = instrumentToolFunction(
    "searchVercelDocs",
    async (query: string) => {
        try {
            const response = await fetch(`/api/docs/search?q=${encodeURIComponent(query)}`, {
                method: "GET",
                signal: AbortSignal.timeout(25000),
            })
            if (!response.ok) {
                window.elasticApm?.captureError(`Vercel docs search failed with HTTP ${response.status}`)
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
            }
        } catch (error) {
            console.error("[searchVercelDocs] search failed:", error)
            window.elasticApm?.captureError(`searchVercelDocs failed: ${error}`)
            return { error: "The Vercel docs search is unavailable right now.", results: [] }
        }
    },
)
