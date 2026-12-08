"use client"

import React from "react"
import { formatCost, formatMs } from "@/app/lib/client/zeit"
import { downloadCsv, evalHistory, sessionHistory, useStoredList } from "@/app/lib/client/history"
import { summarizeByModel, type EvalRecord, type ModelSummary } from "@/app/lib/evaluation"
import { REALTIME_MODELS, REASONING_MODELS } from "@/app/lib/models"
import { ESCALATION_REASONS, OUTCOME_LABELS, SESSION_RATINGS, SWITCH_REASONS, TONE_ACTIONS, type EscalationReason, type OutcomeSurface, type SessionOutcome, type ToneAction } from "@/app/lib/outcomes"
import { OutcomeBars, QualityBars, QualityScatter, type OutcomeRow } from "./EvalCharts"
import { InfoTip } from "./InfoTip"

// How each session outcome is decided (see sessionOutcome in lib/outcomes).
const OUTCOME_RULES: Record<SessionOutcome, string> = {
    resolved: "Rated great or fine; or, with no rating, an answer was marked helpful and the latest answer was not marked unhelpful or left unanswered.",
    escalated: "The user chose to talk to a person or send an email. Escalation outranks any rating or feedback.",
    unresolved: "Rated bad; or, with no rating, the latest answer was marked not helpful, or looked unanswered (failed, empty, no docs retrieved, or said the docs do not cover it) and was not marked helpful.",
    open: "No rating, escalation, or helpful mark yet. Live voice sessions count only ratings and escalations, so an unrated live voice session stays here.",
}

const REASON_LABELS: Record<EscalationReason, { label: string; info: string }> = {
    asked_for_person: { label: "Asked for a person", info: "The user asked for a human, in a question or in feedback." },
    unknown_answer: { label: "Docs didn’t cover it", info: "The answer said the docs do not cover the question, failed, or found no docs." },
    not_helpful: { label: "Marked not helpful", info: "The user clicked No on “Did this answer your question?”." },
    frustration: { label: "Frustrated (conversation)", info: "The tone model read a question as frustrated, or, when it was unavailable, the wording and emphasis did." },
    bad_rating: { label: "Rated Bad", info: "The user rated the session Bad." },
    repeated_questions: { label: "Unresolved streak", info: "Every 3rd question in a row with no helpful answer or good rating." },
    feedback_frustration: { label: "Frustrated (feedback)", info: "“Tell us more” feedback read as frustrated." },
    wrong_answer: { label: "Graded wrong", info: "Live grading marked the answer incorrect or partly correct although the docs cover the question." },
    rephrased: { label: "Asked again", info: "The question repeated one of the previous two, so the earlier answer likely missed." },
    mild_frustration: { label: "Mildly frustrated", info: "The tone model read mild frustration: worth another model before a person." },
}

const modelLabel = (id: string) => [...REASONING_MODELS, ...REALTIME_MODELS].find((model) => model.id === id)?.label ?? id

const ACTION_LABELS: Record<ToneAction, string> = {
    escalate: "Offered a person",
    apologize: "Apologized",
    thank_warmly: "Warm thanks",
    thank: "Thanks",
}

const percent = (value: number | null) => (value === null ? "—" : `${Math.round(value * 100)}%`)
const OUTCOMES: SessionOutcome[] = ["resolved", "escalated", "unresolved", "open"]
const SURFACE_SUFFIX: Record<string, string> = { realtime: " (voice)", compare: " (Compare voice)" }
// Answers from Chat and live Realtime voice are kept apart from Compare runs of the same model.
const ANSWER_SURFACE_SUFFIX: Record<string, string> = { compare: "", chat: " (Chat)", realtime: " (live voice)" }
const MINUTE_MS = 60_000
const HOUR_MS = 60 * MINUTE_MS

type OutcomeModel = OutcomeRow & {
    model: string | null
    surface: OutcomeSurface
    rated: number
    great: number
    bad: number
}

const questionTime = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" })

function localDateTime(timestamp: number) {
    const offset = new Date(timestamp).getTimezoneOffset() * MINUTE_MS
    return new Date(timestamp - offset).toISOString().slice(0, 16)
}

function parseLocalDateTime(value: string) {
    const timestamp = Date.parse(value)
    // Reject local times that the clock skips during a daylight-saving transition.
    return Number.isFinite(timestamp) && localDateTime(timestamp) === value ? timestamp : NaN
}

