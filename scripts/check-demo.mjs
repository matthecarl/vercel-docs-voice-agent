#!/usr/bin/env node

// Run against the intended deployment; never print session tokens or upstream error bodies.
// Add --models to also make small paid AI Gateway calls (chat per reasoning model,
// text-to-speech, and speech-to-text on the generated audio).
const argument = process.argv.slice(2).find((value) => !value.startsWith("--"))
const liveModels = process.argv.includes("--models")
let base
try {
    base = new URL(argument)
    if (!["http:", "https:"].includes(base.protocol) || base.username || base.password || base.search || base.hash) {
        throw new Error("Invalid URL")
    }
} catch {
    console.error("Usage: node scripts/check-demo.mjs https://your-deployment.example [--models]")
    process.exit(2)
}

let failures = 0
const safeTitle = (title) =>
    title
        .replace(/\b(?:sk-[a-zA-Z0-9_-]{10,}|ek_[a-zA-Z0-9_-]{10,}|(?:ApiKey|Bearer)\s+[^\s"<>]+)/g, "[redacted]")
        .replace(/\p{C}/gu, " ")
        .replace(/\s+/g, " ")
        .slice(0, 110)

let gated = 0

class CheckError extends Error {
    constructor(message, code) {
        super(message)
        this.code = code
    }
}

// init.gated marks registry models flagged requiresCredits: a plan_restricted
// answer from AI Gateway is the expected result on a team without credits.
async function check(label, path, method, validate, init = {}) {
    let status = "unavailable"
    try {
        const response = await fetch(new URL(path, base), {
            method,
            body: init.body,
            headers: {
                Accept: path === "/" ? "text/html" : "application/json",
                ...init.headers,
                ...(process.env.DEMO_PASSWORD
                    ? { Authorization: `Basic ${Buffer.from(`demo:${process.env.DEMO_PASSWORD}`).toString("base64")}` }
                    : {}),
            },
            signal: AbortSignal.timeout(30000),
            cache: "no-store",
        })
        status = response.status
        if (status !== 200) {
            const data = await response.json().catch(() => null)
            throw new CheckError("Unexpected HTTP status", data?.code)
        }
        const detail = await validate(response)
        console.log(`PASS ${label} HTTP=${status}${detail ? ` ${detail}` : ""}`)
    } catch (error) {
        if (init.gated && error?.code === "plan_restricted") {
            gated += 1
            console.log(`GATED ${label} HTTP=${status} plan_restricted (needs AI Gateway credits)`)
            return
        }
        failures += 1
        console.error(`FAIL ${label} HTTP=${status}`)
    }
}

await check("homepage", "/", "GET", async (response) => {
    if (!response.headers.get("content-type")?.includes("text/html")) throw new Error("Expected HTML")
    await response.body?.cancel()
})

await check("eve chat agent", "/eve/v1/health", "GET", async (response) => {
    const data = await response.json()
    if (data?.ok !== true || data.status !== "ready") throw new Error("Agent not ready")
})

await check("realtime session", "/api/session", "POST", async (response) => {
    const data = await response.json()
    if (
        typeof data.value !== "string" ||
        !data.value.trim() ||
        typeof data.expires_at !== "number" ||
        data.expires_at <= Date.now() / 1000 ||
        typeof data.model !== "string" ||
        !data.model.trim()
    ) {
        throw new Error("Invalid session shape")
    }
})

const searches = [
    "How do preview environment variables work?",
    "How does Vercel AI Gateway handle model routing and provider fallbacks?",
]
for (const query of searches) {
    await check(`vercel-docs search: ${query}`, `/api/docs/search?q=${encodeURIComponent(query)}`, "GET", async (response) => {
        const data = await response.json()
        if (
            data.index !== "vercel-docs" ||
            !Array.isArray(data.documents) ||
            !data.documents.length ||
            !data.documents.every(
                (doc) =>
                    doc &&
                    typeof doc.title === "string" &&
                    Array.isArray(doc.passages) &&
                    doc.passages.length &&
                    (doc.url === null || typeof doc.url === "string"),
            )
        ) {
            throw new Error("Expected nonempty Vercel docs results")
        }
        return `count=${data.documents.length} latencyMs=${data.latencyMs} top=${safeTitle(data.documents[0].title)}`
    })
}

let total = 2 + searches.length

if (liveModels) {
    const { REASONING_MODELS, TRANSCRIPTION_MODELS, SPEECH_MODELS } = await loadRegistry()
    const question = "How do preview environment variables work?"
    for (const model of REASONING_MODELS) {
        total += 1
        await check(`chat ${model.id}`, "/api/chat", "POST", async (response) => {
            const events = (await response.text()).trim().split("\n").map((line) => JSON.parse(line))
            const done = events.find((event) => event.type === "done")
            const error = events.find((event) => event.type === "error")
            const text = events.filter((event) => event.type === "delta").map((event) => event.text).join("")
            if (error || !done || !text.trim()) throw new CheckError(error?.message ?? "No answer", error?.code)
            const m = done.metrics
            return `ttft=${m.timeToFirstTokenMs}ms total=${m.totalMs}ms tokens=${m.inputTokens}/${m.outputTokens} cost=${m.costUsd ?? "n/a"} cites=${/\[\d+\]/.test(text)}`
        }, { headers: { "Content-Type": "application/json" }, body: JSON.stringify({ models: [model.id], messages: [{ role: "user", content: question }] }), gated: model.requiresCredits })
    }
    let sample
    for (const model of SPEECH_MODELS) {
        total += 1
        await check(`speech ${model.id}`, "/api/voice/speech", "POST", async (response) => {
            const audio = new Uint8Array(await response.arrayBuffer())
            if (audio.byteLength < 1000) throw new Error("No audio")
            if (model.id === "openai/tts-1") sample = { audio, type: response.headers.get("content-type") }
            return `type=${response.headers.get("content-type")} bytes=${audio.byteLength} latency=${response.headers.get("x-zeit-latency-ms")}ms`
        }, { headers: { "Content-Type": "application/json" }, body: JSON.stringify({ model: model.id, voice: model.voices[0]?.id, text: "Preview deployments get their own environment variables." }), gated: model.requiresCredits })
    }
    for (const model of TRANSCRIPTION_MODELS) {
        total += 1
        const form = new FormData()
        form.set("model", model.id)
        form.set("audio", new Blob([sample?.audio ?? new Uint8Array()], { type: sample?.type ?? "audio/mpeg" }), "sample.mp3")
        await check(`transcription ${model.id}`, "/api/voice/transcribe", "POST", async (response) => {
            const data = await response.json()
            if (!/preview/i.test(data.text ?? "")) throw new Error("Unexpected transcript")
            return `latency=${data.latencyMs}ms text=${safeTitle(data.text)}`
        }, { body: form })
    }
}

async function loadRegistry() {
    // The registry is TypeScript; read the model ids without a build step.
    const { readFile } = await import("node:fs/promises")
    const source = await readFile(new URL("../src/app/lib/models.ts", import.meta.url), "utf8")
    const block = (name) => source.slice(source.indexOf(`export const ${name}`), source.indexOf("\n]\n", source.indexOf(`export const ${name}`)))
    const entries = (name) =>
        block(name)
            .split(/\n {4}\{/)
            .map((entry) => ({
                id: entry.match(/\bid: "([a-z0-9-]+\/[a-zA-Z0-9.-]+)"/)?.[1],
                voice: entry.match(/voices: \[\s*\{ id: "([^"]+)"/)?.[1],
                requiresCredits: /requiresCredits: true/.test(entry),
            }))
            .filter((entry) => entry.id)
    return {
        REASONING_MODELS: entries("REASONING_MODELS"),
        TRANSCRIPTION_MODELS: entries("TRANSCRIPTION_MODELS"),
        SPEECH_MODELS: entries("SPEECH_MODELS").map((entry) => ({ ...entry, voices: entry.voice ? [{ id: entry.voice }] : [] })),
    }
}
console.log(`${failures ? "FAIL" : "PASS"} demo checks: ${total - failures - gated}/${total - gated} passed${gated ? `, ${gated} gated by the AI Gateway plan` : ""}`)
process.exitCode = failures ? 1 : 0
