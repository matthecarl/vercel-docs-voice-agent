import type { Experimental_RealtimeClientEvent, Experimental_RealtimeModel, Experimental_RealtimeServerEvent } from "ai"
import { VoiceRealtimeSession } from "./realtimeSession"
import type { WebRtcMicrophoneGate } from "./webrtcMicrophoneGate"

type WireEvent = { type: string; [key: string]: any }
type CreateTransport = NonNullable<Experimental_RealtimeModel["createTransport"]>
type TransportCallbacks = Parameters<CreateTransport>[0]
type ProviderTransport = ReturnType<CreateTransport>
export type WebRtcConnection = { pc: RTCPeerConnection; dc: RTCDataChannel; localStream: MediaStream; microphone: WebRtcMicrophoneGate }
type OpenConnection = (signal: AbortSignal, onMessage: (event: MessageEvent) => void) => Promise<WebRtcConnection>

// The SDK's own WebRTC transport cannot commit or clear input audio (push-to-talk), clear
// OpenAI's output buffer, or share its remote stream, so this route keeps the app's WebRTC
// call and gives the session only the events it tracks: tool calls, responses and errors.
function parseServerEvent(raw: WireEvent): Experimental_RealtimeServerEvent {
    switch (raw.type) {
        case "response.created":
            return { type: "response-created", responseId: raw.response?.id, raw }
        case "response.done":
            return { type: "response-done", responseId: raw.response?.id, status: raw.response?.status, raw }
        case "response.output_item.done":
            if (raw.item?.type !== "function_call") break
            return {
                type: "function-call-arguments-done", responseId: raw.response_id, itemId: raw.item.id,
                callId: raw.item.call_id, name: raw.item.name, arguments: raw.item.arguments, raw,
            }
        case "error":
            return { type: "error", message: raw.error?.message ?? "OpenAI Realtime error", code: raw.error?.code, clientEventId: raw.error?.event_id, raw }
    }
    return { type: "custom", rawType: String(raw.type), raw }
}

// The session writes only tool outputs here; the app sends every other event natively.
function serializeClientEvent(event: Experimental_RealtimeClientEvent): WireEvent {
    if (event.type === "conversation-item-create" && event.item.type === "function-call-output") {
        return { type: "conversation.item.create", item: { type: "function_call_output", call_id: event.item.callId, output: event.item.output } }
    }
    throw new Error(`The direct WebRTC route sends ${event.type} natively.`)
}

class OpenAIWebRtcTransport implements ProviderTransport {
    connection?: WebRtcConnection
    private closed = false

    constructor(private callbacks: TransportCallbacks, private open: OpenConnection, private onMessage: (event: MessageEvent) => void) {}

    async connect({ abortSignal }: { abortSignal: AbortSignal }) {
        const connection = await this.open(abortSignal, (message) => this.receive(message))
        this.connection = connection
        if (this.closed) {
            // Closed while the call was being set up: release what it opened.
            this.closed = false
            this.dispose()
            throw new Error("Voice connection cancelled.")
        }
        const { pc, dc } = connection
        // The data channel opening is the readiness signal, as before this route used the SDK.
        dc.addEventListener("open", () => this.ready())
        dc.addEventListener("close", () => { if (!this.closed) this.callbacks.onClose() })
        dc.addEventListener("error", () => { if (!this.closed) this.callbacks.onFatalError(new Error("Realtime data channel error")) })
        pc.addEventListener("connectionstatechange", () => {
            if (!this.closed && pc.connectionState === "failed") this.callbacks.onFatalError(new Error("Realtime peer connection failed"))
        })
        if (dc.readyState === "open") this.ready()
    }

    private ready() {
        if (!this.closed) void this.callbacks.onEvent({ type: "session-created", raw: undefined })
    }

