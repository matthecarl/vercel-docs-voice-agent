"use client"

import React, { useEffect, useRef, useState, type ReactNode } from "react"
import { formatMs } from "@/app/lib/client/zeit"
import type { AnswerKind } from "@/app/lib/evaluation"
import { OUTCOME_LABELS, type SessionOutcome } from "@/app/lib/outcomes"
import { InfoTip } from "./InfoTip"

// Small, dependency-free charts for answer quality and session outcomes.
// Identity is never color alone: every mark has a direct label, a legend
// appears when both kinds are present, and each chart sits beside a table.

/** Chart caption, with an optional info bubble explaining how the chart is computed. */
function ChartTitle({ title, info }: { title: string; info?: ReactNode }) {
    return (
        <figcaption className="viz-title">
            {title}
            {info && <InfoTip label={title}>{info}</InfoTip>}
        </figcaption>
    )
}

const KIND_LABEL: Record<AnswerKind, string> = { text: "Text model", voice: "Voice model" }

function useWidth<T extends HTMLElement>(): [React.RefObject<T | null>, number] {
    const ref = useRef<T>(null)
    const [width, setWidth] = useState(0)
    useEffect(() => {
        const element = ref.current
        if (!element) return
        const observer = new ResizeObserver(([entry]) => setWidth(Math.round(entry.contentRect.width)))
        observer.observe(element)
        return () => observer.disconnect()
    }, [])
    return [ref, width]
}

export function KindLegend({ kinds }: { kinds: AnswerKind[] }) {
    const unique = [...new Set(kinds)]
    if (unique.length < 2) return null
    return (
        <div className="viz-legend" aria-hidden="true">
            {unique.map((kind) => (
                <span key={kind} className="viz-legend-item">
                    <span className={`viz-swatch viz-${kind}`} />
                    {KIND_LABEL[kind]}
                </span>
            ))}
        </div>
    )
}

export interface QualityBar {
    key: string
    label: string
    kind: AnswerKind
    score: number | null
    /** Shown instead of a bar when there is no score yet, e.g. "Grading…". */
    pending?: string
    note?: string
}

/** Horizontal 0–100 quality bars, one per model. */
export function QualityBars({ rows, title, info }: { rows: QualityBar[]; title: string; info?: ReactNode }) {
    return (
        <figure className="viz">
            <ChartTitle title={title} info={info} />
            <KindLegend kinds={rows.map((row) => row.kind)} />
            <div className="viz-bars" role="list">
                {rows.map((row) => (
                    <div key={row.key} className="viz-bar-row" role="listitem" title={row.note}>
                        <span className="viz-bar-label">{row.label}</span>
                        <span className="viz-bar-track">
                            {row.score !== null ? (
                                <span className={`viz-bar viz-${row.kind}`} style={{ width: `max(4px, ${row.score}%)` }} />
                            ) : null}
                        </span>
                        <span className="viz-bar-value">{row.score !== null ? row.score : (row.pending ?? "—")}</span>
                    </div>
                ))}
            </div>
            <div className="viz-bar-axis" aria-hidden="true">
                <span />
                <span className="viz-bar-ticks">
                    <span>0</span>
                    <span>50</span>
                    <span>100</span>
                </span>
                <span />
            </div>
        </figure>
    )
}

export interface ScatterPoint {
    key: string
    label: string
    kind: AnswerKind
    /** Milliseconds. */
    x: number
    /** 0–100. */
    y: number
    detail?: string
}

type Box = { x1: number; y1: number; x2: number; y2: number }
type LabelSpot = { x: number; y: number; anchor: "start" | "end" | "middle" }
const overlaps = (a: Box, b: Box) => a.x1 < b.x2 && b.x1 < a.x2 && a.y1 < b.y2 && b.y1 < a.y2

/**
 * Greedy direct-label placement: right of the dot, then left, above, below.
 * A label that fits nowhere is dropped; the tooltip and table still name it.
 */
