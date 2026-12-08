#!/usr/bin/env node
// Score retrieval strategies for the Vercel docs index against a set of questions
// with known answer pages (scripts/vercel-docs-eval.json).
//
//   node --env-file=.env scripts/vercel-docs-eval.mjs [--index vercel-docs] [--variants bm25,rrf] [--sweep] [--verbose] [--save]
//
// Variant names also accept linear_<semantic %> and linear_<semantic %>_w<window>, e.g. linear_60 or
// linear_70_w100. --sweep runs a grid of those. Each variant reports latency (client wall clock and
// Elasticsearch `took`) after one untimed warm-up query; a retried 429 is timed on its last attempt only.
//
// --save writes the run to src/evals/results/retrieval.json for the Admin → Evals tab.
//
// Questions whose expected pages are not in the index are skipped, so a partial
// test index can be scored too.
import { readFile } from "node:fs/promises"
import { parseArgs } from "node:util"
import { Client } from "@elastic/elasticsearch"
import { publishEvalMetrics } from "./publish-eval-metrics.mjs"
import { saveResult } from "./eval-lib.mjs"

const { values } = parseArgs({
    options: {
        index: { type: "string", default: "vercel-docs" },
        variants: { type: "string" },
        reranker: { type: "string", default: ".jina-reranker-v3" },
        sweep: { type: "boolean", default: false },
        verbose: { type: "boolean", default: false },
        "metrics-url": { type: "string" },
        save: { type: "boolean", default: false },
    },
})

const SIZE = 10
const LEXICAL_FIELDS = ["title^3", "description^2", "content"]

const bm25 = (q) => ({ standard: { query: { multi_match: { query: q, fields: LEXICAL_FIELDS } } } })
const semantic = (q) => ({ standard: { query: { semantic: { field: "content_semantic", query: q } } } })
const rrf = (q, window, rankConstant) => ({
    rrf: { retrievers: [bm25(q), semantic(q)], rank_window_size: window, ...(rankConstant && { rank_constant: rankConstant }) },
})
// Weighted blend: min-max normalize each score list to 0-1, then sum with weights.
const linear = (q, semanticWeight, window = 50) => ({
    linear: {
        retrievers: [
            { retriever: semantic(q), weight: semanticWeight, normalizer: "minmax" },
            { retriever: bm25(q), weight: 1 - semanticWeight, normalizer: "minmax" },
        ],
        rank_window_size: window,
    },
})
const rerankOver = (retriever, q) => ({
    text_similarity_reranker: {
        retriever,
        field: "content",
        inference_id: values.reranker,
        inference_text: q,
        rank_window_size: 50,
        // Send each page's 2 best chunks so long pages are not truncated by the reranker. The
        // default chunks fill the reranker's window, and 50 pages of them can exceed its
        // 200,000-token request limit, so keep them small.
        chunk_rescorer: { size: 2, chunking_settings: { strategy: "sentence", max_chunk_size: 250, sentence_overlap: 0 } },
    },
})

const VARIANTS = {
    bm25,
    semantic,
    // Reciprocal rank fusion of bm25 and semantic. rank_window_size defaults to size and
    // rank_constant to 60.
    rrf: (q) => rrf(q, SIZE),
    rrf_w50: (q) => rrf(q, 50),
    // The app's previous query: window 10, rank_constant 1. The app now uses linear_70
    // (src/app/lib/server/retrieval.ts buildSearchRequest), which is what `production` names
    // in the saved snapshot.
    rrf_k1: (q) => rrf(q, 10, 1),
    linear_70: (q) => linear(q, 0.7),
    linear_85: (q) => linear(q, 0.85),
    rerank: (q) => rerankOver(rrf(q, 50), q),
    rerank_semantic: (q) => rerankOver(semantic(q), q),
}

