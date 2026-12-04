export async function publishEvalMetrics(base, events) {
    const url = new URL("/api/telemetry", base)
    if (url.username || url.password || (url.protocol !== "https:" &&
        !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))) {
        throw new Error("Use an HTTPS app URL or localhost to publish metrics.")
    }
    const token = process.env.METRICS_EVAL_TOKEN
    if (!token) throw new Error("Set METRICS_EVAL_TOKEN to publish evaluation metrics.")
    const headers = { "content-type": "application/json", "x-zeit-metrics-token": token }
    if (process.env.DEMO_PASSWORD) {
        headers.authorization = `Basic ${Buffer.from(`demo:${process.env.DEMO_PASSWORD}`).toString("base64")}`
    }
    // Stay below the Vercel per-invocation limit even for five measurements per event.
    for (let i = 0; i < events.length; i += 20) {
        const response = await fetch(url, {
            method: "POST",
            headers,
            redirect: "error",
            signal: AbortSignal.timeout(15_000),
            body: JSON.stringify(events.slice(i, i + 20).map((eventData) => ({ eventType: "app_metrics", eventData }))),
        })
        if (!response.ok) throw new Error(`Evaluation metric publishing failed (HTTP ${response.status}).`)
    }
}
