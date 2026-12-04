"use client"

import React from "react"
import { getJudgeModel, getSpeechModel, getTranscriptionModel, modelDisplayName } from "@/app/lib/models"
import { formatCost } from "@/app/lib/client/zeit"
import { VERDICT_LABELS, type Verdict } from "@/app/lib/evaluation"
import type { GoldenEvalResult, RetrievalEvalResult, WerEvalResult } from "@/evals/types"
import retrievalSnapshot from "@/evals/results/retrieval.json"
import answersSnapshot from "@/evals/results/answers.json"
import werSnapshot from "@/evals/results/wer.json"

// Offline eval results: the latest saved run of each suite, read from
// src/evals/results. These are committed snapshots, not live data.
const retrieval = retrievalSnapshot as unknown as RetrievalEvalResult | null
const answers = answersSnapshot as unknown as GoldenEvalResult | null
const wer = werSnapshot as unknown as WerEvalResult | null

const pct = (value: number | null | undefined, digits = 0) => (value === null || value === undefined ? "—" : `${(value * 100).toFixed(digits)}%`)
const modelName = (id: string) => {
    const model = getJudgeModel(id) ?? getTranscriptionModel(id)
    return model ? modelDisplayName(model) : id
}
/** "elevenlabs/eleven-flash-v2.5:21m00…" → "ElevenLabs Flash v2.5 · Rachel". */
const voiceName = (key: string | null) => {
    if (!key) return "—"
    const [id, voiceId] = key.split(":")
    const model = getSpeechModel(id)
    if (!model) return key
    const voice = model.voices.find((candidate) => candidate.id === voiceId)
    return `${modelDisplayName(model)}${voice ? ` · ${voice.label}` : voiceId ? ` · ${voiceId}` : ""}`
}
const verdictLabel = (verdict: string | undefined) => (verdict ? VERDICT_LABELS[verdict as Verdict] ?? verdict : "—")

function RunMeta({ generatedAt, children }: { generatedAt: string; children?: React.ReactNode }) {
    return (
        <p className="field-hint">
            Offline run snapshot · {new Date(generatedAt).toLocaleString()}
            {children}
        </p>
    )
}

function NotRun({ command }: { command: string }) {
    return (
        <div className="mt-2 rounded-md border border-dashed border-[var(--border)] p-3 text-sm text-[var(--text-secondary)]">
            Not run yet. Run <code>{command}</code> and commit <code>src/evals/results</code> to show results here.
        </div>
    )
}

/** Index of the best value in a column; ties go to the first. */
function bestIndex(values: (number | null)[], higherIsBetter = true) {
    let best = -1
    for (const [index, value] of values.entries()) {
        if (value === null) continue
        if (best < 0 || (higherIsBetter ? value > values[best]! : value < values[best]!)) best = index
    }
    return best
}

