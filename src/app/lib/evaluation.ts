// Answer grading shared by the server judge and the browser. A judge model
// compares each answer with the live Vercel documentation pages it was
// retrieved from. Browser-safe: no credentials, no server imports.

/** Default judge. Any reasoning model can judge; a judge may favor answers from its own provider, so cross-check with another. */
export const DEFAULT_JUDGE_MODEL = "openai/gpt-5-mini"

export type Verdict ="correct" | "partially_correct" | "incorrect" | "declined"
export type AnswerKind = "text" | "voice"
/** Where an answer was given: a Compare run, a Chat turn, or a live Realtime voice turn. */
export type AnswerSurface = "compare" | "chat" | "realtime"

export const VERDICTS: Verdict[] = ["correct", "partially_correct", "incorrect", "declined"]

export const VERDICT_LABELS: Record<Verdict, string> = {
    correct: "Correct",
    partially_correct: "Partly correct",
    incorrect: "Incorrect",
    declined: "Declined",
}

export interface GradeSource {
    rank: number
    title: string
    url: string | null
    /** "live" when the current page was fetched from vercel.com/docs, "index" when only the indexed excerpt was available. */
    checked: "live" | "index"
    lastUpdated: string | null
}

export interface AnswerGrade {
    verdict: Verdict
    /** The live docs or excerpts contain an answer to the question. False with "declined" means a retrieval gap, not a model error. */
    docsCoverQuestion: boolean
    /** Each 1 (poor) to 5 (excellent). */
    correctness: number
    groundedness: number
    completeness: number
    citations: number
    /** 0-100 weighted quality score. */
    score: number
    summary: string
    unsupportedClaims: string[]
    missing: string[]
    sources: GradeSource[]
    judge: { model: string; label: string; latencyMs: number; costUsd: number | null }
    /** Share (0-1) of the golden-set reference facts the answer states. Only set when a reference was given. */
    factCoverage?: number
}

/** A human-written expectation from the golden answer set. The live docs stay the source of truth. */
export interface GradeReference {
    /** Key facts a complete answer states. Empty when the assistant should decline. */
    facts: string[]
    /** The docs do not answer the question, so the right reply says so. */
    shouldDecline: boolean
}

/** Weights favor being right over being thorough: correctness 40, groundedness 30, completeness 20, citations 10. */
export function qualityScore(scores: { correctness: number; groundedness: number; completeness: number; citations: number }): number {
    const unit = (value: number) => (Math.min(5, Math.max(1, value)) - 1) / 4
    const weighted = 0.4 * unit(scores.correctness) + 0.3 * unit(scores.groundedness) + 0.2 * unit(scores.completeness) + 0.1 * unit(scores.citations)
    return Math.round(weighted * 100)
}

/** The outcome proxy for one answer: it answered the question without material errors. */
export function isResolvedAnswer(grade: Pick<AnswerGrade, "verdict"> | null | undefined): boolean {
    return grade?.verdict === "correct"
}

/** One graded (or ungraded) answer, kept in this browser for cross-run results. */
export interface EvalRecord {
    id: string
    at: string
    /** Missing on records saved before Chat and Realtime answers were kept: those came from Compare. */
    surface?: AnswerSurface
    question: string
    kind: AnswerKind
    /** Reasoning model id or voice profile id. */
    model: string
    label: string
    /** Time to first token (text) or first audio (voice). */
    firstResponseMs: number | null
    totalMs: number | null
    costUsd: number | null
    outputTokens: number | null
    score: number | null
    verdict: Verdict | null
    docsCoverQuestion: boolean | null
    judge: string | null
}

export interface ModelSummary {
    key: string
    surface: AnswerSurface
    kind: AnswerKind
    model: string
    label: string
    runs: number
    graded: number
    medianScore: number | null
    /** Share of graded answers with a "correct" verdict. */
    resolvedRate: number | null
    medianFirstResponseMs: number | null
    medianTotalMs: number | null
    avgCostUsd: number | null
    /** Total cost divided by resolved answers: the outcome-priced view. */
    costPerResolvedUsd: number | null
}

export function median(values: number[]): number | null {
    if (!values.length) return null
    const sorted = [...values].sort((a, b) => a - b)
    const middle = Math.floor(sorted.length / 2)
    return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2
}

const numbers = (values: (number | null)[]) => values.filter((value): value is number => typeof value === "number" && Number.isFinite(value))

/** Aggregate records per surface and model (text and voice kept apart), in first-seen order. */
export function summarizeByModel(records: EvalRecord[]): ModelSummary[] {
    const groups = new Map<string, EvalRecord[]>()
    for (const record of records) {
        const key = `${record.surface ?? "compare"}:${record.kind}:${record.model}`
        groups.set(key, [...(groups.get(key) ?? []), record])
    }
    return [...groups.entries()].map(([key, group]) => {
        const graded = group.filter((record) => record.verdict !== null)
        const resolved = graded.filter((record) => record.verdict === "correct").length
        const costs = numbers(group.map((record) => record.costUsd))
        const totalCost = costs.reduce((sum, value) => sum + value, 0)
        return {
            key,
            surface: group[0].surface ?? "compare",
            kind: group[0].kind,
            model: group[0].model,
            label: group.at(-1)!.label,
            runs: group.length,
            graded: graded.length,
            medianScore: median(numbers(graded.map((record) => record.score))),
            resolvedRate: graded.length ? resolved / graded.length : null,
            medianFirstResponseMs: median(numbers(group.map((record) => record.firstResponseMs))),
            medianTotalMs: median(numbers(group.map((record) => record.totalMs))),
            avgCostUsd: costs.length ? totalCost / costs.length : null,
            // Only meaningful when every answer reported a cost.
            costPerResolvedUsd: costs.length === group.length && graded.length === group.length && resolved ? totalCost / resolved : null,
        }
    })
}
