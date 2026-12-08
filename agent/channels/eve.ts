import { ForbiddenError, HttpError, localDev, withAuthChallenges, type AuthFn } from "eve/channels/auth"
import { defaultEveAuth, eveChannel } from "eve/channels/eve"
import { checkDemoAccess, isCrossOrigin } from "../../src/app/lib/demo-access"
import { chatModel } from "../lib/chat-model"
import { priorHistory } from "../lib/prior-history"

// The same demo password as the rest of the app (src/proxy.ts). The proxy skips
// /eve/ because it strips the Authorization header this check needs. Everyone with
// the demo password shares one principal, so they can read each other's sessions
// by id: acceptable for a shared-password demo, not for per-user data.
// Behind withEve the agent runs as its own service, so request.url is the service's
// address; the forwarder passes the browser-facing host in x-forwarded-host.
function publicOrigin(request: Request) {
    const url = new URL(request.url)
    const host = request.headers.get("x-forwarded-host")
    if (!host) return url.origin
    return `${request.headers.get("x-forwarded-proto") ?? url.protocol.slice(0, -1)}://${host}`
}

const demoAccess: AuthFn<Request> = withAuthChallenges(
    (request) => {
        if (isCrossOrigin(request.headers, publicOrigin(request))) {
            throw new ForbiddenError({ message: "Cross-origin requests are not allowed." })
        }
        const access = checkDemoAccess(request.headers.get("authorization"), true)
        if (access === "unconfigured") throw new HttpError(503, { code: "demo_unconfigured", message: "Demo access is not configured." })
        if (access === "denied") return null
        return { authenticator: "zeit-demo", principalId: "zeit-demo", principalType: "user", attributes: {} }
    },
    [{ scheme: "Basic", parameters: { realm: "Zeit Docs demo" } }],
)

export default eveChannel({
    auth: [demoAccess, localDev()],
    // The Chat UI sends the chosen model as clientContext. Record it on the turn's auth,
    // where agent/agent.ts selects the model, and keep it out of the model's context.
    // A new session can also name the session it continues (`continueFrom`): after a
    // failed model call ended that session, or to retry a question with another model.
    // Its answered conversation is read here on the server and seeded as history.
    async onMessage(ctx) {
        const auth = defaultEveAuth(ctx)
        const client = ctx.eve.clientContext && typeof ctx.eve.clientContext === "object" && !Array.isArray(ctx.eve.clientContext)
            ? (ctx.eve.clientContext as Record<string, unknown>)
            : {}
        const model = client.model === undefined ? undefined : chatModel(client.model)
        if (client.model !== undefined && !model) throw new HttpError(400, { code: "invalid_model", message: "Choose a supported model." })
        const history = ctx.eve.sessionId === undefined && client.continueFrom !== undefined
            ? await priorHistory(client.continueFrom, auth?.principalId)
            : []
        return {
            auth: auth && model ? { ...auth, attributes: { ...auth.attributes, model: model.id } } : auth,
            clientContext: [],
            ...(history.length > 0 && { history }),
        }
    },
})
