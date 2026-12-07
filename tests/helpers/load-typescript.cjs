/* global require, module, process, __dirname, console, URL, Buffer, Headers, Request, Response, ReadableStream, TextDecoder, TextEncoder, AbortSignal, performance, setTimeout, clearTimeout */
const crypto = require("node:crypto")
const fs = require("node:fs")
const path = require("node:path")
const vm = require("node:vm")

// Transpiled output is cached in memory and on disk, keyed by source, TypeScript version, and
// options, so `typescript` (~90 ms to load) is only required when a source file has changed.
const CACHE_DIR = path.resolve(__dirname, "../../node_modules/.cache/load-typescript")
const TS_VERSION = require("typescript/package.json").version
const memo = new Map()
let ts

function transpile(file) {
    const text = fs.readFileSync(path.resolve(__dirname, "../..", file), "utf8")
    const key = crypto.createHash("sha256").update(`${TS_VERSION}\0commonjs-es2022\0${text}`).digest("hex")
    if (memo.has(key)) return memo.get(key)
    const cached = path.join(CACHE_DIR, `${key}.js`)
    let output
    try {
        output = fs.readFileSync(cached, "utf8")
    } catch {
        ts ??= require("typescript")
        output = ts.transpileModule(text, {
            compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
        }).outputText
        try {
            fs.mkdirSync(CACHE_DIR, { recursive: true })
            // Test files run in parallel processes: write then rename so readers never see a partial file.
            const temporary = `${cached}.${process.pid}.tmp`
            fs.writeFileSync(temporary, output)
            fs.renameSync(temporary, cached)
        } catch {
            // A read-only or missing cache directory only costs speed.
        }
    }
    memo.set(key, output)
    return output
}

// Execute TypeScript modules with explicit dependencies; unexpected imports/network calls fail.
module.exports = function loadTypeScript(file, { dependencies = {}, env = {}, globals = {} } = {}) {
    const source = transpile(file)
    const context = {
        exports: {},
        require(id) {
            if (!(id in dependencies)) throw new Error(`Unmocked dependency: ${id}`)
            return dependencies[id]
        },
        process: { env },
        console,
        URL,
        Buffer,
        Headers,
        Request,
        Response,
        ReadableStream,
        TextDecoder,
        TextEncoder,
        AbortSignal,
        performance,
        setTimeout: (...args) => setTimeout(...args).unref(),
        clearTimeout,
        fetch() {
            throw new Error("Unexpected network request")
        },
        ...globals,
    }
    vm.runInNewContext(source, context, { filename: file })
    return context.exports
}
