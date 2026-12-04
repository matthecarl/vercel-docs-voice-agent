#!/usr/bin/env node
// Speech-to-text word error rate (WER) per transcription model.
//
// Labeled file: score transcripts you already have.
//   node scripts/voice-wer-eval.mjs <labeled-transcripts.json> [--save] [--metrics-url <app-url>]
//   Each sample: { model, reference, hypothesis, voice?, id?, terms? }
//
// Synthesize: build the labeled set through the running app. Each reference in
// scripts/voice-wer-references.json is spoken by every --voices speech model
// (/api/voice/speech), and each recording is transcribed by every --stt model
// (/api/voice/transcribe), the same routes the pipeline voice mode uses. A
// reference with an "audio" path (a real recording, relative to the repo) is
// transcribed as is instead of synthesized.
//   node --env-file=.env.local scripts/voice-wer-eval.mjs --synthesize [--app-url http://localhost:3000] \
//     [--voices openai/tts-1:alloy,elevenlabs/eleven-flash-v2.5:21m00Tcm4TlvDq8ikWAM] \
//     [--stt openai/gpt-4o-mini-transcribe,elevenlabs/scribe-v2,google/gemini-3.5-transcribe] \
//     [--samples-out wer-samples.json] [--save]
//
// Synthetic speech is clean studio audio, so its WER is a floor: real callers
// with accents, noise, and phone codecs score worse. Numerals are not
// normalized ("4.5" vs "four point five" counts as errors), so references avoid them.
import { readFile, writeFile } from "node:fs/promises"
import { parseArgs } from "node:util"
import { publishEvalMetrics } from "./publish-eval-metrics.mjs"
import { appClient, errorText, mapLimit, saveResult, summarizeWer } from "./eval-lib.mjs"

const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
        "metrics-url": { type: "string" },
        synthesize: { type: "boolean", default: false },
        "app-url": { type: "string", default: "http://localhost:3000" },
        voices: { type: "string", default: "openai/tts-1:alloy,elevenlabs/eleven-flash-v2.5:21m00Tcm4TlvDq8ikWAM" },
        stt: { type: "string", default: "openai/gpt-4o-mini-transcribe,elevenlabs/scribe-v2,google/gemini-3.5-transcribe" },
        only: { type: "string" },
        concurrency: { type: "string", default: "3" },
        "samples-out": { type: "string" },
        save: { type: "boolean", default: false },
    },
})

let samples
let source
let speech = []
if (values.synthesize) {
    if (positionals.length) throw new Error("Pass either a labeled file or --synthesize, not both.")
    ;({ samples, speech } = await synthesize())
    source = "synthetic-tts"
} else {
    if (positionals.length !== 1) {
        throw new Error("Usage: node scripts/voice-wer-eval.mjs <labeled-transcripts.json> | --synthesize [options]")
    }
    samples = JSON.parse(await readFile(positionals[0], "utf8"))
    if (!Array.isArray(samples) || !samples.length) throw new Error("Provide an array of labeled transcripts.")
    for (const [i, sample] of samples.entries()) {
        if (typeof sample?.model !== "string" || !sample.model || typeof sample.reference !== "string" || typeof sample.hypothesis !== "string") {
            throw new Error(`Sample ${i + 1} requires model, reference, and hypothesis strings.`)
        }
        if (!sample.reference.trim()) throw new Error(`Sample ${i + 1} needs a nonempty reference transcript.`)
    }
    source = "labeled-file"
}

const { models, byVoice, worst } = summarizeWer(samples)
const pct = (value) => (value === null ? "—" : `${(value * 100).toFixed(1)}%`)
console.log("\nWER per transcription model (lower is better):")
console.table(models.map((row) => ({
    model: row.model,
    WER: pct(row.wer),
    "exact match": pct(row.exactMatchRate),
    "term recall": pct(row.termRecall),
    samples: row.samples,
    errors: row.errors,
    "median ms": row.medianLatencyMs ?? "—",
})))
if (byVoice.some((row) => row.voice)) {
    console.log("WER per model and voice:")
    console.table(byVoice.map((row) => ({ model: row.model, voice: row.voice ?? "—", WER: pct(row.wer), "term recall": pct(row.termRecall) })))
}
for (const row of worst.slice(0, 5)) console.log(`  ${pct(row.wer)} [${row.model}${row.voice ? ` · ${row.voice}` : ""}]\n    said:  ${row.reference}\n    heard: ${row.hypothesis}`)

