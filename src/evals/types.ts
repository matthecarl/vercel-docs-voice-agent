// Shapes of the offline eval snapshots in src/evals/results, written by
// `--save` on scripts/vercel-docs-eval.mjs, answer-golden-eval.mjs, and
// voice-wer-eval.mjs. A file holds null until its suite has been run.

export interface RetrievalStrategyResult {
    name: string
    recallAt1: number | null
    recallAt5: number | null
    recallAt10: number | null
    mrr: number
    failed: number
    byType: Record<string, number | null>
    misses: string[]
}

export interface RetrievalEvalResult {
    kind: "retrieval_eval"
    generatedAt: string
    index: string
    dataset: string
    questions: number
    scored: number
    production: string
    types: { type: string; n: number }[]
    strategies: RetrievalStrategyResult[]
}

export interface GoldenGrade {
    verdict?: string
    score?: number
    factCoverage?: number | null
    summary?: string
    costUsd?: number | null
    error?: string
}

export interface GoldenSummaryRow {
    model: string
    judge: string
    graded: number
    errors: number
    meanScore: number | null
    correctRate: number | null
    factCoverage: number | null
    declineAccuracy: number | null
    falseDeclineRate: number | null
    retrievalHitRate: number | null
    judgeCostUsd: number | null
}

export interface GoldenEvalResult {
    kind: "answer_golden"
    generatedAt: string
    durationMs: number
    app: string
    dataset: string
    items: number
    models: string[]
    judges: string[]
    summary: GoldenSummaryRow[]
    byCategory: { model: string; judge: string; category: string; n: number; meanScore: number | null }[]
    agreement: {
        model: string
        judges: [string, string]
        compared: number
        verdictAgreement: number | null
        meanScoreGap: number | null
        disagreements: { id: string; verdicts: [string, string] }[]
    }[]
    rows: {
        id: string
        category: string
        question: string
        shouldDecline: boolean
        model: string
        retrievalHit: boolean | null
        answerCostUsd?: number | null
        answer: string | null
        error: string | null
        grades: Record<string, GoldenGrade>
    }[]
}

export interface WerTotals {
    samples: number
    errors: number
    wordErrors: number
    referenceWords: number
    wer: number | null
    exactMatchRate: number | null
    termRecall: number | null
    medianLatencyMs: number | null
}

export interface WerEvalResult {
    kind: "stt_eval"
    generatedAt: string
    source: "synthetic-tts" | "labeled-file"
    dataset: string
    app: string | null
    samples: number
    speech: { voice: string; ok: number; errors: number; medianLatencyMs: number | null }[]
    models: (WerTotals & { model: string })[]
    byVoice: (WerTotals & { model: string; voice: string | null })[]
    worst: { model: string; voice: string | null; id: string | null; reference: string; hypothesis: string; wer: number }[]
}
