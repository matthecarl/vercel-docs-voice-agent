import { useCallback, useEffect, useState, type ReactNode } from "react"
import { formatCost, formatMs } from "@/app/lib/client/zeit"
import { TASK_MODES, TASK_PAGE_SIZE, TASK_REPORT_DAYS, taskResultLabel, type TaskMode, type TaskReport, type TaskResult } from "@/app/lib/task-results"
import { InfoTip } from "./InfoTip"

const modeLabels = { all: "All modes", chat: "Chat", voice: "Voice" }
const percent = new Intl.NumberFormat("en", { style: "percent", maximumFractionDigits: 1 })
const prompt = "\u201cDid this solve your task?\u201d"

const modeInfo = {
    chat: <>Tasks whose first question was typed in the Chat tab, saved with mode <code>chat</code>. Follow-up questions stay in the same task even if they are spoken.</>,
    voice: <>Tasks whose first question was spoken: Realtime voice sessions and questions recorded with the Chat microphone, saved with mode <code>voice</code>. Follow-ups stay in the same task.</>,
}

const rateInfo = {
    resolution: <>
        <p>How often users say the task was solved. Tasks where the user answered Yes to {prompt} and did not contact support, divided by all started tasks in this mode.</p>
        <p>Elasticsearch filter: <code>feedback: yes</code> and <code>escalated: false</code>. Tasks with no answer count against this rate.</p>
    </>,
    coverage: <>
        <p>How often users answer {prompt} at all. Tasks answered Yes or No, divided by all started tasks in this mode.</p>
        <p>Elasticsearch filter: <code>feedback</code> is <code>yes</code> or <code>no</code>. Low coverage means the resolution rate rests on few answers.</p>
    </>,
}

const columnInfo = {
    started: <>When the first question of the task was saved, in your local time. The server sets <code>createdAt</code> on the first write and never changes it; the {TASK_REPORT_DAYS}-day window uses this time.</>,
    mode: <>Chat or Voice, set by how the first question was asked. Voice covers Realtime voice sessions and Chat microphone questions; later turns don&apos;t change it.</>,
    model: <>The model that produced the latest answer. &ldquo;Also used&rdquo; lists other models from earlier turns, plus the speech-to-text model for microphone questions and the text-to-speech model when spoken replies are on.</>,
    cost: <>
        <p>Billed cost reported by Vercel AI Gateway, summed across turns (chat answers plus microphone transcription).</p>
        <p>&ldquo;Partial cost&rdquo; means part of the task had no reported cost, such as spoken replies. &ldquo;Unavailable&rdquo; means no turn reported a cost; Realtime voice sessions never report one.</p>
    </>,
    result: <>
        <p>Set by the user&apos;s answer to {prompt}, shown after each reply, and by the support handoff.</p>
        <p><strong>Escalated</strong>: the user chose a support option (for example Talk to a person or Send an email); this overrides Yes or No. <strong>Confirmed resolved</strong>: answered Yes. <strong>Not resolved</strong>: answered No; a follow-up question continues the same task. <strong>No feedback</strong>: no answer and no handoff yet.</p>
    </>,
    time: <>Time from the first question to the latest answer, including time between follow-ups. &ldquo;No result&rdquo; means no turn produced an answer, for example after an error or a failed transcription.</>,
    turns: <>How many questions the user asked in this task, typed or spoken. A Yes or a support handoff closes the task, so the next question starts a new one.</>,
}

const date = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })

function Rate({ label, info, count, total }: { label: string; info: ReactNode; count: number; total: number }) {
    return (
        <div className="task-rate">
            <div className="task-rate-value">{total ? percent.format(count / total) : "—"}</div>
            <div className="font-medium">{label}<InfoTip label={label}>{info}</InfoTip></div>
            <div className="text-xs text-[var(--text-secondary)]">{count.toLocaleString()} of {total.toLocaleString()} tasks</div>
        </div>
    )
}

function ResultRow({ task }: { task: TaskResult }) {
    const otherModels = task.models.filter((model) => model !== task.model)
    const tone = task.escalated || task.feedback === "no" ? "tag-red" : task.feedback === "yes" ? "tag-green" : ""
    return (
        <tr>
            <td><time dateTime={task.createdAt}>{date.format(new Date(task.createdAt))}</time></td>
            <td>{modeLabels[task.mode]}</td>
            <td><code>{task.model}</code>{otherModels.length > 0 && <div className="task-row-detail">Also used {otherModels.join(", ")}</div>}</td>
            <td>{task.costUsd === null ? "Unavailable" : formatCost(task.costUsd)}{task.costStatus === "partial" && <div className="task-row-detail">Partial cost</div>}</td>
            <td><span className={`tag ${tone}`}>{taskResultLabel(task)}</span></td>
            <td>{task.elapsedMs === null ? "No result" : formatMs(task.elapsedMs)}</td>
            <td className="tabular-nums">{task.turns.toLocaleString()}</td>
        </tr>
    )
}

