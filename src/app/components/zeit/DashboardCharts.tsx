import { useState, type ReactNode } from "react"
import type { DashboardMetric, MetricSeries } from "@/app/lib/dashboard"
import { formatMs } from "@/app/lib/client/zeit"
import { InfoTip } from "./InfoTip"
import styles from "./DashboardView.module.css"

const percentages = new Intl.NumberFormat("en", { style: "percent", maximumFractionDigits: 1 })
export const percentage = (value: number) => percentages.format(value)
const utcDate = new Intl.DateTimeFormat("en", { month: "short", day: "numeric", timeZone: "UTC" })
export const shortDate = (date: string) => utcDate.format(new Date(date))

const charts = {
    retrieval: {
        title: "Retrieval latency", description: "p95 for the shared Elasticsearch lookup", dimension: null, rate: false,
        info: <>
            <p>How long the docs search behind each answer takes, at the 95th percentile.</p>
            <p>Server wall time of each <code>retrieveVercelDocs()</code> call (Elasticsearch hybrid search, 70% semantic and 30% BM25, plus parsing), including failed and cancelled lookups. Recorded as <code>retrieval.duration_ms</code> by <code>/api/chat</code> and <code>/api/docs/search</code> (used by the Realtime docs tool and Compare).</p>
        </>,
    },
    firstResponse: {
        title: "Time to first response", description: "p95 to visible text or audible playback", dimension: "Mode", rate: false,
        info: <>
            <p>How long users wait for an answer to start, at p95, across Chat, Compare, and Realtime.</p>
            <p>Timed in the browser from the user’s action (send, stop recording, press play, or stop speaking) to the first painted text or audible playback, then sent to <code>/api/telemetry</code> and stored as <code>turn.first_response_ms</code>. Unlike the scorecard, every mode is included; the breakdown splits it by model and mode.</p>
        </>,
    },
    turnSuccess: {
        title: "Turn success", description: "Complete responses, excluding cancellations", dimension: "Mode", rate: true,
        info: <>
            <p>Share of finished turns that completed normally.</p>
            <p>Each browser turn reports 1 for success or 0 for a timeout, empty or partial output, or a playback, retrieval, transcription, or other error; the value is the average. Cancelled turns are left out. Sent to <code>/api/telemetry</code> and stored as <code>turn.success_rate</code>.</p>
        </>,
    },
    gatewayErrors: {
        title: "Gateway errors", description: "Failed AI SDK calls, excluding cancellations", dimension: "Operation", rate: true,
        info: <>
            <p>Share of AI model calls that failed.</p>
            <p>Every server-side model call (chat, transcription, speech, judge evaluation, and tone checks) records 1 if it failed and 0 if it succeeded; cancelled calls are left out. Stored as <code>gateway.error_rate</code>; the breakdown splits it by model and operation.</p>
        </>,
    },
} satisfies Record<DashboardMetric, { title: string; description: string; info: ReactNode; dimension: string | null; rate: boolean }>

const labels: Record<string, string> = {
    text: "Typed text", recorded_text: "Recorded text", realtime: "Realtime voice", realtime_typed: "Realtime typed",
    manual_tts: "Manual playback", auto_tts: "Automatic playback", recorded_auto_tts: "Recorded + playback",
    compare_voice: "Compare generation", compare_voice_playback: "Compare playback",
    chat: "Chat", transcription: "Transcription", speech: "Speech", evaluation: "Evaluation", tone: "Tone",
}