// linear_<semantic %> or linear_<semantic %>_w<window>, for sweeps.
const SWEEP_VARIANT = /^linear_(\d{1,3})(?:_w(\d{1,3}))?$/
function resolveVariant(name) {
    if (VARIANTS[name]) return VARIANTS[name]
    const match = SWEEP_VARIANT.exec(name)
    if (!match || Number(match[1]) > 100) return undefined
    const weight = Number(match[1]) / 100
    const window = match[2] ? Number(match[2]) : 50
    return (q) => linear(q, weight, window)
}
// Weights at the 50-wide window, then windows at the current 70/30 weight.
const SWEEP = ["linear_50", "linear_60", "linear_70", "linear_80", "linear_90", "linear_70_w10", "linear_70_w25", "linear_70_w100"]

const node = process.env.ELASTICSEARCH_CAPSTONE_URL
const apiKey = process.env.ELASTICSEARCH_CAPSTONE_API_KEY
if (!node || !apiKey) throw new Error("Set ELASTICSEARCH_CAPSTONE_URL and ELASTICSEARCH_CAPSTONE_API_KEY")
const client = new Client({ node, auth: { apiKey }, requestTimeout: 60000 })

const variantNames = values.variants ? values.variants.split(",") : values.sweep ? SWEEP : Object.keys(VARIANTS)
for (const name of variantNames) if (!resolveVariant(name)) throw new Error(`Unknown variant ${name}`)

const questions = JSON.parse(await readFile(new URL("./vercel-docs-eval.json", import.meta.url), "utf8"))
const allExpected = [...new Set(questions.flatMap((q) => q.expected))]
const present = await client.search({ index: values.index, size: allExpected.length, _source: false, query: { ids: { values: allExpected } } })
const inIndex = new Set(present.hits.hits.map((hit) => hit._id))
const scored = questions.filter((q) => q.expected.some((url) => inIndex.has(url)))
console.log(`index ${values.index} | questions scored ${scored.length} of ${questions.length} (others have no answer page in the index)\n`)

// The reranker on EIS is rate limited, so back off and retry on 429.
async function searchWithRetry(request) {
    for (let attempt = 0; ; attempt++) {
        try {
            const started = performance.now()
            const response = await client.search(request)
            return { response, ms: performance.now() - started }
        } catch (error) {
            if (error.meta?.statusCode !== 429 || attempt >= 5) throw error
            await new Promise((resolve) => setTimeout(resolve, 2000 * 2 ** attempt))
        }
    }
}

const results = {}
for (const name of variantNames) {
    results[name] = []
    const build = resolveVariant(name)
    // Untimed warm-up so connection setup and a cold query embedding do not skew the first sample.
    await searchWithRetry({ index: values.index, size: SIZE, _source: false, retriever: build(scored[0]?.question ?? "warm up") }).catch(() => undefined)
    for (const q of scored) {
        try {
            const { response, ms } = await searchWithRetry({ index: values.index, size: SIZE, _source: ["title"], retriever: build(q.question) })
            if (response.timed_out || response._shards.failed) throw new Error("Incomplete search response")
            const ids = response.hits.hits.map((hit) => hit._id)
            const rank = ids.findIndex((id) => q.expected.includes(id)) + 1 // 0 = not in top SIZE
            results[name].push({ q, rank, ms, took: response.took, top: response.hits.hits.slice(0, 3).map((hit) => hit._source.title) })
        } catch (error) {
            // Count a failed search as a miss, and say so, rather than lose the whole run.
            console.error(`${name}: search failed for "${q.question}": ${error.meta?.statusCode ?? ""} ${error.message}`)
            results[name].push({ q, rank: 0, top: ["(search failed)"], failed: true })
        }
    }
    const failed = results[name].filter((r) => r.failed).length
    if (failed) console.error(`${name}: ${failed} searches failed and count as misses`)
}