export function TaskOutcomesView() {
    const [report, setReport] = useState<TaskReport | null>(null)
    const [mode, setMode] = useState<TaskMode | "all">("all")
    const [page, setPage] = useState(0)
    const [busy, setBusy] = useState(true)
    const [error, setError] = useState("")

    const load = useCallback(async (nextMode: TaskMode | "all", nextPage: number, signal?: AbortSignal) => {
        try {
            const response = await fetch("/api/admin/task-results", {
                method: "POST", headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ mode: nextMode, page: nextPage }), cache: "no-store", signal,
            })
            if (!response.ok) throw new Error("Task outcomes are temporarily unavailable. Try again.")
            const next = await response.json() as TaskReport
            if (signal?.aborted) return
            setReport(next)
            setMode(nextMode)
            setPage(nextPage)
        } catch (failure) {
            if (!signal?.aborted) setError(failure instanceof Error ? failure.message : "Couldn’t load task outcomes.")
        } finally {
            if (!signal?.aborted) setBusy(false)
        }
    }, [])

    useEffect(() => {
        const controller = new AbortController()
        void load("all", 0, controller.signal)
        return () => controller.abort()
    }, [load])

    function requestReport(nextMode: typeof mode, nextPage: number) {
        setError("")
        setBusy(true)
        void load(nextMode, nextPage)
    }

    return (
        <div className="task-report">
            <div className="app-container task-report-inner">
                <header className="task-report-header">
                    <div>
                        <h1>Task outcomes<InfoTip label="Task outcomes">
                            <p>Whether users say the assistant solved their task. A task is one question plus its follow-ups, until the user answers Yes to {prompt}, contacts support, or starts over.</p>
                            <p>The browser saves each task to <code>POST /api/task-results</code>; this page reads it through <code>POST /api/admin/task-results</code> from the Elasticsearch index <code>zeit-docs-task-results</code>. Only tasks started in the last {TASK_REPORT_DAYS} days in this deployment environment (<code>VERCEL_ENV</code>) are counted.</p>
                        </InfoTip></h1>
                        <p>How often users solve their task in chat and voice · Last {TASK_REPORT_DAYS} days</p>
                    </div>
                    {(report || error) && <button className="btn btn-soft" disabled={busy} onClick={() => requestReport(mode, page)}>{busy ? "Loading…" : "Refresh"}</button>}
                </header>
                {error && <p className="notice notice-error" role="alert">{error}</p>}
                {!report && busy && <p className="task-report-note" role="status">Loading task outcomes…</p>}
                {report && (
                    <>
                        <section className="task-scorecard" aria-label="Task outcomes by mode" aria-busy={busy}>
                            {report.scores.map((score) => (
                                <article key={score.mode} className="card-solid task-score" aria-label={`${modeLabels[score.mode]} scorecard`}>
                                    <h2>{modeLabels[score.mode]}<InfoTip label={`${modeLabels[score.mode]} tasks`}>{modeInfo[score.mode]}</InfoTip></h2>
                                    <div className="task-rates">
                                        <Rate label="Confirmed resolution" info={rateInfo.resolution} count={score.confirmed} total={score.started} />
                                        <Rate label="Feedback coverage" info={rateInfo.coverage} count={score.answered} total={score.started} />
                                    </div>
                                </article>
                            ))}
                        </section>
                        <p className="task-report-note">Both rates use all started tasks. Resolution requires a Yes without a support handoff. Coverage counts every Yes or No. Voice includes live sessions and tasks started with the chat microphone.</p>
                        <section className="card-solid task-table-card" aria-labelledby="task-details" aria-busy={busy}>
                            <div className="task-table-heading">
                                <h2 id="task-details">Individual tasks<InfoTip label="Individual tasks">One row per task, newest first, {TASK_PAGE_SIZE} per page. Each row is the latest saved snapshot: the browser re-saves a task when a turn starts and finishes, when the user answers Yes or No, and on a support handoff.</InfoTip></h2>
                                <div className="flex items-center gap-2 text-sm">
                                    <span className="whitespace-nowrap"><label htmlFor="task-mode">Mode</label><InfoTip label="Mode filter">Filters the table to Chat or Voice tasks. The scorecards above always show both modes; the filter applies only to this list.</InfoTip></span>
                                    <select id="task-mode" className="control" value={mode} disabled={busy} onChange={(event) => requestReport(event.target.value as typeof mode, 0)}>
                                        {(["all", ...TASK_MODES] as const).map((item) => <option key={item} value={item}>{modeLabels[item]}</option>)}
                                    </select>
                                </div>
                            </div>
                            {report.results.length ? (
                                <div className="task-table-scroll" tabIndex={0} role="region" aria-label="Individual task results">
                                    <table className="task-table">
                                        <thead>
                                            <tr className="whitespace-nowrap">
                                                <th scope="col">Started<InfoTip label="Started">{columnInfo.started}</InfoTip></th>
                                                <th scope="col">Mode<InfoTip label="Mode">{columnInfo.mode}</InfoTip></th>
                                                <th scope="col">Model<InfoTip label="Model">{columnInfo.model}</InfoTip></th>
                                                <th scope="col">Cost (USD)<InfoTip label="Cost (USD)">{columnInfo.cost}</InfoTip></th>
                                                <th scope="col">Result<InfoTip label="Result">{columnInfo.result}</InfoTip></th>
                                                <th scope="col">Time to result<InfoTip label="Time to result">{columnInfo.time}</InfoTip></th>
                                                <th scope="col">User turns<InfoTip label="User turns">{columnInfo.turns}</InfoTip></th>
                                            </tr>
                                        </thead>
                                        <tbody>{report.results.map((task) => <ResultRow key={task.taskId} task={task} />)}</tbody>
                                    </table>
                                </div>
                            ) : <p className="task-table-empty">No tasks recorded for this view yet.</p>}
                            {(page > 0 || report.hasMore) && <div className="task-table-pagination">
                                <button className="btn btn-soft" disabled={busy || page === 0} onClick={() => requestReport(mode, page - 1)}>Previous</button>
                                <span>Page {page + 1}</span>
                                <button className="btn btn-soft" disabled={busy || !report.hasMore} onClick={() => requestReport(mode, page + 1)}>Next</button>
                            </div>}
                        </section>
                        <p className="task-report-note">Time runs from the first submission to the latest answer, including time between turns. Cost totals use billed generation cost when reported. Speech processing and realtime billing can be unavailable.</p>
                    </>
                )}
            </div>
        </div>
    )
}
