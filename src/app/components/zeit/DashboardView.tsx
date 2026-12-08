"use client"

import { useEffect, useState, type ReactNode } from "react"
import { formatMs } from "@/app/lib/client/zeit"
import { DASHBOARD_METRICS, DASHBOARD_RANGES, PILOT_TARGETS, type DashboardMetric, type DashboardRange, type DashboardReport, type MetricValue } from "@/app/lib/dashboard"
import type { RetrievalEvalResult } from "@/evals/types"
import retrievalSnapshot from "@/evals/results/retrieval.json"
import { DashboardChart, percentage, shortDate } from "./DashboardCharts"
import { DashboardCost } from "./DashboardCost"
import { InfoTip } from "./InfoTip"
import styles from "./DashboardView.module.css"

const snapshot = retrievalSnapshot as RetrievalEvalResult | null
const recall = snapshot?.strategies.find((strategy) => strategy.name === snapshot.production)?.recallAt10 ?? null
const metricKeys = Object.keys(DASHBOARD_METRICS) as DashboardMetric[]
const empty = { value: null, count: 0 }
type DashboardResponse = { request: { days: DashboardRange }; data?: DashboardReport; error?: string }
type LoadState = "loading" | "ready" | "unavailable"

function Target({ label, info, value, threshold, kind, count, state = "ready" }: {
    label: string; info?: ReactNode; value: number | null; threshold: number; kind: "percentage" | "latency"; count?: number; state?: LoadState
}) {
    const latency = kind === "latency"
    const format = latency ? formatMs : percentage
    const met = state !== "ready" || value === null ? null : latency ? value < threshold : value >= threshold
    const emptyLabel = state === "loading" ? "Loading…" : state === "unavailable" ? "Unavailable" : "No samples"
    const max = latency ? Math.max(threshold * 1.4, value ?? 0) : 1
    return (
        <div className={styles.target}>
            <div className={styles.targetHeader}>
                <span>{label}{info && <InfoTip label={label}>{info}</InfoTip>}</span>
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

function LatencyTarget({ label, info, result, threshold, state }: { label: string; info: ReactNode; result: MetricValue; threshold: number; state: LoadState }) {
    return <Target label={label} info={info} value={result.value} count={result.count} threshold={threshold} kind="latency" state={state} />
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
                        <div className={styles.field}>
                            <span>
                                <label htmlFor="dashboard-range">Time range</label>
                                <InfoTip label="Time range">
                                    <p>Which days the live cards and charts cover: the last 7, 14, or 30 calendar days in UTC, today included.</p>
                                    <p>The query runs from 00:00 UTC on the first day to the end of today (UTC) and counts only data from the current deployment environment (<code>VERCEL_ENV</code>, or <code>development</code> when unset). Saved eval snapshots ignore it; “Pilot runs in this browser” starts at the same first day.</p>
                                </InfoTip>
                            </span>
                            <select id="dashboard-range" className="select" value={request.days} onChange={(event) => setRequest({ days: Number(event.target.value) as DashboardRange })}>
                                {DASHBOARD_RANGES.map((days) => <option key={days} value={days}>Last {days} days</option>)}
                            </select>
                        </div>
                        <button className="btn btn-soft" disabled={!ready} onClick={() => setRequest({ days: request.days })}>Refresh</button>
                    </div>
                </header>
                <div className={styles.liveState}>
                    <span role={current?.error ? "alert" : "status"}>
                        {current?.error ?? (report ? `${shortDate(report.from)}–${shortDate(report.through)} · UTC · Current deployment environment` : "Loading live telemetry…")}
                    </span>
                    <a href="#dashboard-operations-title">View operational charts ↓</a>
                </div>

                <section className={styles.section} aria-labelledby="dashboard-pilot-name">
                    <div className={styles.sectionHeader}>
                        <h2 id="dashboard-pilot-title">
                            <span id="dashboard-pilot-name">Pilot scorecard</span>
                            <InfoTip label="Pilot scorecard">
                                <p>The pilot’s five pass/fail targets: find the right doc, answer quickly in chat and voice, resolve without a person, and lower the cost per correct answer.</p>
                                <p>Recall and the default cost view come from eval snapshots saved in the repo. Latency and resolution are live from <code>/api/admin/dashboard</code>, which aggregates the Elasticsearch index <code>zeit-docs-dashboard</code>. Thresholds are <code>PILOT_TARGETS</code> in <code>src/app/lib/dashboard.ts</code>.</p>
                            </InfoTip>
                        </h2>
                    </div>
                    <div className={styles.pilotGrid}>
                        <article className={styles.pilotCard}>
                            <h3>Find the right source<InfoTip label="Find the right source">
                                <p>How often search puts the right Vercel docs page in its top 10 results: the share of labeled test questions whose expected page ranks 1–10. A failed search counts as a miss.</p>
                                <p>Read from the saved retrieval eval <code>src/evals/results/retrieval.json</code>, strategy <code>{snapshot?.production ?? "linear_70"}</code> (the hybrid search the app uses). Questions whose expected page is not in the index are skipped. It ignores the time range.</p>
                                <p>Refresh: run <code>node --env-file=.env.local scripts/vercel-docs-eval.mjs --save</code>, then rebuild; the file is bundled at build time.</p>
                            </InfoTip></h3>
                            <Target label="Recall@10" value={recall} threshold={PILOT_TARGETS.recall} kind="percentage" />
                            <p className={styles.scopeNote}>{snapshot ? `Saved retrieval eval · ${snapshot.production} · ${snapshot.scored} scored · ${shortDate(snapshot.generatedAt)}` : "Awaiting a saved retrieval evaluation."}</p>
                        </article>
                        <article className={styles.pilotCard}>
                            <h3>Respond quickly<InfoTip label="Respond quickly">
                                <p>How long users wait before an answer starts, at the 95th percentile: 95% of turns were this fast or faster.</p>
                                <p>Live browser timings sent to <code>/api/telemetry</code> and stored as <code>turn.first_response_ms</code>. A turn that never showed a response adds no sample.</p>
                            </InfoTip></h3>
                            <LatencyTarget label="Chat · typed text p95" info={<>
                                <p>Typed Chat questions: from sending the question to the first answer text painted on screen. Includes docs retrieval and the model’s first token.</p>
                                <p>Samples with <code>surface=chat</code>, <code>mode=text</code>. Recorded voice questions in Chat are excluded.</p>
                            </>} result={report?.firstResponse.text ?? empty} threshold={PILOT_TARGETS.textMs} state={chartState} />
                            <LatencyTarget label="Realtime · spoken p95" info={<>
                                <p>Spoken Realtime questions: from the end of the caller’s speech (detected silence, or releasing push-to-talk) to the moment the reply audio starts playing.</p>
                                <p>Samples with <code>surface=realtime</code>, <code>mode=realtime</code>. Messages typed into a Realtime session are excluded.</p>
                            </>} result={report?.firstResponse.voice ?? empty} threshold={PILOT_TARGETS.voiceMs} state={chartState} />
                        </article>
                        <article className={styles.pilotCard}>
                            <h3>Resolve in self-service<InfoTip label="Resolve in self-service">
                                <p>Share of sessions resolved, among sessions with a clear outcome: resolved ÷ (resolved + unresolved + escalated).</p>
                                <p><strong>Resolved</strong>: a Great or Fine rating, or a Helpful mark. <strong>Unresolved</strong>: a Bad rating, a Not helpful mark, or a latest answer that failed or said the docs don’t cover it. <strong>Escalated</strong>: the user chose a person or email (this outranks the rest). <strong>No signal</strong>: none of these yet; left out of the rate.</p>
                                <p>One record per Chat or Realtime session, sent from the browser to <code>/api/outcomes</code>. The latest outcome wins; the session counts on the day it was first reported. Compare is not included.</p>
                            </InfoTip></h3>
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

                <section className={styles.section} aria-labelledby="dashboard-operations-name">
                    <div className={styles.sectionHeader}>
                        <h2 id="dashboard-operations-title">
                            <span id="dashboard-operations-name">Operational health</span>
                            <InfoTip label="Operational health">
                                <p>Live speed and reliability charts for the selected range, across every model and surface.</p>
                                <p>Each card is one aggregation from <code>/api/admin/dashboard</code> over the Elasticsearch index <code>zeit-docs-dashboard</code>. The large number covers the whole range, bars are per UTC day, and breakdowns list up to 60 model groups by sample count.</p>
                            </InfoTip>
                        </h2>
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
