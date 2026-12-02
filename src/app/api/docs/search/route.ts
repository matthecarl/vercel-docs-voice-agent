import { NextRequest, NextResponse } from "next/server"
import { normalizeQuery, retrieveVercelDocs, RetrievalError } from "@/app/lib/server/retrieval"

const headers = { "Cache-Control": "private, no-store, max-age=0" }

// Shared retrieval endpoint used by realtime voice tool calls. Text chat and
// comparison call retrieveVercelDocs directly on the server.
export async function GET(request: NextRequest) {
    const query = normalizeQuery(request.nextUrl.searchParams.get("q"))
    if (!query) {
        return NextResponse.json({ error: "Provide a search query between 1 and 2000 characters." }, { status: 400, headers })
    }
    try {
        const retrieval = await retrieveVercelDocs(query, request.signal)
        return NextResponse.json(retrieval, { headers })
    } catch (error) {
        const status = error instanceof RetrievalError ? error.status : 503
        const message = error instanceof RetrievalError ? error.message : "Search is temporarily unavailable. Please try again."
        return NextResponse.json({ error: message }, { status, headers })
    }
}