const pct = (n, d) => (d ? `${((100 * n) / d).toFixed(0)}%` : "-")
const summarize = (rows) => {
    const n = rows.length
    const hit = (k) => rows.filter((r) => r.rank && r.rank <= k).length
    const mrr = rows.reduce((sum, r) => sum + (r.rank ? 1 / r.rank : 0), 0) / (n || 1)
    return { "@1": pct(hit(1), n), "@5": pct(hit(5), n), "@10": pct(hit(10), n), MRR: mrr.toFixed(3) }
}

console.log("Recall@k (right page in top k) and MRR@10, all questions:")
console.table(Object.fromEntries(variantNames.map((name) => [name, summarize(results[name])])))

const quantile = (values, p) => {
    if (!values.length) return null
    const sorted = [...values].sort((a, b) => a - b)
    return sorted[Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1)]
}
const latency = (rows) => {
    const ok = rows.filter((r) => !r.failed)
    const wall = ok.map((r) => r.ms)
    const took = ok.map((r) => r.took).filter(Number.isFinite)
    const fmt = (n) => (n === null ? "-" : `${Math.round(n)} ms`)
    return { "p50 wall": fmt(quantile(wall, 0.5)), "p95 wall": fmt(quantile(wall, 0.95)), "p50 took": fmt(quantile(took, 0.5)), "p95 took": fmt(quantile(took, 0.95)) }
}
console.log("Latency per search (wall = client round trip, took = Elasticsearch):")
console.table(Object.fromEntries(variantNames.map((name) => [name, latency(results[name])])))

console.log("Recall@5 by question type:")
const types = [...new Set(scored.map((q) => q.type))]
console.table(
    Object.fromEntries(
        variantNames.map((name) => [
            name,
            Object.fromEntries(types.map((t) => [`${t} (${scored.filter((q) => q.type === t).length})`, summarize(results[name].filter((r) => r.q.type === t))["@5"]])),
        ]),
    ),
)

if (values.verbose) {
    for (const name of variantNames) {
        const misses = results[name].filter((r) => r.rank !== 1)
        if (!misses.length) continue
        console.log(`\n${name}: not ranked #1`)
        for (const r of misses) console.log(`  [${r.rank || "miss"}] ${r.q.question}\n        top 3: ${r.top.join(" | ")}`)
    }
}

if (values["metrics-url"] && scored.length) {
    await publishEvalMetrics(values["metrics-url"], variantNames.map((strategy) => {
        const rows = results[strategy]
        return {
            kind: "retrieval_eval",
            strategy,
            hitAt10: rows.filter(({ rank }) => rank > 0 && rank <= SIZE).length / rows.length,
            mrrAt10: rows.reduce((sum, { rank }) => sum + (rank > 0 && rank <= SIZE ? 1 / rank : 0), 0) / rows.length,
            scored: rows.length,
            coverage: scored.length / questions.length,
            searchErrorRate: rows.filter(({ failed }) => failed).length / rows.length,
        }
    }))
}

if (values.save && scored.length) {
    const rate = (rows, k) => rows.length ? rows.filter((r) => r.rank && r.rank <= k).length / rows.length : null
    const file = await saveResult("retrieval", {
        kind: "retrieval_eval",
        generatedAt: new Date().toISOString(),
        index: values.index,
        dataset: "scripts/vercel-docs-eval.json",
        questions: questions.length,
        scored: scored.length,
        production: "linear_70",
        types: types.map((type) => ({ type, n: scored.filter((q) => q.type === type).length })),
        strategies: variantNames.map((name) => {
            const rows = results[name]
            return {
                name,
                recallAt1: rate(rows, 1),
                recallAt5: rate(rows, 5),
                recallAt10: rate(rows, 10),
                mrr: rows.reduce((sum, r) => sum + (r.rank ? 1 / r.rank : 0), 0) / rows.length,
                failed: rows.filter((r) => r.failed).length,
                byType: Object.fromEntries(types.map((type) => [type, rate(rows.filter((r) => r.q.type === type), 5)])),
                latency: latency(rows),
                misses: rows.filter((r) => !r.rank).map((r) => r.q.question),
            }
        }),
    })
    console.log(`\nsaved ${file}`)
}
