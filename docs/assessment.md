# Zeit Docs — choosing a model for a docs assistant, with evidence

A team that wants an AI assistant over its documentation has to pick models: one to reason, and for voice, one to transcribe, one to speak, or a single realtime model. Vendor benchmarks do not say how a model behaves on the team's own content. Zeit Docs holds the knowledge source fixed, the `vercel-docs` Elasticsearch index of 2,089 Vercel documentation pages, and varies only the model. Every model receives the same retrieved passages and the same prompt, so differences in quality, latency, and cost come from the model.

## Architecture

```mermaid
flowchart LR
  Browser[Browser: Chat, Compare, Realtime voice]
  subgraph Vercel
    App[Next.js app and gated API routes]
    Gateway[AI Gateway]
  end
  Elastic[(Elasticsearch: vercel-docs)]
  Models[OpenAI · Gemini · Grok · Claude · ElevenLabs]
  OpenAI[OpenAI Realtime API]
  Browser -->|question, selected models| App
  App -->|one hybrid search per question| Elastic
  App -->|same prompt and passages, in parallel| Gateway
  Gateway --> Models
  App -->|short-lived realtime credential| Browser
  Browser <-->|realtime audio, WebSocket| Gateway
  App -.->|mints a client secret| OpenAI
  Browser <-->|realtime audio, direct WebRTC| OpenAI
```

Retrieval runs once per question and every selected model answers from that one result. Realtime voice models call the same search through a `searchVercelDocs` tool. Realtime voice has two routes: AI Gateway voices (OpenAI, Gemini, Grok, ElevenLabs) over a WebSocket, and a direct OpenAI route where the browser connects to OpenAI over WebRTC without going through Gateway. API keys stay on the server; the browser receives only credentials that expire after 60 seconds. See [architecture.md](architecture.md) for the request flows and the code map.

| Choice | Role and trade-off |
| --- | --- |
| One retrieval for every model | A comparison varies only the model. In return, Elasticsearch is a single point of failure and no model gets its own tuning. |
| Hybrid search, 70/30 toward semantic | Elasticsearch embeds the query, so the app has no embedding pipeline. The blend was chosen on the retrieval eval below. |
| AI Gateway for model calls | One credential path, per-call cost, and provider fallbacks. The exception is the direct OpenAI realtime voice route: `/api/session` mints an OpenAI client secret and the browser talks to OpenAI over WebRTC, so those calls have no Gateway cost or fallback data. Provider capabilities differ: ElevenLabs has no reasoning model, and Claude has no realtime voice model here. |
| AI SDK | One call shape for chat, transcription, speech, and structured judge output, with usage data and OpenTelemetry spans. |
| Grading against the live docs | A judge model checks each answer against the current `vercel.com/docs` page, so a stale index shows up as a finding. Each grade is an extra paid model call, so grading is off until it is turned on. |
| Demo password in the proxy | One shared password gates pages and paid routes. There is no per-user identity or rate limit. |

## Reviewer walkthrough

1. Open <https://vercel-docs-voice-agent.vercel.app> and sign in as `demo` with the separately provided password.
2. **Realtime voice** is the landing view. Select **Connect**, grant microphone access, and ask "How do I configure provider fallbacks in AI Gateway?" The model searches the docs and names the page it used.
3. Open **Admin → Compare** (`/admin?view=compare`), pick two to four models, and ask the same question. Answers appear side by side with time to first token, total time, tokens, and cost. Turn **Grading** on to add a quality score and verdict per answer.
4. Open **Admin → Evals** (`/admin?view=evals`) for the saved offline runs summarized below.

## Evaluation

Three offline suites use fixed inputs with known answers. The numbers below come from the snapshots committed in `src/evals/results/`, generated on 2026-12-04. The answer and speech suites ran against a local server. Rerun them with the commands in the [README](../README.md#offline-evals).

**Retrieval** — 50 labeled questions, right page in the top k:

| Strategy | Recall@1 | Recall@5 | Recall@10 | MRR |
| --- | --- | --- | --- | --- |
| BM25 only | 34% | 54% | 62% | 0.447 |
| Semantic only | 56% | 84% | 96% | 0.704 |
| RRF hybrid (previous) | 52% | 80% | 86% | 0.660 |
| Linear 70/30 (current) | 64% | 84% | 94% | 0.743 |

**Answer quality** — 25 golden questions, including four the docs do not answer, each graded by two judges:

| Model | Judge | Mean quality | Correct | Declines when it should |
| --- | --- | --- | --- | --- |
| GPT-4.1 mini | GPT-5 mini | 92.1 | 60% | 100% |
| GPT-4.1 mini | Claude Opus 5.5 | 89.0 | 80% | 100% |
| Gemini 2.5 Flash | GPT-5 mini | 90.7 | 44% | 100% |
| Gemini 2.5 Flash | Claude Opus 5.5 | 91.8 | 80% | 100% |

Neither model declined a question the docs do answer. The two judges agreed on the verdict for 72% of GPT-4.1 mini's answers and 64% of Gemini 2.5 Flash's, so a close result needs a second judge or a human read. Judging 25 answers cost about $0.15 with GPT-5 mini and about $3.70 with Claude Opus 5.5.

**Speech-to-text** — 120 samples of synthetic speech (20 utterances, two voices, three models):

| Model | Word error rate | Domain-term recall | Median latency |
| --- | --- | --- | --- |
| Gemini 3.5 Transcribe | 0.8% | 100% | 1,481 ms |
| ElevenLabs Scribe v2 | 2.0% | 97% | 368 ms |
| GPT-4o mini Transcribe | 4.6% | 85% | 597 ms |

Synthetic speech is clean, so these error rates are a floor. Real recordings with noise and accents will score worse.

Unit tests mock AI Gateway and Elasticsearch and run with `npm test`. A Vercel **Ready** state proves the build only; `scripts/check-demo.mjs --models` and `scripts/check-realtime.mjs` check a running deployment end to end.

## Release plan

1. On a preview deployment, run `npm run lint`, `npm test`, `npm run build`, and both live check scripts. Rerun the offline evals when retrieval, the prompt, or a model changes, and compare against the committed snapshots.
2. Promote to production only when the live checks pass and no eval metric has regressed without a stated reason.
3. If production regresses, restore the last healthy deployment with `vercel rollback <deployment-url>` and rerun the live checks on it.

## Known limitations and risks

- **Access and spend.** One shared password, no per-user limits, and no rate limiting. Anyone with the password can run paid model calls, and `DEMO_ACCESS_BYPASS=true` removes the password entirely.
- **Single evidence source.** Elasticsearch is the only source. An outage fails every answer, and missing content produces a decline.
- **Stale index.** Indexed pages can lag the live docs. Grading catches this per answer, but only when grading is on.
- **Judge variance.** Judges disagree on about a third of verdicts, and a judge can favor its own provider.
- **Outcome heuristics.** "The docs do not cover this" is detected with English-only patterns over the opening of an answer, so unusual wording is missed.
- **Results storage.** Run history is kept in one browser's local storage. It is not shared across users or devices.
- **Prompt injection.** Retrieved text enters the prompt. The system prompt tells models to treat it as reference material, which reduces the risk without removing it.
- **Telemetry.** Prompts, transcripts, and spoken text are recorded on spans only when `TELEMETRY_CAPTURE_FULL_CONTENT=true`. Use public or synthetic questions while that is on.

## Development tooling

Coding agents (Claude Code and Codex) built and reviewed the app. The Vercel Board skill in `.agents/skills/board` lets them coordinate through the team's board.