function byQuality(a: ModelSummary, b: ModelSummary) {
    return (b.medianScore ?? -1) - (a.medianScore ?? -1) || (a.medianFirstResponseMs ?? Infinity) - (b.medianFirstResponseMs ?? Infinity)
}

function confirmClear(what: string, clear: () => void) {
    if (window.confirm(`Clear ${what} saved in this browser? This cannot be undone. To keep a full copy, export CSV with All time selected first.`)) clear()
}

// Cross-run results kept in this browser: answer quality per model from
// Compare, and session outcomes from Chat and Realtime voice.
export function ResultsView() {
    const allRecords = useStoredList(evalHistory)
    const allSessions = useStoredList(sessionHistory)
    const [range, setRange] = React.useState("all")
    const [now, setNow] = React.useState(0)
    const [from, setFrom] = React.useState("")
    const [through, setThrough] = React.useState("")
    const allTime = range === "all"
    const custom = range === "custom"
    const hours = Number(range)

    React.useEffect(() => {
        if (!hours) return
        const refresh = () => setNow(Date.now())
        const timer = window.setInterval(refresh, 15_000)
        window.addEventListener("focus", refresh)
        return () => {
            window.clearInterval(timer)
            window.removeEventListener("focus", refresh)
        }
    }, [hours])

    function changeRange(value: string) {
        const timestamp = Date.now()
        if (value === "custom" && !from && !through) {
            setFrom(localDateTime(timestamp - (hours || 24) * HOUR_MS))
            setThrough(localDateTime(timestamp))
        }
        setNow(timestamp)
        setRange(value)
    }

    const start = custom ? parseLocalDateTime(from) : now - hours * HOUR_MS
    const end = custom ? parseLocalDateTime(through) : Infinity
    const validRange = !custom || start <= end
    function includesTime(value: string) {
        const timestamp = Date.parse(value)
        // The custom picker has minute precision. Include the entire ending minute.
        return validRange && timestamp >= start && timestamp < end + MINUTE_MS
    }
    const records = allTime ? allRecords : allRecords.filter((record) => includesTime(record.at))
    const sessions = allTime ? allSessions : allSessions.filter((session) => includesTime(session.updatedAt || session.startedAt))
    const models = summarizeByModel(records)
        .map((model) => ({ ...model, label: `${model.label}${ANSWER_SURFACE_SUFFIX[model.surface] ?? ""}` }))
        .sort(byQuality)
    const graded = records.filter((record) => record.verdict !== null)
    const questions = new Set(records.map((record) => record.question.trim().toLowerCase())).size

    const outcomeCounts = Object.fromEntries(OUTCOMES.map((outcome) => [outcome, sessions.filter((session) => session.outcome === outcome).length])) as Record<SessionOutcome, number>
    const ratings = { great: 0, fine: 0, bad: 0 }
    for (const session of sessions) if (session.rating) ratings[session.rating] += 1
    const outcomeRows = new Map<string, OutcomeModel>()
    for (const session of sessions) {
        const key = `${session.surface}:${session.model ?? "unknown"}`
        const row = outcomeRows.get(key) ?? {
            key,
            label: `${session.modelLabel ?? session.model ?? "Unknown"}${SURFACE_SUFFIX[session.surface] ?? ""}`,
            model: session.model,
            surface: session.surface,
            counts: { resolved: 0, escalated: 0, unresolved: 0, open: 0 },
            rated: 0,
            great: 0,
            bad: 0,
        }
        row.counts[session.outcome] += 1
        if (session.rating) row.rated += 1
        if (session.rating === "great") row.great += 1
        if (session.rating === "bad") row.bad += 1
        outcomeRows.set(key, row)
    }
    const outcomeList = [...outcomeRows.values()].sort((a, b) => b.counts.resolved / sum(b.counts) - a.counts.resolved / sum(a.counts))

    // Handoff offers by reason, and how often a session with that offer ended with the user reaching out.
    const offerRows = ESCALATION_REASONS.map((reason) => {
        const offered = sessions.filter((session) => session.offers?.includes(reason))
        const escalated = offered.filter((session) => session.escalation).length
        const switchable = SWITCH_REASONS.includes(reason)
        const switched = offered.filter((session) => session.switches?.some((entry) => entry.reason === reason)).length
        return {
            reason,
            offered: offered.length,
            escalated,
            rate: offered.length ? escalated / offered.length : null,
            switched,
            switchRate: switchable && offered.length ? switched / offered.length : null,
        }
    }).filter((row) => row.offered > 0)
    // Switches taken, by model pair: did the new model help, and did the user still need a person?
    const switchPairs = new Map<string, { from: string; to: string; count: number; helped: number; missed: number; escalated: number }>()
    for (const session of sessions) {
        for (const entry of session.switches ?? []) {
            const key = `${entry.from}→${entry.to}`
            const row = switchPairs.get(key) ?? { from: entry.from, to: entry.to, count: 0, helped: 0, missed: 0, escalated: 0 }
            row.count += 1
            if (entry.helped === true) row.helped += 1
            if (entry.helped === false) row.missed += 1
            if (session.escalation) row.escalated += 1
            switchPairs.set(key, row)
        }
    }
    const switchRows = [...switchPairs.values()].sort((a, b) => b.count - a.count)
    const feedbackEntries = sessions
        .flatMap((session) => (session.feedback ?? []).map((entry) => ({ ...entry, sessionId: session.id, surface: session.surface })))
        .sort((a, b) => b.at.localeCompare(a.at))
    const feedbackGrid = SESSION_RATINGS.map(({ id, label }) => ({
        id,
        label,
        counts: Object.fromEntries(TONE_ACTIONS.map((action) => [action, feedbackEntries.filter((entry) => entry.rating === id && entry.action === action).length])) as Record<ToneAction, number>,
    }))

    return (
        <div className="compare-scroll">
            <div className="app-container compare-inner">
                <section className="card-solid p-3" aria-label="Results filters">
                    <div className="flex flex-wrap items-end gap-x-4 gap-y-3">
                        <div className="grid gap-1 text-xs font-medium">
                            <span className="flex items-center">
                                <label htmlFor="results-range">Time range</label>
                                <InfoTip label="Time range">
                                    <p>Filters everything on this page. Answers are matched by when they finished; sessions by their last update.</p>
                                    <p>Relative ranges refresh every 15 seconds. Custom times use your browser’s local time zone and include the whole ending minute. Export CSV saves only the selected range; Clear all removes everything.</p>
                                </InfoTip>
                            </span>
                            <select id="results-range" className="select min-w-36" value={range} onChange={(event) => changeRange(event.target.value)}>
                                <option value="all">All time</option>
                                <option value="1">Last hour</option>
                                <option value="6">Last 6 hours</option>
                                <option value="24">Last 24 hours</option>
                                <option value="168">Last 7 days</option>
                                <option value="720">Last 30 days</option>
                                <option value="custom">Custom range</option>
                            </select>
                        </div>
                        {custom && (
                            <>
                                <label className="grid min-w-0 max-w-full gap-1 text-xs font-medium">
                                    From
                                    <input type="datetime-local" className="control min-w-0" value={from} onChange={(event) => setFrom(event.target.value)} aria-describedby="results-range-hint" aria-invalid={!validRange} />
                                </label>
                                <label className="grid min-w-0 max-w-full gap-1 text-xs font-medium">
                                    Through
                                    <input type="datetime-local" className="control min-w-0" value={through} onChange={(event) => setThrough(event.target.value)} aria-describedby="results-range-hint" aria-invalid={!validRange} />
                                </label>
                            </>
                        )}
                    </div>
                    {custom && (
                        <p id="results-range-hint" className={validRange ? "field-hint" : "mt-1 text-xs text-[var(--red)]"}>
                            {validRange ? "Times use your browser’s local time zone." : "Choose valid local dates and times, with Through at or after From."}
                        </p>
                    )}
                    <p className="sr-only" role="status">{validRange ? `${records.length} answers and ${sessions.length} sessions in this range.` : "Choose a valid time range to see results."}</p>
                </section>

                <section className="card-solid p-3" aria-labelledby="results-how-title">
                    <h1 id="results-how-title" className="section-title">
                        How to pick a model
                        <InfoTip label="How to pick a model">
                            A suggested workflow, not a computed number. It reads the two sections below: judge grades of saved answers (Answer quality) and user
                            ratings, helpful marks, and escalations (Session outcomes).
                        </InfoTip>
                    </h1>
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
                        <h2 id="results-quality-title" className="section-title">
                            Answer quality across runs
                            <InfoTip label="Answer quality across runs">
                                <p>
                                    Every finished answer from Compare, Chat, and live voice is saved in this browser’s local storage (<code>zeit.results.answers</code>, newest
                                    1,000 kept). When grading is on, a judge model first grades it against the live vercel.com/docs pages.
                                </p>
                                <p>
                                    To add samples, keep grading on (Compare → Grading; Chat and live voice use the same setting) and ask questions. The server also records each
                                    grade as a <code>zeit.evaluation</code> span.
                                </p>
                            </InfoTip>
                        </h2>
                        <div className="flex gap-2">
                            <button
                                type="button"
                                className="btn btn-soft !min-h-0 !py-1 text-xs"
                                disabled={!records.length}
                                onClick={() => downloadCsv("zeit-answer-results.csv", records.map((record) => ({ ...record })))}
                            >
                                Export CSV
                            </button>
                            <button type="button" className="btn btn-ghost !min-h-0 !py-1 text-xs" disabled={!allRecords.length} onClick={() => confirmClear("all answer results", evalHistory.clear)}>
                                Clear all
                            </button>
                        </div>
                    </div>
                    {!records.length ? (
                        <p className="notice">{!validRange ? "Choose a valid time range to show answers." : allRecords.length ? "No answers in this time range." : "No answers yet. Ask a question in Compare, Chat, or Realtime voice and each model’s answer, metrics, and grade appear here."}</p>
                    ) : (
                        <>
                            <dl className="stat-tiles">
                                <div className="stat-tile">
                                    <dt>
                                        Answers
                                        <InfoTip label="Answers">
                                            Answers saved in the selected range. The smaller number has a judge verdict; an answer stays ungraded when grading was off, the answer
                                            was empty, or the judge call failed.
                                        </InfoTip>
                                    </dt>
                                    <dd>{records.length}<span className="stat-sub">{graded.length} graded</span></dd>
                                </div>
                                <div className="stat-tile">
                                    <dt>
                                        Distinct questions
                                        <InfoTip label="Distinct questions">
                                            Unique question texts in range, compared after trimming spaces and ignoring case. Rerunning the same question set adds answers, not
                                            questions.
                                        </InfoTip>
                                    </dt>
                                    <dd>{questions}</dd>
                                </div>
                                <div className="stat-tile">
                                    <dt>
                                        Models
                                        <InfoTip label="Models">
                                            Rows in the table below. A model counts once per surface (Compare, Chat, live voice) and type, so one model used in both Compare and
                                            Chat counts twice.
                                        </InfoTip>
                                    </dt>
                                    <dd>{models.length}</dd>
                                </div>
                                <div className="stat-tile">
                                    <dt>
                                        Graded correct
                                        <InfoTip label="Graded correct">
                                            Share of graded answers in range, across all models, with the judge verdict Correct (answers the question with no material errors).
                                            Partly correct, Incorrect, and Declined count against it; ungraded answers are left out.
                                        </InfoTip>
                                    </dt>
                                    <dd>{percent(graded.length ? graded.filter((record) => record.verdict === "correct").length / graded.length : null)}</dd>
                                </div>
                            </dl>
                            <div className="viz-grid-2 mt-3">
                                <QualityBars
                                    title="Median quality per model (0–100)"
                                    info={
                                        <>
                                            <p>Each bar is the median judge score of that row’s graded answers in range; “ungraded” means none has a score yet.</p>
                                            <p>The judge rates correctness, groundedness, completeness, and citations from 1 to 5; the score weights them 40/30/20/10 on a 0–100 scale.</p>
                                        </>
                                    }
                                    rows={models.map((model) => ({ key: model.key, label: model.label, kind: model.kind, score: model.medianScore === null ? null : Math.round(model.medianScore), pending: "ungraded" }))}
                                />
                                {models.some((model) => model.medianScore !== null && model.medianFirstResponseMs !== null) && (
                                    <QualityScatter
                                        title="Median quality vs. median time to first response"
                                        xLabel="Time to first token or audio"
                                        info="One dot per row that has both a graded score and a timed response: median quality (up) against median time to first response (left is faster). Up and to the left is better. Hover a dot for its graded count and resolved rate."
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
                                            <th>
                                                Model
                                                <InfoTip label="Model">
                                                    The suffix shows where the answers came from: none for Compare, (Chat), or (live voice). Rows sort by median quality, then faster
                                                    first response.
                                                </InfoTip>
                                            </th>
                                            <th>
                                                Type
                                                <InfoTip label="Type">
                                                    Text: a reasoning model’s written answer (Compare or Chat). Voice: a voice model’s spoken answer (Compare or live voice), graded from
                                                    its transcript.
                                                </InfoTip>
                                            </th>
                                            <th>
                                                Answers
                                                <InfoTip label="Answers column">Every answer this row’s model gave in the selected range, graded or not.</InfoTip>
                                            </th>
                                            <th>
                                                Graded
                                                <InfoTip label="Graded">
                                                    Answers with a judge verdict. Answers are graded once, when saved, so turn grading on in Compare before asking questions.
                                                </InfoTip>
                                            </th>
                                            <th>
                                                Median quality
                                                <InfoTip label="Median quality">
                                                    The middle 0–100 judge score of this row’s graded answers, so one odd run does not swing it. Score weights: correctness 40,
                                                    groundedness 30, completeness 20, citations 10.
                                                </InfoTip>
                                            </th>
                                            <th>
                                                Resolved
                                                <InfoTip label="Resolved">
                                                    Correct verdicts ÷ graded answers. Partly correct, Incorrect, and Declined are not resolved, including a correct decline when the
                                                    docs do not cover the question.
                                                </InfoTip>
                                            </th>
                                            <th>
                                                Median first response
                                                <InfoTip label="Median first response">
                                                    <p>Median wait before the answer starts.</p>
                                                    <p>
                                                        Text: time to first token, timed on the server from the model call (retrieval excluded). Compare voice: from sending the question
                                                        to the first audio received. Live voice: from the end of your speech (or sending typed text) to the first audio played.
                                                    </p>
                                                </InfoTip>
                                            </th>
                                            <th>
                                                Median total
                                                <InfoTip label="Median total">
                                                    Median time until the answer finished. Text: the whole model call on the server. Compare voice: until the response completed. Live
                                                    voice: until playback ended.
                                                </InfoTip>
                                            </th>
                                            <th>
                                                Avg cost / answer
                                                <InfoTip label="Avg cost per answer">
                                                    Mean cost of the answers that reported one, from the AI Gateway’s per-request cost. Judge cost is not included. Voice models report
                                                    no cost, so they show —.
                                                </InfoTip>
                                            </th>
                                            <th>
                                                Cost / resolved answer
                                                <InfoTip label="Cost per resolved answer">
                                                    Total cost ÷ answers graded Correct. Shown only when every answer in the row reported a cost and was graded, and at least one was
                                                    correct; otherwise —.
                                                </InfoTip>
                                            </th>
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
                        <h2 id="results-outcomes-title" className="section-title">
                            Session outcomes
                            <InfoTip label="Session outcomes">
                                <p>
                                    Whether conversations got the user an answer. A Chat or live voice conversation is one session; rating a voice model’s answer in Compare
                                    saves a one-question session. Kept in this browser’s local storage (<code>zeit.results.sessions</code>, newest 500 kept).
                                </p>
                                <p>
                                    To add samples, rate sessions, mark Chat answers helpful or not, or use the talk-to-a-person and email options. The server also logs each
                                    signal as a <code>zeit.outcome</code> span.
                                </p>
                            </InfoTip>
                        </h2>
                        <div className="flex gap-2">
                            <button
                                type="button"
                                className="btn btn-soft !min-h-0 !py-1 text-xs"
                                disabled={!sessions.length}
                                onClick={() =>
                                    downloadCsv(
                                        "zeit-session-outcomes.csv",
                                        sessions.map(({ feedback, offers, switches, ...session }) => ({
                                            ...session,
                                            offers: (offers ?? []).join(" "),
                                            feedback: feedback?.length ?? 0,
                                            switches: (switches ?? []).map((entry) => `${entry.from}>${entry.to}`).join(" "),
                                        })),
                                    )
                                }
                            >
                                Export CSV
                            </button>
                            <button type="button" className="btn btn-ghost !min-h-0 !py-1 text-xs" disabled={!allSessions.length} onClick={() => confirmClear("all session outcomes", sessionHistory.clear)}>
                                Clear all
                            </button>
                        </div>
                    </div>
                    {!sessions.length ? (
                        <p className="notice">{!validRange ? "Choose a valid time range to show sessions." : allSessions.length ? "No sessions in this time range." : "No sessions yet. Ask questions in Chat or Realtime voice, then rate the session or mark answers helpful."}</p>
                    ) : (
                        <>
                            <dl className="stat-tiles">
                                <div className="stat-tile">
                                    <dt>
                                        Sessions
                                        <InfoTip label="Sessions">
                                            Sessions in the selected range, matched by last update. Each has exactly one outcome, so the four shares add up to 100%.
                                        </InfoTip>
                                    </dt>
                                    <dd>{sessions.length}</dd>
                                </div>
                                {OUTCOMES.map((outcome) => (
                                    <div key={outcome} className="stat-tile">
                                        <dt>
                                            {OUTCOME_LABELS[outcome]}
                                            <InfoTip label={OUTCOME_LABELS[outcome]}>
                                                <p>{OUTCOME_RULES[outcome]}</p>
                                                <p>Share = these sessions ÷ all sessions in range.</p>
                                            </InfoTip>
                                        </dt>
                                        <dd>{percent(outcomeCounts[outcome] / sessions.length)}<span className="stat-sub">{outcomeCounts[outcome]} sessions</span></dd>
                                    </div>
                                ))}
                                <div className="stat-tile">
                                    <dt>
                                        Ratings
                                        <InfoTip label="Ratings">
                                            Sessions by the user’s session rating (Great, Fine, Bad) from Chat, live voice, and Compare voice ratings. Unrated sessions are not
                                            counted.
                                        </InfoTip>
                                    </dt>
                                    <dd className="!text-base">Great {ratings.great} · Fine {ratings.fine} · Bad {ratings.bad}</dd>
                                </div>
                            </dl>
                            <div className="mt-3">
                                <OutcomeBars
                                    title="Outcome by model"
                                    info="Each bar splits one model’s sessions in range into the four outcomes (100% in total); the number at the end is its session count. A session belongs to the model that gave its last answer. Rows sort by resolved share."
                                    rows={outcomeList}
                                />
                            </div>
                            <div className="mt-3 overflow-x-auto">
                                <table className="summary-table">
                                    <thead>
                                        <tr>
                                            <th>
                                                Model
                                                <InfoTip label="Model">
                                                    The model that gave the session’s last answer. (voice) marks live voice sessions and (Compare voice) ratings in Compare; Chat has no
                                                    suffix. Click a row to list its saved questions in this range.
                                                </InfoTip>
                                            </th>
                                            <th>
                                                Sessions
                                                <InfoTip label="Sessions column">Sessions in range attributed to this model.</InfoTip>
                                            </th>
                                            {OUTCOMES.map((outcome) => (
                                                <th key={outcome}>
                                                    {OUTCOME_LABELS[outcome]}
                                                    <InfoTip label={`${OUTCOME_LABELS[outcome]} column`}>
                                                        <p>Number of this model’s sessions with this outcome.</p>
                                                        <p>{OUTCOME_RULES[outcome]}</p>
                                                    </InfoTip>
                                                </th>
                                            ))}
                                            <th>
                                                Rated
                                                <InfoTip label="Rated">Sessions with any session rating: Great, Fine, or Bad.</InfoTip>
                                            </th>
                                            <th>
                                                Great
                                                <InfoTip label="Great">Sessions rated Great. Fine ratings count toward Rated (and Resolved, unless escalated) but have no column of their own.</InfoTip>
                                            </th>
                                            <th>
                                                Bad
                                                <InfoTip label="Bad">Sessions rated Bad. Each counts as Unresolved unless the user also escalated.</InfoTip>
                                            </th>
                                        </tr>
                                    </thead>
                                    <tbody>
                                        {outcomeList.map((row) => (
                                            <OutcomeModelRow key={row.key} row={row} records={records} />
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

                <section className="card-solid p-3" aria-labelledby="results-handoff-title">
                    <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                        <h2 id="results-handoff-title" className="section-title">
                            Handoff offers and feedback
                            <InfoTip label="Handoff offers and feedback">
                                <p>
                                    Why users were offered a person or another model, how often they took it, and how “Tell us more” feedback read. From the same sessions as
                                    Session outcomes, kept in this browser.
                                </p>
                                <p>
                                    The server logs each offer, switch and feedback reply as <code>zeit.outcome</code> events (<code>escalation_offer</code>,{" "}
                                    <code>switch_offer</code>, <code>model_switch</code>, <code>feedback</code>) and
                                    each feedback’s tone as a <code>zeit.feedback</code> span. Feedback text stays in this browser unless content capture is on.
                                </p>
                            </InfoTip>
                        </h2>
                        <button
                            type="button"
                            className="btn btn-soft !min-h-0 !py-1 text-xs"
                            disabled={!feedbackEntries.length}
                            onClick={() =>
                                downloadCsv(
                                    "zeit-feedback.csv",
                                    feedbackEntries.map((entry) => ({
                                        at: entry.at,
                                        sessionId: entry.sessionId,
                                        surface: entry.surface,
                                        rating: entry.rating,
                                        reply: entry.action,
                                        sentiment: entry.tone?.sentiment ?? null,
                                        frustration: entry.tone?.frustration ?? null,
                                        profanity: entry.tone?.profanity ?? null,
                                        sarcasm: entry.tone?.sarcasm ?? null,
                                        text: entry.text,
                                    })),
                                )
                            }
                        >
                            Export feedback CSV
                        </button>
                    </div>
                    {!offerRows.length && !feedbackEntries.length ? (
                        <p className="notice">No handoff offers or feedback in this range yet. Rate a session and choose “Tell us more”, or ask for a person in Chat.</p>
                    ) : (
                        <div className="grid gap-3 lg:grid-cols-2">
                            <div className="overflow-x-auto">
                                <table className="summary-table">
                                    <caption className="sr-only">Handoff offers by reason</caption>
                                    <thead>
                                        <tr>
                                            <th>Offer reason</th>
                                            <th>
                                                Sessions
                                                <InfoTip label="Sessions offered">Sessions in range where this offer was shown at least once.</InfoTip>
                                            </th>
                                            <th>
                                                Took it
                                                <InfoTip label="Took it">
                                                    Share of those sessions where the user chose to talk to a person or send an email. A low share for a reason means that trigger may be
                                                    too eager.
                                                </InfoTip>
                                            </th>
                                            <th>
                                                Switched
                                                <InfoTip label="Switched">
                                                    Share of those sessions where the user tried another model for this reason. Only weak-answer reasons offer a switch; the rest go straight
                                                    to a person.
                                                </InfoTip>
                                            </th>
                                        </tr>
                                    </thead>
                                    <tbody>
                                        {offerRows.map((row) => (
                                            <tr key={row.reason}>
                                                <td>
                                                    {REASON_LABELS[row.reason].label}
                                                    <InfoTip label={REASON_LABELS[row.reason].label}>{REASON_LABELS[row.reason].info}</InfoTip>
                                                </td>
                                                <td>{row.offered}</td>
                                                <td>
                                                    {percent(row.rate)} <span className="text-[var(--text-tertiary)]">({row.escalated})</span>
                                                </td>
                                                <td>
                                                    {row.switchRate === null ? (
                                                        "—"
                                                    ) : (
                                                        <>
                                                            {percent(row.switchRate)} <span className="text-[var(--text-tertiary)]">({row.switched})</span>
                                                        </>
                                                    )}
                                                </td>
                                            </tr>
                                        ))}
                                    </tbody>
                                </table>
                            </div>
                            <div className="overflow-x-auto">
                                <table className="summary-table">
                                    <caption className="sr-only">Feedback replies by session rating</caption>
                                    <thead>
                                        <tr>
                                            <th>
                                                Rating
                                                <InfoTip label="Feedback by rating">
                                                    “Tell us more” replies by the session rating they followed. Mismatches, such as a warm thanks after Bad, point to mis-clicks or a tone the
                                                    model misread.
                                                </InfoTip>
                                            </th>
                                            {TONE_ACTIONS.map((action) => (
                                                <th key={action}>{ACTION_LABELS[action]}</th>
                                            ))}
                                        </tr>
                                    </thead>
                                    <tbody>
                                        {feedbackGrid.map((row) => (
                                            <tr key={row.id}>
                                                <td>{row.label}</td>
                                                {TONE_ACTIONS.map((action) => (
                                                    <td key={action}>{row.counts[action]}</td>
                                                ))}
                                            </tr>
                                        ))}
                                    </tbody>
                                </table>
                            </div>
                            {switchRows.length > 0 && (
                                <div className="overflow-x-auto lg:col-span-2">
                                    <table className="summary-table">
                                        <caption className="sr-only">Model switches by model pair</caption>
                                        <thead>
                                            <tr>
                                                <th>
                                                    Switch
                                                    <InfoTip label="Model switches">
                                                        Switches users took from a “Try another model” offer. Chat asks the same question again with the new model; live voice hands the
                                                        question over.
                                                    </InfoTip>
                                                </th>
                                                <th>Switches</th>
                                                <th>
                                                    Helped
                                                    <InfoTip label="Helped">
                                                        The new answer was marked helpful or graded correct. Didn’t help: marked not helpful, graded wrong, or unanswered. Voice switches
                                                        stay unknown.
                                                    </InfoTip>
                                                </th>
                                                <th>Didn’t help</th>
                                                <th>
                                                    Then a person
                                                    <InfoTip label="Then a person">Switches in sessions where the user later talked to a person or sent an email.</InfoTip>
                                                </th>
                                            </tr>
                                        </thead>
                                        <tbody>
                                            {switchRows.map((row) => (
                                                <tr key={`${row.from}→${row.to}`}>
                                                    <td>
                                                        {modelLabel(row.from)} → {modelLabel(row.to)}
                                                    </td>
                                                    <td>{row.count}</td>
                                                    <td>{row.helped}</td>
                                                    <td>{row.missed}</td>
                                                    <td>{row.escalated}</td>
                                                </tr>
                                            ))}
                                        </tbody>
                                    </table>
                                </div>
                            )}
                            {feedbackEntries.length > 0 && (
                                <div className="lg:col-span-2">
                                    <h3 className="text-sm font-semibold">Latest feedback</h3>
                                    <ul className="mt-2 grid gap-2">
                                        {feedbackEntries.slice(0, 10).map((entry) => (
                                            <li key={`${entry.sessionId}:${entry.at}`} className="notice">
                                                <p className="text-xs">
                                                    {questionTime.format(new Date(entry.at))} · {entry.surface === "realtime" ? "Live voice" : "Chat"} · Rated {entry.rating} ·{" "}
                                                    {ACTION_LABELS[entry.action]}
                                                    {entry.tone && ` · ${entry.tone.sentiment}, frustration ${entry.tone.frustration}${entry.tone.sarcasm ? ", sarcastic" : ""}`}
                                                </p>
                                                <p className="mt-1 whitespace-pre-wrap break-words text-[var(--ds-gray-1000)]">{entry.text}</p>
                                            </li>
                                        ))}
                                    </ul>
                                </div>
                            )}
                        </div>
                    )}
                </section>
            </div>
        </div>
    )
}

function OutcomeModelRow({ row, records }: { row: OutcomeModel; records: EvalRecord[] }) {
    const [expanded, setExpanded] = React.useState(false)
    const detailsId = React.useId()
    const toggle = () => setExpanded((open) => !open)
    const kind = row.surface === "chat" ? "text" : "voice"
    const questions = expanded ? records
        .filter((record) => record.model === row.model && (record.surface ?? "compare") === row.surface && record.kind === kind && record.question.trim())
        .sort((a, b) => Date.parse(b.at) - Date.parse(a.at)) : []

    return (
        <>
            <tr className="cursor-pointer hover:bg-[var(--background)]" onDoubleClick={toggle}>
                <td>
                    <button
                        type="button"
                        className="btn btn-ghost -mx-1 gap-1.5 !px-1 !py-0.5 !text-[inherit]"
                        aria-label={`Questions for ${row.label}`}
                        aria-expanded={expanded}
                        aria-controls={detailsId}
                        onClick={(event) => { if (event.detail <= 1) toggle() }}
                        onDoubleClick={(event) => event.stopPropagation()}
                    >
                        <span aria-hidden="true">{expanded ? "▾" : "▸"}</span>
                        {row.label}
                    </button>
                </td>
                <td className="num">{sum(row.counts)}</td>
                {OUTCOMES.map((outcome) => <td key={outcome} className="num">{row.counts[outcome]}</td>)}
                <td className="num">{row.rated}</td>
                <td className="num">{row.great}</td>
                <td className="num">{row.bad}</td>
            </tr>
            <tr id={detailsId} hidden={!expanded} className="bg-[var(--background)]">
                <td colSpan={OUTCOMES.length + 5} className="!whitespace-normal">
                    <div className="sticky left-2 max-w-[min(44rem,calc(100vw-3rem))] py-1 pl-4">
                        {questions.length ? (
                            <>
                                <p className="font-medium">Saved questions ({questions.length})</p>
                                <ul className="mt-1 divide-y divide-[var(--border)]">
                                    {questions.map((record) => {
                                        const timestamp = Date.parse(record.at)
                                        return (
                                            <li key={record.id} className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 py-2">
                                                <span className="min-w-0 basis-72 grow whitespace-pre-wrap break-words">{record.question}</span>
                                                {Number.isFinite(timestamp) && <time dateTime={record.at} className="text-xs text-[var(--text-secondary)]">{questionTime.format(timestamp)}</time>}
                                            </li>
                                        )
                                    })}
                                </ul>
                            </>
                        ) : <p className="text-[var(--text-secondary)]">No saved questions for this model in the selected time range.</p>}
                    </div>
                </td>
            </tr>
        </>
    )
}

function sum(counts: Record<SessionOutcome, number>) {
    return OUTCOMES.reduce((total, outcome) => total + counts[outcome], 0)
}
