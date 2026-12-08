export class RequestBodyTooLargeError extends Error {}

/** Read at most maxBytes, even when Content-Length is missing or incorrect. */
export async function readBoundedBody(request: Request, maxBytes: number): Promise<Uint8Array<ArrayBuffer>> {
    const declaredLength = request.headers.get("content-length")
    if (declaredLength !== null && Number(declaredLength) > maxBytes) {
        throw new RequestBodyTooLargeError()
    }
    if (!request.body) return new Uint8Array()

    const reader = request.body.getReader()
    const chunks: Uint8Array[] = []
    let size = 0
    try {
        for (;;) {
            const { value, done } = await reader.read()
            if (done) break
            if (value.byteLength > maxBytes - size) {
                await reader.cancel().catch(() => undefined)
                throw new RequestBodyTooLargeError()
            }
            chunks.push(value)
            size += value.byteLength
        }
    } finally {
        reader.releaseLock()
    }

    const body = new Uint8Array(size)
    let offset = 0
    for (const chunk of chunks) {
        body.set(chunk, offset)
        offset += chunk.byteLength
    }
    return body
}
