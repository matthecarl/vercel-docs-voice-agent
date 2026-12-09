import {
    Experimental_AbstractRealtimeSession,
    type Experimental_RealtimeClientEvent,
    type Experimental_RealtimeSessionOptions,
    type Experimental_RealtimeState,
} from "ai"

type SessionHooks = {
    onStatus: (status: Experimental_RealtimeState["status"]) => void
    onPlaying?: (isPlaying: boolean) => void
}

/**
 * The AI SDK realtime session both voice transports run on. The SDK writes every tool output
 * (addToolOutput), but the app still runs the tools: useHandleServerEvent executes a batch only
 * after its response completes, lets a transfer skip its siblings, and sends one continuation
 * through the response coordinator. The SDK would instead run each call as its arguments arrive
 * and request its own response, so both are left to the app.
 */
export class VoiceRealtimeSession extends Experimental_AbstractRealtimeSession {
    constructor(options: Omit<Experimental_RealtimeSessionOptions, "onToolCall">, private hooks: SessionHooks) {
        // Returning undefined leaves each call unanswered until the app answers it.
        super({ ...options, onToolCall: () => undefined })
    }

    get isAudioPlaying() {
        return this.state.isPlaying
    }

    protected setState<K extends keyof Experimental_RealtimeState>(key: K, value: Experimental_RealtimeState[K]) {
        if (key === "status") this.hooks.onStatus(value as Experimental_RealtimeState["status"])
        if (key === "isPlaying") this.hooks.onPlaying?.(value as boolean)
    }

    /** Send an app event, including the one continuation per tool batch. */
    send(event: Experimental_RealtimeClientEvent) {
        return super.sendEvent(event)
    }

    // The SDK requests a response once every output of a batch is written. The response
    // coordinator already sends that continuation when it is safe, so drop the SDK's request.
    sendEvent(event: Experimental_RealtimeClientEvent) {
        if (event.type === "response-create") return Promise.resolve()
        return super.sendEvent(event)
    }

    /** Write a tool output the app produced. The output is the JSON string the dispatcher built. */
    answerToolCall(callId: string, output: string) {
        let result: unknown
        try {
            result = JSON.parse(output)
        } catch {
            return this.send({ type: "conversation-item-create", item: { type: "function-call-output", callId, output } })
        }
        // addToolOutput adds the tool name the provider announced and stringifies the result again.
        this.addToolOutput(callId, result)
        return Promise.resolve()
    }
}