function placeLabels(dots: { key: string; label: string; x: number; y: number }[], width: number): Map<string, LabelSpot> {
    const taken: Box[] = dots.map((dot) => ({ x1: dot.x - 6, y1: dot.y - 6, x2: dot.x + 6, y2: dot.y + 6 }))
    const spots = new Map<string, LabelSpot>()
    for (const dot of [...dots].sort((a, b) => a.x - b.x)) {
        const w = dot.label.length * 6 + 4
        const candidates: (LabelSpot & { box: Box })[] = [
            { x: dot.x + 9, y: dot.y, anchor: "start", box: { x1: dot.x + 8, y1: dot.y - 7, x2: dot.x + 9 + w, y2: dot.y + 7 } },
            { x: dot.x - 9, y: dot.y, anchor: "end", box: { x1: dot.x - 9 - w, y1: dot.y - 7, x2: dot.x - 8, y2: dot.y + 7 } },
            { x: dot.x, y: dot.y - 14, anchor: "middle", box: { x1: dot.x - w / 2, y1: dot.y - 21, x2: dot.x + w / 2, y2: dot.y - 7 } },
            { x: dot.x, y: dot.y + 15, anchor: "middle", box: { x1: dot.x - w / 2, y1: dot.y + 8, x2: dot.x + w / 2, y2: dot.y + 22 } },
        ]
        const fit = candidates.find((spot) => spot.box.x1 >= 0 && spot.box.x2 <= width && !taken.some((box) => overlaps(box, spot.box)))
        if (!fit) continue
        taken.push(fit.box)
        spots.set(dot.key, { x: fit.x, y: fit.y, anchor: fit.anchor })
    }
    return spots
}

const NICE_MS = [500, 1000, 2000, 3000, 5000, 10_000, 15_000, 20_000, 30_000, 45_000, 60_000, 90_000, 120_000]
const niceMax = (value: number) => NICE_MS.find((step) => step >= value * 1.08) ?? Math.ceil((value * 1.08) / 60_000) * 60_000

/** Quality (up) against time to first response (left is faster). Up and to the left is better. */
export function QualityScatter({ points, title, xLabel, info }: { points: ScatterPoint[]; title: string; xLabel: string; info?: ReactNode }) {
    const [ref, width] = useWidth<HTMLDivElement>()
    const [hovered, setHovered] = useState<string | null>(null)
    const height = 260
    const margin = { top: 26, right: 16, bottom: 36, left: 40 }
    const plotWidth = Math.max(0, width - margin.left - margin.right)
    const plotHeight = height - margin.top - margin.bottom
    const xMax = niceMax(Math.max(1, ...points.map((point) => point.x)))
    const sx = (x: number) => margin.left + (x / xMax) * plotWidth
    const sy = (y: number) => margin.top + (1 - y / 100) * plotHeight
    const xTicks = [0, 0.25, 0.5, 0.75, 1].map((fraction) => fraction * xMax)
    const active = points.find((point) => point.key === hovered)
    const labels = placeLabels(points.map((point) => ({ key: point.key, label: point.label, x: sx(point.x), y: sy(point.y) })), width)

    return (
        <figure className="viz">
            <ChartTitle title={title} info={info} />
            <KindLegend kinds={points.map((point) => point.kind)} />
            <div ref={ref} className="viz-plot" onMouseLeave={() => setHovered(null)}>
                {width > 0 && (
                    <svg width={width} height={height} role="img" aria-label={`${title}. ${points.map((point) => `${point.label}: quality ${point.y}, ${formatMs(point.x)}`).join("; ")}`}>
                        {[0, 25, 50, 75, 100].map((tick) => (
                            <g key={tick}>
                                <line className={tick === 0 ? "viz-axis" : "viz-grid"} x1={margin.left} x2={margin.left + plotWidth} y1={sy(tick)} y2={sy(tick)} />
                                <text className="viz-tick" x={margin.left - 8} y={sy(tick)} dy="0.32em" textAnchor="end">{tick}</text>
                            </g>
                        ))}
                        {xTicks.map((tick) => (
                            <text key={tick} className="viz-tick" x={sx(tick)} y={margin.top + plotHeight + 16} textAnchor={tick === 0 ? "start" : tick === xMax ? "end" : "middle"}>
                                {tick === 0 ? "0" : formatMs(tick)}
                            </text>
                        ))}
                        <text className="viz-axis-title" x={margin.left + plotWidth} y={height - 2} textAnchor="end">{xLabel} →</text>
                        <text className="viz-axis-title" x={0} y={11} textAnchor="start">↑ Quality (0–100)</text>
                        {points.map((point) => {
                            const x = sx(point.x)
                            const y = sy(point.y)
                            const spot = labels.get(point.key)
                            return (
                                <g
                                    key={point.key}
                                    className="viz-point"
                                    data-active={hovered === point.key || undefined}
                                    onMouseEnter={() => setHovered(point.key)}
                                    onFocus={() => setHovered(point.key)}
                                    onBlur={() => setHovered(null)}
                                    tabIndex={0}
                                    aria-label={`${point.label}: quality ${point.y}, ${formatMs(point.x)}`}
                                >
                                    <circle r={12} cx={x} cy={y} fill="transparent" />
                                    <circle r={5} cx={x} cy={y} className={`viz-dot viz-${point.kind}`} />
                                    {spot && (
                                        <text className="viz-point-label" x={spot.x} y={spot.y} dy="0.32em" textAnchor={spot.anchor}>
                                            {point.label}
                                        </text>
                                    )}
                                </g>
                            )
                        })}
                    </svg>
                )}
                {active && (
                    <div className="viz-tooltip" style={{ left: Math.min(sx(active.x) + 12, Math.max(0, width - 200)), top: Math.max(0, sy(active.y) - 64) }} role="status">
                        <strong>{active.label}</strong>
                        <span>Quality {active.y} / 100</span>
                        <span>{xLabel}: {formatMs(active.x)}</span>
                        {active.detail && <span>{active.detail}</span>}
                    </div>
                )}
            </div>
        </figure>
    )
}

