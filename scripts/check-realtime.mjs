#!/usr/bin/env node
// Live check of every AI Gateway realtime voice profile against a running app.
// For each profile it mints a token through /api/session/gateway, opens the
// Gateway WebSocket with the same AI SDK realtime adapter the browser uses,
// asks one typed question, answers the searchVercelDocs tool call through
// /api/docs/search, and requires a spoken (audio) answer with a transcript.
// No microphone is involved; microphone capture is still a browser check.
//
//   node scripts/check-realtime.mjs https://vercel-docs-voice-agent.vercel.app [profile...]
import { readFile } from "node:fs/promises"
import { gateway } from "ai"

const base = process.argv[2]
if (!base) {
    console.error("Usage: node scripts/check-realtime.mjs <base-url> [profile...]")
    process.exit(2)
}
const requested = process.argv.slice(3)
const QUESTION = "How do I configure provider fallbacks in AI Gateway? Answer in two short sentences."
const TIMEOUT_MS = 60_000

const auth = process.env.DEMO_PASSWORD
    ? { Authorization: `Basic ${Buffer.from(`demo:${process.env.DEMO_PASSWORD}`).toString("base64")}` }
    : {}

// Read the profiles and the agent prompt/tool from source so the check uses the app's real configuration.
const routesSource = await readFile(new URL("../src/app/lib/voice-routes.ts", import.meta.url), "utf8")
const profiles = [...routesSource.matchAll(/\{\s*agent: "([^"]+)",\s*transport: "gateway",[\s\S]*?\n {4}\}/g)].map((match) => ({
    agent: match[1],
    voice: match[0].match(/voice: "([^"]+)"/)?.[1],
    turnDetection: match[0].match(/turnDetection: "([^"]+)"/)?.[1] ?? "server-vad",
}))
const agentSource = await readFile(new URL("../src/app/agentConfigs/zeitDocs.ts", import.meta.url), "utf8")
const instructions = agentSource.match(/REALTIME_INSTRUCTIONS = `([\s\S]*?)`/)?.[1]
if (!profiles.length || !instructions) {
    console.error("FAIL could not read voice profiles or realtime instructions from source")
    process.exit(1)
}
const tools = [
    {
        type: "function",
        name: "searchVercelDocs",
        description: "Retrieve Vercel documentation passages for a Vercel question. Use the substantive question, not a confirmation such as yes.",
        parameters: {
            type: "object",
            properties: { query: { type: "string", description: "The user's Vercel question, phrased as a full search query." } },
            required: ["query"],
            additionalProperties: false,
        },
    },
]

