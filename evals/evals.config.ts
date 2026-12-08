import { defineEvalConfig } from "eve/evals"

// Each golden question makes one model call plus a docs search, so keep the
// fan-out small enough for the AI Gateway and the Elasticsearch cluster.
export default defineEvalConfig({
    maxConcurrency: 4,
    timeoutMs: 120_000,
})
