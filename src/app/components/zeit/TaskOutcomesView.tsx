import { useRef, useState } from "react"
import { formatCost, formatMs } from "@/app/lib/client/zeit"
import { TASK_MODES, TASK_REPORT_DAYS, taskResultLabel, type TaskMode, type TaskReport, type TaskResult } from "@/app/lib/task-results"

const modeLabels = { all: "All modes", chat: "Chat", voice: "Voice" }
const percent = new Intl.NumberFormat("en", { style: "percent", maximumFractionDigits: 1 })
const date = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })

function Rate({ label, count, total }: { label: string; count: number; total: number }) {
    return (
        <div className="task-rate">
            <div className="task-rate-value">{total ? percent.format(count / total) : "—"}</div>
            <div className="font-medium">{label}</div>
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
    const password = useRef("")
    const [report, setReport] = useState<TaskReport | null>(null)
    const [mode, setMode] = useState<TaskMode | "all">("all")
    const [page, setPage] = useState(0)
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState("")

    async function load(nextMode: typeof mode, nextPage: number, access = password.current) {
        setError("")
        setBusy(true)
        try {
            const response = await fetch("/api/admin/task-results", {
                method: "POST", headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ password: access, mode: nextMode, page: nextPage }), cache: "no-store",
            })
            if (response.status === 401) {
                password.current = ""
                setReport(null)
                throw new Error("The access password is incorrect.")
            }
            if (!response.ok) throw new Error("Task outcomes are temporarily unavailable. Try again.")
            const next = await response.json() as TaskReport
            password.current = access
            setReport(next)
            setMode(nextMode)
            setPage(nextPage)
        } catch (failure) {
            setError(failure instanceof Error ? failure.message : "Couldn’t load task outcomes.")
        } finally {
            setBusy(false)
        }
    }

    return (
        <div className="task-report">
            <div className="app-container task-report-inner">
                <header className="task-report-header">
                    <div>
                        <h1>Task outcomes</h1>
                        <p>How often users solve their task in chat and voice · Last {TASK_REPORT_DAYS} days</p>
                    </div>
                    {report && <button className="btn btn-soft" disabled={busy} onClick={() => void load(mode, page)}>{busy ? "Loading…" : "Refresh"}</button>}
                </header>
                {error && <p className="notice notice-error" role="alert">{error}</p>}
                {!report ? (
                    <form className="card-solid task-report-login" onSubmit={(event) => {
                        event.preventDefault()
                        const access = String(new FormData(event.currentTarget).get("password") ?? "")
                        event.currentTarget.reset()
                        void load("all", 0, access)
                    }}>
                        <label className="control-label" htmlFor="task-access">Admin access password</label>
                        <div className="flex flex-wrap gap-2">
                            <input id="task-access" name="password" className="control grow" type="password" autoComplete="current-password" maxLength={512} required />
                            <button className="btn btn-primary" disabled={busy}>{busy ? "Loading…" : "View report"}</button>
                        </div>
                    </form>
                ) : (
                    <>
                        <section className="task-scorecard" aria-label="Task outcomes by mode" aria-busy={busy}>
                            {report.scores.map((score) => (
                                <article key={score.mode} className="card-solid task-score" aria-label={`${modeLabels[score.mode]} scorecard`}>
                                    <h2>{modeLabels[score.mode]}</h2>
                                    <div className="task-rates">
                                        <Rate label="Confirmed resolution" count={score.confirmed} total={score.started} />
                                        <Rate label="Feedback coverage" count={score.answered} total={score.started} />
                                    </div>
                                </article>
                            ))}
                        </section>
                        <p className="task-report-note">Both rates use all started tasks. Resolution requires a Yes without a support handoff. Coverage counts every Yes or No. Voice includes live sessions and tasks started with the chat microphone.</p>
                        <section className="card-solid task-table-card" aria-labelledby="task-details" aria-busy={busy}>
                            <div className="task-table-heading">
                                <h2 id="task-details">Individual tasks</h2>
                                <label className="flex items-center gap-2 text-sm">
                                    Mode
                                    <select className="control" value={mode} disabled={busy} onChange={(event) => void load(event.target.value as typeof mode, 0)}>
                                        {(["all", ...TASK_MODES] as const).map((item) => <option key={item} value={item}>{modeLabels[item]}</option>)}
                                    </select>
                                </label>
                            </div>
                            {report.results.length ? (
                                <div className="task-table-scroll" tabIndex={0} role="region" aria-label="Individual task results">
                                    <table className="task-table">
                                        <thead><tr><th scope="col">Started</th><th scope="col">Mode</th><th scope="col">Model</th><th scope="col">Cost (USD)</th><th scope="col">Result</th><th scope="col">Time to result</th><th scope="col">User turns</th></tr></thead>
                                        <tbody>{report.results.map((task) => <ResultRow key={task.taskId} task={task} />)}</tbody>
                                    </table>
                                </div>
                            ) : <p className="task-table-empty">No tasks recorded for this view yet.</p>}
                            {(page > 0 || report.hasMore) && <div className="task-table-pagination">
                                <button className="btn btn-soft" disabled={busy || page === 0} onClick={() => void load(mode, page - 1)}>Previous</button>
                                <span>Page {page + 1}</span>
                                <button className="btn btn-soft" disabled={busy || !report.hasMore} onClick={() => void load(mode, page + 1)}>Next</button>
                            </div>}
                        </section>
                        <p className="task-report-note">Time runs from the first submission to the latest answer, including time between turns. Cost totals use billed generation cost when reported. Speech processing and realtime billing can be unavailable.</p>
                    </>
                )}
            </div>
        </div>
    )
}
