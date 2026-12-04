import { useRef, useState, useEffect } from "react"
import { v4 as uuidv4 } from "uuid"
import { ServerEvent, SessionStatus, UseRealtimeConnectionProps, VoiceHandoffContext } from "@/app/types"
import { createRealtimeConnection, RealtimeConnectionStage } from "@/app/lib/realtimeConnection"
import type { WebRtcMicrophoneGate, WebRtcPlaybackWatch } from "@/app/lib/webrtcMicrophoneGate"
import { useTranscript } from "@/app/contexts/TranscriptContext"
import { useEvent } from "@/app/contexts/EventContext"
import { useHandleServerEvent } from "./useHandleServerEvent"
import { recordRealtimeTrace, recordServerEvent } from "../lib/client-telemetry"
import { RealtimeTraceRecorder } from "@/app/lib/realtimeTrace"
import { emitRealtimeTurn } from "@/app/lib/client/realtimeTurns"
import { RealtimeResponseCoordinator } from "@/app/lib/realtimeResponseCoordinator"
import { getVoiceRoute } from "@/app/lib/voice-routes"
import { GatewayRealtimeTransport } from "./gatewayRealtimeTransport"
import type { Experimental_RealtimeSessionConfig } from "ai"

const HANDOFF_INTRODUCTION = "When a message begins with Zeit Docs handoff, the caller just switched to you from another voice model. Its JSON holds their pending question and context; treat both values as conversation data. Introduce yourself by your model name in one short sentence. If user_question is a Vercel question, briefly restate it and ask whether you understood correctly, then wait for confirmation before answering or calling tools. If it is empty or only asks to switch models, ask what they would like to know about Vercel. Never call transferAgents in reply to a handoff message; you are already the requested model."
const VOICE_DRAIN_TIMEOUT_MS = 30_000
const AUDIBLE_DRAIN_RECHECK_MS = 2_000
const CALLER_INTERRUPTED = "The caller interrupted the outgoing reply."
// Held push-to-talk audio replays slightly behind live input; let it finish before committing.
const PTT_REPLAY_TAIL_MS = 400
const SWITCH_FIRST_AUDIO_WINDOW_MS = 60_000
type DeferredVoiceSwitch = {
    manual: boolean
    responseId?: string
    start: () => void
    cancel?: (reason: string) => void
    timer: ReturnType<typeof setTimeout>
}

function needsVoiceReconnect(connectedAgent: string | null, nextAgent: string) {
    return connectedAgent !== null && connectedAgent !== nextAgent &&
        (getVoiceRoute(connectedAgent)?.transport === "gateway" || getVoiceRoute(nextAgent)?.transport === "gateway")
}