function RetrievalSection() {
    const strategies = retrieval?.strategies ?? []
    const columns = ["recallAt1", "recallAt5", "recallAt10", "mrr"] as const
    const best = Object.fromEntries(columns.map((column) => [column, bestIndex(strategies.map((row) => row[column]))]))
    return (
        <section className="card-solid p-3" aria-labelledby="evals-retrieval-title">
            <h2 id="evals-retrieval-title" className="section-title">Retrieval: does search find the right page?</h2>
            <ul className="mt-2 list-disc space-y-1 pl-5 text-sm text-[var(--text-secondary)]">
                <li>50 questions, each with known answer pages, tagged by type (paraphrase, keyword, identifier).</li>
                <li>Compares 10 retrieval strategies: BM25, semantic, RRF hybrid at several settings, linear blends at 70/30 and 85/15, and a Jina reranker. This is how <code>linear_70</code> was picked for production.</li>
                <li>Reports Recall@1/5/10 and MRR, plus Recall@5 by question type.</li>
                <li>Questions whose answer page is not in the index are skipped, and coverage is reported.</li>
                <li>Searches that hit rate limits are retried; a search that still fails counts as a miss.</li>
                <li>Results can be sent to the telemetry endpoint with <code>--metrics-url</code>.</li>
            </ul>
            {!retrieval ? (
                <NotRun command="node --env-file=.env.local scripts/vercel-docs-eval.mjs --save" />
            ) : (
                <>
                    <RunMeta generatedAt={retrieval.generatedAt}>
                        {" "}· index <span className="model-id">{retrieval.index}</span> · {retrieval.scored} of {retrieval.questions} questions scored · source <code>{retrieval.dataset}</code>
                    </RunMeta>
                    <div className="mt-2 overflow-x-auto">
                        <table className="summary-table">
                            <thead>
                                <tr>
                                    <th>Strategy</th>
                                    <th>Recall@1</th>
                                    <th>Recall@5</th>
                                    <th>Recall@10</th>
                                    <th>MRR@10</th>
                                    {retrieval.types.map((type) => <th key={type.type}>@5 {type.type} ({type.n})</th>)}
                                    <th>Failed</th>
                                </tr>
                            </thead>
                            <tbody>
                                {strategies.map((row, index) => (
                                    <tr key={row.name}>
                                        <td>
                                            <span className="model-id">{row.name}</span>
                                            {row.name === retrieval.production && <span className="ml-2 text-[0.7rem] text-[var(--text-tertiary)]">production</span>}
                                        </td>
                                        {columns.map((column) => (
                                            <td key={column} className={`num${best[column] === index ? " best" : ""}`}>
                                                {column === "mrr" ? row.mrr.toFixed(3) : pct(row[column])}
                                            </td>
                                        ))}
                                        {retrieval.types.map((type) => <td key={type.type} className="num">{pct(row.byType[type.type])}</td>)}
                                        <td className="num">{row.failed}</td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    </div>
                    {strategies.some((row) => row.name === retrieval.production && row.misses.length) && (
                        <details className="mt-2 text-sm">
                            <summary className="cursor-pointer text-[var(--text-secondary)]">Questions {retrieval.production} misses in the top 10</summary>
                            <ul className="mt-1 list-disc pl-5 text-[var(--text-secondary)]">
                                {strategies.find((row) => row.name === retrieval.production)!.misses.map((question) => <li key={question}>{question}</li>)}
                            </ul>
                        </details>
                    )}
                </>
            )}
        </section>
    )
}

function AnswersSection() {
    const failing = (answers?.rows ?? []).flatMap((row) =>
        Object.entries(row.grades)
            .filter(([, grade]) => grade.error || (grade.verdict !== "correct" && !(row.shouldDecline && grade.verdict === "declined")))
            .map(([judge, grade]) => ({ row, judge, grade })),
    )
    return (
        <section className="card-solid p-3" aria-labelledby="evals-answers-title">
            <h2 id="evals-answers-title" className="section-title">Answer quality: golden set</h2>
            <p className="mt-1 text-sm text-[var(--text-secondary)]">
                Fixed questions with reference facts taken from the live vercel.com/docs pages, including follow-ups and questions the docs do not answer (the right reply declines).
                Each question goes through the app&apos;s own retrieval and prompt, and every answer is graded by each judge against the live docs and the reference facts.
                Two judges from different providers guard against a judge favoring its own provider; the agreement table shows how far to trust a single judge.
            </p>
            {!answers ? (
                <NotRun command="node --env-file=.env.local scripts/answer-golden-eval.mjs --save" />
            ) : (
                <>
                    <RunMeta generatedAt={answers.generatedAt}>
                        {" "}· {answers.items} questions · app {answers.app} · source <code>{answers.dataset}</code>
                    </RunMeta>
                    <div className="mt-2 overflow-x-auto">
                        <table className="summary-table">
                            <thead>
                                <tr>
                                    <th>Model</th>
                                    <th>Judge</th>
                                    <th>Graded</th>
                                    <th>Mean quality</th>
                                    <th>Correct</th>
                                    <th>Reference facts</th>
                                    <th>Declines when it should</th>
                                    <th>False declines</th>
                                    <th>Retrieval hit</th>
                                    <th>Judge cost</th>
                                </tr>
                            </thead>
                            <tbody>
                                {answers.summary.map((row) => (
                                    <tr key={`${row.model}:${row.judge}`}>
                                        <td>{modelName(row.model)}</td>
                                        <td>{modelName(row.judge)}</td>
                                        <td className="num">{row.graded}/{row.graded + row.errors}</td>
                                        <td className="num">{row.meanScore === null ? "—" : row.meanScore.toFixed(1)}</td>
                                        <td className="num">{pct(row.correctRate)}</td>
                                        <td className="num">{pct(row.factCoverage)}</td>
                                        <td className="num">{pct(row.declineAccuracy)}</td>
                                        <td className="num">{pct(row.falseDeclineRate)}</td>
                                        <td className="num">{pct(row.retrievalHitRate)}</td>
                                        <td className="num">{formatCost(row.judgeCostUsd)}</td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    </div>
                    {answers.agreement.length > 0 && (
                        <>
                            <h3 className="mt-3 text-xs font-semibold text-[var(--text-secondary)]">Judge agreement</h3>
                            <div className="mt-1 overflow-x-auto">
                                <table className="summary-table">
                                    <thead>
                                        <tr>
                                            <th>Answers from</th>
                                            <th>Judges</th>
                                            <th>Compared</th>
                                            <th>Same verdict</th>
                                            <th>Mean score gap</th>
                                            <th>Disagreements</th>
                                        </tr>
                                    </thead>
                                    <tbody>
                                        {answers.agreement.map((row) => (
                                            <tr key={`${row.model}:${row.judges.join(":")}`}>
                                                <td>{modelName(row.model)}</td>
                                                <td>{row.judges.map(modelName).join(" vs ")}</td>
                                                <td className="num">{row.compared}</td>
                                                <td className="num">{pct(row.verdictAgreement)}</td>
                                                <td className="num">{row.meanScoreGap === null ? "—" : `${row.meanScoreGap.toFixed(1)} pts`}</td>
                                                <td className="whitespace-normal text-[var(--text-secondary)]">
                                                    {row.disagreements.length
                                                        ? row.disagreements.map((item) => `${item.id} (${item.verdicts.map(verdictLabel).join(" / ")})`).join(", ")
                                                        : "none"}
                                                </td>
                                            </tr>
                                        ))}
                                    </tbody>
                                </table>
                            </div>
                        </>
                    )}
                    {failing.length > 0 && (
                        <details className="mt-2 text-sm">
                            <summary className="cursor-pointer text-[var(--text-secondary)]">Answers not graded correct ({failing.length})</summary>
                            <ul className="mt-1 space-y-2">
                                {failing.map(({ row, judge, grade }) => (
                                    <li key={`${row.id}:${row.model}:${judge}`} className="text-[var(--text-secondary)]">
                                        <span className="model-id">{row.id}</span> · {modelName(row.model)} · judge {modelName(judge)} ·{" "}
                                        <strong>{grade.error ? "judge error" : verdictLabel(grade.verdict)}</strong>
                                        <div className="text-xs">{row.question}</div>
                                        <div className="text-xs text-[var(--text-tertiary)]">{grade.error ?? grade.summary}</div>
                                    </li>
                                ))}
                            </ul>
                        </details>
                    )}
                </>
            )}
        </section>
    )
}

function WerSection() {
    const models = wer?.models ?? []
    return (
        <section className="card-solid p-3" aria-labelledby="evals-wer-title">
            <h2 id="evals-wer-title" className="section-title">Speech-to-text: word error rate</h2>
            <p className="mt-1 text-sm text-[var(--text-secondary)]">
                Spoken Vercel docs questions, heavy on product names and identifiers, are synthesized with several voices through <code>/api/voice/speech</code> and
                transcribed by each model through <code>/api/voice/transcribe</code>. WER is word errors divided by reference words; term recall is the share of
                domain terms (&quot;vercel env pull&quot;, &quot;OIDC&quot;) heard exactly. Synthetic speech is clean audio, so treat WER here as a floor: real callers score worse.
                Add real recordings with an <code>audio</code> path in <code>scripts/voice-wer-references.json</code>.
            </p>
            {!wer ? (
                <NotRun command="node --env-file=.env.local scripts/voice-wer-eval.mjs --synthesize --save" />
            ) : (
                <>
                    <RunMeta generatedAt={wer.generatedAt}>
                        {" "}· {wer.source === "synthetic-tts" ? "synthetic TTS audio" : "labeled transcripts"} · {wer.samples} transcriptions · source <code>{wer.dataset}</code>
                    </RunMeta>
                    <div className="mt-2 overflow-x-auto">
                        <table className="summary-table">
                            <thead>
                                <tr>
                                    <th>Transcription model</th>
                                    <th>WER</th>
                                    <th>Exact match</th>
                                    <th>Term recall</th>
                                    <th>Median latency</th>
                                    <th>Transcribed</th>
                                </tr>
                            </thead>
                            <tbody>
                                {models.map((row, index) => (
                                    <tr key={row.model}>
                                        <td>{modelName(row.model)}</td>
                                        <td className={`num${index === bestIndex(models.map((model) => model.wer), false) ? " best" : ""}`}>{pct(row.wer, 1)}</td>
                                        <td className="num">{pct(row.exactMatchRate)}</td>
                                        <td className="num">{pct(row.termRecall)}</td>
                                        <td className="num">{row.medianLatencyMs === null ? "—" : `${Math.round(row.medianLatencyMs)} ms`}</td>
                                        <td className="num">{row.samples - row.errors}/{row.samples}</td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    </div>
                    {wer.byVoice.some((row) => row.voice) && (
                        <>
                            <h3 className="mt-3 text-xs font-semibold text-[var(--text-secondary)]">By voice</h3>
                            <div className="mt-1 overflow-x-auto">
                                <table className="summary-table">
                                    <thead>
                                        <tr>
                                            <th>Transcription model</th>
                                            <th>Voice</th>
                                            <th>WER</th>
                                            <th>Term recall</th>
                                        </tr>
                                    </thead>
                                    <tbody>
                                        {wer.byVoice.map((row) => (
                                            <tr key={`${row.model}:${row.voice}`}>
                                                <td>{modelName(row.model)}</td>
                                                <td>{voiceName(row.voice)}</td>
                                                <td className="num">{pct(row.wer, 1)}</td>
                                                <td className="num">{pct(row.termRecall)}</td>
                                            </tr>
                                        ))}
                                    </tbody>
                                </table>
                            </div>
                        </>
                    )}
                    {wer.worst.length > 0 && (
                        <details className="mt-2 text-sm">
                            <summary className="cursor-pointer text-[var(--text-secondary)]">Worst transcriptions ({wer.worst.length})</summary>
                            <ul className="mt-1 space-y-2">
                                {wer.worst.map((row, index) => (
                                    <li key={index} className="text-xs text-[var(--text-secondary)]">
                                        <span className="num">{pct(row.wer)}</span> · {modelName(row.model)}{row.voice ? ` · heard from ${voiceName(row.voice)}` : ""}
                                        <div>said: {row.reference}</div>
                                        <div className="text-[var(--text-tertiary)]">heard: {row.hypothesis || "(nothing)"}</div>
                                    </li>
                                ))}
                            </ul>
                        </details>
                    )}
                </>
            )}
        </section>
    )
}

export function EvalsView() {
    return (
        <div className="compare-scroll">
            <div className="app-container compare-inner">
                <section className="card-solid p-3" aria-labelledby="evals-how-title">
                    <h1 id="evals-how-title" className="section-title">Offline evals</h1>
                    <p className="mt-1 text-sm text-[var(--text-secondary)]">
                        Repeatable test suites with fixed questions and known answers, for checking a retrieval, prompt, or model change before it ships. Results gives the
                        live view from real use instead. Each suite&apos;s latest run is saved with <code>--save</code> to <code>src/evals/results</code>, and this tab shows that snapshot.
                    </p>
                </section>
                <RetrievalSection />
                <AnswersSection />
                <WerSection />
            </div>
        </div>
    )
}