export function DashboardChart({ metric, series, state }: { metric: DashboardMetric; series?: MetricSeries; state: "loading" | "ready" | "unavailable" }) {
    const config = charts[metric]
    const format = (value: number | null) => value === null ? "—" : config.rate ? percentage(value) : formatMs(value)
    const days = series?.days ?? []
    const minScale = metric === "gatewayErrors" ? .05 : config.rate ? 1 : 100
    const max = Math.max(minScale, ...days.map((day) => day.value ?? 0))
    const count = series?.count ?? 0
    const emptyMessage = state === "loading" ? "Loading live telemetry…"
        : state === "unavailable" ? "Live measurements unavailable." : "No measurements in this range."
    return (
        <article className={styles.metricCard} aria-labelledby={`dashboard-metric-${metric}`}>
            <div className={styles.metricHeader}>
                <div>
                    <h3><span id={`dashboard-metric-${metric}`}>{config.title}</span><InfoTip label={config.title}>{config.info}</InfoTip></h3>
                    <p>{config.description}</p>
                </div>
                <div className={styles.metricReadout}>
                    <strong>{format(series?.value ?? null)}</strong>
                    <span>{state === "ready" ? `${count.toLocaleString()} samples` : ""}</span>
                </div>
            </div>
            {count > 0 ? (
                <figure className={styles.trend}>
                    <figcaption className={styles.trendLabel}>Daily trend · UTC <span>Scale 0 to {format(max)}</span></figcaption>
                    <div className={styles.trendPlot} aria-hidden="true">
                        {days.map((day) => (
                            <div className={styles.trendColumn} key={day.date} title={`${shortDate(day.date)} · ${format(day.value)} · ${day.count} samples`}>
                                {day.value !== null && <span className={styles.trendBar} style={{ height: `max(3px, ${day.value / max * 100}%)` }} />}
                            </div>
                        ))}
                    </div>
                    <div className={styles.trendAxis} aria-hidden="true">
                        <span>{days[0] && shortDate(days[0].date)}</span>
                        <span>{days[days.length - 1] && shortDate(days[days.length - 1].date)}</span>
                    </div>
                </figure>
            ) : <p className={styles.emptyChart}>{emptyMessage}</p>}
            {series && count > 0 && (
                <details className={styles.details}>
                    <summary>{config.dimension ? `Breakdown by model and ${config.dimension.toLowerCase()}` : "View daily values"}</summary>
                    {config.dimension && <MetricBreakdown groups={series.groups} label={config.dimension} format={format} />}
                    <div className={styles.tableScroll} role="region" aria-label={`${config.title} daily values`} tabIndex={0}>
                        <table className="summary-table">
                            <caption className={styles.tableCaption}>Daily values</caption>
                            <thead><tr><th>Day (UTC)</th><th>Value</th><th>Samples</th></tr></thead>
                            <tbody>
                                {days.map((day) => <tr key={day.date}><td>{shortDate(day.date)}</td><td>{format(day.value)}</td><td>{day.count}</td></tr>)}
                            </tbody>
                        </table>
                    </div>
                </details>
            )}
        </article>
    )
}

function MetricBreakdown({ groups, label, format }: {
    groups: MetricSeries["groups"]; label: string; format: (value: number | null) => string
}) {
    const [dimension, setDimension] = useState("")
    const dimensions = [...new Set(groups.map((group) => group.dimension))].sort()
    const visible = groups.filter((group) => !dimension || group.dimension === dimension)
    return (
        <>
            <label className={styles.breakdownFilter}>{label}
                <select className="select" value={dimension} onChange={(event) => setDimension(event.target.value)}>
                    <option value="">All</option>
                    {dimensions.map((value) => <option key={value} value={value}>{labels[value] ?? value}</option>)}
                </select>
            </label>
            <div className={styles.tableScroll} role="region" aria-label={`Model breakdown by ${label.toLowerCase()}`} tabIndex={0}>
                <table className="summary-table">
                    <caption className={styles.tableCaption}>Model breakdown · up to 60 groups by sample count</caption>
                    <thead><tr><th>Model</th><th>{label}</th><th>Value</th><th>Samples</th></tr></thead>
                    <tbody>
                        {visible.map((group) => (
                            <tr key={JSON.stringify([group.model, group.dimension])}>
                                <td><code>{group.model}</code></td><td>{labels[group.dimension] ?? group.dimension}</td>
                                <td>{format(group.value)}</td><td>{group.count}</td>
                            </tr>
                        ))}
                    </tbody>
                </table>
            </div>
        </>
    )
}
