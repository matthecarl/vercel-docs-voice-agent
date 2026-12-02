import { Client } from "@elastic/elasticsearch"
import type { estypes } from "@elastic/elasticsearch"

// The one knowledge source for every model: the existing Vercel docs index,
// built by scripts/vercel-docs-index.mjs (one doc per page, _id is the URL,
// pre-chunked content_semantic). Text chat, model comparison, the voice
// pipeline, and realtime tool calls all retrieve through retrieveVercelDocs.
export const VERCEL_DOCS_INDEX = "vercel-docs"
const SEMANTIC_FIELD = "content_semantic"
const LEXICAL_FIELDS = ["title^3", "description^2", "content"]
export const RETRIEVAL_SIZE = 5
const MAX_PASSAGE_CHARS = 2400

interface VercelDoc {
    title?: string
    description?: string
    url?: string
    content?: string
}

export interface RetrievedDocument {
    /** 1-based rank, used as the citation number [n]. */
    rank: number
    id: string
    title: string
    url: string | null
    score: number | null
    passages: string[]
}

export interface RetrievalResult {
    query: string
    index: string
    strategy: "hybrid-rrf"
    latencyMs: number
    documents: RetrievedDocument[]
}

export class RetrievalError extends Error {
    constructor(message: string, public status = 503) {
        super(message)
    }
}

let esClient: Client | undefined

function getSearchClient() {
    if (!esClient) {
        const node = process.env.ELASTICSEARCH_CAPSTONE_URL
        const apiKey = process.env.ELASTICSEARCH_CAPSTONE_API_KEY
        if (!node || !apiKey) throw new RetrievalError("Elasticsearch search is not configured")
        esClient = new Client({ node, auth: { apiKey }, requestTimeout: 20000, maxRetries: 0 })
    }
    return esClient
}

export function buildSearchRequest(query: string, size = RETRIEVAL_SIZE): estypes.SearchRequest {
    // Hybrid retrieval: BM25 over title/description/content fused with the
    // public semantic_text interface (not the internal nested vector paths).
    return {
        index: VERCEL_DOCS_INDEX,
        size,
        retriever: {
            rrf: {
                retrievers: [
                    { standard: { query: { multi_match: { query, fields: LEXICAL_FIELDS } } } },
                    { standard: { query: { semantic: { field: SEMANTIC_FIELD, query } } } },
                ],
                rank_window_size: 10,
                rank_constant: 1,
            },
        },
        _source: ["title", "description", "url", "content"],
        highlight: { fields: { [SEMANTIC_FIELD]: { number_of_fragments: 2, order: "score" } } },
    }
}

export function toRetrievedDocuments(data: estypes.SearchResponse<VercelDoc>): RetrievedDocument[] {
    return data.hits.hits.map((hit, index) => {
        const source = hit._source ?? {}
        const fragments = Object.values(hit.highlight ?? {}).flat().map((text) => text.trim()).filter(Boolean)
        const fallback = (source.description || source.content || "").trim()
        const passages = (fragments.length ? fragments : fallback ? [fallback] : []).map((text) =>
            text.length > MAX_PASSAGE_CHARS ? `${text.slice(0, MAX_PASSAGE_CHARS)}…` : text,
        )
        const url = typeof source.url === "string" && /^https:\/\//.test(source.url) ? source.url : null
        return {
            rank: index + 1,
            id: hit._id ?? url ?? `doc-${index + 1}`,
            title: source.title?.trim() || url || "Untitled page",
            url,
            score: typeof hit._score === "number" ? hit._score : null,
            passages,
        }
    })
}

export function normalizeQuery(value: unknown): string | null {
    if (typeof value !== "string") return null
    const query = value.trim()
    return query && query.length <= 2000 ? query : null
}

export async function retrieveVercelDocs(query: string, signal?: AbortSignal): Promise<RetrievalResult> {
    const started = performance.now()
    let result: estypes.SearchResponse<VercelDoc>
    try {
        result = await getSearchClient().search<VercelDoc>(buildSearchRequest(query), signal ? { signal } : undefined)
    } catch (error) {
        if (error instanceof RetrievalError) throw error
        // Do not log the client error object: it can contain authorization headers.
        console.error(`Search unavailable for ${VERCEL_DOCS_INDEX}:`, error instanceof Error ? error.name : "UnknownError")
        throw new RetrievalError("Search is temporarily unavailable. Please try again.")
    }
    if (result.timed_out || result._shards.failed) {
        throw new RetrievalError("Search could not complete. Please try again.")
    }
    return {
        query,
        index: VERCEL_DOCS_INDEX,
        strategy: "hybrid-rrf",
        latencyMs: Math.round(performance.now() - started),
        documents: toRetrievedDocuments(result),
    }
}
