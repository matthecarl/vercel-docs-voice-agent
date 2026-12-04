// Zeit Docs model registry. The single place that lists which models can be
// selected and what each provider can do. Safe to import in the browser: it
// holds AI Gateway model identifiers only, never credentials.
//
// To add a model, append an entry below with its AI Gateway id
// (https://ai-gateway.vercel.sh/v1/models). Nothing else needs to change.
import { VOICE_ROUTES, type VoiceProfileId } from "./voice-routes"

export type ProviderId = "openai" | "google" | "xai" | "elevenlabs" | "anthropic"

export interface ProviderInfo {
    id: ProviderId
    label: string
    /** Capabilities differ by provider. Never assume parity. */
    capabilities: {
        reasoning: boolean
        realtime: boolean
        transcription: boolean
        speech: boolean
    }
}

export const PROVIDERS: Record<ProviderId, ProviderInfo> = {
    openai: { id: "openai", label: "OpenAI", capabilities: { reasoning: true, realtime: true, transcription: true, speech: true } },
    google: { id: "google", label: "Gemini", capabilities: { reasoning: true, realtime: true, transcription: true, speech: true } },
    xai: {
        id: "xai",
        label: "Grok",
        // xAI speech-to-text is only offered as a streaming WebSocket model on
        // AI Gateway, so it is not used for recorded-utterance transcription.
        capabilities: { reasoning: true, realtime: true, transcription: false, speech: true },
    },
    elevenlabs: {
        id: "elevenlabs",
        label: "ElevenLabs",
        // ElevenLabs is a voice provider: it has no text reasoning model.
        capabilities: { reasoning: false, realtime: true, transcription: true, speech: true },
    },
    anthropic: { id: "anthropic", label: "Claude", capabilities: { reasoning: true, realtime: false, transcription: false, speech: false } },
}

export interface ReasoningModel {
    id: string
    provider: ProviderId
    label: string
    /**
     * The model needs a paid AI Gateway plan (credits). Observed 2026-12-02:
     * the free tier returns 403 no_providers_available for these models.
     */
    requiresCredits?: boolean
    /** Provider options forwarded through AI Gateway, keyed by provider name. */
    providerOptions?: Record<string, Record<string, string | number | boolean>>
}

// OpenAI GPT-5 family models reason by default; keep effort low so latency
// comparisons reflect answer generation rather than long hidden reasoning.
const openaiLowEffort = { openai: { reasoningEffort: "low" } }

export const REASONING_MODELS: ReasoningModel[] = [
    { id: "openai/gpt-4.1-mini", provider: "openai", label: "GPT-4.1 mini" },
    { id: "openai/gpt-5-mini", provider: "openai", label: "GPT-5 mini", providerOptions: openaiLowEffort },
    { id: "openai/gpt-5.4-mini", provider: "openai", label: "GPT-5.4 mini", requiresCredits: true, providerOptions: openaiLowEffort },
    { id: "google/gemini-2.5-flash", provider: "google", label: "Gemini 2.5 Flash" },
    { id: "google/gemini-2.5-flash-lite", provider: "google", label: "Gemini 2.5 Flash-Lite" },
    { id: "google/gemini-3.5-flash", provider: "google", label: "Gemini 3.5 Flash", requiresCredits: true },
    { id: "spacexai/grok-4.3", provider: "xai", label: "Grok 4.3", requiresCredits: true },
    { id: "spacexai/grok-4.20-non-reasoning", provider: "xai", label: "Grok 4.20 (non-reasoning)", requiresCredits: true },
    // An additional Gateway model, to show that new providers need only a registry entry.
    { id: "anthropic/claude-haiku-5.5", provider: "anthropic", label: "Claude Haiku 5.5", requiresCredits: true },
]

/**
 * Models that can grade answers: every answering model plus larger models kept
 * out of Compare because they are too slow or costly to answer with. A judge
 * may favor its own provider, so the golden-set eval runs judges from two providers.
 */
export const JUDGE_MODELS: ReasoningModel[] = [
    ...REASONING_MODELS,
    { id: "openai/gpt-5.5", provider: "openai", label: "GPT-5.5", requiresCredits: true, providerOptions: { openai: { reasoningEffort: "medium" } } },
    { id: "anthropic/claude-opus-5.5", provider: "anthropic", label: "Claude Opus 5.5", requiresCredits: true },
]

export interface TranscriptionModel {
    id: string
    provider: ProviderId
    label: string
}

export const TRANSCRIPTION_MODELS: TranscriptionModel[] = [
    { id: "openai/gpt-4o-mini-transcribe", provider: "openai", label: "GPT-4o mini Transcribe" },
    { id: "elevenlabs/scribe-v2", provider: "elevenlabs", label: "ElevenLabs Scribe v2" },
    { id: "google/gemini-3.5-transcribe", provider: "google", label: "Gemini 3.5 Transcribe" },
]

