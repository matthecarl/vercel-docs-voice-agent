"use client"

import React from "react"
import { Main } from "../Main"
import BottomToolbar from "../BottomToolbar"
import MicrophoneRequiredDialog from "../MicrophoneRequiredDialog"
import { useAgentSelection } from "@/app/hooks/useAgentSelection"
import { useRealtimeConnection } from "@/app/hooks/useRealtimeConnection"
import { useEventsPaneState } from "@/app/hooks/useEventsPaneState"

// Native realtime voice (speech-to-speech). Mounted only while the tab is
// open, so leaving the tab releases the microphone and closes the session.
export function RealtimeView({ onUseTextChat }: { onUseTextChat: () => void }) {
    // Use custom hooks for different aspects of the application
    const { selectedAgentName, setSelectedAgentName, selectedAgentConfigSet } =
        useAgentSelection()

    const { isEventsPaneExpanded, setIsEventsPaneExpanded } = useEventsPaneState()

    const {
        sessionStatus,
        connectionError,
        isVoiceSwitchPending,
        microphoneRequired,
        audioPlaybackBlocked,
        retryAudioPlayback,
        localStream,
        remoteStream,
        supportsPushToTalk,
        isPTTActive,
        setIsPTTActive,
        isPTTUserSpeaking,
        isAudioPlaybackEnabled,
        setIsAudioPlaybackEnabled,
        userText,
        setUserText,
        onToggleConnection,
        selectVoiceAgent,
        handleSendTextMessage,
        handleTalkButtonDown,
        handleTalkButtonUp,
        canSend,
    } = useRealtimeConnection({
        selectedAgentName,
        setSelectedAgentName,
        selectedAgentConfigSet,
        autoConnect: false,
    })

    return (
        <>

            {isVoiceSwitchPending && (
                <div className="app-container app-alert" role="status">
                    <div className="audio-notice">Waiting for this reply to finish before switching models.</div>
                </div>
            )}

            {microphoneRequired && (
                <MicrophoneRequiredDialog onRetry={onToggleConnection} onDismiss={onUseTextChat} />
            )}

            {audioPlaybackBlocked && (
                <div className="app-container app-alert" role="status">
                    <div className="audio-notice">
                        <span>You’re connected. Tap to hear the model.</span>
                        <button className="btn btn-primary" onClick={retryAudioPlayback}>Enable audio</button>
                    </div>
                </div>
            )}

            {connectionError && !microphoneRequired && (
                <div className="app-container app-alert" role="alert">
                    <div className="rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-900">
                        <p className="font-semibold">Connection needs attention</p>
                        <p className="mt-1">{connectionError}</p>
                        {sessionStatus === "DISCONNECTED" && (
                            <button className="btn btn-soft mt-3" onClick={onToggleConnection}>Try again</button>
                        )}
                    </div>
                </div>
            )}

            <Main
                userText={userText}
                setUserText={setUserText}
                onSendMessage={handleSendTextMessage}
                canSend={canSend}
                localStream={localStream}
                remoteStream={remoteStream}
                isEventsPaneExpanded={isEventsPaneExpanded}
                sessionStatus={sessionStatus}
                selectedAgentName={selectedAgentName}
                selectedAgentConfigSet={selectedAgentConfigSet}
                onAgentChange={selectVoiceAgent}
                agentSelectionDisabled={sessionStatus === "CONNECTING"}
            />

            <BottomToolbar
                sessionStatus={sessionStatus}
                onToggleConnection={onToggleConnection}
                supportsPushToTalk={supportsPushToTalk}
                isPTTActive={isPTTActive}
                setIsPTTActive={setIsPTTActive}
                isPTTUserSpeaking={isPTTUserSpeaking}
                handleTalkButtonDown={handleTalkButtonDown}
                handleTalkButtonUp={handleTalkButtonUp}
                isEventsPaneExpanded={isEventsPaneExpanded}
                setIsEventsPaneExpanded={setIsEventsPaneExpanded}
                isAudioPlaybackEnabled={isAudioPlaybackEnabled}
                setIsAudioPlaybackEnabled={setIsAudioPlaybackEnabled}
            />
        </>
    )
}
