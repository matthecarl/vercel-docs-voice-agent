import React from "react"
import Transcript from "./Transcript"
import Events from "./Events"
import AudioDancerComponent from "./AudioDancerComponent"
import { AgentConfig, SessionStatus } from "@/app/types"
import { getVoiceRoute } from "@/app/lib/voice-routes"

interface MainProps {
    userText: string
    setUserText: (text: string) => void
    onSendMessage: () => void
    canSend: boolean
    localStream: MediaStream | null
    remoteStream: MediaStream | null
    isEventsPaneExpanded: boolean
    sessionStatus: SessionStatus
    selectedAgentName: string
    selectedAgentConfigSet: AgentConfig[] | null
    onAgentChange: (agentName: string) => void
    agentSelectionDisabled: boolean
    onToggleConnection: () => void
}

export function Main({
    userText,
    setUserText,
    onSendMessage,
    canSend,
    localStream,
    remoteStream,
    isEventsPaneExpanded,
    sessionStatus,
    selectedAgentName,
    selectedAgentConfigSet,
    onAgentChange,
    agentSelectionDisabled,
    onToggleConnection,
}: MainProps) {
    const isConnected = sessionStatus === "CONNECTED"
    const isConnecting = sessionStatus === "CONNECTING"
    const connectionLabel = isConnected ? "Disconnect" : isConnecting ? "Cancel connection" : "Connect"
    const connectionClasses = isConnected ? "btn btn-danger" : isConnecting ? "btn btn-neutral" : "btn btn-primary"
    const sessionLabel = sessionStatus === "CONNECTED" ? "Live conversation" : sessionStatus === "CONNECTING" ? "Connecting voice…" : "Session paused"
    const statusDot = sessionStatus === "CONNECTED" ? "bg-[var(--ds-green-700)]" : sessionStatus === "CONNECTING" ? "bg-[var(--ds-amber-700)]" : "bg-[var(--ds-gray-500)]"
    const route = getVoiceRoute(selectedAgentName)

    return (
        <main className="workspace app-container fs-exclude">
            <div className="session-strip" aria-label="Session information">
                <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1">
                    <button type="button" onClick={onToggleConnection} className={connectionClasses}>
                        {connectionLabel}
                    </button>
                    <span className="inline-flex items-center gap-2 text-sm font-semibold" role="status">
                        <span className={`h-2 w-2 shrink-0 rounded-full ${statusDot}`} />
                        {sessionLabel}
                    </span>
                    {selectedAgentConfigSet && (
                        <select
                            aria-label="Realtime voice model"
                            className="select realtime-select"
                            value={selectedAgentName}
                            onChange={(event) => onAgentChange(event.target.value)}
                            disabled={agentSelectionDisabled}
                        >
                            {selectedAgentConfigSet.map((agent) => {
                                const option = getVoiceRoute(agent.name)
                                return (
                                    <option key={agent.name} value={agent.name}>
                                        {option ? `${option.provider} · ${option.label}` : agent.name}
                                    </option>
                                )
                            })}
                        </select>
                    )}
                    {route && <span className="model-id">{route.model} · {route.transport === "gateway" ? "AI Gateway" : "direct WebRTC"}</span>}
                </div>
                <div className="handoff-actions" role="group" aria-label="Voice activity">
                    <div className="session-visual" aria-hidden="true">
                        <div className="session-glyph">
                            <AudioDancerComponent localStream={localStream} remoteStream={remoteStream} isMobile={true} />
                        </div>
                    </div>
                </div>
            </div>
            {sessionStatus === "DISCONNECTED" && (
                <div className="connect-banner">
                    <svg className="connect-banner-icon" width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                        <rect x="5.5" y="1.5" width="5" height="8" rx="2.5" stroke="currentColor" strokeWidth="1.5" />
                        <path d="M3 7.5a5 5 0 0 0 10 0M8 12.5V15" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
                    </svg>
                    <p>
                        Click <strong>Connect</strong> and enable your microphone to speak with the voice models.
                    </p>
                </div>
            )}
            <div className={`workspace-panels${isEventsPaneExpanded ? " with-events" : ""}`}>
                <Transcript
                    userText={userText}
                    setUserText={setUserText}
                    onSendMessage={onSendMessage}
                    canSend={canSend}
                    sessionStatus={sessionStatus}
                />
                {isEventsPaneExpanded && <Events isExpanded={true} />}
            </div>
        </main>
    )
}
