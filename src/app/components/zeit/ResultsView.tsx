"use client"

import React from "react"
import { formatCost, formatMs } from "@/app/lib/client/zeit"
import { downloadCsv, evalHistory, sessionHistory, useStoredList } from "@/app/lib/client/history"
import { summarizeByModel, type ModelSummary } from "@/app/lib/evaluation"
import { OUTCOME_LABELS, type SessionOutcome } from "@/app/lib/outcomes"
import { OutcomeBars, QualityBars, QualityScatter, type OutcomeRow } from "./EvalCharts"

const percent = (value: number | null) => (value === null ? "—" : `${Math.round(value * 100)}%`)
const OUTCOMES: SessionOutcome[] = ["resolved", "escalated", "unresolved", "open"]
const SURFACE_SUFFIX: Record<string, string> = { realtime: " (voice)", compare: " (Compare voice)" }
// Answers from Chat and live Realtime voice are kept apart from Compare runs of the same model.
const ANSWER_SURFACE_SUFFIX: Record<string, string> = { compare: "", chat: " (Chat)", realtime: " (live voice)" }

function byQuality(a: ModelSummary, b: ModelSummary) {
    return (b.medianScore ?? -1) - (a.medianScore ?? -1) || (a.medianFirstResponseMs ?? Infinity) - (b.medianFirstResponseMs ?? Infinity)
}

function confirmClear(what: string, clear: () => void) {
    if (window.confirm(`Clear ${what} saved in this browser? This cannot be undone. Export a CSV first to keep a copy.`)) clear()
}

