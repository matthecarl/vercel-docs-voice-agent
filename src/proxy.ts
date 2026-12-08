import { createHash, timingSafeEqual } from "node:crypto"
import { NextRequest, NextResponse } from "next/server"

const privateHeaders = {
    "Cache-Control": "private, no-store, max-age=0",
    "Vercel-CDN-Cache-Control": "no-store",
    "CDN-Cache-Control": "no-store",
    "X-Robots-Tag": "noindex, nofollow, noarchive",
}

// Hash both sides so comparison time does not reveal password length or prefix.
function matches(actual: string, expected: string): boolean {
    return timingSafeEqual(
        createHash("sha256").update(actual).digest(),
        createHash("sha256").update(expected).digest(),
    )
}

export function proxy(request: NextRequest) {
    // Require demo access for paid model calls (chat, voice credentials, speech)
    // and telemetry even when the rest of the app is public.
    const { pathname } = request.nextUrl
    const requiresAccess = /^\/api\/(?:session(?:\/gateway)?|chat|evaluate|outcomes|feedback|tone|task-results|voice\/(?:transcribe|speech)|telemetry)\/?$/.test(pathname)
    // Skip the demo login entirely, in any environment. While on, anyone with the URL can
    // start paid model and voice sessions. Unset it to restore the login.
    const bypass = process.env.DEMO_ACCESS_BYPASS === "true"
    if (!bypass && (requiresAccess || process.env.DEMO_PASSWORD_ENABLED !== "false")) {
        const password = process.env.DEMO_PASSWORD
        if (!password || password.trim().length < 16) {
            return new NextResponse("Demo access is not configured.", {
                status: 503,
                headers: privateHeaders,
            })
        }

        const authorization = request.headers.get("authorization") || ""
        const basic = /^Basic ([A-Za-z0-9+/]+={0,2})$/i.exec(authorization)
        const supplied = basic ? Buffer.from(basic[1], "base64").toString("utf8") : ""
        if (!matches(supplied, `demo:${password}`)) {
            return new NextResponse("A demo username and password are required.", {
                status: 401,
                headers: {
                    ...privateHeaders,
                    // A background telemetry or outcome request should never open a sign-in prompt.
                    ...(!/^\/api\/(?:telemetry|outcomes|tone|task-results)\/?$/.test(pathname) && {
                        "WWW-Authenticate": 'Basic realm="Zeit Docs demo", charset="UTF-8"',
                    }),
                },
            })
        }
    }

    // Browsers cache Basic credentials. Do not let another website spend them
    // on API requests, including search GETs, even while the password gate is disabled.
    if (pathname.startsWith("/api/")) {
        const origin = request.headers.get("origin")
        if (
            request.headers.get("sec-fetch-site") === "cross-site" ||
            (origin && origin !== request.nextUrl.origin)
        ) {
            return new NextResponse("Cross-origin API requests are not allowed.", {
                status: 403,
                headers: privateHeaders,
            })
        }
    }

    // The password is only for this gate; downstream handlers must not log or
    // forward it to AI Gateway, OpenAI, Elasticsearch, or telemetry.
    const headers = new Headers(request.headers)
    headers.delete("authorization")
    const response = NextResponse.next({ request: { headers } })
    for (const [name, value] of Object.entries(privateHeaders)) {
        response.headers.set(name, value)
    }
    return response
}

export const config = {
    // Gate pages and APIs, but skip hashed build assets and metadata files: running the
    // proxy on them costs a function invocation (and a cold start) per file, and its
    // no-store headers stop the CDN from caching immutable chunks.
    matcher: "/((?!_next/static|_next/image|favicon.ico|robots.txt).*)",
}
