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

function loadTsx(relative, dependencies) {
    const file = path.resolve(__dirname, "..", relative)
    const source = ts.transpileModule(fs.readFileSync(file, "utf8"), {
        fileName: file,
        compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    }).outputText
    const context = { exports: {}, require: (name) => { assert.ok(name in dependencies, name); return dependencies[name] } }
    vm.runInNewContext(source, context, { filename: file })
    return context.exports
}

const jsx = { react: React, "react/jsx-runtime": require("react/jsx-runtime") }
const infoTip = loadTsx("src/app/components/zeit/InfoTip.tsx", { ...jsx, "react-dom": require("react-dom") })

function renderEvals(results) {
    const dependencies = {
        ...jsx,
        "./InfoTip": infoTip,
        "@/app/lib/models": models,
        "@/app/lib/evaluation": evaluation,
        "@/app/lib/client/zeit": { formatCost: (value) => (value === null || value === undefined ? "—" : `$${value.toFixed(4)}`) },
        "@/evals/results/retrieval.json": results.retrieval,
        "@/evals/results/answers.json": results.answers,
        "@/evals/results/wer.json": results.wer,
    }
    return renderToStaticMarkup(React.createElement(loadTsx("src/app/components/zeit/EvalsView.tsx", dependencies).EvalsView))
}

test("Evals shows the command to run for each suite that has no snapshot", () => {
    const html = renderEvals({ retrieval: null, answers: null, wer: null })
    assert.equal(html.match(/Not run yet/g).length, 3)
    for (const script of [/vercel-docs-eval\.mjs --save/, /answer-golden-eval\.mjs .*--save/, /voice-wer-eval\.mjs --synthesize --save/]) assert.match(html, script)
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
    if (results.retrieval) {
        assert.match(html, /production/)
        assert.match(html, /aria-label="About Recall@10"/, "metric columns carry info bubbles")
    }
    assert.equal((html.match(/Not run yet/g) ?? []).length, [results.retrieval, results.answers, results.wer].filter((value) => !value).length)
})
