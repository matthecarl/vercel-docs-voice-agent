import { useSyncExternalStore } from "react"

/**
 * One spoken answer at a time across Chat and Compare. Starting another answer,
 * asking a new question, or recording stops the current one, so replies never
 * overlap and the microphone does not pick up the previous reply.
 */
export const PLAYBACK_RATES = [0.75, 1, 1.25, 1.5, 2] as const

type Player = {
    stop: () => void
    audio: () => HTMLAudioElement | null
}

export type SpeechPlaybackState = { owner: symbol | null; paused: boolean; rate: number }

const RATE_KEY = "zeit.tts.rate"

let active: { owner: symbol; player: Player } | null = null
let state: SpeechPlaybackState = { owner: null, paused: false, rate: 1 }
let rateLoaded = false
const listeners = new Set<() => void>()

function update(patch: Partial<SpeechPlaybackState>) {
    state = { ...state, ...patch }
    listeners.forEach((listener) => listener())
}

function storedRate() {
    try {
        const value = Number(window.localStorage.getItem(RATE_KEY))
        return (PLAYBACK_RATES as readonly number[]).includes(value) ? value : 1
    } catch {
        return 1
    }
}

/** Make `owner` the only speaking answer, stopping whichever one was speaking. */
export function claimSpeech(owner: symbol, player: Player) {
    if (active && active.owner !== owner) active.player.stop()
    active = { owner, player }
    if (!rateLoaded) {
        rateLoaded = true
        update({ rate: storedRate() })
    }
    update({ owner, paused: false })
}

/** Called by the owner when its audio ends, fails, or is stopped. */
export function releaseSpeech(owner: symbol) {
    if (active?.owner !== owner) return
    active = null
    update({ owner: null, paused: false })
}

export function stopSpeech() {
    active?.player.stop()
}

export function toggleSpeechPause() {
    const audio = active?.player.audio()
    if (!audio) return
    if (audio.paused) {
        void audio.play().catch(() => undefined)
        update({ paused: false })
    } else {
        audio.pause()
        update({ paused: true })
    }
}

export function setSpeechRate(rate: number) {
    const audio = active?.player.audio()
    if (audio) audio.playbackRate = rate
    rateLoaded = true
    try {
        window.localStorage.setItem(RATE_KEY, String(rate))
    } catch {
        // Private mode: the rate still applies for this page.
    }
    update({ rate })
}

export function speechRate() {
    return state.rate
}

function subscribe(listener: () => void) {
    listeners.add(listener)
    return () => listeners.delete(listener)
}

const serverState: SpeechPlaybackState = { owner: null, paused: false, rate: 1 }

export function useSpeechPlayback() {
    return useSyncExternalStore(subscribe, () => state, () => serverState)
}
