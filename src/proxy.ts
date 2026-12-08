import { NextRequest, NextResponse } from "next/server"
import { checkDemoAccess, isCrossOrigin } from "@/app/lib/demo-access"

const privateHeaders = {
    "Cache-Control": "private, no-store, max-age=0",
    "Vercel-CDN-Cache-Control": "no-store",
    "CDN-Cache-Control": "no-store",
    "X-Robots-Tag": "noindex, nofollow, noarchive",
}

export function proxy(request: NextRequest) {
    // Require demo access for paid model calls (voice credentials, speech, grading)
    // and telemetry even when the rest of the app is public. The eve agent's
    // /eve/v1 routes check the same credential in agent/channels/eve.ts.
    const { pathname } = request.nextUrl
    const requiresAccess = /^\/api\/(?:session(?:\/gateway)?|chat|evaluate|outcomes|feedback|tone|task-results|voice\/(?:transcribe|speech)|telemetry)\/?$/.test(pathname)
    const access = checkDemoAccess(request.headers.get("authorization"), requiresAccess)
    if (access === "unconfigured") {
        return new NextResponse("Demo access is not configured.", { status: 503, headers: privateHeaders })
    }
    if (access === "denied") {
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

    // Browsers cache Basic credentials. Do not let another website spend them
    // on API requests, including search GETs, even while the password gate is disabled.
    if (pathname.startsWith("/api/") && isCrossOrigin(request.headers, request.nextUrl.origin)) {
        return new NextResponse("Cross-origin API requests are not allowed.", { status: 403, headers: privateHeaders })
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
    // no-store headers stop the CDN from caching immutable chunks. /eve/ is the eve
    // agent's API: its channel checks demo access itself, and needs the Authorization
    // header this proxy strips.
    matcher: "/((?!_next/static|_next/image|favicon.ico|robots.txt|eve/).*)",
}
