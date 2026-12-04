import { Client } from "@elastic/elasticsearch"
import type { estypes } from "@elastic/elasticsearch"
import { emitMetric } from "./metrics"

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
// Most H4s on Vercel docs pages are code-tab labels such as "TypeScript" that have no id.
const MAX_SECTION_LEVEL = 3
const MAX_SECTION_ID_CHARS = 200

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
    /** The page URL, plus the #id of the section the top passage comes from when it has one. */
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
    // (linear_70 vs the previous RRF query, `production`: MRR 0.743 vs 0.636; right page
    // in the top 10 for 94% vs 86%).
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

// Vercel docs give each heading an id: its text lowercased with spaces as hyphens, dropping
// characters such as ? , ( ) but keeping ' . / : (`vercel.json` file -> #vercel.json-file,
// Method 1: HTTP header -> #method-1:-http-header). An id already used on the page gets
// its parent heading's id in front, so a second "Options" under "revoke" is #revoke-options.
function headingId(text: string): string {
    return text
        .toLowerCase()
        .replace(/\\(.)/g, "$1")
        .replace(/[`?,()!;"*[\]{}]/g, "")
        .trim()
        .replace(/\s+/g, "-")
}

interface PageHeading {
    /** "Page title > H2 > H3", the line that starts every indexed chunk of that section. */
    path: string
    level: number
    id: string
}

// Walks headings the way scripts/vercel-docs-index.mjs splitSections does, so each path
// matches the heading line of the chunks indexed under it.
function pageHeadings(title: string, content: string): PageHeading[] {
    const headings: PageHeading[] = []
    const stack: { text: string; id: string }[] = []
    const used = new Set<string>()
    let fence = ""
    for (const line of content.split("\n")) {
        const marker = line.trimStart().match(/^(`{3,}|~{3,})(.*)$/)
        if (marker && !fence) fence = marker[1]
        else if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = ""
        if (fence) continue
        const heading = line.match(/^(#{1,6})\s+(.*)/)
        if (!heading) continue
        const level = heading[1].length
        // The H1 repeats the page title and resets the path.
        stack.splice(Math.max(level - 2, 0))
        if (level === 1) continue
        const text = heading[2].trim()
        let id = headingId(text)
        if (used.has(id) && stack.length) id = `${stack[stack.length - 1].id}-${id}`
        used.add(id)
        stack.push({ text, id })
        headings.push({ path: [title, ...stack.map((item) => item.text)].join(" > "), level, id })
    }
    return headings
}

/**
 * The page URL with the id of the deepest H2 or H3 that the passage sits under, or the
 * page URL alone when the passage is not from a section. REST API reference pages use
 * their own ids, so they always get the page URL. A wrong id only opens the page at the top.
 */
export function sectionUrl(url: string, title: string, content: string | undefined, passage: string | undefined): string {
    if (!content || !passage || url.startsWith("https://vercel.com/docs/rest-api/")) return url
    const headingLine = passage.split("\n", 1)[0]
    let section: PageHeading | undefined
    for (const heading of pageHeadings(title, content)) {
        if (heading.level > MAX_SECTION_LEVEL) continue
        const matches = headingLine === heading.path || headingLine.startsWith(`${heading.path} > `)
        if (matches && (!section || heading.path.length > section.path.length)) section = heading
    }
    if (!section?.id || section.id.length > MAX_SECTION_ID_CHARS) return url
    // / and : are valid in a URL fragment, so keep them readable.
    return `${url}#${encodeURIComponent(section.id).replace(/%2F/g, "/").replace(/%3A/g, ":")}`
}

export function toRetrievedDocuments(data: estypes.SearchResponse<VercelDoc>): RetrievedDocument[] {
    return data.hits.hits.map((hit, index) => {
        const source = hit._source ?? {}
        const fragments = Object.values(hit.highlight ?? {}).flat().map((text) => text.trim()).filter(Boolean)
        const fallback = (source.description || source.content || "").trim()
        const passages = (fragments.length ? fragments : fallback ? [fallback] : []).map((text) =>
            text.length > MAX_PASSAGE_CHARS ? `${text.slice(0, MAX_PASSAGE_CHARS)}…` : text,
        )
        const pageUrl = typeof source.url === "string" && /^https:\/\//.test(source.url) ? source.url : null
        const url = pageUrl && sectionUrl(pageUrl, source.title ?? "", source.content, fragments[0])
        return {
            rank: index + 1,
            id: hit._id ?? pageUrl ?? `doc-${index + 1}`,
            title: source.title?.trim() || pageUrl || "Untitled page",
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
    const strategy = "hybrid-linear"
    const tags = { index: VERCEL_DOCS_INDEX, strategy }
    let outcome = "success"
    try {
        const searchStarted = performance.now()
        let result: estypes.SearchResponse<VercelDoc>
        try {
            result = await getSearchClient().search<VercelDoc>(buildSearchRequest(query), signal ? { signal } : undefined)
        } catch (error) {
            const errorName = error instanceof Error ? error.name : "UnknownError"
            outcome = signal?.aborted ? "cancelled" : errorName === "TimeoutError" ? "client_timeout" :
                error instanceof RetrievalError ? "configuration_error" : "transport_error"
            if (error instanceof RetrievalError) throw error
            // Do not log the client error object: it can contain authorization headers.
            if (outcome !== "cancelled") console.error(`Search unavailable for ${VERCEL_DOCS_INDEX}:`, errorName)
            throw new RetrievalError("Search is temporarily unavailable. Please try again.")
        }
        const searchElapsed = performance.now() - searchStarted
        if (result.timed_out) outcome = "search_timeout"
        else if (result._shards.failed) outcome = "failed_shards"
        if (typeof result.took === "number") {
            emitMetric("retrieval.search_took_ms", result.took, { ...tags, outcome })
            emitMetric("retrieval.search_overhead_ms", Math.max(0, searchElapsed - result.took), { ...tags, outcome })
        }
        if (outcome !== "success") throw new RetrievalError("Search could not complete. Please try again.")
        const documents = toRetrievedDocuments(result)
        emitMetric("retrieval.empty_context_rate", Number(!documents.some((doc) => doc.passages.length)), tags)
        return { query, index: VERCEL_DOCS_INDEX, strategy, latencyMs: Math.round(performance.now() - started), documents }
    } catch (error) {
        if (outcome === "success") outcome = "response_error"
        throw error
    } finally {
        const resultTags = { ...tags, outcome }
        emitMetric("retrieval.duration_ms", performance.now() - started, resultTags)
        if (outcome !== "cancelled") emitMetric("retrieval.error_rate", Number(outcome !== "success"), resultTags)
    }
}
