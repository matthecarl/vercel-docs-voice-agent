import { useState } from "react"
import { evalHistory, useStoredList } from "@/app/lib/client/history"
import { formatCost } from "@/app/lib/client/zeit"
import { compareMatchedCosts, PILOT_COST, PILOT_TARGETS, type CostRecord, type DashboardRange } from "@/app/lib/dashboard"
import { VERDICT_LABELS, type Verdict } from "@/app/lib/evaluation"
import { getJudgeModel, getReasoningModel } from "@/app/lib/models"
import type { GoldenEvalResult } from "@/evals/types"
import answersSnapshot from "@/evals/results/answers.json"
import { percentage, shortDate } from "./DashboardCharts"
import styles from "./DashboardView.module.css"

const snapshot = answersSnapshot as unknown as GoldenEvalResult | null
const benchmark = snapshot?.rows.flatMap((row): CostRecord[] => Object.entries(row.grades).flatMap(([judge, grade]) =>
    typeof grade.verdict === "string" && Object.hasOwn(VERDICT_LABELS, grade.verdict) ? [{
        at: snapshot.generatedAt, model: row.model, kind: "text", question: row.question,
        judge, verdict: grade.verdict as Verdict, costUsd: row.answerCostUsd ?? null,
    }] : [])) ?? []

export function DashboardCost({ days, from }: { days: DashboardRange; from?: string }) {
    const browser = useStoredList(evalHistory)
    const [source, setSource] = useState("benchmark")
    const [today] = useState(() => Math.floor(Date.now() / 86_400_000) * 86_400_000)
    const start = from ? Date.parse(from) : today - (days - 1) * 86_400_000
    const sourceRecords = source === "benchmark" ? benchmark : browser.filter((record) => Date.parse(record.at) >= start)
    return (
        <article className={`${styles.pilotCard} ${styles.costCard}`} aria-labelledby="dashboard-cost-title">
            <div className={styles.pilotHeader}>
                <div>
                    <h3 id="dashboard-cost-title">Cost per correct answer</h3>
                    <p>Target <strong>≥{percentage(PILOT_TARGETS.savings)} savings</strong> with equal or better correctness</p>
                </div>
                <label>Data source
                    <select className="select" value={source} onChange={(event) => setSource(event.target.value)}>
                        <option value="benchmark">Saved answer eval</option>
                        <option value="browser">Pilot runs in this browser</option>
                    </select>
                </label>
            </div>
            <CostComparison key={source} records={sourceRecords} saved={source === "benchmark"} />
        </article>
    )
}

const { baseline, judge } = PILOT_COST
const baselineLabel = getReasoningModel(baseline)?.label ?? baseline
const judgeLabel = getJudgeModel(judge)?.label ?? judge

function CostComparison({ records, saved }: { records: CostRecord[]; saved: boolean }) {
    const graded = records.filter((record) => record.judge === judge && record.verdict)
    const models = [...new Set(graded.map((record) => record.model))]
    const candidates = models.filter((model) => model !== baseline)
    const hasBaseline = models.includes(baseline)
    const [candidateChoice, setCandidate] = useState("")
    const candidate = candidates.includes(candidateChoice) ? candidateChoice : saved ? candidates[0] ?? "" : ""
    const comparison = hasBaseline && candidate ? compareMatchedCosts(graded, baseline, candidate) : null
    const status = comparison?.meetsTarget
    const costs = comparison ? [comparison.baselineCost, comparison.candidateCost] as const : [null, null] as const
    const scale = Math.max(costs[0] ?? 0, costs[1] ?? 0, Number.EPSILON)
    const costRows = comparison ? [
        { label: "Baseline", model: baseline, value: costs[0], correct: comparison.baselineCorrect },
        { label: "Candidate", model: candidate, value: costs[1], correct: comparison.candidateCorrect },
    ] : []
    return (
        <>
            <div className={styles.costFilters}>
                <div className={styles.fixedChoice}>Baseline · starting model <code title={baseline}>{baselineLabel}</code></div>
                <label>Candidate model
                    <select className="select" value={candidate} onChange={(event) => setCandidate(event.target.value)}>
                        <option value="" disabled>{candidates.length ? "Choose a model" : "No graded candidates"}</option>
                        {candidates.map((model) => <option key={model}>{model}</option>)}
                    </select>
                </label>
                <div className={styles.fixedChoice}>Official judge <code title={judge}>{judgeLabel}</code></div>
            </div>
            {comparison && comparison.pairs > 0 ? (
                <>
                    <div className={styles.costBars} aria-label="Model cost and correctness">
                        {costRows.map((row) => (
                            <div key={row.label}>
                                <div className={styles.costBarHeader}>
                                    <span>{row.label} <code>{row.model}</code></span>
                                    <strong>{formatCost(row.value)}</strong>
                                </div>
                                <div className={styles.costBarTrack} aria-hidden="true">
                                    {row.value !== null && <span style={{ width: `max(3px, ${row.value / scale * 100}%)` }} />}
                                </div>
                                <p>{row.correct === null ? "No correctness score" : `${percentage(row.correct)} correct`}</p>
                            </div>
                        ))}
                    </div>
                    <div className={styles.costFoot}>
                        <span>{comparison.pairs} matched pairs · {comparison.priced} with both costs</span>
                        <span className={styles.status} data-state={status === null ? "empty" : status ? "met" : "missed"}>
                            {status === null ? "Cost comparison unavailable" : status ? "Target met" : "Off target"}
                            {comparison.savings !== null && ` · ${percentage(Math.abs(comparison.savings))} ${comparison.savings >= 0 ? "lower" : "higher"} cost`}
                        </span>
                    </div>
                </>
            ) : (
                <p className={styles.costEmpty}>
                    {!hasBaseline ? `No ${baselineLabel} answers graded by ${judgeLabel} yet. Grade the starting model to set the baseline.`
                        : !candidates.length ? `Grade the same questions with another model, using ${judgeLabel} as the judge.`
                            : !candidate ? "Choose a candidate model to compare with the starting model."
                                : `There are no matched ${judgeLabel} grades for these two models.`}
                </p>
            )}
            <p className={styles.scopeNote}>{saved && snapshot ? `Saved benchmark · ${shortDate(snapshot.generatedAt)}. ` : ""}Only {judgeLabel} grades count. Pairs share the same question, answer type, and app view. Each model’s latest grade is used.</p>
        </>
    )
}
