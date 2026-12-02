/* global require, __dirname */
const test = require("node:test")
const assert = require("node:assert/strict")
const fs = require("node:fs")
const path = require("node:path")
const vm = require("node:vm")
const ts = require("typescript")
const React = require("react")
const { renderToStaticMarkup } = require("react-dom/server")
const load = require("./helpers/load-typescript.cjs")

function renderTranscript(item, { markdown, links } = {}) {
    const file = path.resolve(__dirname, "../src/app/components/Transcript.tsx")
    const source = ts.transpileModule(fs.readFileSync(file, "utf8"), {
        fileName: file,
        compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 },
    }).outputText
    const dependencies = {
        react: React,
        "react/jsx-runtime": require("react/jsx-runtime"),
        "next/image": require("next/image"),
        "react-markdown": markdown ?? { default: () => { throw new Error("Breadcrumb rendering must not depend on model Markdown") } },
        "@/app/contexts/TranscriptContext": { useTranscript: () => ({ transcriptItems: [item], toggleTranscriptItemExpand() {} }) },
        "@/app/lib/transcript-links": links ?? { remarkTranscriptLinks: () => { throw new Error("Breadcrumb rendering must not depend on transcript links") } },
        "./Events": { redactEventData: (_key, value) => value },
    }
    const context = { exports: {}, require: (name) => { assert.ok(name in dependencies, name); return dependencies[name] } }
    vm.runInNewContext(source, context, { filename: file })
    return renderToStaticMarkup(React.createElement(context.exports.default, { userText: "", setUserText() {}, onSendMessage() {}, canSend: false }))
}

test("tool-result image payloads are never rendered as images", () => {
    for (const src of ["/architecture.png", "https://example.test/tracker.png"]) {
        const html = renderTranscript({ itemId: "diagram", type: "BREADCRUMB", title: "Function result: showArchitecture", data: { type: "display_image", src }, expanded: false, isHidden: false })
        assert.ok(!html.includes(src))
        assert.ok(!html.includes("<figcaption"))
    }
})

test("ordinary transcript content cannot request images and citations remain clickable", async () => {
    const markdown = await import("react-markdown")
    const links = load("src/app/lib/transcript-links.ts", { dependencies: { linkifyjs: require("linkifyjs") } })
    for (const role of ["assistant", "user"]) {
        const html = renderTranscript({
            itemId: "message", type: "MESSAGE", role, status: "DONE", isHidden: false,
            title: "Read [Medicare](https://www.medicare.gov/). ![Remote image](https://example.test/remote.png)",
        }, { markdown, links })
        assert.doesNotMatch(html, /alt="Remote image"|example\.test\/remote\.png/)
        assert.match(html, /href="https:\/\/www\.medicare\.gov\/"/)
    }
})
