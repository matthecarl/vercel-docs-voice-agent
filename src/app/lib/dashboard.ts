import type { EvalRecord } from "./evaluation"
import { DEFAULT_REASONING_MODEL } from "./models"

export const DASHBOARD_RANGES = [7, 14, 30] as const
export type DashboardRange = typeof DASHBOARD_RANGES[number]

export const DASHBOARD_METRICS = {
    retrieval: "retrieval.duration_ms",
    firstResponse: "turn.first_response_ms",
    turnSuccess: "turn.success_rate",
    gatewayErrors: "gateway.error_rate",
} as const
export type DashboardMetric = keyof typeof DASHBOARD_METRICS

export const PILOT_TARGETS = { recall: .94, textMs: 2_000, voiceMs: 3_000, resolution: .7, savings: .2 }
/** The cost KPI compares candidates with the starting model, graded by one official judge. */
export const PILOT_COST = { baseline: DEFAULT_REASONING_MODEL, judge: "anthropic/claude-opus-5.5" }

export interface MetricValue {
    value: number | null
    count: number
}

export interface MetricSeries extends MetricValue {
    days: (MetricValue & { date: string })[]
    groups: (MetricValue & { model: string; dimension: string })[]
}

export interface DashboardReport {
    from: string
    through: string
    metrics: Record<DashboardMetric, MetricSeries>
    firstResponse: { text: MetricValue; voice: MetricValue }
    sessions: { resolved: number; escalated: number; unresolved: number; open: number }
}

export type CostRecord = Pick<EvalRecord, "at" | "surface" | "kind" | "model" | "question" | "judge" | "verdict" | "costUsd">

function latestGradedAnswers(records: CostRecord[], model: string) {
    const answers = new Map<string, CostRecord>()
    for (const record of records) {
        if (record.model !== model || !record.verdict || !record.judge || !record.question.trim()) continue
        const key = JSON.stringify([record.surface ?? "compare", record.kind, record.judge, record.question.trim()])
        const previous = answers.get(key)
        if (!previous || record.at >= previous.at) answers.set(key, record)
    }
    return answers
}

const sum = (values: number[]) => values.reduce((total, value) => total + value, 0)
const validCost = (value: number | null): value is number => value !== null && Number.isFinite(value) && value >= 0

export function compareMatchedCosts(records: CostRecord[], baselineModel: string, candidateModel: string) {
    const baseline = latestGradedAnswers(records, baselineModel)
    const candidate = latestGradedAnswers(records, candidateModel)
    const pairs = [...baseline].flatMap(([key, answer]) => {
        const match = candidate.get(key)
        return match ? [[answer, match] as const] : []
    })
    const priced = pairs.filter(([before, after]) => validCost(before.costUsd) && validCost(after.costUsd))
    const correctBefore = pairs.filter(([before]) => before.verdict === "correct").length
    const correctAfter = pairs.filter(([, after]) => after.verdict === "correct").length
    const complete = pairs.length > 0 && priced.length === pairs.length
    const baselineCost = complete && correctBefore ? sum(priced.map(([before]) => before.costUsd!)) / correctBefore : null
    const candidateCost = complete && correctAfter ? sum(priced.map(([, after]) => after.costUsd!)) / correctAfter : null
    const savings = baselineCost !== null && baselineCost > 0 && candidateCost !== null ? 1 - candidateCost / baselineCost : null
    return {
        pairs: pairs.length,
        priced: priced.length,
        baselineCost,
        candidateCost,
        baselineCorrect: pairs.length ? correctBefore / pairs.length : null,
        candidateCorrect: pairs.length ? correctAfter / pairs.length : null,
        savings,
        meetsTarget: correctAfter < correctBefore ? false : savings === null ? null : savings >= PILOT_TARGETS.savings - 1e-9,
    }
}