export interface SpeechVoice {
    id: string
    label: string
}

export interface SpeechModel {
    id: string
    provider: ProviderId
    label: string
    requiresCredits?: boolean
    /** Empty means the provider's default voice is used. */
    voices: SpeechVoice[]
}

export const SPEECH_MODELS: SpeechModel[] = [
    {
        id: "openai/tts-1",
        provider: "openai",
        label: "OpenAI TTS-1",
        voices: [
            { id: "alloy", label: "Alloy" },
            { id: "nova", label: "Nova" },
            { id: "echo", label: "Echo" },
            { id: "shimmer", label: "Shimmer" },
        ],
    },
    {
        id: "elevenlabs/eleven-flash-v2.5",
        provider: "elevenlabs",
        label: "ElevenLabs Flash v2.5",
        voices: [
            { id: "21m00Tcm4TlvDq8ikWAM", label: "Rachel" },
            { id: "6WwXjDDEMyNmFG95zycZ", label: "Realtime voice" },
        ],
    },
    {
        id: "elevenlabs/eleven-v3",
        provider: "elevenlabs",
        label: "ElevenLabs v3",
        voices: [{ id: "21m00Tcm4TlvDq8ikWAM", label: "Rachel" }],
    },
    {
        id: "google/gemini-3.8-flash-tts",
        provider: "google",
        label: "Gemini 3.8 Flash TTS",
        requiresCredits: true,
        voices: [
            { id: "Kore", label: "Kore" },
            { id: "Puck", label: "Puck" },
        ],
    },
    { id: "spacexai/grok-tts", provider: "xai", label: "Grok TTS", voices: [] },
]

/** Provider-level defaults shown as the four headline choices. */
export interface ProviderProfile {
    provider: ProviderId
    reasoning: string | null
    realtime: VoiceProfileId | null
    transcription: string | null
    speech: string | null
}

export const PROVIDER_PROFILES: ProviderProfile[] = [
    { provider: "openai", reasoning: "openai/gpt-4.1-mini", realtime: "openai", transcription: "openai/gpt-4o-mini-transcribe", speech: "openai/tts-1" },
    { provider: "google", reasoning: "google/gemini-2.5-flash", realtime: "gemini", transcription: "google/gemini-3.5-transcribe", speech: "google/gemini-3.8-flash-tts" },
    { provider: "xai", reasoning: "spacexai/grok-4.3", realtime: "grok", transcription: null, speech: "spacexai/grok-tts" },
    { provider: "elevenlabs", reasoning: null, realtime: "elevenlabs", transcription: "elevenlabs/scribe-v2", speech: "elevenlabs/eleven-flash-v2.5" },
]

export const DEFAULT_REASONING_MODEL = REASONING_MODELS[0].id
export const DEFAULT_TRANSCRIPTION_MODEL = TRANSCRIPTION_MODELS[0].id
export const DEFAULT_SPEECH_MODEL = SPEECH_MODELS[0].id
export const MAX_COMPARE_MODELS = 4

export function getReasoningModel(id: unknown): ReasoningModel | undefined {
    return typeof id === "string" ? REASONING_MODELS.find((model) => model.id === id) : undefined
}

export function getJudgeModel(id: unknown): ReasoningModel | undefined {
    return typeof id === "string" ? JUDGE_MODELS.find((model) => model.id === id) : undefined
}

export function getTranscriptionModel(id: unknown): TranscriptionModel | undefined {
    return typeof id === "string" ? TRANSCRIPTION_MODELS.find((model) => model.id === id) : undefined
}

export function getSpeechModel(id: unknown): SpeechModel | undefined {
    return typeof id === "string" ? SPEECH_MODELS.find((model) => model.id === id) : undefined
}

export function providerLabel(provider: ProviderId): string {
    return PROVIDERS[provider].label
}

/** "OpenAI GPT-4.1 mini", "Gemini 2.5 Flash": the provider name once, even when the model label already has it. */
export function modelDisplayName(model: { provider: ProviderId; label: string }): string {
    const provider = providerLabel(model.provider)
    return model.label.startsWith(provider) ? model.label : `${provider} ${model.label}`
}

export interface RealtimeModelOption {
    id: VoiceProfileId
    provider: ProviderId
    label: string
    model: string
    transport: "direct" | "gateway"
}

const realtimeProvider: Record<string, ProviderId> = { OpenAI: "openai", Google: "google", xAI: "xai", ElevenLabs: "elevenlabs" }

export const REALTIME_MODELS: RealtimeModelOption[] = Object.values(VOICE_ROUTES).map((route) => ({
    id: route.agent,
    provider: realtimeProvider[route.provider],
    label: route.label,
    model: route.model,
    transport: route.transport,
}))
