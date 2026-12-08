#!/usr/bin/env node
// Golden answer-quality eval. Sends each question in scripts/answer-golden.json
// through the running app (/api/chat: the same retrieval and prompt users get),
// then grades every answer with each judge (/api/evaluate) against the live
// vercel.com/docs pages plus the golden reference facts.
//
//   node --env-file=.env.local scripts/answer-golden-eval.mjs \
//     [--app-url http://localhost:3000] [--models openai/gpt-4.1-mini,google/gemini-2.5-flash] \
//     [--judges openai/gpt-5-mini,anthropic/claude-opus-5.5] [--only id1,id2] [--concurrency 3] [--save]
//
// Use two judges from different providers: a judge can favor its own provider's
// answers, and the agreement table shows how far the judges can be trusted.
import { readFile } from "node:fs/promises"
import { parseArgs } from "node:util"
import { appClient, errorText, mapLimit, readNdjson, retrievalHit, saveResult, summarizeGolden } from "./eval-lib.mjs"

const { values } = parseArgs({
    options: {
        "app-url": { type: "string", default: "http://localhost:3000" },
        models: { type: "string", default: "openai/gpt-4.1-mini" },
        judges: { type: "string", default: "openai/gpt-5-mini,anthropic/claude-opus-5.5" },
        only: { type: "string" },
        concurrency: { type: "string", default: "3" },
        save: { type: "boolean", default: false },
        verbose: { type: "boolean", default: false },
    },
})

const app = appClient(values["app-url"])
const models = values.models.split(",").map((id) => id.trim()).filter(Boolean)
const judges = values.judges.split(",").map((id) => id.trim()).filter(Boolean)
if (!models.length || models.length > 4) throw new Error("Pass 1 to 4 --models.")
if (!judges.length) throw new Error("Pass at least one --judges model.")

const dataset = JSON.parse(await readFile(new URL("./answer-golden.json", import.meta.url), "utf8"))
const only = values.only ? new Set(values.only.split(",")) : null
const items = dataset.filter((item) => !only || only.has(item.id))
if (!items.length) throw new Error("No golden items matched --only.")
console.log(`golden set: ${items.length} questions × ${models.length} model(s), judges ${judges.join(", ")} → ${values["app-url"]}\n`)

// One /api/chat call answers the question with every model from the same retrieved context.
async function answer(item) {
    const response = await app("/api/chat", {
        method: "POST",
        headers: { "content-type": "application/json" },
        // noCache: every question reaches Elasticsearch, so results reflect current retrieval.
        body: JSON.stringify({ models, messages: [...(item.history ?? []), { role: "user", content: item.question }], noCache: true }),
    })
    if (!response.ok) throw new Error(await errorText(response))
    const events = await readNdjson(response)
    const retrievalFailure = events.find((event) => event.type === "error" && event.scope === "retrieval")
    if (retrievalFailure) throw new Error(`retrieval: ${retrievalFailure.message}`)
    const retrieval = events.find((event) => event.type === "retrieval")
    const answers = Object.fromEntries(models.map((model) => [model, { text: "", metrics: null, error: null }]))
    for (const event of events) {
        const slot = answers[event.model]
        if (!slot) continue
        if (event.type === "delta") slot.text += event.text
        else if (event.type === "done") slot.metrics = event.metrics
        else if (event.type === "error") slot.error = event.message ?? "model error"
    }
    return { documents: retrieval?.documents ?? [], answers }
}

async function grade(item, model, text, documents, judge) {
    const response = await app("/api/evaluate", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
            question: item.question,
            answer: text,
            kind: "text",
            model,
            judge,
            documents: documents.map(({ rank, title, url, passages }) => ({ rank, title, url, passages: passages.slice(0, 4) })),
            reference: { facts: item.facts, shouldDecline: !!item.shouldDecline },
        }),
    })
    if (!response.ok) return { error: await errorText(response) }
    const result = await response.json()
    return {
        verdict: result.verdict,
        score: result.score,
        factCoverage: result.factCoverage ?? null,
        docsCoverQuestion: result.docsCoverQuestion,
        summary: result.summary,
        costUsd: result.judge?.costUsd ?? null,
        latencyMs: result.judge?.latencyMs ?? null,
    }
}

const started = Date.now()
const perItem = await mapLimit(items, Number(values.concurrency) || 3, async (item) => {
    let result
    try {
        result = await answer(item)
    } catch (error) {
        console.error(`✗ ${item.id}: ${error.message}`)
        return models.map((model) => ({ item, model, documents: [], error: error.message }))
    }
    const rows = await Promise.all(models.map(async (model) => {
        const slot = result.answers[model]
        const base = { item, model, documents: result.documents, text: slot.text, metrics: slot.metrics }
        if (slot.error || !slot.text.trim()) return { ...base, error: slot.error ?? "empty answer" }
        const grades = Object.fromEntries(await Promise.all(judges.map(async (judge) => [judge, await grade(item, model, slot.text, result.documents, judge)])))
        return { ...base, grades }
    }))
    for (const row of rows) {
        const marks = judges.map((judge) => row.grades?.[judge]?.verdict ?? (row.grades?.[judge]?.error ? "judge-error" : "—")).join(" / ")
        console.log(`${row.error ? "✗" : "·"} ${item.id} [${row.model}] ${row.error ?? marks}`)
    }
    return rows
})

const rows = perItem.flat().map(({ item, model, documents, text, metrics, grades, error }) => ({
    id: item.id,
    category: item.category,
    question: item.question,
    shouldDecline: !!item.shouldDecline,
    model,
    retrievalHit: error && !documents.length ? null : retrievalHit(item.expectedPages, documents),
    answer: text ? text.slice(0, 1200) : null,
    timeToFirstTokenMs: metrics?.timeToFirstTokenMs ?? null,
    answerCostUsd: metrics?.costUsd ?? null,
    error: error ?? null,
    grades: grades ?? {},
}))

const { summary, byCategory, agreement } = summarizeGolden(rows, judges)
const pct = (value) => (value === null ? "—" : `${Math.round(value * 100)}%`)
console.log("\nPer model and judge:")
console.table(summary.map((row) => ({
    model: row.model,
    judge: row.judge,
    graded: `${row.graded}/${row.graded + row.errors}`,
    score: row.meanScore === null ? "—" : row.meanScore.toFixed(1),
    correct: pct(row.correctRate),
    facts: pct(row.factCoverage),
    declines: pct(row.declineAccuracy),
    "false declines": pct(row.falseDeclineRate),
    "retrieval hit": pct(row.retrievalHitRate),
})))
if (agreement.length) {
    console.log("Judge agreement:")
    console.table(agreement.map((row) => ({ model: row.model, judges: row.judges.join(" vs "), compared: row.compared, "same verdict": pct(row.verdictAgreement), "mean score gap": row.meanScoreGap?.toFixed(1) ?? "—" })))
}
if (values.verbose) {
    for (const row of rows) {
        for (const judge of judges) {
            const grade = row.grades[judge]
            if (grade && !grade.error && grade.verdict !== "correct") console.log(`  [${row.model} · ${judge}] ${row.id}: ${grade.verdict} — ${grade.summary}`)
        }
    }
}

if (values.save) {
    const file = await saveResult("answers", {
        kind: "answer_golden",
        generatedAt: new Date().toISOString(),
        durationMs: Date.now() - started,
        app: new URL(values["app-url"]).host,
        dataset: "scripts/answer-golden.json",
        items: items.length,
        models,
        judges,
        summary,
        byCategory,
        agreement,
        rows,
    })
    console.log(`\nsaved ${file}`)
}