const OUTCOME_ORDER: SessionOutcome[] = ["resolved", "escalated", "unresolved", "open"]

export interface OutcomeRow {
    key: string
    label: string
    counts: Record<SessionOutcome, number>
}

/** 100% stacked bars of session outcomes per model. */
export function OutcomeBars({ rows, title, info }: { rows: OutcomeRow[]; title: string; info?: ReactNode }) {
    return (
        <figure className="viz">
            <ChartTitle title={title} info={info} />
            <div className="viz-legend" aria-hidden="true">
                {OUTCOME_ORDER.map((outcome) => (
                    <span key={outcome} className="viz-legend-item">
                        <span className={`viz-swatch viz-outcome-${outcome}`} />
                        {OUTCOME_LABELS[outcome]}
                    </span>
                ))}
            </div>
            <div className="viz-bars" role="list">
                {rows.map((row) => {
                    const total = OUTCOME_ORDER.reduce((sum, outcome) => sum + row.counts[outcome], 0)
                    const summary = OUTCOME_ORDER.map((outcome) => `${OUTCOME_LABELS[outcome]} ${row.counts[outcome]}`).join(", ")
                    return (
                        <div key={row.key} className="viz-bar-row" role="listitem" aria-label={`${row.label}: ${summary}`}>
                            <span className="viz-bar-label">{row.label}</span>
                            <span className="viz-stack" title={summary}>
                                {OUTCOME_ORDER.filter((outcome) => row.counts[outcome] > 0).map((outcome) => {
                                    const share = row.counts[outcome] / total
                                    return (
                                        <span key={outcome} className={`viz-stack-part viz-outcome-${outcome}`} style={{ flexGrow: share }} title={`${OUTCOME_LABELS[outcome]}: ${row.counts[outcome]} of ${total}`}>
                                            {share >= 0.18 ? `${Math.round(share * 100)}%` : ""}
                                        </span>
                                    )
                                })}
                            </span>
                            <span className="viz-bar-value">{total}</span>
                        </div>
                    )
                })}
            </div>
        </figure>
    )
}