    private receive(message: MessageEvent) {
        if (this.closed) return
        // The app handles the native event exactly as before; the SDK sees its normalized form.
        this.onMessage(message)
        let raw: unknown
        try {
            raw = JSON.parse(message.data)
        } catch {
            return
        }
        if (raw && typeof raw === "object" && typeof (raw as WireEvent).type === "string") {
            void this.callbacks.onEvent(parseServerEvent(raw as WireEvent))
        }
    }

    sendEvent(event: Experimental_RealtimeClientEvent, shouldSend?: () => boolean) {
        if (shouldSend && !shouldSend()) return Promise.resolve()
        this.sendNative(serializeClientEvent(event))
        return Promise.resolve()
    }

    sendNative(event: WireEvent) {
        const dc = this.connection?.dc
        if (this.closed || dc?.readyState !== "open") throw new Error("Realtime data channel is not open")
        dc.send(JSON.stringify(event))
    }

    // The microphone gate owns capture and the app owns the audio element.
    async startCapture() {}
    async stopCapture() {}
    stopPlayback() {}
    async resumePlayback() {}
    async finish() {}

    async close() {
        this.dispose()
    }

    dispose() {
        if (this.closed) return
        this.closed = true
        const connection = this.connection
        if (!connection) return
        connection.microphone.close()
        connection.pc.getSenders().forEach((sender) => sender.track?.stop())
        connection.pc.close()
        connection.dc.close()
    }
}

interface DirectTransportOptions {
    model: string
    open: OpenConnection
    onMessage: (event: MessageEvent) => void
    onOpen: () => void
    onClose: () => void
    onError: () => void
}

/** OpenAI's direct WebRTC call on the AI SDK realtime session, through a provider transport. */
export class DirectRealtimeTransport {
    readyState: RTCDataChannelState = "connecting"
    private session: VoiceRealtimeSession
    private transport?: OpenAIWebRtcTransport
    private starting = true
    private startupError: unknown

    constructor(options: DirectTransportOptions) {
        const open: OpenConnection = async (signal, onMessage) => {
            try {
                return await options.open(signal, onMessage)
            } catch (error) {
                this.startupError = error
                throw error
            }
        }
        const model: Experimental_RealtimeModel = {
            specificationVersion: "v4",
            provider: "openai.webrtc",
            modelId: options.model,
            capabilities: { conversation: "turn-based", transports: ["webrtc"], connections: ["provider"] },
            createTransport: (callbacks) => (this.transport = new OpenAIWebRtcTransport(callbacks, open, options.onMessage)),
            parseServerEvent: (raw) => parseServerEvent(raw as WireEvent),
            serializeClientEvent,
            buildSessionConfig: (config) => config,
        }
        this.session = new VoiceRealtimeSession({
            model,
            // Unused by this transport: the app mints the call's token before connecting.
            api: { provider: "/api/session" },
            maxEvents: 20,
        }, {
            onStatus: (status) => {
                if (this.readyState === "closed") return
                if (status === "connected" && this.readyState === "connecting") {
                    this.readyState = "open"
                    options.onOpen()
                } else if ((status === "error" || status === "disconnected") && !this.starting) {
                    const wasOpen = this.readyState === "open"
                    this.readyState = "closed"
                    if (status === "disconnected" && wasOpen) options.onClose()
                    else options.onError()
                }
            },
        })
    }

    /** Open the call. Startup failures are thrown, as createRealtimeConnection throws them. */
    async connect() {
        await this.session.connect()
        this.starting = false
        if (this.startupError !== undefined) throw this.startupError
        if (!this.transport?.connection) throw new Error("Voice connection failed.")
    }

    /** Send a native OpenAI event. Tool outputs go through the SDK session, which writes them. */
    send(event: WireEvent) {
        if (event.type === "conversation.item.create" && event.item?.type === "function_call_output") {
            void this.session.answerToolCall(event.item.call_id, event.item.output)
            return
        }
        if (!this.transport) throw new Error("Realtime data channel is not open")
        this.transport.sendNative(event)
    }

    close() {
        this.readyState = "closed"
        this.session.dispose()
    }
}
