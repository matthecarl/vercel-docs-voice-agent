import { isStepCount, ToolLoopAgent } from "ai"
import { getReasoningModel, MAX_COMPARE_MODELS, modelDisplayName, type ReasoningModel } from "@/app/lib/models"
import { readRequestObject, InvalidRequestError } from "@/app/lib/request-json"
import { RetrievalError } from "@/app/lib/server/retrieval"
import { cachedRetrieveVercelDocs } from "@/app/lib/server/retrieval-cache"
import { buildGroundedSystemPrompt, readChatTurns, retrievalQuery, type ChatTurn } from "@/app/lib/server/grounding"
import { describeModelError, getGateway, modelTelemetry, readGatewayMetadata, recordModelUsage } from "@/app/lib/server/gateway"

export const maxDuration = 120

const headers = { "Cache-Control": "private, no-store, max-age=0" }
const MODEL_TIMEOUT_MS = 90_000

// POST /api/chat
// { models: string[1..4], messages: [{ role, content }], noCache?: boolean }
// Retrieves the Vercel docs once, then streams every selected model's answer
// from the identical retrieved context. Response: NDJSON events
//   retrieval | start | delta | done | error | end
// Compare, voice compare, and the golden-set script use it. Chat itself runs on the
// eve agent (agent/), which searches per question; a comparison needs one shared
// retrieval for every model, which eve sessions cannot share.
// noCache skips the retrieval cache, for eval sweeps that measure retrieval.
export async function POST(request: Request) {
    let body: Record<string, unknown>
    try {
        body = await readRequestObject(request, 120_000)
    } catch (error) {
        const status = error instanceof InvalidRequestError ? error.status : 400
        return Response.json({ error: error instanceof Error ? error.message : "Invalid request." }, { status, headers })
    }

    const ids = Array.isArray(body.models) ? body.models : []
    const models = ids.map(getReasoningModel)
    if (!ids.length || ids.length > MAX_COMPARE_MODELS || models.some((model) => !model) || new Set(ids).size !== ids.length) {
        return Response.json({ error: `Select between 1 and ${MAX_COMPARE_MODELS} supported reasoning models.` }, { status: 400, headers })
    }
    const turns = readChatTurns(body.messages)
    if (!turns) {
        return Response.json({ error: "Provide a conversation that ends with a user question." }, { status: 400, headers })
    }

    const encoder = new TextEncoder()
    const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
            let closed = false
            const send = (event: Record<string, unknown>) => {
                if (closed) return
                try {
                    controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`))
                } catch {
                    closed = true
                }
            }
            const close = () => {
                closed = true
                try {
                    controller.close()
                } catch {
                    // The client already disconnected, which closed the stream.
                }
            }

            let retrieval
            try {
                retrieval = await cachedRetrieveVercelDocs(retrievalQuery(turns), { signal: request.signal, noCache: body.noCache === true })
            } catch (error) {
                send({
                    type: "error",
                    scope: "retrieval",
                    message: error instanceof RetrievalError ? error.message : "Search is temporarily unavailable. Please try again.",
                })
                send({ type: "end" })
                close()
                return
            }
            send({ type: "retrieval", ...retrieval })

            const instructions = buildGroundedSystemPrompt(retrieval)
            await Promise.all(
                (models as ReasoningModel[]).map((model) => runModel(answerAgent(model, instructions), model, turns, request.signal, send, retrieval.latencyMs)),
            )
            send({ type: "end" })
            close()
        },
    })

    return new Response(stream, {
        headers: { ...headers, "Content-Type": "application/x-ndjson; charset=utf-8", "X-Accel-Buffering": "no" },
    })
}

// One model's answer agent. The retrieved excerpts are already in its instructions and it
// has no tools, so the loop is a single grounded step; the agent owns the output cap,
// retry, and timeout that every comparison shares.
function answerAgent(model: ReasoningModel, instructions: string) {
    return new ToolLoopAgent({
        id: "zeit-compare",
        model: getGateway()(model.id),
        instructions,
        stopWhen: isStepCount(1),
        maxOutputTokens: 1500,
        maxRetries: 1,
        timeout: { totalMs: MODEL_TIMEOUT_MS },
        telemetry: modelTelemetry("chat"),
        ...(model.providerOptions && { providerOptions: model.providerOptions }),
    })
}

async function runModel(
    agent: ReturnType<typeof answerAgent>,
    model: ReasoningModel,
    turns: ChatTurn[],
    requestSignal: AbortSignal,
    send: (event: Record<string, unknown>) => void,
    retrievalLatencyMs: number,
) {
    const label = modelDisplayName(model)
    const started = performance.now()
    let firstTokenMs: number | undefined
    let text = ""
    let responseModel: string | undefined
    let providerMetadata: unknown
    let usage: { inputTokens?: number; outputTokens?: number; totalTokens?: number; reasoningTokens?: number } = {}
    let finishReason: string | undefined
    send({ type: "start", model: model.id, provider: model.provider, label: model.label })

    try {
        const result = await agent.stream({ messages: turns, abortSignal: requestSignal })
        for await (const part of result.fullStream) {
            if (part.type === "text-delta") {
                if (!part.text) continue
                firstTokenMs ??= Math.round(performance.now() - started)
                text += part.text
                send({ type: "delta", model: model.id, text: part.text })
            } else if (part.type === "finish-step") {
                responseModel = part.response?.modelId ?? responseModel
                providerMetadata = part.providerMetadata ?? providerMetadata
            } else if (part.type === "finish") {
                finishReason = part.finishReason
                usage = {
                    inputTokens: part.totalUsage.inputTokens,
                    outputTokens: part.totalUsage.outputTokens,
                    totalTokens: part.totalUsage.totalTokens,
                    reasoningTokens: part.totalUsage.outputTokenDetails?.reasoningTokens,
                }
            } else if (part.type === "error") {
                throw part.error
            } else if (part.type === "abort") {
                throw Object.assign(new Error("aborted"), { name: "AbortError" })
            }
        }
        if (!text.trim()) throw Object.assign(new Error("empty"), { name: "AI_NoContentGeneratedError" })

        const gateway = readGatewayMetadata(providerMetadata)
        const metrics = {
            retrievalMs: retrievalLatencyMs,
            timeToFirstTokenMs: firstTokenMs ?? null,
            totalMs: Math.round(performance.now() - started),
            inputTokens: usage.inputTokens ?? null,
            outputTokens: usage.outputTokens ?? null,
            totalTokens: usage.totalTokens ?? null,
            reasoningTokens: usage.reasoningTokens ?? null,
            costUsd: gateway.costUsd ?? null,
            finishReason: finishReason ?? null,
            responseModel: responseModel ?? null,
            resolvedProvider: gateway.resolvedProvider ?? null,
            generationId: gateway.generationId ?? null,
        }
        send({ type: "done", model: model.id, metrics })
        recordModelUsage({
            operation: "chat",
            model: model.id,
            ok: true,
            providerMetadata,
            latencyMs: metrics.totalMs,
            attributes: {
                ttft_ms: metrics.timeToFirstTokenMs ?? undefined,
                input_tokens: metrics.inputTokens ?? undefined,
                output_tokens: metrics.outputTokens ?? undefined,
                cost_usd: metrics.costUsd ?? undefined,
                response_model: metrics.responseModel ?? undefined,
                finish_reason: metrics.finishReason ?? undefined,
            },
        })
    } catch (error) {
        const failure = describeModelError(error, label, requestSignal)
        const totalMs = Math.round(performance.now() - started)
        send({ type: "error", model: model.id, code: failure.code, message: failure.message, partial: text.length > 0 })
        recordModelUsage({
            operation: "chat", model: model.id, ok: false, cancelled: requestSignal.aborted, providerMetadata, latencyMs: totalMs,
            attributes: { error_code: failure.code, partial: text.length > 0, ttft_ms: firstTokenMs },
        })
    }
}
