import { defineAgent } from "eve"
import { defineDynamic } from "eve/models"
import { chatModelSelection } from "./lib/chat-model"

// The Chat tab's agent. The person picks the model in the UI; agent/channels/eve.ts
// checks that choice against the model registry and records it on the turn's auth,
// so the model can change between questions without starting a new session.
export default defineAgent({
    model: defineDynamic((ctx) => chatModelSelection(ctx.session.auth.current?.attributes.model)),
    // A docs assistant needs only search_docs: no shell, files, web, or subagents.
    defaultTools: false,
    tool: false,
})
