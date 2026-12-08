import { NextRequest, NextResponse } from "next/server"
import { normalizeQuery, RetrievalError } from "@/app/lib/server/retrieval"
import { cachedRetrieveVercelDocs } from "@/app/lib/server/retrieval-cache"

const headers = { "Cache-Control": "private, no-store, max-age=0" }

// Shared retrieval endpoint used by realtime voice tool calls and voice-only
// Compare runs. Text chat retrieves on the server through the same cache.
export async function GET(request: NextRequest) {
    const query = normalizeQuery(request.nextUrl.searchParams.get("q"))
    if (!query) {
        return NextResponse.json({ error: "Provide a search query between 1 and 2000 characters." }, { status: 400, headers })
    }
    try {
        const { cached, ...retrieval } = await cachedRetrieveVercelDocs(query, { signal: request.signal })
        return NextResponse.json(retrieval, { headers: { ...headers, "X-Retrieval-Cache": cached ? "hit" : "miss" } })
    } catch (error) {
        const status = error instanceof RetrievalError ? error.status : 503
        const message = error instanceof RetrievalError ? error.message : "Search is temporarily unavailable. Please try again."
        return NextResponse.json({ error: message }, { status, headers })
    }
}
