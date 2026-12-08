/* global require, Request, ReadableStream */
const test = require("node:test")
const assert = require("node:assert/strict")
const load = require("./helpers/load-typescript.cjs")

const { readBoundedBody, RequestBodyTooLargeError } = load("src/app/lib/request-body.ts")

test("body reader enforces the actual byte limit without Content-Length", async () => {
    let reads = 0
    let cancelled = false
    const stream = new ReadableStream({
        pull(controller) {
            reads += 1
            controller.enqueue(new Uint8Array([1, 2, 3]))
        },
        cancel() { cancelled = true },
    }, { highWaterMark: 0 })
    const request = new Request("https://demo.example/upload", { method: "POST", body: stream, duplex: "half" })
    await assert.rejects(readBoundedBody(request, 5), RequestBodyTooLargeError)
    assert.equal(reads, 2)
    assert.equal(cancelled, true)
})

test("body reader accepts the exact limit and rejects an oversized declared length", async () => {
    const exact = new Request("https://demo.example/upload", { method: "POST", body: new Uint8Array([1, 2, 3, 4, 5]) })
    assert.deepEqual([...await readBoundedBody(exact, 5)], [1, 2, 3, 4, 5])

    const declared = new Request("https://demo.example/upload", {
        method: "POST", headers: { "content-length": "6" }, body: new Uint8Array([1]),
    })
    await assert.rejects(readBoundedBody(declared, 5), RequestBodyTooLargeError)
})
