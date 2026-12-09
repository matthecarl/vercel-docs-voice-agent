// Realtime (speech-to-speech) section of the Zeit Docs model registry.
// Each key is a voice profile. Every profile answers from the same Vercel docs
// retrieval tool; only the realtime model and its transport differ.
// This module has no imports so server routes and tests can load it directly.
type VoiceRouteConfig = {
    agent: string
    transport: "direct" | "gateway"
    model: string
    provider: string
    label: string
    /** What a caller can say to switch to this model, for the transfer tool. */
    spokenAs: string
    voice?: string
    turnDetection?: "server-vad" | "semantic-vad"
}

export const VOICE_ROUTES = {
    openai: {
        agent: "openai",
        transport: "gateway",
        model: "openai/gpt-realtime-2.1",
        provider: "OpenAI",
        label: "GPT Realtime 2.1",
        spokenAs: 'OpenAI or GPT Realtime ("switch to OpenAI")',
    },
    gemini: {
        agent: "gemini",
        transport: "gateway",
        model: "google/gemini-3.8-live",
        provider: "Google",
        label: "Gemini 3.8 Live",
        spokenAs: 'Gemini or Google ("switch to Gemini")',
    },
    grok: {
        agent: "grok",
        transport: "gateway",
        model: "spacexai/grok-voice-3.0",
        provider: "xAI",
        label: "Grok Voice 3.0",
        spokenAs: 'Grok or xAI ("switch to Grok")',
    },
    elevenlabs: {
        agent: "elevenlabs",
        transport: "gateway",
        model: "elevenlabs/eleven-realtime-v1-max",
        provider: "ElevenLabs",
        label: "Eleven Realtime v1 Max",
        spokenAs: 'ElevenLabs or Eleven ("switch to ElevenLabs")',
        voice: "6WwXjDDEMyNmFG95zycZ",
        turnDetection: "semantic-vad",
    },
    // Direct WebRTC to OpenAI: the default (DEFAULT_VOICE_PROFILE), the only route
    // with push-to-talk, and it works with a plain OPENAI_API_KEY in local development.
    "openai-direct": {
        agent: "openai-direct",
        transport: "direct",
        model: "gpt-realtime-2.1-mini",
        provider: "OpenAI",
        label: "GPT Realtime 2.1 mini (direct WebRTC)",
        spokenAs: 'the direct OpenAI mini model ("switch to the direct mini model")',
    },
} as const satisfies Record<string, VoiceRouteConfig>

type DefinedRoute = (typeof VOICE_ROUTES)[keyof typeof VOICE_ROUTES]
export type VoiceRoute = DefinedRoute & Pick<VoiceRouteConfig, "voice" | "turnDetection">
export type VoiceProfileId = keyof typeof VOICE_ROUTES

/** The voice profile the Realtime tab starts on. */
export const DEFAULT_VOICE_PROFILE: VoiceProfileId = "openai-direct"

export function getVoiceRoute(agent: string | null | undefined): VoiceRoute | undefined {
    if (!agent || !Object.hasOwn(VOICE_ROUTES, agent)) return undefined
    return VOICE_ROUTES[agent as keyof typeof VOICE_ROUTES]
}
