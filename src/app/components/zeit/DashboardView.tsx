"use client"

import { useEffect, useState } from "react"
import { formatMs } from "@/app/lib/client/zeit"
import { DASHBOARD_METRICS, DASHBOARD_RANGES, PILOT_TARGETS, type DashboardMetric, type DashboardRange, type DashboardReport, type MetricValue } from "@/app/lib/dashboard"
import type { RetrievalEvalResult } from "@/evals/types"
import retrievalSnapshot from "@/evals/results/retrieval.json"
import { DashboardChart, percentage, shortDate } from "./DashboardCharts"
import { DashboardCost } from "./DashboardCost"
import styles from "./DashboardView.module.css"

const snapshot = retrievalSnapshot as RetrievalEvalResult | null
const recall = snapshot?.strategies.find((strategy) => strategy.name === snapshot.production)?.recallAt10 ?? null
const metricKeys = Object.keys(DASHBOARD_METRICS) as DashboardMetric[]
const empty = { value: null, count: 0 }
type DashboardResponse = { request: { days: DashboardRange }; data?: DashboardReport; error?: string }
type LoadState = "loading" | "ready" | "unavailable"

function Target({ label, value, threshold, kind, count, state = "ready" }: {
    label: string; value: number | null; threshold: number; kind: "percentage" | "latency"; count?: number; state?: LoadState
}) {
    const latency = kind === "latency"
    const format = latency ? formatMs : percentage
    const met = state !== "ready" || value === null ? null : latency ? value < threshold : value >= threshold
    const emptyLabel = state === "loading" ? "Loading…" : state === "unavailable" ? "Unavailable" : "No samples"
    const max = latency ? Math.max(threshold * 1.4, value ?? 0) : 1
    return (
        <div className={styles.target}>
            <div className={styles.targetHeader}>
                <span>{label}</span>
                <span className={styles.status} data-state={met === null ? "empty" : met ? "met" : "missed"}>{met === null ? emptyLabel : met ? "Target met" : "Off target"}</span>
            </div>
            <div className={styles.targetValue}>
                <strong>{state !== "ready" || value === null ? "—" : format(value)}</strong>
                <span>{latency ? "<" : "≥"}{format(threshold)} target</span>
            </div>
            <div className={styles.targetRail} aria-hidden="true">
                {state === "ready" && value !== null && <span className={styles.targetFill} style={{ width: `${value / max * 100}%` }} />}
                <span className={styles.targetMark} style={{ left: `${threshold / max * 100}%` }} />
            </div>
            {state === "ready" && count !== undefined && <span className={styles.scopeNote}>{count.toLocaleString()} samples</span>}
        </div>
    )
}

function LatencyTarget({ label, result, threshold, state }: { label: string; result: MetricValue; threshold: number; state: LoadState }) {
    return <Target label={label} value={result.value} count={result.count} threshold={threshold} kind="latency" state={state} />
}