if (values["samples-out"]) {
    await writeFile(values["samples-out"], `${JSON.stringify(samples.filter((sample) => !sample.error), null, 2)}\n`)
    console.log(`\nlabeled samples written to ${values["samples-out"]} (re-score with: node scripts/voice-wer-eval.mjs ${values["samples-out"]})`)
}
if (values.save) {
    const file = await saveResult("wer", {
        kind: "stt_eval",
        generatedAt: new Date().toISOString(),
        source,
        dataset: values.synthesize ? "scripts/voice-wer-references.json" : positionals[0],
        app: values.synthesize ? new URL(values["app-url"]).host : null,
        samples: samples.length,
        speech,
        models,
        byVoice,
        worst,
    })
    console.log(`saved ${file}`)
}
if (values["metrics-url"]) {
    await publishEvalMetrics(values["metrics-url"], models.filter((row) => row.referenceWords).map(({ model, wordErrors, referenceWords }) =>
        ({ kind: "stt_eval", model, wordErrors, referenceWords })))
}

async function synthesize() {
    const app = appClient(values["app-url"])
    const voices = values.voices.split(",").filter(Boolean).map((spec) => {
        const [model, voice = ""] = spec.split(":")
        return { model, voice, key: voice ? `${model}:${voice}` : model }
    })
    const sttModels = values.stt.split(",").map((id) => id.trim()).filter(Boolean)
    const only = values.only ? new Set(values.only.split(",")) : null
    const references = JSON.parse(await readFile(new URL("./voice-wer-references.json", import.meta.url), "utf8"))
        .filter((reference) => !only || only.has(reference.id))
    if (!references.length || !sttModels.length) throw new Error("Need at least one reference and one --stt model.")

    // Recordings: one per reference and voice, or the reference's own audio file.
    const jobs = references.flatMap((reference) => reference.audio
        ? [{ reference, voice: { key: "recorded" } }]
        : voices.map((voice) => ({ reference, voice })))
    console.log(`WER: ${references.length} references → ${jobs.length} recordings × ${sttModels.length} transcription models via ${values["app-url"]}`)

    const limit = Number(values.concurrency) || 3
    const speechStats = new Map()
    const recordings = await mapLimit(jobs, limit, async ({ reference, voice }) => {
        if (reference.audio) {
            const bytes = await readFile(new URL(`../${reference.audio}`, import.meta.url))
            return { reference, voice: voice.key, audio: new Blob([bytes]), name: reference.audio.split("/").pop() }
        }
        const stats = speechStats.get(voice.key) ?? { voice: voice.key, ok: 0, errors: 0, latencies: [] }
        speechStats.set(voice.key, stats)
        const response = await app("/api/voice/speech", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ model: voice.model, ...(voice.voice && { voice: voice.voice }), text: reference.text }),
            timeoutMs: 60_000,
        })
        if (!response.ok) {
            stats.errors += 1
            const error = await errorText(response)
            console.error(`✗ speech ${voice.key} ${reference.id}: ${error}`)
            return { reference, voice: voice.key, error: `speech: ${error}` }
        }
        stats.ok += 1
        stats.latencies.push(Number(response.headers.get("x-zeit-latency-ms")))
        const type = response.headers.get("content-type") || "audio/mpeg"
        return { reference, voice: voice.key, audio: new Blob([await response.arrayBuffer()], { type }), name: type.includes("wav") ? "speech.wav" : "speech.mp3" }
    })

    const pairs = recordings.flatMap((recording) => sttModels.map((model) => ({ recording, model })))
    const samples = await mapLimit(pairs, limit, async ({ recording, model }) => {
        const base = { id: recording.reference.id, model, voice: recording.voice, reference: recording.reference.text, terms: recording.reference.terms ?? [] }
        if (recording.error) return { ...base, hypothesis: "", error: recording.error }
        const form = new FormData()
        form.append("model", model)
        form.append("audio", recording.audio, recording.name)
        const response = await app("/api/voice/transcribe", { method: "POST", body: form, timeoutMs: 60_000 })
        if (!response.ok) {
            const error = await errorText(response)
            console.error(`✗ transcribe ${model} ${recording.reference.id} (${recording.voice}): ${error}`)
            return { ...base, hypothesis: "", error: `transcribe: ${error}` }
        }
        const result = await response.json()
        return { ...base, hypothesis: result.text ?? "", latencyMs: result.latencyMs ?? null }
    })
    const median = (list) => {
        const sorted = list.filter(Number.isFinite).sort((a, b) => a - b)
        return sorted.length ? sorted[Math.floor(sorted.length / 2)] : null
    }
    const speech = [...speechStats.values()].map(({ voice, ok, errors, latencies }) => ({ voice, ok, errors, medianLatencyMs: median(latencies) }))
    // Speech failures are not the transcription model's fault: leave them out of its WER.
    return { samples: samples.filter((sample) => !sample.error?.startsWith("speech:")), speech }
}
