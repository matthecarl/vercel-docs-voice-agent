import { Client, errors, type estypes } from "@elastic/elasticsearch"
import { context } from "@opentelemetry/api"
import { suppressTracing } from "@opentelemetry/core"
import { waitUntil } from "@vercel/functions"
import { DASHBOARD_METRICS, type DashboardMetric, type DashboardRange, type DashboardReport, type MetricSeries, type MetricValue } from "@/app/lib/dashboard"
import type { SessionOutcome } from "@/app/lib/outcomes"

const INDEX = "zeit-docs-dashboard"
const environment = () => process.env.VERCEL_ENV || "development"
const DASHBOARD_NAMES = new Set<string>(Object.values(DASHBOARD_METRICS))
const DAY = 86_400_000

interface DashboardDocument {
    name: string
    environment: string
    at: number
    value?: number
    model?: string
    mode?: string
    operation?: string
    surface?: string
    outcome?: string
}

let client: Client | undefined
let indexReady: Promise<void> | undefined
let pending: DashboardDocument[] | null = null

function dashboardClient() {
    if (client) return client
    const node = process.env.ELASTICSEARCH_CAPSTONE_URL
    const apiKey = process.env.ELASTICSEARCH_CAPSTONE_API_KEY
    if (!node || !apiKey) return undefined
    client = new Client({ node, auth: { apiKey }, requestTimeout: 5_000, maxRetries: 0 })
    return client
}

function ensureIndex(es: Client) {
    indexReady ??= es.indices.create({
        index: INDEX,
        settings: { number_of_shards: 1 },
        mappings: {
            dynamic: "strict",
            properties: {
                name: { type: "keyword" },
                environment: { type: "keyword" },
                at: { type: "date" },
                observedAt: { type: "long" },
                value: { type: "double" },
                model: { type: "keyword" },
                mode: { type: "keyword" },
                operation: { type: "keyword" },
                surface: { type: "keyword" },
                outcome: { type: "keyword" },
            },
        },
    }).then(() => undefined).catch((error: unknown) => {
        if (error instanceof errors.ResponseError && error.body?.error?.type === "resource_already_exists_exception") return
        // A key that can write but not create indices can still use a pre-created index.
        if (error instanceof errors.ResponseError && error.statusCode === 403) {
            console.warn("[dashboard] index creation not permitted; writing to the existing index")
            return
        }
        indexReady = undefined
        throw error
    })
    return indexReady
}

// Writes outlive the request. @vercel/otel ends a request's open spans when it finishes, so
// traced Elasticsearch calls here would be ended twice; these analytics writes are not traced.
function background(work: () => Promise<unknown>) {
    const untraced = context.with(suppressTracing(context.active()), work)
    waitUntil(untraced.catch((error: unknown) => {
        const type = error instanceof errors.ResponseError ? error.body?.error?.type : undefined
        console.warn("[dashboard] collection failed", error instanceof Error ? error.name : "unknown", type ?? "")
    }))
}

export function collectDashboardMetric(name: string, value: number, tags?: Record<string, string>) {
    if (!DASHBOARD_NAMES.has(name)) return
    const es = dashboardClient()
    if (!es) return
    if (!pending) {
        const batch: DashboardDocument[] = []
        pending = batch
        background(() => Promise.resolve().then(async () => {
            pending = null
            await ensureIndex(es)
            const result = await es.bulk({
                operations: batch.flatMap((document) => [{ index: { _index: INDEX } }, document]),
            })
            if (result.errors) {
                const rejected = result.items.find((item) => item.index?.error)?.index?.error?.type
                console.warn("[dashboard] some metric samples were rejected", rejected ?? "")
            }
        }))
    }
    pending.push({
        name, value, at: Date.now(), environment: environment(),
        model: tags?.model, mode: tags?.mode, operation: tags?.operation, surface: tags?.surface,
    })
}

export function collectSessionOutcome(id: string, surface: "chat" | "realtime", outcome: SessionOutcome, observedAt: number) {
    const es = dashboardClient()
    if (!es) return
    const env = environment()
    // The script compares instead of using Math.min, which returns a double the date field rejects.
    background(() => ensureIndex(es).then(() => es.update({
        index: INDEX,
        id: `session:${env}:${surface}:${id}`,
        retry_on_conflict: 4,
        scripted_upsert: true,
        upsert: {},
        script: {
            source: `
                if (ctx.op == 'create') {
                    ctx._source.putAll(params.session);
                } else {
                    if (params.session.at < ctx._source.at) ctx._source.at = params.session.at;
                    if (params.session.observedAt >= ctx._source.observedAt) {
                        ctx._source.observedAt = params.session.observedAt;
                        ctx._source.outcome = params.session.outcome;
                    }
                }
            `,
            params: { session: { name: "session.outcome", environment: env, at: observedAt, observedAt, surface, outcome } },
        },
    })))
}