export function DashboardView() {
    const [request, setRequest] = useState<{ days: DashboardRange }>({ days: 7 })
    const [response, setResponse] = useState<DashboardResponse | null>(null)
    const current = response?.request === request ? response : null
    const report = current?.data
    const ready = !!current
    const chartState: LoadState = current?.error ? "unavailable" : ready ? "ready" : "loading"

    useEffect(() => {
        const controller = new AbortController()
        async function load() {
            try {
                const result = await fetch(`/api/admin/dashboard?days=${request.days}`, { cache: "no-store", signal: controller.signal })
                if (!result.ok) throw new Error("Live dashboard data is temporarily unavailable.")
                const data = await result.json() as DashboardReport
                if (!controller.signal.aborted) setResponse({ request, data })
            } catch {
                if (!controller.signal.aborted) setResponse({ request, error: "Live dashboard data is temporarily unavailable." })
            }
        }
        void load()
        return () => controller.abort()
    }, [request])

    const sessions = report?.sessions
    const known = sessions ? sessions.resolved + sessions.unresolved + sessions.escalated : 0
    const all = known + (sessions?.open ?? 0)
    const resolvedRate = sessions && known ? sessions.resolved / known : null

    return (
        <div className={styles.scroll}>
            <div className={`app-container ${styles.dashboard}`}>
                <header className={styles.masthead}>
                    <div>
                        <h1>Dashboard</h1>
                        <p>Pilot targets and live performance for chat and voice.</p>
                    </div>
                    <div className={styles.controls}>
                        <label>Time range
                            <select className="select" value={request.days} onChange={(event) => setRequest({ days: Number(event.target.value) as DashboardRange })}>
                                {DASHBOARD_RANGES.map((days) => <option key={days} value={days}>Last {days} days</option>)}
                            </select>
                        </label>
                        <button className="btn btn-soft" disabled={!ready} onClick={() => setRequest({ days: request.days })}>Refresh</button>
                    </div>
                </header>
                <div className={styles.liveState}>
                    <span role={current?.error ? "alert" : "status"}>
                        {current?.error ?? (report ? `${shortDate(report.from)}–${shortDate(report.through)} · UTC · Current deployment environment` : "Loading live telemetry…")}
                    </span>
                    <a href="#dashboard-operations-title">View operational charts ↓</a>
                </div>

                <section className={styles.section} aria-labelledby="dashboard-pilot-title">
                    <div className={styles.sectionHeader}>
                        <h2 id="dashboard-pilot-title">Pilot scorecard</h2>
                    </div>
                    <div className={styles.pilotGrid}>
                        <article className={styles.pilotCard}>
                            <h3>Find the right source</h3>
                            <Target label="Recall@10" value={recall} threshold={PILOT_TARGETS.recall} kind="percentage" />
                            <p className={styles.scopeNote}>{snapshot ? `Saved retrieval eval · ${snapshot.production} · ${snapshot.scored} scored · ${shortDate(snapshot.generatedAt)}` : "Awaiting a saved retrieval evaluation."}</p>
                        </article>
                        <article className={styles.pilotCard}>
                            <h3>Respond quickly</h3>
                            <LatencyTarget label="Chat · typed text p95" result={report?.firstResponse.text ?? empty} threshold={PILOT_TARGETS.textMs} state={chartState} />
                            <LatencyTarget label="Realtime · spoken p95" result={report?.firstResponse.voice ?? empty} threshold={PILOT_TARGETS.voiceMs} state={chartState} />
                        </article>
                        <article className={styles.pilotCard}>
                            <h3>Resolve in self-service</h3>
                            <Target label="Resolved among sessions with an outcome" value={resolvedRate} threshold={PILOT_TARGETS.resolution} kind="percentage" state={chartState} />
                            {sessions ? (
                                <dl className={styles.sessionStats}>
                                    <div><dt>Resolved</dt><dd>{sessions.resolved} / {known}</dd></div>
                                    <div><dt>Escalated</dt><dd>{sessions.escalated}</dd></div>
                                    <div><dt>Unresolved</dt><dd>{sessions.unresolved}</dd></div>
                                    <div><dt>No signal</dt><dd>{all ? percentage(sessions.open / all) : "—"} <span>({sessions.open} / {all})</span></dd></div>
                                </dl>
                            ) : <p className={styles.scopeNote}>{chartState === "unavailable" ? "Session outcomes are unavailable right now." : "Chat and realtime sessions in the selected range."}</p>}
                        </article>
                        <DashboardCost days={request.days} from={report?.from} />
                    </div>
                </section>

                <section className={styles.section} aria-labelledby="dashboard-operations-title">
                    <div className={styles.sectionHeader}>
                        <h2 id="dashboard-operations-title">Operational health</h2>
                        <p>Project telemetry for the selected range</p>
                    </div>
                    <div className={styles.metricGrid}>
                        {metricKeys.map((metric) => <DashboardChart key={`${metric}-${request.days}`} metric={metric} series={report?.metrics[metric]} state={chartState} />)}
                    </div>
                </section>
            </div>
        </div>
    )
}
