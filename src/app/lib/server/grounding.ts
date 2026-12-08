import { DOCS_GROUNDING_RULES, DOCS_PERSONA, formatExcerpts } from "../docs-instructions"
import type { RetrievalResult } from "./retrieval"

export interface ChatTurn {
    role: "user" | "assistant"
    content: string
}

export const MAX_TURNS = 20
export const MAX_TURN_CHARS = 4000

/** Validate untrusted chat history. Returns null when invalid. */
export function readChatTurns(value: unknown): ChatTurn[] | null {
    if (!Array.isArray(value) || value.length < 1 || value.length > MAX_TURNS) return null
    const turns: ChatTurn[] = []
    for (const item of value) {
        if (!item || typeof item !== "object") return null
        const { role, content } = item as Record<string, unknown>
        if ((role !== "user" && role !== "assistant") || typeof content !== "string") return null
        const text = content.trim()
        if (!text || text.length > MAX_TURN_CHARS) return null
        turns.push({ role, content: text })
    }
    return turns.at(-1)?.role === "user" ? turns : null
}

const MAX_QUERY_CHARS = 2000
const FOLLOW_UP_MAX_CHARS = 60

// Signs that a short question leans on the one before it: it opens by
// continuing ("and…", "what about…"), or points back ("it", "that one",
// "instead"). "that" counts only as a pronoun ("does that…"), not when it
// joins a clause ("a plan that includes…"), and "is it possible" points nowhere.
const REFERS_BACK = new RegExp(
    [
        "^(?:and|but|or|so|also|then|that|what about|how about|what if|same for|tell me more|more (?:details?|info(?:rmation)?)|elaborate|go on|explain (?:more|further)|(?:give|show) me an example|any examples?|an example)\\b",
        "\\bit\\b(?! possible\\b)",
        "\\b(?:its|this|these|those|they|them|their|same|instead|else)\\b",
        "\\b(?:this|that|which|the) ones?\\b",
        "\\bones?[?.!]*$",
        "\\b(?:does|is|do|did|can|could|would|will|should|was|for|with|about|on|in|of|to|like|use|using|than|if|and|but)\\s+that\\b",
        "\\bthat[?.!]*$",
    ].join("|"),
    "i",
)

/**
 * The retrieval query for a conversation. A short follow-up that depends on
 * the previous question ("what about pricing?", "how do I configure it?", a
 * one- or two-word fragment) is combined with it so retrieval keeps the topic.
 * A question that stands on its own is searched alone: prefixing it with an
 * unrelated earlier question displaces most of its passages. Every model
 * receives the result of this one query.
 */
export function retrievalQuery(turns: ChatTurn[]): string {
    const users = turns.filter((turn) => turn.role === "user")
    const latest = users.at(-1)!.content
    const previous = users.at(-2)?.content
    const followsUp =
        previous && latest.length < FOLLOW_UP_MAX_CHARS && (latest.split(/\s+/).filter(Boolean).length <= 2 || REFERS_BACK.test(latest))
    if (!followsUp) return latest.slice(0, MAX_QUERY_CHARS)
    // Trim the earlier question, never the one being asked.
    return `${previous.slice(0, MAX_QUERY_CHARS - latest.length - 1)}\n${latest}`
}

/** One system prompt shared by every model so only the model varies. */
export function buildGroundedSystemPrompt(retrieval: RetrievalResult): string {
    return `${DOCS_PERSONA} Use only the excerpts below.

Rules:
${DOCS_GROUNDING_RULES}

Documentation excerpts retrieved from the ${retrieval.index} index:

${formatExcerpts(retrieval.documents)}`
}

/** Plain text for speech synthesis: no citations, links, or Markdown syntax. */
export function toSpeakableText(markdown: string): string {
    return markdown
        .replace(/```[\s\S]*?```/g, " ")
        .replace(/\[(\d+)\](?:\[(\d+)\])*/g, "")
        .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
        .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
        .replace(/https?:\/\/\S+/g, "")
        .replace(/`([^`]*)`/g, "$1")
        .replace(/^\s{0,3}#{1,6}\s+/gm, "")
        .replace(/^\s*[-*+]\s+/gm, "")
        .replace(/[*_~>|]/g, "")
        .replace(/\s+/g, " ")
        .trim()
}
