#!/usr/bin/env node
// Tone eval. Sends each labeled line in scripts/tone-labels.json through the
// running app (/api/tone for questions, /api/feedback for "Tell us more"
// feedback), so it exercises the same local scan, tone model, and decision
// rules users get. Reports precision and recall for offering a person.
// Paid: every feedback line and every question with a cue is one tone-model call.
//
//   node --env-file=.env.local scripts/tone-eval.mjs [--app-url http://localhost:3000] [--only id1,id2] [--concurrency 3]
import { readFile } from "node:fs/promises"
import { parseArgs } from "node:util"
import { appClient, errorText, mapLimit } from "./eval-lib.mjs"

const { values } = parseArgs({
    options: {
        "app-url": { type: "string", default: "http://localhost:3000" },
        only: { type: "string" },
        concurrency: { type: "string", default: "3" },
    },
})

const app = appClient(values["app-url"])
const labels = JSON.parse(await readFile(new URL("./tone-labels.json", import.meta.url), "utf8"))
const only = values.only ? new Set(values.only.split(",")) : null
const items = labels.filter((item) => !only || only.has(item.id))
if (!items.length) throw new Error("No labeled lines matched --only.")
console.log(`tone set: ${items.length} lines → ${values["app-url"]}\n`)

const rows = await mapLimit(items, Math.max(1, Number(values.concurrency) || 3), async (item) => {
    const started = performance.now()
    const response =
        item.kind === "feedback"
            ? await app("/api/feedback", {
                  method: "POST",
                  headers: { "content-type": "application/json" },
                  body: JSON.stringify({ sessionId: `toneeval-${item.id}`.slice(0, 64), surface: "chat", rating: item.rating, text: item.text, recentQuestions: [] }),
              })
            : await app("/api/tone", {
                  method: "POST",
                  headers: { "content-type": "application/json" },
                  body: JSON.stringify({ text: item.text, previous: item.previous ?? [], voice: false }),
              })
    if (!response.ok) return { item, error: await errorText(response) }
    const result = await response.json()
    return { item, result, ms: Math.round(performance.now() - started) }
})

let tp = 0
let fp = 0
let fn = 0
let tn = 0
const sources = {}
for (const { item, result, error, ms } of rows) {
    if (error) {
        console.log(`ERROR  ${item.id}: ${error}`)
        continue
    }
    const escalated = result.action === "escalate"
    const expected = item.expect === "escalate"
    if (escalated && expected) tp += 1
    else if (escalated) fp += 1
    else if (expected) fn += 1
    else tn += 1
    sources[result.source] = (sources[result.source] ?? 0) + 1
    const mark = escalated === expected ? "ok   " : "MISS "
    const tone = result.tone ? `${result.tone.sentiment}/${result.tone.frustration}/${result.tone.profanity}${result.tone.sarcasm ? "/sarcasm" : ""}` : "-"
    console.log(`${mark} ${item.id.padEnd(26)} ${result.action.padEnd(12)} ${String(result.source).padEnd(8)} ${tone.padEnd(34)} ${ms}ms`)
}

const ratio = (a, b) => (b ? (a / b).toFixed(2) : "n/a")
console.log(`\noffer a person: precision ${ratio(tp, tp + fp)} · recall ${ratio(tp, tp + fn)} · tp ${tp} fp ${fp} fn ${fn} tn ${tn}`)
console.log(`decided by: ${Object.entries(sources).map(([source, count]) => `${source} ${count}`).join(" · ")}`)
if (rows.some((row) => row.error)) process.exitCode = 1