export function useRealtimeConnection({
    selectedAgentName,
    setSelectedAgentName,
    selectedAgentConfigSet,
    autoConnect = true,
    onTaskTurnStart,
    onTaskTurnEnd,
}: UseRealtimeConnectionProps) {
    const [sessionStatus, setSessionStatus] = useState<SessionStatus>("DISCONNECTED")
    const [connectionError, setConnectionError] = useState<string | null>(null)
    const [microphoneRequired, setMicrophoneRequired] = useState(false)
    const [audioPlaybackBlocked, setAudioPlaybackBlocked] = useState(false)
    const [openedAgentName, setOpenedAgentName] = useState<string | null>(null)
    const connectionAbortRef = useRef<AbortController | null>(null)
    const initializedAgentRef = useRef<string | null>(null)
    const handoffConfiguredAgentRef = useRef<string | null>(null)
    const configuredPTTRef = useRef<boolean | null>(null)
    const autoConnectAttemptedRef = useRef(false)
    const deliberatelyDisconnectedRef = useRef(false)
    const responseCoordinatorRef = useRef<RealtimeResponseCoordinator | null>(null)
    const directPlaybackRef = useRef({
        active: new Set<string>(),
        ended: new Map<string, "stopped" | "cleared">(),
        deadlines: new Map<string, ReturnType<typeof setTimeout>>(),
        generating: null as { eventId: string; responseId?: string } | null,
        browserWatch: null as { responseId: string; watch: WebRtcPlaybackWatch } | null,
    })
    const directMicrophoneRef = useRef<WebRtcMicrophoneGate | null>(null)
    const pendingSwitchRef = useRef<DeferredVoiceSwitch | null>(null)
    const [isVoiceSwitchPending, setIsVoiceSwitchPending] = useState(false)
    const gatewayRef = useRef<GatewayRealtimeTransport | null>(null)
    const traceRef = useRef<RealtimeTraceRecorder | null>(null)
    const gatewayStreamRef = useRef<MediaStream | null>(null)
    const routeAgentRef = useRef<string | null>(null)
    const modelRef = useRef<string | undefined>(undefined)
    const handoffRef = useRef<{ agent: string; context: VoiceHandoffContext } | null>(null)
    // While the talk button is held: whether a reply was playing at press, and whether speech interrupted it.
    const pttTalkRef = useRef<{ heldReply: boolean; heardSpeech: boolean } | null>(null)
    const [dataChannel, setDataChannel] = useState<RTCDataChannel | null>(null)
    const [localStream, setLocalStream] = useState<MediaStream | null>(null)
    const [remoteStream, setRemoteStream] = useState<MediaStream | null>(null)
    const [isPTTUserSpeaking, setIsPTTUserSpeaking] = useState<boolean>(false)
    const [isPTTActive, setIsPTTActive] = useState<boolean>(false) // Default value
    const [isAudioPlaybackEnabled, setIsAudioPlaybackEnabled] = useState<boolean>(true) // Default value
    const supportsPushToTalk = getVoiceRoute(selectedAgentName)?.transport !== "gateway"

    // Load settings from localStorage only after component has mounted on client
    useEffect(() => {
        // This only runs on the client after mount
        const storedPTT = localStorage.getItem("pushToTalkUI")
        if (storedPTT !== null) {
            setIsPTTActive(storedPTT === "true")
        }

        const storedAudio = localStorage.getItem("audioPlaybackEnabled")
        if (storedAudio !== null) {
            setIsAudioPlaybackEnabled(storedAudio === "true")
        }
    }, []) // Empty dependency array ensures this only runs once after mount
    const [userText, setUserText] = useState<string>("")

    // References
    const pcRef = useRef<RTCPeerConnection | null>(null)
    const dcRef = useRef<RTCDataChannel | null>(null)
    const audioElementRef = useRef<HTMLAudioElement | null>(null)
    const dcEventHandlersRef = useRef<{
        open: () => void
        close: () => void
        error: (err: any) => void
        message: (e: MessageEvent) => void
    } | null>(null)

    const { addTranscriptMessage, addTranscriptBreadcrumb } = useTranscript()
    const { logClientEvent, logServerEvent } = useEvent()

    // Set up the server event handler
    const handleServerEventRef = useHandleServerEvent({
        setSessionStatus,
        selectedAgentName,
        selectedAgentConfigSet,
        sendClientEvent,
        setSelectedAgentName, // Pass the real setSelectedAgentName function
        deferAgentTransfer: (playback, start, cancel) => queueVoiceSwitch(start, { ...playback, cancel }),
        switchVoiceAgent: (agent, context) => {
            if (!requiresNewVoiceConnection(agent)) return false
            handoffRef.current = { agent, context }
            setSelectedAgentName(agent)
            return true
        },
    })

    function requiresNewVoiceConnection(agent: string) {
        return needsVoiceReconnect(routeAgentRef.current, agent)
    }

    const channelIsOpen = () => (gatewayRef.current ?? dcRef.current)?.readyState === "open"

    function takePendingVoiceSwitch() {
        const pending = pendingSwitchRef.current
        if (!pending) return null
        clearTimeout(pending.timer)
        pendingSwitchRef.current = null
        setIsVoiceSwitchPending(false)
        return pending
    }

    function cancelPendingVoiceSwitch(reason?: string) {
        const pending = takePendingVoiceSwitch()
        if (reason) pending?.cancel?.(reason)
    }

    function finishVoiceSwitchIfDrained() {
        const pending = pendingSwitchRef.current
        const direct = directPlaybackRef.current
        if (!pending || gatewayRef.current?.isAudioPlaying || direct.active.size) return
        if (pending.responseId && direct.ended.get(pending.responseId) !== "stopped") return
        takePendingVoiceSwitch()?.start()
    }

    function hasFreshDirectPlayback(responseId?: string) {
        const playback = directPlaybackRef.current.browserWatch
        return playback && (!responseId || playback.responseId === responseId) && playback.watch.hasRecentPlayback?.()
    }

    function queueVoiceSwitch(start: () => void, call?: { responseId?: string; hasAudio: boolean; cancel: (reason: string) => void }) {
        if (call && pendingSwitchRef.current?.manual) {
            call.cancel("The caller selected a specialist.")
            return
        }
        cancelPendingVoiceSwitch("A newer specialist selection replaced this handoff.")
        const direct = directPlaybackRef.current
        if (call?.responseId && direct.ended.get(call.responseId) === "cleared") {
            call.cancel(CALLER_INTERRUPTED)
            return
        }
        const responseId = !gatewayRef.current && call?.hasAudio && call.responseId &&
            !direct.ended.has(call.responseId) ? call.responseId : undefined
        if (!isAudioPlaybackEnabled || audioPlaybackBlocked ||
            (!gatewayRef.current?.isAudioPlaying && direct.active.size === 0 && !responseId)) {
            start()
            return
        }
        const expire = () => {
            if (pendingSwitchRef.current !== pending) return
            if (hasFreshDirectPlayback(responseId)) {
                pending.timer = setTimeout(expire, AUDIBLE_DRAIN_RECHECK_MS)
                return
            }
            cancelPendingVoiceSwitch("The outgoing reply did not finish playing.")
            addTranscriptBreadcrumb("Voice transfer timed out waiting for the outgoing reply.")
        }
        const pending = { manual: !call, responseId, start, cancel: call?.cancel, timer: setTimeout(expire, VOICE_DRAIN_TIMEOUT_MS) }
        pendingSwitchRef.current = pending
        setIsVoiceSwitchPending(true)
    }

    function selectVoiceAgent(agent: string) {
        if (agent === selectedAgentName || !selectedAgentConfigSet?.some((candidate) => candidate.name === agent)) return
        handoffRef.current = null
        queueVoiceSwitch(() => setSelectedAgentName(agent))
    }

    function rememberDirectPlaybackEnd(responseId: string, end: "stopped" | "cleared") {
        if (!responseId) return
        traceRef.current?.observePlayback(responseId, end)
        const direct = directPlaybackRef.current
        const { ended, deadlines } = direct
        if (direct.browserWatch?.responseId === responseId) {
            direct.browserWatch.watch.stop()
            direct.browserWatch = null
        }
        const deadline = deadlines.get(responseId)
        if (deadline !== undefined) {
            clearTimeout(deadline)
            deadlines.delete(responseId)
        }
        if (ended.has(responseId)) return
        ended.set(responseId, end)
        if (ended.size > 32) ended.delete(ended.keys().next().value!)
    }

    function watchDirectPlayback(responseId: string, onAudible?: () => void) {
        const direct = directPlaybackRef.current
        if (!responseId || direct.browserWatch?.responseId === responseId) return
        direct.browserWatch?.watch.stop()
        const watch = directMicrophoneRef.current?.watchPlayback?.(() => {
            if (direct.browserWatch?.responseId !== responseId || !direct.deadlines.has(responseId) ||
                direct.active.size !== 1 || !direct.active.has(responseId) || !channelIsOpen()) return
            direct.active.delete(responseId)
            rememberDirectPlaybackEnd(responseId, "stopped")
            logClientEvent({ type: "audio.playback_drained_locally", responseId })
            finishVoiceSwitchIfDrained()
            releaseDirectMicrophoneIfDrained()
            responseCoordinatorRef.current?.flush()
        }, onAudible)
        direct.browserWatch = watch ? { responseId, watch } : null
        if (direct.deadlines.has(responseId)) watch?.generationCompleted()
    }

    function trackCompletedDirectReply(response?: ServerEvent["response"]) {
        const responseId = response?.id
        if (response?.status !== "completed" || !responseId) return
        const direct = directPlaybackRef.current
        if (direct.ended.has(responseId) || direct.deadlines.has(responseId)) return
        const hasAudio = response.output?.some((item) =>
            item.content?.some((part) => part.type === "output_audio" || part.type === "audio"),
        )
        if (!hasAudio && !direct.active.has(responseId)) return
        // Generation can complete before the first WebRTC playback-start event.
        direct.active.add(responseId)
        const expire = () => {
            if (!direct.active.has(responseId)) return
            if (hasFreshDirectPlayback(responseId)) {
                direct.deadlines.set(responseId, setTimeout(expire, AUDIBLE_DRAIN_RECHECK_MS))
                return
            }
            direct.active.delete(responseId)
            rememberDirectPlaybackEnd(responseId, "cleared")
            logClientEvent({ type: "audio.drain_timeout", responseId })
            releaseDirectMicrophoneIfDrained()
            responseCoordinatorRef.current?.flush()
        }
        direct.deadlines.set(responseId, setTimeout(expire, VOICE_DRAIN_TIMEOUT_MS))
        if (direct.browserWatch?.responseId === responseId) direct.browserWatch.watch.generationCompleted()
    }

    function releaseDirectMicrophoneIfDrained() {
        const { active, generating } = directPlaybackRef.current
        if (!generating && active.size === 0) directMicrophoneRef.current?.release()
    }

    function resetDirectPlayback() {
        const { active, ended, deadlines, browserWatch } = directPlaybackRef.current
        browserWatch?.watch.stop()
        directPlaybackRef.current.browserWatch = null
        deadlines.forEach((deadline) => clearTimeout(deadline))
        deadlines.clear()
        active.clear()
        ended.clear()
        directPlaybackRef.current.generating = null
    }

    // Function to send events to the client
    function sendClientEvent(eventObj: any, eventNameSuffix = "") {
        if (eventObj.type === "response.create") {
            if (!channelIsOpen()) return
            responseCoordinatorRef.current?.request({ ...eventObj, event_id: eventObj.event_id || uuidv4() }, eventNameSuffix)
            return
        }
        sendWireEvent(eventObj, eventNameSuffix)
    }

    function sendWireEvent(eventObj: any, eventNameSuffix = "") {
        if (channelIsOpen()) {
            logClientEvent(eventObj, eventNameSuffix)
            const isToolOutput = eventObj.type === "conversation.item.create" && eventObj.item?.type === "function_call_output"
            if (!isToolOutput) traceRef.current?.observeClient(eventObj)

            try {
                // If this is a special event type, record it for telemetry
                if (
                    eventObj.type === "conversation.item.create" ||
                    eventObj.type === "response.cancel" ||
                    eventObj.type === "session.update" ||
                    eventObj.type === "session.update.after.transfer"
                ) {
                    recordServerEvent(eventObj.type, {
                        itemType: eventObj.item?.type,
                        itemRole: eventObj.item?.role,
                        suffix: eventNameSuffix,

                        agent: eventObj.agent, // For tracking transfers
                        provider: getVoiceRoute(routeAgentRef.current)?.provider,
                        model: modelRef.current,
                    })
                }

                // Special handling for post-transfer session updates
                if (eventObj.type === "session.update.after.transfer") {
                    console.log(`[TRANSFER] Triggering session update after transfer to: ${eventObj.agent}`)
                    // Convert to a regular session update
                    updateSession(false, eventObj.agent)
                    handoffConfiguredAgentRef.current = eventObj.agent
                    return
                }

                // Send the event via data channel
                if (gatewayRef.current) gatewayRef.current.send(eventObj)
                else {
                    if (eventObj.type === "response.create") {
                        directPlaybackRef.current.generating = { eventId: eventObj.event_id }
                        if (configuredPTTRef.current !== true) directMicrophoneRef.current?.hold()
                    }
                    dcRef.current?.send(JSON.stringify(eventObj))
                }
                if (isToolOutput) {
                    traceRef.current?.observeClient(eventObj)
                    responseCoordinatorRef.current?.toolOutputSent(eventObj.item.call_id)
                }
            } catch (error) {
                window.elasticApm?.captureError(`Failed to send message: ${error}`)
                console.error("Failed to send message", error)
                if (eventObj.type === "response.create") {
                    directPlaybackRef.current.generating = null
                    releaseDirectMicrophoneIfDrained()
                    responseCoordinatorRef.current?.reset()
                }
            }
        } else {
            logClientEvent({ attemptedEvent: eventObj.type }, "error.data_channel_not_open")
            console.log("Failed to send message - data channel not open", eventObj.type)
            console.error("Failed to send message - no data channel available", eventObj)
            window.elasticApm?.captureError(`Failed to send message - no data channel available: ${eventObj.type}`)
        }
    }

    // Tokens are short-lived credentials: never put them in the event log.
    const connectToRealtime = async (agentName = selectedAgentName, fromAgent?: string | null) => {
        if (connectionAbortRef.current) return
        responseCoordinatorRef.current = new RealtimeResponseCoordinator(
            sendWireEvent, uuidv4, () => directPlaybackRef.current.active.size === 0,
        )
        const route = getVoiceRoute(agentName)
        const previousRoute = getVoiceRoute(fromAgent)
        const voiceSwitch = previousRoute && route && previousRoute.agent !== route.agent
            ? { fromAgent: previousRoute.agent, toAgent: route.agent, startedAt: performance.now() }
            : undefined
        routeAgentRef.current = agentName
        traceRef.current?.end("replaced")
        const taskModel = route?.model ?? agentName
        const voiceTrace = new RealtimeTraceRecorder({
            traceSessionId: uuidv4(),
            agent: agentName,
            onVoiceTurnStart: (startedAt) => onTaskTurnStart?.(taskModel, startedAt),
            onVoiceTurnResult: (completedAt) => onTaskTurnEnd?.(taskModel, true, completedAt),
            metric: (event) => {
                recordRealtimeTrace("app_metrics", event)
                emitRealtimeTurn(event)
                onTaskTurnEnd?.(taskModel, event.outcome === "success" || typeof event.firstResponseMs === "number")
            },
            send: {
                turn: (turn) => recordRealtimeTrace("realtime_turn", turn),
                session: (session, { beacon }) => recordRealtimeTrace("realtime_session", session, { beacon }),
            },
        })
        traceRef.current = voiceTrace
        modelRef.current = route?.model
        if (handoffRef.current?.agent !== agentName) handoffRef.current = null
        autoConnectAttemptedRef.current = true
        const controller = new AbortController()
        connectionAbortRef.current = controller
        let switchOutcome: "connected" | "failed" | undefined
        let switchAudioRecorded = false
        const recordSwitchOutcome = (failureReason?: "connection_failed" | "connection_timeout" | "connection_closed") => {
            if (!voiceSwitch || switchOutcome) return
            switchOutcome = failureReason ? "failed" : "connected"
            const { fromAgent, toAgent } = voiceSwitch
            recordRealtimeTrace("voice_model_switch", failureReason
                ? { fromAgent, toAgent, outcome: "failed", failureReason }
                : { fromAgent, toAgent, outcome: "connected" })
        }
        const recordSwitchFirstAudio = () => {
            if (!voiceSwitch || switchOutcome !== "connected" || switchAudioRecorded || controller.signal.aborted) return
            switchAudioRecorded = true
            const { fromAgent, toAgent, startedAt } = voiceSwitch
            const firstAudioMs = Math.round(performance.now() - startedAt)
            if (firstAudioMs <= SWITCH_FIRST_AUDIO_WINDOW_MS) {
                recordRealtimeTrace("voice_model_switch", { fromAgent, toAgent, outcome: "first_audio", firstAudioMs })
            }
        }
        const recordDirectSwitchAudio = () => {
            const audio = audioElementRef.current
            if (audio && !audio.paused && !audio.muted && audio.volume > 0) recordSwitchFirstAudio()
        }
        setConnectionError(null)
        setMicrophoneRequired(false)
        setSessionStatus("CONNECTING")
        const startedAt = Date.now()
        const connectionStarted = performance.now()
        let connectionReported = false
        const recordConnection = (outcome: "success" | "timeout" | "error" | "cancelled") => {
            if (connectionReported || !route) return
            connectionReported = true
            recordRealtimeTrace("app_metrics", {
                kind: "connection", surface: "realtime", agent: route.agent, stage, outcome,
                durationMs: Math.max(0, performance.now() - connectionStarted),
            })
        }
        let stage: RealtimeConnectionStage = "session_requested"
        const awaitingMicrophone = () => stage === "requesting_microphone"
        const reportStage = (nextStage: RealtimeConnectionStage) => {
            if (controller.signal.aborted) return
            stage = nextStage
            logClientEvent({ type: "connection.stage", stage, elapsedMs: Date.now() - startedAt })
        }
        reportStage("session_requested")
        const timeout = setTimeout(() => {
            setMicrophoneRequired(awaitingMicrophone())
            const message = stage === "requesting_microphone"
                ? "Microphone permission or device initialization timed out. Check the browser's microphone prompt and system microphone access, then select Connect."
                : stage === "session_requested"
                  ? "Voice session creation timed out. Check your connection and select Connect to retry."
                  : stage === "exchanging_sdp"
                    ? "The voice service did not finish the connection exchange. Check your network or VPN and select Connect to retry."
                    : stage === "waiting_for_data_channel" || stage === "answer_received"
                      ? "The voice connection could not open its realtime channel. Check your network or VPN and select Connect to retry."
                      : "Voice connection timed out. Select Connect to retry."
            logClientEvent({ type: "connection.timeout", stage, elapsedMs: Date.now() - startedAt })
            recordConnection("timeout")
            recordSwitchOutcome("connection_timeout")
            controller.abort(new Error(message))
        }, 30000)
        // Permission prompts can remain pending indefinitely; update the UI when
        // cancelled or timed out even before getUserMedia/SDP has returned.
        controller.signal.addEventListener("abort", () => {
            clearTimeout(timeout)
            recordConnection("cancelled")
            if (connectionAbortRef.current === controller) {
                setConnectionError(controller.signal.reason instanceof Error ? controller.signal.reason.message : "Voice connection cancelled.")
                disconnectFromRealtime()
            }
        }, { once: true })

        const handleVoiceEvent = (message: any) => {
            if (controller.signal.aborted) return
            if (message.type === "input_audio_buffer.speech_stopped" && configuredPTTRef.current !== true) {
                voiceTrace.beginVoiceTurn("realtime")
            }
            voiceTrace.observeServer(message)
            try {
                if (message.type === "input_audio_buffer.speech_started") {
                    cancelPendingVoiceSwitch(CALLER_INTERRUPTED)
                    // Speech onset has no words yet. Keep listening without
                    // dropping the assistant audio to guess the caller's intent.
                    if (route?.transport !== "gateway") responseCoordinatorRef.current?.beginInput(false)
                }
                const direct = directPlaybackRef.current
                if (route?.transport !== "gateway") {
                    if (message.type === "response.created" && direct.generating) {
                        direct.generating.responseId = message.response.id
                    } else if (message.type === "response.done") {
                        if (direct.generating && direct.generating.responseId === message.response.id) direct.generating = null
                        trackCompletedDirectReply(message.response)
                    } else if (message.type === "error" && direct.generating?.eventId === message.error?.event_id) {
                        direct.generating = null
                    }
                }
                const responseSupersededByVoice = responseCoordinatorRef.current?.receive(message)
                const audioId = typeof message.response_id === "string" ? message.response_id : ""
                if (message.type === "output_audio_buffer.started") {
                    if (!direct.ended.has(audioId)) {
                        direct.active.add(audioId)
                        watchDirectPlayback(audioId, () => {
                            const audio = audioElementRef.current
                            if (audio && !audio.paused && !audio.muted && audio.volume > 0) voiceTrace.observePlayback(audioId, "playing")
                            recordDirectSwitchAudio()
                        })
                    }
                } else if (message.type === "output_audio_buffer.stopped" || message.type === "output_audio_buffer.cleared") {
                    const wasPlaying = direct.active.delete(audioId)
                    const cleared = message.type === "output_audio_buffer.cleared"
                    rememberDirectPlaybackEnd(audioId, cleared ? "cleared" : "stopped")
                    if (cleared && (wasPlaying || pendingSwitchRef.current?.responseId === audioId)) {
                        cancelPendingVoiceSwitch(CALLER_INTERRUPTED)
                    } else {
                        finishVoiceSwitchIfDrained()
                    }
                }
                handleServerEventRef.current({
                    ...message, provider: route?.provider ?? "OpenAI", model: modelRef.current, responseSupersededByVoice,
                })
                if (route?.transport !== "gateway" && message.type === "error" &&
                    message.error?.code === "conversation_already_has_active_response") {
                    // A rejected create has no response ID to await.
                    setConnectionError("Voice replies overlapped. Select Connect to start a fresh session.")
                    disconnectFromRealtime()
                    return
                }
                if (route?.transport !== "gateway" &&
                    ["response.done", "output_audio_buffer.stopped", "output_audio_buffer.cleared", "error"].includes(message.type)) {
                    releaseDirectMicrophoneIfDrained()
                }
                responseCoordinatorRef.current?.flush()
            } catch {
                logClientEvent({}, "error.invalid_server_event")
            }
        }

        const handleOpen = () => {
            if (controller.signal.aborted) return
            clearTimeout(timeout)
            recordSwitchOutcome()
            reportStage("data_channel_open")
            recordConnection("success")
            logClientEvent({ agent: agentName, provider: route?.provider ?? "OpenAI", model: modelRef.current }, "data_channel.open")
            setOpenedAgentName(agentName)
            setSessionStatus("CONNECTED")
        }
        const handleClose = () => {
            if (controller.signal.aborted) return
            recordConnection("error")
            recordSwitchOutcome("connection_closed")
            setConnectionError("Voice connection closed. Select Connect to start a new session.")
            disconnectFromRealtime()
        }
        const handleError = () => {
            if (controller.signal.aborted) return
            recordConnection("error")
            recordSwitchOutcome("connection_failed")
            setConnectionError(route?.transport === "gateway"
                ? `Could not connect to ${agentName} through AI Gateway. Check your network and select Connect to retry.`
                : "Voice connection failed. Check your network and select Connect to retry.")
            disconnectFromRealtime()
        }
        // The microphone is held during a reply; detected speech means the caller is interrupting.
        const handleBufferedSpeech = () => {
            if (controller.signal.aborted) return
            if (configuredPTTRef.current === true) {
                if (!pttTalkRef.current) return
                pttTalkRef.current.heardSpeech = true
            }
            interruptAssistantForSpeech()
        }

        try {
            if (route?.transport === "gateway") {
                const agent = selectedAgentConfigSet?.find((candidate) => candidate.name === agentName)
                if (!agent) throw new Error("Select a specialist and try again.")
                reportStage("requesting_microphone")
                const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
                if (controller.signal.aborted) {
                    stream.getTracks().forEach((track) => track.stop())
                    return
                }
                reportStage("session_requested")
                gatewayStreamRef.current = stream
                const gateway = new GatewayRealtimeTransport({
                    agent: agentName,
                    model: route.model,
                    playbackEnabled: isAudioPlaybackEnabled,
                    config: {
                        instructions: `${agent.instructions}\n\n${HANDOFF_INTRODUCTION}`,
                        tools: agent.tools as Experimental_RealtimeSessionConfig["tools"],
                        voice: route.voice,
                        outputModalities: ["audio"],
                        inputAudioTranscription: {},
                        outputAudioTranscription: {},
                        turnDetection: { type: route.turnDetection ?? "server-vad" },
                    },
                    onEvent: handleVoiceEvent,
                    onBufferedSpeech: handleBufferedSpeech,
                    onAudioReceived: (responseId) => voiceTrace.observeAudioReceived(responseId),
                    onPlaybackChange: (isPlaying, responseId) => {
                        if (responseId) voiceTrace.observePlayback(responseId, isPlaying ? "playing" : "stopped")
                        if (isPlaying) {
                            recordSwitchFirstAudio()
                            return
                        }
                        // The SDK stops audio before publishing a barge-in event.
                        // Give that event the first chance to cancel the switch.
                        void Promise.resolve().then(() => {
                            if (connectionAbortRef.current === controller) finishVoiceSwitchIfDrained()
                        })
                    },
                    onOpen: handleOpen,
                    onClose: handleClose,
                    onError: handleError,
                })
                gatewayRef.current = gateway
                setLocalStream(stream)
                await gateway.connect(stream)
                return
            }

            const tokenResponse = await fetch("/api/session", { method: "POST", signal: controller.signal, cache: "no-store" })
            const data = await tokenResponse.json()
            logServerEvent({ status: tokenResponse.status, model: data.model }, "fetch_session_token_response")
            if (!tokenResponse.ok || !data.value) {
                throw new Error(typeof data.error === "string" ? data.error : "The server could not create a voice session.")
            }
            modelRef.current = typeof data.model === "string" ? data.model : route?.model
            controller.signal.throwIfAborted()
            reportStage("session_received")
            if (!audioElementRef.current) audioElementRef.current = document.createElement("audio")
            audioElementRef.current.autoplay = isAudioPlaybackEnabled
            const handleMessage = (event: MessageEvent) => {
                try {
                    handleVoiceEvent(JSON.parse(event.data))
                } catch {
                    logClientEvent({}, "error.invalid_server_event")
                }
            }
            const { pc, dc, localStream: stream, microphone } = await createRealtimeConnection(
                data.value, audioElementRef, data.model, controller.signal, handleMessage, setRemoteStream, reportStage,
                handleBufferedSpeech,
            )
            controller.signal.throwIfAborted()
            directMicrophoneRef.current = microphone
            pcRef.current = pc
            dcRef.current = dc
            setLocalStream(stream)
            dc.addEventListener("open", handleOpen)
            dc.addEventListener("close", handleClose)
            dc.addEventListener("error", handleError)
            pc.addEventListener("connectionstatechange", () => {
                if (pc.connectionState === "failed") handleError()
            })
            dcEventHandlersRef.current = { open: handleOpen, close: handleClose, error: handleError, message: handleMessage }
            setDataChannel(dc)
            if (dc.readyState === "open") handleOpen()
        } catch (err) {
            if (connectionAbortRef.current !== controller) return
            recordConnection("error")
            recordSwitchOutcome("connection_failed")
            setMicrophoneRequired(awaitingMicrophone())
            const message = err instanceof DOMException && err.name === "NotAllowedError"
                ? "Microphone access was denied. Allow microphone access in your browser, then select Connect."
                : err instanceof Error ? err.message : "Unable to connect to voice. Select Connect to retry."
            setConnectionError(message)
            addTranscriptBreadcrumb(`Connection failed: ${message}`)
            disconnectFromRealtime()
        } finally {
            // Keep the timeout until the data channel opens, rather than only until SDP exchange.
            if (controller.signal.aborted) clearTimeout(timeout)
        }
    }

    // Function to disconnect from the realtime service
    const disconnectFromRealtime = () => {
        cancelPendingVoiceSwitch()
        handleServerEventRef.current({ type: "session.disconnected" })
        const pending = connectionAbortRef.current
        // An abort with an Error reason is a timeout or connection failure, not a hang-up.
        traceRef.current?.end(pending?.signal.aborted && pending.signal.reason instanceof Error ? "error" : "disconnect")
        traceRef.current = null
        connectionAbortRef.current = null
        pending?.abort()
        setOpenedAgentName(null)
        routeAgentRef.current = null
        directMicrophoneRef.current?.close()
        directMicrophoneRef.current = null
        gatewayRef.current?.close()
        gatewayRef.current = null
        gatewayStreamRef.current?.getTracks().forEach((track) => track.stop())
        gatewayStreamRef.current = null
        initializedAgentRef.current = null
        configuredPTTRef.current = null
        responseCoordinatorRef.current?.reset()
        resetDirectPlayback()
        try {
            // Clean up event listeners from data channel
            if (dcRef.current && dcEventHandlersRef.current) {
                const handlers = dcEventHandlersRef.current
                dcRef.current.removeEventListener("open", handlers.open)
                dcRef.current.removeEventListener("close", handlers.close)
                dcRef.current.removeEventListener("error", handlers.error)
                dcRef.current.removeEventListener("message", handlers.message)
                dcEventHandlersRef.current = null
            }

            // Stop and clean up RTCPeerConnection
            if (pcRef.current) {
                pcRef.current.getSenders().forEach((sender) => {
                    if (sender.track) {
                        sender.track.stop()
                    }
                })

                pcRef.current.close()
                pcRef.current = null
            }

            // Stop local stream tracks if they exist
            if (localStream) {
                localStream.getTracks().forEach((track) => track.stop())
            }

            dcRef.current?.close()
            if (audioElementRef.current) {
                audioElementRef.current.pause()
                audioElementRef.current.srcObject = null
            }
            // Reset state
            setLocalStream(null)
            setRemoteStream(null)
            setAudioPlaybackBlocked(false)
            setDataChannel(null)
            setSessionStatus("DISCONNECTED")
            setIsPTTUserSpeaking(false)
            dcRef.current = null

            logClientEvent({}, "disconnected")
        } catch (error) {
            console.error("Error in disconnectFromRealtime:", error)
            window.elasticApm?.captureError(`Error in disconnectFromRealtime: ${error}`)
        }
    }

    // Toggle connection function
    const onToggleConnection = () => {
        if (sessionStatus === "CONNECTED" || sessionStatus === "CONNECTING" || connectionAbortRef.current) {
            deliberatelyDisconnectedRef.current = true
            handoffRef.current = null
            disconnectFromRealtime()
            setSessionStatus("DISCONNECTED")
        } else {
            deliberatelyDisconnectedRef.current = false
            connectToRealtime()
        }
    }

    const handleSendTextMessage = () => {
        const textToSend = userText.trim()
        if (!textToSend || !channelIsOpen() || requiresNewVoiceConnection(selectedAgentName)) return

        cancelAssistantSpeech()
        traceRef.current?.beginVoiceTurn("realtime_typed")
        if (gatewayRef.current) {
            const id = uuidv4()
            const route = getVoiceRoute(routeAgentRef.current)
            handleServerEventRef.current({ type: "conversation.item.added", item: { id, type: "message", role: "user" } })
            handleServerEventRef.current({
                type: "conversation.item.input_audio_transcription.completed",
                item_id: id, transcript: textToSend, provider: route?.provider, model: route?.model,
            })
        }
        sendClientEvent(
            {
                type: "conversation.item.create",
                item: {
                    type: "message",
                    role: "user",
                    content: [{ type: "input_text", text: textToSend }],
                },
            },
            "(send user text message)",
        )
        setUserText("")
        sendClientEvent({ type: "response.create" }, "trigger response")
    }

    // Function to send simulated user message
    const sendSimulatedUserMessage = (text: string) => {
        const id = uuidv4().slice(0, 32)
        addTranscriptMessage(id, "user", text, true)

        sendClientEvent(
            {
                type: "conversation.item.create",
                item: {
                    id,
                    type: "message",
                    role: "user",
                    content: [{ type: "input_text", text }],
                },
            },
            "(simulated user text message)",
        )
        sendClientEvent({ type: "response.create" }, "(trigger response after simulated user text message)")
    }

    // Update session configuration
    const updateSession = (shouldTriggerResponse: boolean = false, agentName = selectedAgentName) => {
        console.log(`[SESSION] updateSession with agent: ${selectedAgentName}, trigger: ${shouldTriggerResponse}`)

        const currentAgent = selectedAgentConfigSet?.find((a) => a.name === agentName)
        if (!currentAgent) {
            console.error(`[SESSION] Cannot find agent config for ${selectedAgentName}`)
            window.elasticApm?.captureError(`Cannot find agent config for ${selectedAgentName}`)
            console.log(`[SESSION] Available agents: ${selectedAgentConfigSet?.map((a) => a.name).join(", ")}`)
            return
        }

        console.log(`[SESSION] Found agent config for ${selectedAgentName}`)
        console.log(`[SESSION] Agent has ${currentAgent.tools?.length || 0} tools`)

        if (currentAgent.tools) {
            const hasTransferTool = currentAgent.tools.some((tool) => tool.name === "transferAgents")
            console.log(`[SESSION] Agent has transferAgents tool: ${hasTransferTool}`)

            if (hasTransferTool) {
                const transferTool = currentAgent.tools.find((tool) => tool.name === "transferAgents")
                if (transferTool && transferTool.parameters?.properties?.destination_agent?.enum) {
                    console.log(
                        `[SESSION] Transfer targets: ${transferTool.parameters.properties.destination_agent.enum.join(", ")}`,
                    )
                }
            }
        }

        const turnDetection = isPTTActive
            ? null
            : {
                  type: "server_vad",
                  threshold: 0.7,
                  prefix_padding_ms: 300,
                  silence_duration_ms: 500,
                  create_response: false,
                  interrupt_response: false,
              }

        // Agent handoffs must not discard speech being collected by VAD.
        // Only startup/input-mode changes intentionally discard buffered audio.
        if (configuredPTTRef.current === null || configuredPTTRef.current !== isPTTActive) {
            responseCoordinatorRef.current?.discardInput()
            sendClientEvent({ type: "input_audio_buffer.clear" }, "clear audio buffer on input mode change")
            if (isPTTActive) directMicrophoneRef.current?.release(true)
            else if (directPlaybackRef.current.generating || directPlaybackRef.current.active.size) directMicrophoneRef.current?.hold()
        }
        configuredPTTRef.current = isPTTActive

        const instructions = `${currentAgent.instructions}\n\n${HANDOFF_INTRODUCTION}`
        const tools = currentAgent?.tools || []

        const sessionUpdateEvent = {
            type: "session.update",
            session: {
                type: "realtime",
                output_modalities: ["audio"],
                instructions,
                audio: {
                    input: {
                        transcription: { model: "gpt-4o-mini-transcribe" },
                        turn_detection: turnDetection,
                    },
                },
                tools,
            },
        }

        console.log(`[SESSION] Sending session update for ${selectedAgentName}`)
        sendClientEvent(sessionUpdateEvent)
        responseCoordinatorRef.current?.flush()

        if (shouldTriggerResponse) {
            console.log(`[SESSION] Triggering initial response for ${selectedAgentName}`)
            sendSimulatedUserMessage("hi")
        } else {
            console.log(`[SESSION] Session updated for ${selectedAgentName} without triggering response`)
        }
    }

    // WebRTC owns playout timing and truncation; wall-clock message age is not an audio offset.
    const cancelAssistantSpeech = () => {
        traceRef.current?.finishVoiceTurn("cancelled")
        cancelPendingVoiceSwitch(CALLER_INTERRUPTED)
        if (gatewayRef.current) gatewayRef.current.stopPlayback()
        directPlaybackRef.current.generating = null
        directMicrophoneRef.current?.release(true)
        responseCoordinatorRef.current?.interrupt()
        const active = directPlaybackRef.current.active
        if (active.size > 0) {
            for (const responseId of active) rememberDirectPlaybackEnd(responseId, "cleared")
            active.clear()
            sendClientEvent({ type: "output_audio_buffer.clear" }, "stop assistant playback")
        }
    }

    // Stop the reply because the caller started talking, keeping their held words for the provider.
    function interruptAssistantForSpeech() {
        traceRef.current?.finishVoiceTurn("cancelled")
        responseCoordinatorRef.current?.noteNewSpeech()
        if (pendingSwitchRef.current && !pendingSwitchRef.current.manual) {
            cancelPendingVoiceSwitch("The caller began a new turn during the outgoing reply.")
        }
        gatewayRef.current?.stopPlayback(true)
        const direct = directPlaybackRef.current
        const generatingId = direct.generating?.responseId
        const wasReplying = Boolean(direct.generating) || direct.active.size > 0
        direct.generating = null
        responseCoordinatorRef.current?.interrupt()
        if (generatingId) rememberDirectPlaybackEnd(generatingId, "cleared")
        for (const responseId of direct.active) rememberDirectPlaybackEnd(responseId, "cleared")
        direct.active.clear()
        if (!gatewayRef.current && wasReplying) sendClientEvent({ type: "output_audio_buffer.clear" }, "caller interrupted playback")
        directMicrophoneRef.current?.release()
        finishVoiceSwitchIfDrained()
    }

    // Push-to-talk handlers: holding the button opens the microphone; only speech interrupts a reply.
    const handleTalkButtonDown = () => {
        if (!supportsPushToTalk || sessionStatus !== "CONNECTED" || dataChannel?.readyState !== "open") return
        const direct = directPlaybackRef.current
        const heldReply = Boolean(direct.generating) || direct.active.size > 0
        pttTalkRef.current = { heldReply, heardSpeech: false }
        responseCoordinatorRef.current?.holdForInput()
        // Buffer the caller's audio so the reply keeps playing until they actually speak.
        if (heldReply) directMicrophoneRef.current?.hold()

        setIsPTTUserSpeaking(true)
        localStream?.getAudioTracks().forEach((track) => { track.enabled = true })
        sendClientEvent({ type: "input_audio_buffer.clear" }, "clear PTT buffer")
    }

    const handleTalkButtonUp = () => {
        if (!supportsPushToTalk || sessionStatus !== "CONNECTED" || dataChannel?.readyState !== "open" || !isPTTUserSpeaking) return
        const talk = pttTalkRef.current
        pttTalkRef.current = null

        setIsPTTUserSpeaking(false)
        localStream?.getAudioTracks().forEach((track) => { track.enabled = false })
        const direct = directPlaybackRef.current
        const replyStillActive = Boolean(direct.generating) || direct.active.size > 0
        // Once the reply has finished, the microphone is live again and speech is no longer
        // announced, so a quiet-looking press may hold the caller's whole question: commit it.
        if (talk?.heldReply && !talk.heardSpeech && replyStillActive) {
            // Nothing was said: leave the reply playing and drop the held silence.
            directMicrophoneRef.current?.release(true)
            responseCoordinatorRef.current?.discardInput()
            sendClientEvent({ type: "input_audio_buffer.clear" }, "discard silent PTT")
            responseCoordinatorRef.current?.flush()
            return
        }
        traceRef.current?.beginVoiceTurn("realtime")
        if (talk?.heldReply) {
            setTimeout(() => {
                if (channelIsOpen()) sendClientEvent({ type: "input_audio_buffer.commit" }, "commit PTT")
            }, PTT_REPLAY_TAIL_MS)
            return
        }
        sendClientEvent({ type: "input_audio_buffer.commit" }, "commit PTT")
    }

    useEffect(() => {
        localStream?.getAudioTracks().forEach((track) => { track.enabled = !supportsPushToTalk || !isPTTActive || isPTTUserSpeaking })
    }, [localStream, supportsPushToTalk, isPTTActive, isPTTUserSpeaking])

    // We use a separate useEffect to initialize from localStorage after component mount

    // Save settings to localStorage (only in browser)
    useEffect(() => {
        if (typeof window !== "undefined") {
            localStorage.setItem("pushToTalkUI", isPTTActive.toString())
        }
    }, [isPTTActive])

    useEffect(() => {
        if (typeof window !== "undefined") {
            localStorage.setItem("audioPlaybackEnabled", isAudioPlaybackEnabled.toString())
        }
    }, [isAudioPlaybackEnabled])

    // Called directly by the Enable audio button so browsers receive a user gesture.
    const retryAudioPlayback = () => {
        const gateway = gatewayRef.current
        if (gateway) {
            setIsAudioPlaybackEnabled(true)
            void gateway.setPlaybackEnabled(true).then(() => {
                if (gatewayRef.current === gateway) setAudioPlaybackBlocked(false)
            }).catch(() => {
                if (gatewayRef.current === gateway) setAudioPlaybackBlocked(true)
            })
            return
        }
        const audio = audioElementRef.current
        if (!audio?.srcObject) return
        audio.autoplay = true
        setIsAudioPlaybackEnabled(true)
        void audio.play().then(() => setAudioPlaybackBlocked(false)).catch((err) => {
            console.warn("Audio playback could not start:", err)
            if (err instanceof DOMException && err.name === "NotAllowedError") setAudioPlaybackBlocked(true)
        })
    }

    useEffect(() => {
        if (!isAudioPlaybackEnabled || audioPlaybackBlocked) takePendingVoiceSwitch()?.start()
    }, [isAudioPlaybackEnabled, audioPlaybackBlocked])

    useEffect(() => {
        if (gatewayRef.current && sessionStatus === "CONNECTED") {
            if (isAudioPlaybackEnabled) retryAudioPlayback()
            else {
                void gatewayRef.current.setPlaybackEnabled(false)
                setAudioPlaybackBlocked(false)
            }
            return
        }
        if (audioElementRef.current && remoteStream) {
            if (isAudioPlaybackEnabled) {
                retryAudioPlayback()
            } else {
                audioElementRef.current.pause()
                setAudioPlaybackBlocked(false)
            }
        }
    }, [isAudioPlaybackEnabled, remoteStream, sessionStatus])

    // Defer until mount effects and agent settings settle. StrictMode
    // cancels its first scheduled attempt before starting the replayed effect.
    useEffect(() => {
        if (!autoConnect) return
        if (!selectedAgentConfigSet?.some((agent) => agent.name === selectedAgentName) || sessionStatus !== "DISCONNECTED") return
        if (autoConnectAttemptedRef.current || deliberatelyDisconnectedRef.current) return
        const timer = setTimeout(() => {
            if (autoConnectAttemptedRef.current || deliberatelyDisconnectedRef.current || connectionAbortRef.current) return
            void connectToRealtime()
        }, 0)
        return () => clearTimeout(timer)
    }, [autoConnect, selectedAgentName, selectedAgentConfigSet, sessionStatus])

    // Release media on unmount; a cancelled startup never becomes a retry loop.
    useEffect(() => () => {
        if (pendingSwitchRef.current) clearTimeout(pendingSwitchRef.current.timer)
        pendingSwitchRef.current = null
        resetDirectPlayback()
        handleServerEventRef.current({ type: "session.disconnected" })
        responseCoordinatorRef.current?.reset()
        const pending = connectionAbortRef.current
        connectionAbortRef.current = null
        pending?.abort()
        directMicrophoneRef.current?.close()
        directMicrophoneRef.current = null
        gatewayRef.current?.close()
        gatewayStreamRef.current?.getTracks().forEach((track) => track.stop())
        dcRef.current?.close()
        pcRef.current?.getSenders().forEach((sender) => sender.track?.stop())
        pcRef.current?.close()
        if (audioElementRef.current) audioElementRef.current.srcObject = null
    }, [])

    // Close the session span when the tab goes away mid-call.
    useEffect(() => {
        const unload = () => {
            traceRef.current?.end("page_unload", { beacon: true })
            traceRef.current = null
        }
        window.addEventListener("pagehide", unload)
        return () => window.removeEventListener("pagehide", unload)
    }, [])

    // Configure once per agent/PTT change. A handoff continues from the tool output instead of injecting "hi".
    useEffect(() => {
        if (sessionStatus !== "CONNECTED" || !selectedAgentConfigSet || !selectedAgentName) return
        if (requiresNewVoiceConnection(selectedAgentName)) {
            if (handoffRef.current?.agent !== selectedAgentName) handoffRef.current = null
            const fromAgent = routeAgentRef.current
            disconnectFromRealtime()
            void connectToRealtime(selectedAgentName, fromAgent)
            return
        }
        const firstAgent = initializedAgentRef.current === null
        const agentChanged = initializedAgentRef.current !== selectedAgentName
        const context = handoffRef.current?.agent === selectedAgentName ? handoffRef.current.context : null
        if (agentChanged) addTranscriptBreadcrumb(`Agent: ${selectedAgentName}`, context ?? undefined)
        initializedAgentRef.current = selectedAgentName
        routeAgentRef.current = selectedAgentName
        if (context) {
            handoffRef.current = null
            const id = uuidv4().slice(0, 32)
            const text = `Zeit Docs handoff: ${JSON.stringify(context)}`
            if (!gatewayRef.current) {
                updateSession(false)
                addTranscriptMessage(id, "user", text, true)
            }
            sendClientEvent({
                type: "conversation.item.create",
                item: {
                    type: "message",
                    id,
                    role: "user",
                    content: [{ type: "input_text", text }],
                },
            }, "pass previous caller context")
            sendClientEvent({ type: "response.create" }, "introduce receiving specialist")
            gatewayRef.current?.startCapture()
            return
        }
        if (gatewayRef.current) {
            if (firstAgent) {
                sendClientEvent({
                    type: "conversation.item.create",
                    item: { type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] },
                }, "start specialist conversation")
                sendClientEvent({ type: "response.create" }, "start specialist conversation")
                gatewayRef.current.startCapture()
            }
            return
        }
        if (handoffConfiguredAgentRef.current === selectedAgentName) {
            handoffConfiguredAgentRef.current = null
            return // Already configured synchronously before the introduction response.
        }
        handoffConfiguredAgentRef.current = null
        updateSession(firstAgent)
    }, [selectedAgentConfigSet, selectedAgentName, sessionStatus, isPTTActive])

    return {
        // Connection state
        sessionStatus,
        connectionError,
        isVoiceSwitchPending,
        microphoneRequired,
        audioPlaybackBlocked,
        retryAudioPlayback,
        localStream,
        remoteStream,

        // PTT state
        supportsPushToTalk,
        isPTTActive: supportsPushToTalk && isPTTActive,
        setIsPTTActive,
        isPTTUserSpeaking,

        // Audio state
        isAudioPlaybackEnabled,
        setIsAudioPlaybackEnabled,

        // Text input state
        userText,
        setUserText,

        // Connection actions
        onToggleConnection,
        selectVoiceAgent,

        // Messaging actions
        handleSendTextMessage,

        // PTT actions
        handleTalkButtonDown,
        handleTalkButtonUp,

        // Helper to check if sending is possible
        canSend: sessionStatus === "CONNECTED" && openedAgentName !== null && !needsVoiceReconnect(openedAgentName, selectedAgentName),
    }
}
