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

const voiceRoutes = load("src/app/lib/voice-routes.ts")
const models = load("src/app/lib/models.ts", { dependencies: { "./voice-routes": voiceRoutes } })
const evaluation = load("src/app/lib/evaluation.ts")
const snapshot = (name) => JSON.parse(fs.readFileSync(path.resolve(__dirname, `../src/evals/results/${name}.json`), "utf8"))

function renderEvals(results) {
    const file = path.resolve(__dirname, "../src/app/components/zeit/EvalsView.tsx")
    const source = ts.transpileModule(fs.readFileSync(file, "utf8"), {
        fileName: file,
        compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    }).outputText
    const dependencies = {
        react: React,
        "react/jsx-runtime": require("react/jsx-runtime"),
        "@/app/lib/models": models,
        "@/app/lib/evaluation": evaluation,
        "@/app/lib/client/zeit": { formatCost: (value) => (value === null || value === undefined ? "—" : `$${value.toFixed(4)}`) },
        "@/evals/results/retrieval.json": results.retrieval,
        "@/evals/results/answers.json": results.answers,
        "@/evals/results/wer.json": results.wer,
    }
    const context = { exports: {}, require: (name) => { assert.ok(name in dependencies, name); return dependencies[name] } }
    vm.runInNewContext(source, context, { filename: file })
    return renderToStaticMarkup(React.createElement(context.exports.EvalsView))
}

test("Evals shows the command to run for each suite that has no snapshot", () => {
    const html = renderEvals({ retrieval: null, answers: null, wer: null })
    assert.equal(html.match(/Not run yet/g).length, 3)
    for (const script of ["vercel-docs-eval.mjs --save", "answer-golden-eval.mjs --save", "voice-wer-eval.mjs --synthesize --save"]) assert.ok(html.includes(script), script)
})

test("Evals renders the committed snapshots with readable model and voice names", () => {
    const results = { retrieval: snapshot("retrieval"), answers: snapshot("answers"), wer: snapshot("wer") }
    const html = renderEvals(results)
    if (results.answers) {
        assert.match(html, /Claude Opus 5\.5/, "judge-only models get display names")
        assert.match(html, /Judge agreement/)
    }
    if (results.wer) {
        assert.match(html, /ElevenLabs Flash v2\.5 · Rachel/, "voice ids map to registry labels")
        assert.doesNotMatch(html, />elevenlabs\/eleven-flash-v2\.5:21m00Tcm4TlvDq8ikWAM</)
    }
    if (results.retrieval) assert.match(html, /production/)
    assert.equal((html.match(/Not run yet/g) ?? []).length, [results.retrieval, results.answers, results.wer].filter((value) => !value).length)
})
