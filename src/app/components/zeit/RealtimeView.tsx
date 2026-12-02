"use client"

import React, { useEffect, useState } from "react"
import { Main } from "../Main"
import BottomToolbar from "../BottomToolbar"
import MicrophoneRequiredDialog from "../MicrophoneRequiredDialog"
import { useAgentSelection } from "@/app/hooks/useAgentSelection"
import { useRealtimeConnection } from "@/app/hooks/useRealtimeConnection"
import { useEventsPaneState } from "@/app/hooks/useEventsPaneState"
import { useTranscript } from "@/app/contexts/TranscriptContext"
import { REALTIME_MODELS } from "@/app/lib/models"
import { sessionOutcome, type EscalationChannel, type HandoffTurn, type SessionRating } from "@/app/lib/outcomes"
import { sendOutcomeEvent } from "@/app/lib/client/zeit"
import { newRecordId, sessionHistory } from "@/app/lib/client/history"
import { EscalationCard, RatingBar } from "./SessionFeedback"

/** Rate the voice session and reach a person. The voice agent points callers here when it cannot help. */
function RealtimeFeedback({ model }: { model: string }) {
    const { transcriptItems } = useTranscript()
    const [sessionId] = useState(newRecordId)
    const [startedAt] = useState(() => new Date().toISOString())
    const [rating, setRating] = useState<SessionRating | null>(null)
    const [escalation, setEscalation] = useState<EscalationChannel | null>(null)
    const [offerOpen, setOfferOpen] = useState(false)

    const messages = transcriptItems.filter((item) => item.type === "MESSAGE" && !item.isHidden && item.title?.trim())
    const questions = messages.filter((item) => item.role === "user").length
    const handoff: HandoffTurn[] = []
    for (const item of messages) {
        if (item.role === "user") handoff.push({ question: item.title!, answer: "", sources: [] })
        else if (item.role === "assistant" && handoff.length) handoff[handoff.length - 1].answer += `${item.title} `
    }
    const outcome = sessionOutcome({ turns: [], rating, escalated: !!escalation })
    const modelId = model || null
    const label = REALTIME_MODELS.find((option) => option.id === model)?.label ?? modelId

    useEffect(() => {
        if (!questions && !rating && !escalation) return
        sessionHistory.upsert({
            id: sessionId,
            surface: "realtime",
            startedAt,
            updatedAt: new Date().toISOString(),
            model: modelId,
            modelLabel: label,
            questions,
            helpful: 0,
            notHelpful: 0,
            unanswered: 0,
            rating,
            escalation,
            outcome,
        })
    }, [sessionId, startedAt, modelId, label, questions, rating, escalation, outcome])

    const report = (event: "rating" | "escalation", value: string) =>
        sendOutcomeEvent({ sessionId, surface: "realtime", event, value, model: modelId, questions })

    if (!questions && !rating) return null
    return (
        <div className="app-container">
            {offerOpen && (
                <div className="pb-2">
                    <EscalationCard
                        reasons={rating === "bad" ? ["bad_rating"] : []}
                        turns={handoff}
                        escalated={escalation}
                        onEscalate={(channel) => {
                            setEscalation(channel)
                            report("escalation", channel)
                        }}
                        onDismiss={() => setOfferOpen(false)}
                    />
                </div>
            )}
            <div className="realtime-feedback">
                <RatingBar
                    value={rating}
                    onRate={(value) => {
                        setRating(value)
                        report("rating", value)
                        if (value === "bad") setOfferOpen(true)
                    }}
                    onContact={() => setOfferOpen(true)}
                />
            </div>
        </div>
    )
}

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

            <RealtimeFeedback model={selectedAgentName} />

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
