import { getCache, waitUntil } from "@vercel/functions"
import { emitMetric } from "./metrics"
import { retrieveVercelDocs, VERCEL_DOCS_INDEX, type RetrievalResult } from "./retrieval"

export type CachedRetrievalResult = RetrievalResult & { cached: boolean }

// Repeated questions (the same question asked of several models, a Compare
// rerun, a common chat question) reuse one Elasticsearch lookup through the
// Vercel Runtime Cache; outside Vercel it falls back to an in-memory cache.
// Bump the version when retrieval tuning changes, or expire the index tag
// after reindexing.
const CACHE_TTL_SECONDS = 60 * 60
const CACHE_KEY_VERSION = "v1"
const cache = getCache({ namespace: "docs-search" })

function cacheKey(query: string): string {
    return `${CACHE_KEY_VERSION}:${VERCEL_DOCS_INDEX}:${query.toLowerCase().replace(/\s+/g, " ")}`
}

async function readCache(key: string): Promise<RetrievalResult | null> {
    try {
        return (await cache.get(key)) as RetrievalResult | null
    } catch (error) {
        console.warn("Docs search cache read failed:", error instanceof Error ? error.name : "UnknownError")
        return null
    }
}

async function writeCache(key: string, retrieval: RetrievalResult): Promise<void> {
    try {
        await cache.set(key, retrieval, { ttl: CACHE_TTL_SECONDS, tags: [VERCEL_DOCS_INDEX], name: "vercel-docs-search" })
    } catch (error) {
        console.warn("Docs search cache write failed:", error instanceof Error ? error.name : "UnknownError")
    }
}

/**
 * retrieveVercelDocs through the Runtime Cache. Pass noCache for measurements
 * (eval sweeps) that must reach Elasticsearch every time. Cache hits do not
 * emit retrieval.duration_ms; retrieval.cache_hit_rate records hits and misses.
 */
export async function cachedRetrieveVercelDocs(
    query: string,
    { signal, noCache = false }: { signal?: AbortSignal; noCache?: boolean } = {},
): Promise<CachedRetrievalResult> {
    if (noCache) return { ...(await retrieveVercelDocs(query, signal)), cached: false }

    const started = performance.now()
    const key = cacheKey(query)
    const cached = await readCache(key)
    const tags = { index: VERCEL_DOCS_INDEX }
    if (cached) {
        emitMetric("retrieval.cache_hit_rate", 1, tags)
        // latencyMs reports this request, not the original lookup.
        return { ...cached, query, latencyMs: Math.round(performance.now() - started), cached: true }
    }
    const retrieval = await retrieveVercelDocs(query, signal)
    emitMetric("retrieval.cache_hit_rate", 0, tags)
    // Empty results are not cached so a transient index problem does not stick.
    if (retrieval.documents.length) waitUntil(writeCache(key, retrieval))
    return { ...retrieval, cached: false }
}
