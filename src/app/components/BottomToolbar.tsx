import React from "react"
import { SessionStatus } from "@/app/types"

interface BottomToolbarProps {
    sessionStatus: SessionStatus
    supportsPushToTalk: boolean
    isPTTActive: boolean
    setIsPTTActive: (val: boolean) => void
    isPTTUserSpeaking: boolean
    handleTalkButtonDown: () => void
    handleTalkButtonUp: () => void
    isEventsPaneExpanded: boolean
    setIsEventsPaneExpanded: (val: boolean) => void
    isAudioPlaybackEnabled: boolean
    setIsAudioPlaybackEnabled: (val: boolean) => void
}

function Switch({
    id,
    label,
    checked,
    onChange,
    disabled,
}: {
    id: string
    label: string
    checked: boolean
    onChange: (val: boolean) => void
    disabled?: boolean
}) {
    return (
        <label
            className={`toolbar-switch inline-flex cursor-pointer items-center gap-2 text-sm text-[var(--ds-gray-900)] ${
                disabled ? "opacity-60 cursor-not-allowed" : ""
            }`}
        >
            <input
                id={id}
                type="checkbox"
                checked={checked}
                onChange={(e) => onChange(e.target.checked)}
                disabled={disabled}
                className="peer sr-only"
            />
            <span className="switch-track" aria-hidden="true" />
            <span className="select-none">{label}</span>
        </label>
    )
}

function BottomToolbar({
    sessionStatus,
    supportsPushToTalk,
    isPTTActive,
    setIsPTTActive,
    isPTTUserSpeaking,
    handleTalkButtonDown,
    handleTalkButtonUp,
    isEventsPaneExpanded,
    setIsEventsPaneExpanded,
    isAudioPlaybackEnabled,
    setIsAudioPlaybackEnabled,
}: BottomToolbarProps) {
    const isConnected = sessionStatus === "CONNECTED"
    const talkLabel = isPTTUserSpeaking ? "Listening..." : "Hold to talk"

    return (
        <footer className="app-toolbar">
            <div className="app-container toolbar-inner">
                <div className="toolbar-layout">
                    <span className="toolbar-hint">{isConnected ? "Microphone connected" : sessionStatus === "CONNECTING" ? "Opening voice connection" : "Microphone off"}</span>

                    <div className="toolbar-options">
                        {supportsPushToTalk && <Switch
                            id="push-to-talk"
                            label="Push to talk"
                            checked={isPTTActive}
                            onChange={setIsPTTActive}
                            disabled={!isConnected}
                        />}
                        {isPTTActive && <button
                            onPointerDown={(event) => {
                                event.currentTarget.setPointerCapture(event.pointerId)
                                handleTalkButtonDown()
                            }}
                            onPointerUp={handleTalkButtonUp}
                            onPointerCancel={handleTalkButtonUp}
                            onKeyDown={(event) => {
                                if ((event.key === " " || event.key === "Enter") && !event.repeat) {
                                    event.preventDefault()
                                    handleTalkButtonDown()
                                }
                            }}
                            onKeyUp={(event) => {
                                if (event.key === " " || event.key === "Enter") {
                                    event.preventDefault()
                                    handleTalkButtonUp()
                                }
                            }}
                            onBlur={() => { if (isPTTUserSpeaking) handleTalkButtonUp() }}
                            disabled={!isConnected}
                            className={isPTTUserSpeaking ? "btn bg-[var(--ds-amber-700)] text-[var(--ds-gray-1000)] hover:brightness-95" : "btn btn-soft"}
                        >
                            {talkLabel}
                        </button>}

                        <Switch
                            id="audio-playback"
                            label="Audio playback"
                            checked={isAudioPlaybackEnabled}
                            onChange={setIsAudioPlaybackEnabled}
                            disabled={!isConnected}
                        />
                        <Switch
                            id="logs"
                            label="Logs"
                            checked={isEventsPaneExpanded}
                            onChange={setIsEventsPaneExpanded}
                        />
                    </div>
                </div>
            </div>
        </footer>
    )
}

export default BottomToolbar
