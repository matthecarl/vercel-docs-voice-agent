import { createHash, timingSafeEqual } from "node:crypto"

/**
 * The demo password gate, shared by the Next.js proxy and the eve agent's channel so
 * pages, API routes, and /eve/v1 all accept the same credential.
 * - open: DEMO_ACCESS_BYPASS=true, or the gate is off and the path does not require it
 * - granted: the request carries Basic demo:<DEMO_PASSWORD>
 * - denied: the credential is missing or wrong
 * - unconfigured: the gate is on but DEMO_PASSWORD is unset or shorter than 16 characters
 */
export type DemoAccess = "open" | "granted" | "denied" | "unconfigured"

// Hash both sides so comparison time does not reveal password length or prefix.
function matches(actual: string, expected: string): boolean {
    return timingSafeEqual(createHash("sha256").update(actual).digest(), createHash("sha256").update(expected).digest())
}

export function checkDemoAccess(authorization: string | null, required: boolean, env: NodeJS.ProcessEnv = process.env): DemoAccess {
    // Skip the demo login entirely, in any environment. While on, anyone with the URL can
    // start paid model and voice sessions. Unset it to restore the login.
    if (env.DEMO_ACCESS_BYPASS === "true") return "open"
    if (!required && env.DEMO_PASSWORD_ENABLED === "false") return "open"
    const password = env.DEMO_PASSWORD
    if (!password || password.trim().length < 16) return "unconfigured"
    const basic = /^Basic ([A-Za-z0-9+/]+={0,2})$/i.exec(authorization || "")
    const supplied = basic ? Buffer.from(basic[1], "base64").toString("utf8") : ""
    return matches(supplied, `demo:${password}`) ? "granted" : "denied"
}

/**
 * Browsers cache Basic credentials. Do not let another website spend them on API requests.
 */
export function isCrossOrigin(headers: Headers, origin: string): boolean {
    const requestOrigin = headers.get("origin")
    return headers.get("sec-fetch-site") === "cross-site" || Boolean(requestOrigin && requestOrigin !== origin)
}
