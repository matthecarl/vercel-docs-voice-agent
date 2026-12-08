"use client"

import React from "react"
import { getJudgeModel, getSpeechModel, getTranscriptionModel, modelDisplayName } from "@/app/lib/models"
import { formatCost } from "@/app/lib/client/zeit"
import { VERDICT_LABELS, type Verdict } from "@/app/lib/evaluation"
import type { GoldenEvalResult, RetrievalEvalResult, WerEvalResult } from "@/evals/types"
import retrievalSnapshot from "@/evals/results/retrieval.json"
import answersSnapshot from "@/evals/results/answers.json"
import werSnapshot from "@/evals/results/wer.json"
import { InfoTip } from "./InfoTip"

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

// Commands that regenerate each snapshot (README "Offline evals").
const RETRIEVAL_COMMAND = "node --env-file=.env.local scripts/vercel-docs-eval.mjs --save"
const ANSWERS_COMMAND = "node --env-file=.env.local scripts/answer-golden-eval.mjs --models openai/gpt-4.1-mini,google/gemini-2.5-flash --save"
const WER_COMMAND = "node --env-file=.env.local scripts/voice-wer-eval.mjs --synthesize --save"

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
            <h2 id="evals-retrieval-title" className="section-title">
                Retrieval: does search find the right page?
                <InfoTip label="Retrieval eval">
                    <p>Runs each labeled question against the <code>vercel-docs</code> Elasticsearch index with every search strategy and checks where the known answer page ranks in the top 10.</p>
                    <p>Questions: <code>scripts/vercel-docs-eval.json</code>. Snapshot: <code>src/evals/results/retrieval.json</code>. Rerun: <code>{RETRIEVAL_COMMAND}</code> (needs <code>ELASTICSEARCH_CAPSTONE_URL</code> and <code>ELASTICSEARCH_CAPSTONE_API_KEY</code>; <code>--variants linear_70</code> runs one strategy).</p>
                </InfoTip>
            </h2>
            <ul className="mt-2 list-disc space-y-1 pl-5 text-sm text-[var(--text-secondary)]">
                <li>50 questions, each with known answer pages, tagged by type (paraphrase, keyword, identifier).</li>
                <li>Compares 9 retrieval strategies: BM25, semantic, reciprocal rank fusion (RRF) at three settings, linear blends at 70/30 and 85/15, and a Jina reranker. This is how <code>linear_70</code> was picked for production.</li>
                <li>Reports Recall@1/5/10 and MRR, plus Recall@5 by question type.</li>
                <li>Questions whose answer page is not in the index are skipped, and coverage is reported.</li>
                <li>Searches that hit rate limits are retried; a search that still fails counts as a miss.</li>
                <li>Results can be sent to the telemetry endpoint with <code>--metrics-url</code>.</li>
            </ul>
            {!retrieval ? (
                <NotRun command={RETRIEVAL_COMMAND} />
            ) : (
                <>
                    <RunMeta generatedAt={retrieval.generatedAt}>
                        {" "}· index <span className="model-id">{retrieval.index}</span> · {retrieval.scored} of {retrieval.questions} questions scored · source <code>{retrieval.dataset}</code>
                    </RunMeta>
                    <div className="mt-2 overflow-x-auto">
                        <table className="summary-table">
                            <thead>
                                <tr>
                                    <th>
                                        Strategy
                                        <InfoTip label="Strategy">
                                            <p>The search query being tested: BM25 keyword, semantic, RRF (reciprocal rank fusion), 70/30 and 85/15 semantic/keyword linear blends, and Jina reranking. Each name is a variant in <code>scripts/vercel-docs-eval.mjs</code>.</p>
                                            <p><strong>production</strong> tags the strategy the app uses today, <code>linear_70</code> (<code>buildSearchRequest</code> in <code>src/app/lib/server/retrieval.ts</code>). <code>rrf_k1</code> is the app&apos;s previous query, kept for comparison.</p>
                                        </InfoTip>
                                    </th>
                                    {([1, 5, 10] as const).map((k) => (
                                        <th key={k}>
                                            Recall@{k}
                                            <InfoTip label={`Recall@${k}`}>
                                                <p>Share of scored questions whose answer page appears in the top {k} results. Higher is better; the best value in the column is green.</p>
                                                <p>Any of a question&apos;s expected pages counts as a hit.</p>
                                            </InfoTip>
                                        </th>
                                    ))}
                                    <th>
                                        MRR@10
                                        <InfoTip label="MRR@10">
                                            <p>Mean reciprocal rank: how high the first answer page ranks. A question scores 1 if it is ranked #1, 1/2 at #2, 1/3 at #3, and 0 if it is not in the top 10; the column is the average over scored questions.</p>
                                        </InfoTip>
                                    </th>
                                    {retrieval.types.map((type) => (
                                        <th key={type.type}>
                                            @5 {type.type} ({type.n})
                                            <InfoTip label={`Recall@5 for ${type.type} questions`}>
                                                <p>Recall@5 over only the {type.n} scored questions tagged <code>{type.type}</code> in <code>scripts/vercel-docs-eval.json</code>.</p>
                                            </InfoTip>
                                        </th>
                                    ))}
                                    <th>
                                        Failed
                                        <InfoTip label="Failed searches">
                                            <p>Searches that errored or came back incomplete. They count as misses in every column rather than being dropped.</p>
                                            <p>Rate-limit (HTTP 429) errors are retried up to 5 times with backoff first.</p>
                                        </InfoTip>
                                    </th>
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
            <h2 id="evals-answers-title" className="section-title">
                Answer quality: golden set
                <InfoTip label="Answer quality eval">
                    <p>Sends each golden question to a running app&apos;s <code>/api/chat</code>, then grades every answer with each judge through <code>/api/evaluate</code>. The app it called is shown below as &quot;app&quot;.</p>
                    <p>Questions: <code>scripts/answer-golden.json</code>. Snapshot: <code>src/evals/results/answers.json</code>. Rerun with the app running: <code>{ANSWERS_COMMAND}</code>. <code>--app-url</code> defaults to <code>http://localhost:3000</code> (HTTPS or localhost only), <code>--judges</code> to GPT-5 mini and Claude Opus 5.5; set <code>DEMO_PASSWORD</code> if demo access is gated.</p>
                </InfoTip>
            </h2>
            <p className="mt-1 text-sm text-[var(--text-secondary)]">
                Fixed questions with reference facts taken from the live vercel.com/docs pages, including follow-ups and questions the docs do not answer (the right reply declines).
                Each question goes through the app&apos;s own retrieval and prompt, and every answer is graded by each judge against the live docs and the reference facts.
                Two judges from different providers guard against a judge favoring its own provider; the agreement table shows how far to trust a single judge.
            </p>
            {!answers ? (
                <NotRun command={ANSWERS_COMMAND} />
            ) : (
                <>
                    <RunMeta generatedAt={answers.generatedAt}>
                        {" "}· {answers.items} questions · app {answers.app} · source <code>{answers.dataset}</code>
                    </RunMeta>
                    <div className="mt-2 overflow-x-auto">
                        <table className="summary-table">
                            <thead>
                                <tr>
                                    <th>
                                        Model
                                        <InfoTip label="Model">
                                            <p>The model that answered. All models in a run get the same retrieved passages and prompt from one <code>/api/chat</code> call. Set with <code>--models</code> (1 to 4; default <code>openai/gpt-4.1-mini</code> only).</p>
                                        </InfoTip>
                                    </th>
                                    <th>
                                        Judge
                                        <InfoTip label="Judge">
                                            <p>The model that graded the answers. Each row is one answering model scored by one judge, so the same answers appear once per judge. Set with <code>--judges</code>.</p>
                                        </InfoTip>
                                    </th>
                                    <th>
                                        Graded
                                        <InfoTip label="Graded">
                                            <p>Answers this judge graded, out of all questions for the model. The gap is answers that failed or came back empty, plus judge errors; they are left out of the other columns.</p>
                                        </InfoTip>
                                    </th>
                                    <th>
                                        Mean quality
                                        <InfoTip label="Mean quality">
                                            <p>Average 0–100 quality score from the judge. The judge rates correctness (against the live docs page), groundedness, completeness, and citations from 1 to 5, weighted 40/30/20/10.</p>
                                        </InfoTip>
                                    </th>
                                    <th>
                                        Correct
                                        <InfoTip label="Correct">
                                            <p>Share of graded answers with the verdict &quot;correct&quot;. For questions the docs do not answer, a &quot;declined&quot; verdict also counts as correct.</p>
                                        </InfoTip>
                                    </th>
                                    <th>
                                        Reference facts
                                        <InfoTip label="Reference facts">
                                            <p>On answerable questions, the average share of the golden reference facts the answer states, in any wording. The judge marks each fact in <code>scripts/answer-golden.json</code> as stated or not.</p>
                                        </InfoTip>
                                    </th>
                                    <th>
                                        Declines when it should
                                        <InfoTip label="Declines when it should">
                                            <p>Of the questions marked <code>shouldDecline</code> (the docs do not answer them), the share the judge rated &quot;declined&quot;. Higher is better.</p>
                                        </InfoTip>
                                    </th>
                                    <th>
                                        False declines
                                        <InfoTip label="False declines">
                                            <p>Of the answerable questions, the share where the model declined anyway. Lower is better.</p>
                                        </InfoTip>
                                    </th>
                                    <th>
                                        Retrieval hit
                                        <InfoTip label="Retrieval hit">
                                            <p>Share of questions where one of the question&apos;s <code>expectedPages</code> was among the documents the app retrieved (anchors and trailing slashes ignored). Questions with no expected page are left out. It does not depend on the judge.</p>
                                        </InfoTip>
                                    </th>
                                    <th>
                                        Judge cost
                                        <InfoTip label="Judge cost">
                                            <p>Total USD this judge cost for the graded answers in the row, as reported by AI Gateway for each <code>/api/evaluate</code> call. Shows — when the Gateway reported no cost.</p>
                                        </InfoTip>
                                    </th>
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
                            <h3 className="mt-3 text-xs font-semibold text-[var(--text-secondary)]">
                                Judge agreement
                                <InfoTip label="Judge agreement">
                                    <p>How often two judges reach the same grade on the same answers. Low agreement means a single judge&apos;s scores are not reliable on their own.</p>
                                    <p>Computed for every pair of <code>--judges</code> and each answering model (<code>judgeAgreement</code> in <code>scripts/eval-lib.mjs</code>), from the same run.</p>
                                </InfoTip>
                            </h3>
                            <div className="mt-1 overflow-x-auto">
                                <table className="summary-table">
                                    <thead>
                                        <tr>
                                            <th>Answers from</th>
                                            <th>Judges</th>
                                            <th>
                                                Compared
                                                <InfoTip label="Compared">
                                                    <p>Answers both judges graded without an error. The other columns use only these.</p>
                                                </InfoTip>
                                            </th>
                                            <th>
                                                Same verdict
                                                <InfoTip label="Same verdict">
                                                    <p>Share of compared answers where both judges gave the same verdict (correct, partly correct, incorrect, or declined).</p>
                                                </InfoTip>
                                            </th>
                                            <th>
                                                Mean score gap
                                                <InfoTip label="Mean score gap">
                                                    <p>Average absolute difference between the two judges&apos; 0–100 quality scores on the same answer. Lower means the judges score alike.</p>
                                                </InfoTip>
                                            </th>
                                            <th>
                                                Disagreements
                                                <InfoTip label="Disagreements">
                                                    <p>Golden question ids where the verdicts differ, with each judge&apos;s verdict in the order listed under Judges.</p>
                                                </InfoTip>
                                            </th>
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
            <h2 id="evals-wer-title" className="section-title">
                Speech-to-text: word error rate
                <InfoTip label="Speech-to-text eval">
                    <p>Each reference sentence is spoken by every <code>--voices</code> speech model through the running app, then transcribed by every <code>--stt</code> model, and the transcript is compared word by word to the sentence.</p>
                    <p>Sentences: <code>scripts/voice-wer-references.json</code>. Snapshot: <code>src/evals/results/wer.json</code>. Rerun with the app running: <code>{WER_COMMAND}</code> (<code>--app-url</code> defaults to <code>http://localhost:3000</code>). To score transcripts you already have: <code>node scripts/voice-wer-eval.mjs &lt;labeled-transcripts.json&gt; --save</code>.</p>
                </InfoTip>
            </h2>
            <p className="mt-1 text-sm text-[var(--text-secondary)]">
                Spoken Vercel docs questions, heavy on product names and identifiers, are synthesized with several voices through <code>/api/voice/speech</code> and
                transcribed by each model through <code>/api/voice/transcribe</code>. WER is word errors divided by reference words; term recall is the share of
                domain terms (&quot;vercel env pull&quot;, &quot;OIDC&quot;) heard exactly. Synthetic speech is clean audio, so treat WER here as a floor: real callers score worse.
                Add real recordings with an <code>audio</code> path in <code>scripts/voice-wer-references.json</code>.
            </p>
            {!wer ? (
                <NotRun command={WER_COMMAND} />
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
                                    <th>
                                        WER
                                        <InfoTip label="Word error rate">
                                            <p>Word error rate: wrong, missing, and extra words divided by the words actually said, summed over all of the model&apos;s transcripts (so long sentences weigh more). Lower is better; the best is green.</p>
                                            <p>Words are lowercased and punctuation is ignored, but numbers are not normalized (&quot;4.5&quot; vs &quot;four point five&quot; counts as errors).</p>
                                        </InfoTip>
                                    </th>
                                    <th>
                                        Exact match
                                        <InfoTip label="Exact match">
                                            <p>Share of transcripts with zero word errors after lowercasing and dropping punctuation.</p>
                                        </InfoTip>
                                    </th>
                                    <th>
                                        Term recall
                                        <InfoTip label="Term recall">
                                            <p>Average share of each sentence&apos;s domain terms (its <code>terms</code> list, e.g. &quot;vercel env pull&quot;) that appear word for word, in order, in the transcript. Catches product names a low WER can hide.</p>
                                        </InfoTip>
                                    </th>
                                    <th>
                                        Median latency
                                        <InfoTip label="Median latency">
                                            <p>Median time for the transcription model call, measured server-side in <code>/api/voice/transcribe</code> (upload and network time not included).</p>
                                        </InfoTip>
                                    </th>
                                    <th>
                                        Transcribed
                                        <InfoTip label="Transcribed">
                                            <p>Transcripts returned without an error, out of all attempts. Failed ones are left out of WER and the other columns. Recordings the speech model failed to produce are not counted against the transcription model.</p>
                                        </InfoTip>
                                    </th>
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
                            <h3 className="mt-3 text-xs font-semibold text-[var(--text-secondary)]">
                                By voice
                                <InfoTip label="WER by voice">
                                    <p>The same WER and term recall, split by the speech model and voice that produced the audio, to show whether one voice is harder to transcribe. &quot;recorded&quot; means a real recording from a reference&apos;s <code>audio</code> path.</p>
                                    <p>Voices come from <code>--voices</code> (default OpenAI <code>tts-1</code> alloy and ElevenLabs Flash v2.5 Rachel).</p>
                                </InfoTip>
                            </h3>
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
                    <h1 id="evals-how-title" className="section-title">
                        Offline evals
                        <InfoTip label="Offline evals">
                            <p>Three scripts in <code>scripts/</code> score fixed question sets: retrieval (<code>vercel-docs-eval.mjs</code>), answer quality (<code>answer-golden-eval.mjs</code>), and speech-to-text (<code>voice-wer-eval.mjs</code>).</p>
                            <p>Run one with <code>--save</code> to overwrite <code>src/evals/results/&lt;suite&gt;.json</code>. This page imports those files when the app is built, so commit and redeploy to update it. Each section&apos;s &quot;i&quot; has its exact command.</p>
                        </InfoTip>
                    </h1>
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
