"use client"

import React, { Suspense, useEffect, useRef } from "react"
import { ErrorBoundary } from "react-error-boundary"

// Components
import { Header } from "./components/Header"
import { Main } from "./components/Main"
import BottomToolbar from "./components/BottomToolbar"
import MicrophoneRequiredDialog from "./components/MicrophoneRequiredDialog"

// Custom hooks
import { useAgentSelection } from "./hooks/useAgentSelection"
import { useRealtimeConnection } from "./hooks/useRealtimeConnection"
import { useEventsPaneState } from "./hooks/useEventsPaneState"

// Loading component for Suspense
function Loading() {
    return <div>Loading...</div>
}

// Error Fallback component
function ErrorFallback({ error }: { error: Error }) {
    if (typeof window !== "undefined") window.elasticApm?.captureError(error)
    console.log("error boundary: ", error)
    return (
        <div role="alert" className="app-container py-12">
            <div className="card-solid p-6">
                <h1 className="text-xl font-semibold">The conversation could not continue</h1>
                <p className="mt-2 text-sm text-slate-600">{error.message}</p>
                <button className="btn btn-primary mt-4" onClick={() => window.location.reload()}>Reload application</button>
            </div>
        </div>
    )
}

function Logic() {
    const shellRef = useRef<HTMLDivElement>(null)

    useEffect(() => {
        const viewport = window.visualViewport
        const resize = () => {
            // iOS keyboards resize the visual viewport without changing dvh.
            // Leave pinch zoom alone so magnification does not reflow the app.
            if (!viewport || viewport.scale === 1) {
                shellRef.current?.style.setProperty("--app-height", `${viewport?.height ?? window.innerHeight}px`)
            }
        }
        resize()
        viewport?.addEventListener("resize", resize)
        window.addEventListener("resize", resize)
        return () => {
            viewport?.removeEventListener("resize", resize)
            window.removeEventListener("resize", resize)
        }
    }, [])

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
        <div ref={shellRef} className="app-shell text-slate-900">
            <Header
                selectedAgentName={selectedAgentName}
                selectedAgentConfigSet={selectedAgentConfigSet}
                onAgentChange={(event) => selectVoiceAgent(event.target.value)}
                agentSelectionDisabled={sessionStatus === "CONNECTING"}
            />

            {isVoiceSwitchPending && (
                <div className="app-container app-alert" role="status">
                    <div className="audio-notice">Waiting for this reply to finish before switching models.</div>
                </div>
            )}

            {microphoneRequired && (
                <MicrophoneRequiredDialog onRetry={onToggleConnection} onDismiss={() => window.location.reload()} />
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
        </div>
    )
}

export default function App() {
    return (
        <ErrorBoundary FallbackComponent={ErrorFallback}>
            <Suspense fallback={<Loading />}>
                <Logic />
            </Suspense>
        </ErrorBoundary>
    )
}
