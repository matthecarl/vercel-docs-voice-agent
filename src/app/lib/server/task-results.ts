import { Client, errors } from "@elastic/elasticsearch"
import { z } from "zod"
import { TASK_MAX_PAGE, TASK_MODES, TASK_PAGE_SIZE, TASK_REPORT_DAYS, type TaskReport, type TaskResult, type TaskSnapshot } from "@/app/lib/task-results"

const INDEX = "zeit-docs-task-results"
const environment = () => process.env.VERCEL_ENV || "development"
const model = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/)

export const taskSchema = z.strictObject({
    taskId: z.uuidv4(),
    revision: z.int().min(1).max(500_000),
    mode: z.enum(TASK_MODES),
    model,
    models: z.array(model).min(1).max(40),
    costUsd: z.number().min(0).max(10_000).nullable(),
    costStatus: z.enum(["reported", "partial", "unavailable"]),
    feedback: z.enum(["yes", "no"]).nullable(),
    escalated: z.boolean(),
    elapsedMs: z.int().min(0).max(2_147_483_647).nullable(),
    turns: z.int().min(1).max(100_000),
}).refine((task) => task.models.includes(task.model) && (task.costStatus === "unavailable") === (task.costUsd === null))

export const taskReportSchema = z.strictObject({
    password: z.string().max(512),
    mode: z.enum(["all", ...TASK_MODES]),
    page: z.int().min(0).max(TASK_MAX_PAGE),
})

let client: Client | undefined
let indexReady: Promise<void> | undefined

function taskClient() {
    if (client) return client
    const node = process.env.ELASTICSEARCH_CAPSTONE_URL
    const apiKey = process.env.ELASTICSEARCH_CAPSTONE_API_KEY
    if (!node || !apiKey) throw new Error("Task results storage is not configured")
    client = new Client({ node, auth: { apiKey }, requestTimeout: 8_000, maxRetries: 0 })
    return client
}

function ensureIndex(es: Client) {
    indexReady ??= es.indices.create({
        index: INDEX,
        settings: { number_of_shards: 1 },
        mappings: {
            dynamic: "strict",
            properties: {
                taskId: { type: "keyword" },
                environment: { type: "keyword" },
                createdAt: { type: "date" },
                revision: { type: "integer" },
                mode: { type: "keyword" },
                model: { type: "keyword" },
                models: { type: "keyword" },
                costUsd: { type: "double" },
                costStatus: { type: "keyword" },
                feedback: { type: "keyword" },
                escalated: { type: "boolean" },
                elapsedMs: { type: "integer" },
                turns: { type: "integer" },
            },
        },
    }).then(() => undefined).catch((error: unknown) => {
        if (error instanceof errors.ResponseError && error.body?.error?.type === "resource_already_exists_exception") return
        indexReady = undefined
        throw error
    })
    return indexReady
}

export async function saveTaskResult(task: TaskSnapshot) {
    const es = taskClient()
    await ensureIndex(es)
    const env = environment()
    await es.update({
        index: INDEX,
        id: `${env}:${task.taskId}`,
        retry_on_conflict: 4,
        refresh: "wait_for",
        scripted_upsert: true,
        upsert: {},
        script: {
            source: `
                if (ctx.op == 'create') {
                    ctx._source.putAll(params.task);
                    ctx._source.environment = params.environment;
                    ctx._source.createdAt = params.createdAt;
                } else if (params.task.revision > ctx._source.revision && params.task.mode == ctx._source.mode) {
                    ctx._source.putAll(params.task);
                } else {
                    ctx.op = 'noop';
                }
            `,
            params: { task, environment: env, createdAt: new Date().toISOString() },
        },
    })
}

export async function readTaskReport(mode: TaskSnapshot["mode"] | "all", page: number): Promise<TaskReport> {
    const es = taskClient()
    const report: TaskReport = { scores: TASK_MODES.map((item) => ({ mode: item, started: 0, confirmed: 0, answered: 0 })), results: [], hasMore: false }
    type ModeBucket = { doc_count: number; confirmed: { doc_count: number }; answered: { doc_count: number } }
    const response = await es.search<TaskResult, { modes: { buckets: Record<string, ModeBucket> } }>({
        index: INDEX,
        ignore_unavailable: true,
        query: { bool: { filter: [{ term: { environment: environment() } }, { range: { createdAt: { gte: `now-${TASK_REPORT_DAYS}d` } } }] } },
        post_filter: mode === "all" ? undefined : { term: { mode } },
        aggs: {
            modes: {
                filters: { filters: Object.fromEntries(TASK_MODES.map((item) => [item, { term: { mode: item } }])) },
                aggs: {
                    answered: { filter: { terms: { feedback: ["yes", "no"] } } },
                    confirmed: { filter: { bool: { filter: [{ term: { feedback: "yes" } }, { term: { escalated: false } }] } } },
                },
            },
        },
        from: page * TASK_PAGE_SIZE,
        size: TASK_PAGE_SIZE,
        track_total_hits: true,
        sort: [{ createdAt: "desc" }, { taskId: "asc" }],
        _source: { excludes: ["environment"] },
    })
    for (const score of report.scores) {
        const bucket = response.aggregations?.modes.buckets[score.mode]
        if (!bucket) continue
        score.started = bucket.doc_count
        score.confirmed = bucket.confirmed.doc_count
        score.answered = bucket.answered.doc_count
    }
    report.results = response.hits.hits.flatMap((hit) => hit._source ? [hit._source] : [])
    const total = response.hits.total
    report.hasMore = page < TASK_MAX_PAGE && (typeof total === "number" ? total : total?.value ?? 0) > (page + 1) * TASK_PAGE_SIZE
    return report
}