// Cross-run results kept in this browser: answer quality per model from
// Compare, and session outcomes from Chat and Realtime voice.
export function ResultsView() {
    const records = useStoredList(evalHistory)
    const sessions = useStoredList(sessionHistory)
    const models = summarizeByModel(records)
        .map((model) => ({ ...model, label: `${model.label}${ANSWER_SURFACE_SUFFIX[model.surface] ?? ""}` }))
        .sort(byQuality)
    const graded = records.filter((record) => record.verdict !== null)
    const questions = new Set(records.map((record) => record.question.trim().toLowerCase())).size

    const outcomeCounts = Object.fromEntries(OUTCOMES.map((outcome) => [outcome, sessions.filter((session) => session.outcome === outcome).length])) as Record<SessionOutcome, number>
    const ratings = { great: 0, fine: 0, bad: 0 }
    for (const session of sessions) if (session.rating) ratings[session.rating] += 1
    const outcomeRows = new Map<string, OutcomeRow & { rated: number; great: number; bad: number; escalatedSessions: number }>()
    for (const session of sessions) {
        const key = `${session.surface}:${session.model ?? "unknown"}`
        const row = outcomeRows.get(key) ?? {
            key,
            label: `${session.modelLabel ?? session.model ?? "Unknown"}${SURFACE_SUFFIX[session.surface] ?? ""}`,
            counts: { resolved: 0, escalated: 0, unresolved: 0, open: 0 },
            rated: 0,
            great: 0,
            bad: 0,
            escalatedSessions: 0,
        }
        row.counts[session.outcome] += 1
        if (session.rating) row.rated += 1
        if (session.rating === "great") row.great += 1
        if (session.rating === "bad") row.bad += 1
        outcomeRows.set(key, row)
    }
    const outcomeList = [...outcomeRows.values()].sort((a, b) => b.counts.resolved / sum(b.counts) - a.counts.resolved / sum(a.counts))

    return (
        <div className="compare-scroll">
            <div className="app-container compare-inner">
                <section className="card-solid p-3" aria-labelledby="results-how-title">
                    <h1 id="results-how-title" className="section-title">How to pick a model</h1>
                    <ol className="mt-2 list-decimal space-y-1 pl-5 text-sm text-[var(--text-secondary)]">
                        <li>In <strong>Compare</strong>, keep grading on and run the same 10–15 questions several times. Include questions the docs do not answer.</li>
                        <li>Shortlist models whose <strong>median quality</strong> and <strong>resolved rate</strong> meet your bar. A grade checks each answer against the live vercel.com/docs page.</li>
                        <li>Among those, choose on <strong>time to first response</strong> (what a caller waits through on voice) and <strong>cost per resolved answer</strong>.</li>
                        <li>Confirm in production with <strong>session outcomes</strong>: how often real sessions resolve, escalate to a person, or end unresolved.</li>
                    </ol>
                    <p className="field-hint">
                        Cost per resolved answer is the outcome-priced view: total spend divided by answers graded correct, so a cheap model that is often wrong does not look
                        cheap. Results are kept in this browser; the server also logs every grade and outcome as <code>zeit.evaluation</code> and <code>zeit.outcome</code> spans.
                    </p>
                </section>

                <section className="card-solid p-3" aria-labelledby="results-quality-title">
                    <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                        <h2 id="results-quality-title" className="section-title">Answer quality across runs</h2>
                        <div className="flex gap-2">
                            <button
                                type="button"
                                className="btn btn-soft !min-h-0 !py-1 text-xs"
                                disabled={!records.length}
                                onClick={() => downloadCsv("zeit-answer-results.csv", records.map((record) => ({ ...record })))}
                            >
                                Export CSV
                            </button>
                            <button type="button" className="btn btn-ghost !min-h-0 !py-1 text-xs" disabled={!records.length} onClick={() => confirmClear("all answer results", evalHistory.clear)}>
                                Clear
                            </button>
                        </div>
                    </div>
                    {!records.length ? (
                        <p className="notice">No answers yet. Ask a question in Compare, Chat, or Realtime voice and each model&apos;s answer, metrics, and grade appear here.</p>
                    ) : (
                        <>
                            <dl className="stat-tiles">
                                <div className="stat-tile"><dt>Answers</dt><dd>{records.length}<span className="stat-sub">{graded.length} graded</span></dd></div>
                                <div className="stat-tile"><dt>Distinct questions</dt><dd>{questions}</dd></div>
                                <div className="stat-tile"><dt>Models</dt><dd>{models.length}</dd></div>
                                <div className="stat-tile">
                                    <dt>Graded correct</dt>
                                    <dd>{percent(graded.length ? graded.filter((record) => record.verdict === "correct").length / graded.length : null)}</dd>
                                </div>
                            </dl>
                            <div className="viz-grid-2 mt-3">
                                <QualityBars
                                    title="Median quality per model (0–100)"
                                    rows={models.map((model) => ({ key: model.key, label: model.label, kind: model.kind, score: model.medianScore === null ? null : Math.round(model.medianScore), pending: "ungraded" }))}
                                />
                                {models.some((model) => model.medianScore !== null && model.medianFirstResponseMs !== null) && (
                                    <QualityScatter
                                        title="Median quality vs. median time to first response"
                                        xLabel="Time to first token or audio"
                                        points={models
                                            .filter((model) => model.medianScore !== null && model.medianFirstResponseMs !== null)
                                            .map((model) => ({
                                                key: model.key,
                                                label: model.label,
                                                kind: model.kind,
                                                x: model.medianFirstResponseMs!,
                                                y: Math.round(model.medianScore!),
                                                detail: `${model.graded} graded · resolved ${percent(model.resolvedRate)}`,
                                            }))}
                                    />
                                )}
                            </div>
                            <div className="mt-3 overflow-x-auto">
                                <table className="summary-table">
                                    <thead>
                                        <tr>
                                            <th>Model</th>
                                            <th>Type</th>
                                            <th>Answers</th>
                                            <th>Graded</th>
                                            <th>Median quality</th>
                                            <th>Resolved</th>
                                            <th>Median first response</th>
                                            <th>Median total</th>
                                            <th>Avg cost / answer</th>
                                            <th>Cost / resolved answer</th>
                                        </tr>
                                    </thead>
                                    <tbody>
                                        {models.map((model) => (
                                            <tr key={model.key}>
                                                <td>{model.label}</td>
                                                <td>{model.kind === "voice" ? <span className="tag tag-blue">voice</span> : "text"}</td>
                                                <td className="num">{model.runs}</td>
                                                <td className="num">{model.graded}</td>
                                                <td className="num">{model.medianScore === null ? "—" : Math.round(model.medianScore)}</td>
                                                <td className="num">{percent(model.resolvedRate)}</td>
                                                <td className="num">{formatMs(model.medianFirstResponseMs)}</td>
                                                <td className="num">{formatMs(model.medianTotalMs)}</td>
                                                <td className="num">{formatCost(model.avgCostUsd)}</td>
                                                <td className="num">{formatCost(model.costPerResolvedUsd)}</td>
                                            </tr>
                                        ))}
                                    </tbody>
                                </table>
                            </div>
                            <p className="field-hint">
                                Resolved is the share of graded answers judged correct. Cost per resolved answer appears once every answer for a model reported a cost and was graded;
                                voice models do not report cost through the realtime API. Chat and live voice answers are graded with the judge set under Grading in Compare.
                                Live voice first response runs from the end of your speech to the first audio played.
                            </p>
                        </>
                    )}
                </section>

                <section className="card-solid p-3" aria-labelledby="results-outcomes-title">
                    <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                        <h2 id="results-outcomes-title" className="section-title">Session outcomes</h2>
                        <div className="flex gap-2">
                            <button
                                type="button"
                                className="btn btn-soft !min-h-0 !py-1 text-xs"
                                disabled={!sessions.length}
                                onClick={() => downloadCsv("zeit-session-outcomes.csv", sessions.map((session) => ({ ...session })))}
                            >
                                Export CSV
                            </button>
                            <button type="button" className="btn btn-ghost !min-h-0 !py-1 text-xs" disabled={!sessions.length} onClick={() => confirmClear("all session outcomes", sessionHistory.clear)}>
                                Clear
                            </button>
                        </div>
                    </div>
                    {!sessions.length ? (
                        <p className="notice">No sessions yet. Ask questions in Chat or Realtime voice, then rate the session or mark answers helpful.</p>
                    ) : (
                        <>
                            <dl className="stat-tiles">
                                <div className="stat-tile"><dt>Sessions</dt><dd>{sessions.length}</dd></div>
                                {OUTCOMES.map((outcome) => (
                                    <div key={outcome} className="stat-tile">
                                        <dt>{OUTCOME_LABELS[outcome]}</dt>
                                        <dd>{percent(outcomeCounts[outcome] / sessions.length)}<span className="stat-sub">{outcomeCounts[outcome]} sessions</span></dd>
                                    </div>
                                ))}
                                <div className="stat-tile">
                                    <dt>Ratings</dt>
                                    <dd className="!text-base">Great {ratings.great} · Fine {ratings.fine} · Bad {ratings.bad}</dd>
                                </div>
                            </dl>
                            <div className="mt-3">
                                <OutcomeBars title="Outcome by model" rows={outcomeList} />
                            </div>
                            <div className="mt-3 overflow-x-auto">
                                <table className="summary-table">
                                    <thead>
                                        <tr>
                                            <th>Model</th>
                                            <th>Sessions</th>
                                            {OUTCOMES.map((outcome) => <th key={outcome}>{OUTCOME_LABELS[outcome]}</th>)}
                                            <th>Rated</th>
                                            <th>Great</th>
                                            <th>Bad</th>
                                        </tr>
                                    </thead>
                                    <tbody>
                                        {outcomeList.map((row) => (
                                            <tr key={row.key}>
                                                <td>{row.label}</td>
                                                <td className="num">{sum(row.counts)}</td>
                                                {OUTCOMES.map((outcome) => <td key={outcome} className="num">{row.counts[outcome]}</td>)}
                                                <td className="num">{row.rated}</td>
                                                <td className="num">{row.great}</td>
                                                <td className="num">{row.bad}</td>
                                            </tr>
                                        ))}
                                    </tbody>
                                </table>
                            </div>
                            <p className="field-hint">
                                Resolved: rated great or fine, or an answer was marked helpful. Escalated: the user chose to talk to a person or send an email. Unresolved: rated bad, or
                                the last answer was unhelpful or could not be answered. No signal: the user gave no feedback. Sessions are attributed to the model that gave the last answer.
                            </p>
                        </>
                    )}
                </section>
            </div>
        </div>
    )
}

function sum(counts: Record<SessionOutcome, number>) {
    return OUTCOMES.reduce((total, outcome) => total + counts[outcome], 0)
}