async function runProfile(profile) {
    const started = Date.now()
    const tokenResponse = await fetch(new URL(`/api/session/gateway?agent=${profile.agent}`, base), { method: "POST", headers: auth })
    if (!tokenResponse.ok) throw new Error(`token HTTP ${tokenResponse.status}`)
    const { token, url, model: modelId } = await tokenResponse.json()
    const model = gateway.experimental_realtime(modelId)
    const parse = model.createServerEventParser?.() ?? model.parseServerEvent.bind(model)
    const { url: socketUrl, protocols } = model.getWebSocketConfig({ token, url })
    const ws = new WebSocket(socketUrl, protocols)

    const result = { tool: null, toolMs: null, docs: 0, audioBytes: 0, transcript: "", firstAudioMs: null }
    const send = async (event) => {
        const payload = await model.serializeClientEvent(event)
        if (payload != null) ws.send(typeof payload === "string" ? payload : JSON.stringify(payload))
    }
    const config = {
        instructions,
        tools,
        voice: profile.voice,
        outputModalities: ["audio"],
        inputAudioTranscription: {},
        outputAudioTranscription: {},
        turnDetection: { type: profile.turnDetection },
    }

    return await new Promise((resolve, reject) => {
        let asked = false
        let answered = false
        const timer = setTimeout(() => finish(new Error("timed out")), TIMEOUT_MS)
        function finish(error) {
            clearTimeout(timer)
            try {
                ws.close()
            } catch {
                // already closed
            }
            if (error) reject(Object.assign(error, { partial: result }))
            else resolve({ ...result, totalMs: Date.now() - started, modelId })
        }
        ws.addEventListener("open", () => void send({ type: model.capabilities?.startup ?? "session-update", config }).catch(finish))
        ws.addEventListener("error", () => finish(new Error("WebSocket error")))
        ws.addEventListener("close", (event) => {
            if (!answered) finish(new Error(`WebSocket closed (${event.code}${event.reason ? ` ${event.reason}` : ""})`))
        })
        ws.addEventListener("message", async (message) => {
            let raw
            try {
                raw = JSON.parse(typeof message.data === "string" ? message.data : Buffer.from(await message.data.arrayBuffer()).toString())
            } catch {
                return
            }
            const health = model.getHealthCheckResponse?.(raw)
            if (health != null) ws.send(typeof health === "string" ? health : JSON.stringify(health))
            const events = [parse(raw)].flat()
            for (const event of events) {
                try {
                    if (!asked && ["session-created", "session-updated", "session-started"].includes(event.type)) {
                        asked = true
                        await send({ type: "conversation-item-create", item: { type: "text-message", role: "user", text: QUESTION } })
                        await send({ type: "response-create" })
                    } else if (event.type === "function-call-arguments-done") {
                        const { query } = JSON.parse(event.arguments || "{}")
                        result.tool = query ?? null
                        result.toolMs = Date.now() - started
                        const search = await fetch(new URL(`/api/docs/search?q=${encodeURIComponent(query ?? QUESTION)}`, base), { headers: auth })
                        const data = await search.json()
                        result.docs = data.documents?.length ?? 0
                        const output = JSON.stringify({
                            index: data.index,
                            results: (data.documents ?? []).map((doc) => ({ rank: doc.rank, title: doc.title, url: doc.url, content: doc.passages.join("\n") })),
                        })
                        await send({ type: "conversation-item-create", item: { type: "function-call-output", callId: event.callId, name: event.name, output } })
                        await send({ type: "response-create" })
                    } else if (event.type === "audio-delta") {
                        result.audioBytes += Math.floor((event.delta?.length ?? 0) * 0.75)
                        result.firstAudioMs ??= result.tool ? Date.now() - started : null
                    } else if (event.type === "audio-transcript-delta" || event.type === "text-delta") {
                        if (result.tool) result.transcript += event.delta
                    } else if ((event.type === "audio-transcript-done" || event.type === "text-done") && result.tool && !result.transcript) {
                        result.transcript = event.transcript ?? event.text ?? ""
                    } else if (event.type === "response-done" && result.tool && result.docs) {
                        answered = true
                        finish()
                    } else if (event.type === "error") {
                        finish(new Error(`model error: ${JSON.stringify(event.error ?? event.raw ?? event).slice(0, 300)}`))
                    }
                } catch (error) {
                    finish(error)
                }
            }
        })
    })
}

let failures = 0
const selected = requested.length ? profiles.filter((profile) => requested.includes(profile.agent)) : profiles
for (const profile of selected) {
    try {
        const r = await runProfile(profile)
        const ok = r.docs > 0 && r.audioBytes > 1000 && r.transcript.trim().length > 20
        if (!ok) failures += 1
        console.log(
            `${ok ? "PASS" : "FAIL"} realtime ${profile.agent} (${r.modelId}) tool=searchVercelDocs("${r.tool}") docs=${r.docs} audioBytes=${r.audioBytes} ` +
                `firstAudioMs=${r.firstAudioMs} totalMs=${r.totalMs} transcript="${r.transcript.replace(/\s+/g, " ").trim().slice(0, 160)}"`,
        )
    } catch (error) {
        failures += 1
        const p = error.partial
        console.log(`FAIL realtime ${profile.agent}: ${error.message}${p ? ` (tool=${p.tool} docs=${p.docs} audioBytes=${p.audioBytes})` : ""}`)
    }
}
console.log(`${failures ? "FAIL" : "PASS"} realtime checks: ${selected.length - failures}/${selected.length} passed`)
process.exitCode = failures ? 1 : 0
