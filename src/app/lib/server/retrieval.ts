import { Client } from "@elastic/elasticsearch"
import type { estypes } from "@elastic/elasticsearch"

// The one knowledge source for every model: the existing Vercel docs index,
// built by scripts/vercel-docs-index.mjs (one doc per page, _id is the URL,
// pre-chunked content_semantic). Text chat, model comparison, the voice
// pipeline, and realtime tool calls all retrieve through retrieveVercelDocs.
export const VERCEL_DOCS_INDEX = "vercel-docs"
const SEMANTIC_FIELD = "content_semantic"
const LEXICAL_FIELDS = ["title^3", "description^2", "content"]
export const RETRIEVAL_SIZE = 10
const SEMANTIC_WEIGHT = 0.7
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
    strategy: "hybrid-linear"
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
    // Hybrid retrieval: semantic search blended with BM25 over
    // title/description/content.
    // The `semantic` query is the supported way to search a semantic_text field:
    // Elasticsearch embeds the query with the field's own inference endpoint
    // (Elastic-hosted .jina-embeddings-v5-text-small), scores each page by its
    // best-matching chunk, and the highlight returns those chunks. Querying the
    // field's internal per-chunk vectors with nested kNN instead would mean
    // embedding the query ourselves and relying on a storage layout that has
    // changed between versions. Embedding and vector search are Elastic's; only
    // the chunking is ours: the field sets chunking_settings to "none" and
    // scripts/vercel-docs-index.mjs sends heading-aware chunks.
    // Scores are min-max normalized and weighted
    // 70/30 toward semantic, which beat RRF on scripts/vercel-docs-eval.mjs
    // (linear_70: MRR 0.631 vs 0.547; right page in the top 10 for 90% vs 80%).
    return {
        index: VERCEL_DOCS_INDEX,
        size,
        // The installed client's types predate the linear retriever; the cluster supports it.
        retriever: {
            linear: {
                retrievers: [
                    { retriever: { standard: { query: { semantic: { field: SEMANTIC_FIELD, query } } } }, weight: SEMANTIC_WEIGHT, normalizer: "minmax" },
                    { retriever: { standard: { query: { multi_match: { query, fields: LEXICAL_FIELDS } } } }, weight: 1 - SEMANTIC_WEIGHT, normalizer: "minmax" },
                ],
                rank_window_size: 50,
            },
        } as estypes.RetrieverContainer,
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
        strategy: "hybrid-linear",
        latencyMs: Math.round(performance.now() - started),
        documents: toRetrievedDocuments(result),
    }
}