type Aggregation = estypes.AggregationsAggregationContainer
type Bucket = {
    key?: string | number | string[]
    doc_count: number
    p95?: { values: Record<string, number | null> }
    rate?: { value: number | null }
    days?: { buckets: Bucket[] }
    groups?: { buckets: Bucket[] }
}

const latency: Record<string, Aggregation> = { p95: { percentiles: { field: "value", percents: [95] } } }
const rate: Record<string, Aggregation> = { rate: { avg: { field: "value" } } }

function metricAggregation(metric: DashboardMetric, start: number, end: number): Aggregation {
    const measure = metric === "retrieval" || metric === "firstResponse" ? latency : rate
    const dimension = metric === "gatewayErrors" ? "operation" : "mode"
    return {
        filter: { term: { name: DASHBOARD_METRICS[metric] } },
        aggs: {
            ...measure,
            days: {
                date_histogram: { field: "at", calendar_interval: "day", min_doc_count: 0, extended_bounds: { min: start, max: end - 1 } },
                aggs: measure,
            },
            ...(metric !== "retrieval" && {
                groups: { multi_terms: { terms: [{ field: "model" }, { field: dimension }], size: 60 }, aggs: measure },
            }),
        },
    }
}

function scopedFirstResponse(surface: string, mode: string): Aggregation {
    return {
        filter: { bool: { filter: [{ term: { name: DASHBOARD_METRICS.firstResponse } }, { term: { surface } }, { term: { mode } }] } },
        aggs: latency,
    }
}

function metricValue(bucket?: Bucket): MetricValue {
    const count = bucket?.doc_count ?? 0
    return { count, value: count ? bucket?.p95?.values["95.0"] ?? bucket?.rate?.value ?? null : null }
}

function series(bucket?: Bucket): MetricSeries {
    return {
        ...metricValue(bucket),
        days: (bucket?.days?.buckets ?? []).map((day) => ({
            date: new Date(Number(day.key)).toISOString().slice(0, 10),
            ...metricValue(day),
        })),
        groups: (bucket?.groups?.buckets ?? []).flatMap((group) => Array.isArray(group.key) ? [{
            model: group.key[0], dimension: group.key[1], ...metricValue(group),
        }] : []),
    }
}

export async function readDashboard(range: DashboardRange, now = Date.now()): Promise<DashboardReport> {
    const es = dashboardClient()
    if (!es) throw new Error("Dashboard storage is not configured")
    const end = Math.floor(now / DAY) * DAY + DAY
    const start = end - range * DAY
    const response = await es.search<never, Record<string, Bucket>>({
        index: INDEX,
        ignore_unavailable: true,
        allow_partial_search_results: false,
        size: 0,
        query: { bool: { filter: [{ term: { environment: environment() } }, { range: { at: { gte: start, lt: end } } }] } },
        aggs: {
            retrieval: metricAggregation("retrieval", start, end),
            firstResponse: metricAggregation("firstResponse", start, end),
            turnSuccess: metricAggregation("turnSuccess", start, end),
            gatewayErrors: metricAggregation("gatewayErrors", start, end),
            pilotText: scopedFirstResponse("chat", "text"),
            pilotVoice: scopedFirstResponse("realtime", "realtime"),
            sessions: {
                filter: { term: { name: "session.outcome" } },
                aggs: { groups: { terms: { field: "outcome", size: 4 } } },
            },
        },
    })
    if (response.timed_out) throw new Error("Dashboard search timed out")
    const data = response.aggregations
    const sessions = { resolved: 0, escalated: 0, unresolved: 0, open: 0 }
    for (const bucket of data?.sessions?.groups?.buckets ?? []) {
        const outcome = bucket.key as SessionOutcome
        if (Object.hasOwn(sessions, outcome)) sessions[outcome] = bucket.doc_count
    }
    return {
        from: new Date(start).toISOString().slice(0, 10),
        through: new Date(now).toISOString().slice(0, 10),
        metrics: {
            retrieval: series(data?.retrieval), firstResponse: series(data?.firstResponse),
            turnSuccess: series(data?.turnSuccess), gatewayErrors: series(data?.gatewayErrors),
        },
        firstResponse: { text: metricValue(data?.pilotText), voice: metricValue(data?.pilotVoice) },
        sessions,
    }
}
