# Zeit Docs — compare AI models on the Vercel docs

Zeit Docs is a model-agnostic experimentation app. Every model answers from the same knowledge source: the existing `vercel-docs` Elasticsearch index (2,089 Vercel documentation pages). Swap reasoning, speech-to-text, text-to-speech, and realtime voice models without touching retrieval, then compare them side by side on identical context.

All model traffic goes through [Vercel AI Gateway](https://vercel.com/docs/ai-gateway) except the optional direct OpenAI Realtime route. Credentials stay on the server.

## What you can do

| View | What it does |
| --- | --- |
| **Chat** | Pick any registered reasoning model. Chat runs on an [eve](https://eve.dev) agent: the model searches `vercel-docs` with its `search_docs` tool, then streams an answer with `[n]` citations linked to the source pages. Every answer shows time to first token, total time, tokens, cost, retrieval time, and the provider that served it. Speak a question (record → speech-to-text → answer) and play answers through any speech model. While a reply is spoken, Pause, Stop, and Speed (0.75–2×) appear above the composer. Only one reply speaks at a time: asking or recording a new question stops it. |
| **Compare** | Pick up to four models. Retrieval runs once and every model receives the identical system prompt, passages, and token limit, concurrently. Answers appear side by side with a summary table that highlights the best latency and cost. A spoken question is transcribed by every speech-to-text model, so you can compare transcripts of the same recording. Text answers are read by the same speech model and voice. Add up to four **voice models** (GPT Realtime, Gemini Live, Grok Voice, ElevenLabs via AI Gateway): each gets the same retrieved passages and answers in its own voice, with time to first audio, total time, and answer length. A spoken question is sent to every voice model as the same recording. |
| **Realtime voice** | Native speech-to-speech sessions (OpenAI, Gemini, Grok, ElevenLabs via AI Gateway, plus direct OpenAI WebRTC). Each realtime model calls the same `searchVercelDocs` tool against the same index. When it cannot answer, or a question stays unresolved, the voice agent offers a person and points to **Talk to a person** below the conversation. |
| **Results** | Results across runs, kept in this browser. **Answer quality**: median quality, resolved rate (share graded correct), median time to first response, and cost per resolved answer for every model, with charts and CSV export. **Session outcomes**: resolved, escalated, unresolved, or no signal per model, plus session ratings. Also a short guide to picking a model. |
| **Evals** | The latest saved run of each offline suite: retrieval strategies (Recall@k, MRR), answer quality on the golden set (per model and judge, plus judge agreement), and speech-to-text word error rate. See [Offline evals](#offline-evals). |
| **Dashboard** | Live operations over 7, 14, or 30 UTC days: retrieval p95, first-response p95, turn success, Gateway errors, session outcomes, and the pilot scorecard. See [Vercel custom metrics](#vercel-custom-metrics). |
| **Task outcomes** | How often users say the assistant solved their task in chat and voice, over the last days in this deployment environment, with one row per task. |

Realtime voice is the landing view. **Dashboard**, **Results**, **Compare**, **Evals**, and **Task outcomes** are grouped under **Admin**. Routes: `/realtime`, `/chat`, `/admin` (`/admin?view=dashboard|results|compare|evals|task-outcomes`). Older `/?view=` links redirect.

### How a voice question is answered

1. The browser asks the server for a credential that is valid for 60 seconds (`/api/session/gateway` for AI Gateway voices, `/api/session` for direct OpenAI).
2. It connects straight to the voice model (WebSocket through AI Gateway, or WebRTC to OpenAI) and streams the microphone.
3. When the caller asks something, the model calls the `searchVercelDocs` tool. The browser runs it against `/api/docs/search`, which runs one hybrid Elasticsearch query and returns the top 10 pages.
4. The browser hands the pages back to the model, which speaks a grounded answer. The transcript shows the answer with links to the source pages.
5. The browser reports timings, token counts, and tool names (never audio) to `/api/telemetry`.

### How a chat question is answered

1. The browser sends the question to the eve agent at `/eve/v1` with `useEveAgent` from `eve/react`, passing the selected model as client context.
2. The agent's channel (`agent/channels/eve.ts`) checks the demo login, validates the model against the registry, and pins it to the session. The model never sees the client context.
3. The model calls `search_docs` (`agent/tools/search_docs.ts`), which runs the same hybrid query as `/api/docs/search` and returns numbered excerpts. It answers only from them, citing `[n]`. When it cannot, it first calls `report_docs_gap` (`agent/tools/report_docs_gap.ts`) with the reason, which Chat's handoff rules read; the voice agent has the same tool.
4. The conversation lives in the eve session, so follow-ups need no history from the browser. **New conversation** starts a new session. When a model call fails in a way that ends the session, or **Try another model** retries a question, Chat starts a new session that names the old one. The channel reads the old session on the server and seeds the new one with its answered questions, so the conversation carries on without the failed attempt.
5. The `gateway-usage` hook records latency, outcome, tokens, and cost per model call (`[zeit.usage]` log lines, plus the same `gateway.*` Vercel custom metrics as `/api/chat`).

Compare, the golden-set script, and `check-demo` still use `/api/chat`, which retrieves once and fans out to up to four models. Each model runs as an AI SDK `ToolLoopAgent` with the shared excerpts as its instructions, one step, a 1,500-token output cap, and a 90-second timeout. eve sessions cannot share one retrieval, which a fair comparison needs.

[docs/architecture.md](docs/architecture.md) has the sequence diagram, the code map, and the caching/ISR notes.

### Grading answers against the Vercel docs

With **Grading** on in Compare (off by default, because each grade is an extra paid model call), every finished text and voice answer goes to a judge model (default GPT-5 mini; any reasoning model can judge). The judge reads the question, the passages the model was given, the answer, and the **current** page for each source, fetched as Markdown from `https://vercel.com/docs/<page>.md`. Only `vercel.com/docs` URLs are fetched; a page that cannot be fetched falls back to its indexed excerpt and is marked so. The judge scores correctness (against the live page), groundedness (against the excerpts), completeness, and citations from 1 to 5 and returns a verdict: correct, partly correct, incorrect, or declined. It also reports whether the docs contain the answer at all, so a retrieval gap is not blamed on the model. Quality (0–100) weights correctness 40%, groundedness 30%, completeness 20%, and citations 10%. Each grade is one extra model call, shown with its cost. A judge can favor its own provider, so cross-check close results with a judge from another provider.

The **Scorecard** charts each answer's quality and plots quality against time to first token (text) or first audio (voice). The Summary tables gain Quality and Verdict columns.

### Outcomes, satisfaction, and human handoff

An outcome is the proxy for value, as in outcome-based pricing: a session that resolved the user's question is what you would pay for. Chat asks **Did this answer your question?** under each answer and **How are we doing?** (Great, Fine, Bad) for the session; Realtime voice shows the session rating. A session is **resolved** when rated great or fine or an answer was marked helpful, **escalated** when the user chose a person or email, **unresolved** when rated bad or the last answer was unhelpful or could not be answered, and **no signal** otherwise.

Chat offers **Talk to a person** or **Send an email** (a `mailto:` carrying the last three questions, answers, and sources) when:

- the model reports that the docs do not cover the question (the `report_docs_gap` tool; when a model does not call it, the answer's wording decides), nothing was retrieved, or the answer failed. A question about another product is reported `out_of_scope` and is not a docs gap;
- the user marks the answer unhelpful or rates the session bad;
- three questions in a row (and every third after) pass without a helpful answer or a great or fine rating;
- the user asks for a person, or the question reads as frustrated (see below).

Realtime voice opens the same card on its own when a caller asks for a person or sounds frustrated, or rates the session bad.

**Try another model** comes before a person when the answer was weak but the docs could answer it. Every model reads the same retrieved passages, so a switch helps with a missed answer, not with a retrieval gap or an upset user. The card leads with **Try Claude Haiku 5.5** (for example) when the user marks the answer not helpful, Live grading marks it incorrect or partly correct although the docs cover the question, the question repeats one of the previous two, or the tone model reads mild frustration. **Talk to a person** stays on the card. An ask for a person, real frustration, a Bad rating, an answer the docs do not cover, or the 3-question streak goes straight to a person. The suggestion (`suggestSwitch` in `src/app/lib/model-switch.ts`) follows the golden-set answer quality ranking (`SWITCH_PREFERENCE`: Claude Haiku 5.5, GPT-5 mini, Gemini 3.5 Flash, GPT-4.1 mini, GPT-5.4 mini, Gemini 2.5 Flash), skips models already tried in the session and any the Gateway refused in it (`plan_restricted`, `model_unavailable`), and lets the resolved rate in Results reorder it once a model has ten graded answers there. The top choices need AI Gateway credits. In Chat the switch asks the same question again with the new model (without the answer that missed) and keeps that model selected. In Realtime voice it hands the question to the new voice model, the same way a spoken "switch to Gemini" does, and voice models may offer a switch out loud but switch only when the caller agrees. Only one switch per question: if the switched answer also misses, the card offers a person.

**Frustration detection** has two layers. A free check in the browser (`scanTone` in `src/app/lib/outcomes.ts`) looks for an explicit ask for a person, profanity (including disguised spellings such as `f*ck`), wording aimed at the assistant ("that's not what I asked", "I give up"), runs of `???` or mostly capitals (typed text only), and a near-repeat of one of the previous two questions. Text inside quotes or backticks is ignored, and "agent" or "human-readable" alone is not a person request. An explicit ask for a person offers one at once. Any other cue sends the question to a small tone model (`POST /api/tone`), which judges what the wording is attached to: "holy shit, that worked" is happy, "this is fucking useless" is frustrated, and sarcasm counts even without profanity. A fixed rule (`toneAction`) turns its reading into an action, so a model change cannot change the behavior on its own. Most questions have no cue and never reach the model. If the model is off, slow (over 8 s) or failing, the browser check decides, and profanity alone never offers a person. After a user dismisses an offer for frustration, mild frustration or a repeated question, those are not offered again for two questions.

**Tell us more**: after a session rating in Chat or Realtime voice, **Tell us more** opens a **Send feedback** dialog. The feedback, rating, and last three questions go to `POST /api/feedback`, the tone model reads the feedback, and the dialog replies with a fixed message: a warm thanks for positive feedback, a thanks for neutral feedback, an apology for mild complaints, or, when the user is frustrated or asks for one, an apology with the **Talk to a person** and email options. If the tone model fails, a Bad rating still offers a person.

**Talk to a person** is always available next to the rating. Signals are stored in this browser for the Results tab and sent to `/api/outcomes` as `zeit.outcome` spans and `[zeit.outcome]` log lines (session id, model, signal, question count; never question or answer text).

## Models

The model registry is [`src/app/lib/models.ts`](src/app/lib/models.ts). To add a Gateway model, append an entry with its AI Gateway id; the UI, API validation, and live checks pick it up. Realtime voice routes live in [`src/app/lib/voice-routes.ts`](src/app/lib/voice-routes.ts).

| Capability | Models |
| --- | --- |
| Reasoning (chat / compare) | `openai/gpt-4.1-mini` (default), `openai/gpt-5-mini`, `openai/gpt-5.4-mini`†, `google/gemini-2.5-flash`, `google/gemini-2.5-flash-lite`, `google/gemini-3.5-flash`†, `spacexai/grok-4.3`†, `spacexai/grok-4.20-non-reasoning`†, `anthropic/claude-haiku-5.5`† |
| Speech-to-text | `openai/gpt-4o-mini-transcribe`, `elevenlabs/scribe-v2`, `google/gemini-3.5-transcribe` |
| Text-to-speech | `openai/tts-1`, `elevenlabs/eleven-flash-v2.5`, `elevenlabs/eleven-v3`, `google/gemini-3.8-flash-tts`†, `spacexai/grok-tts` |
| Realtime voice | `openai/gpt-realtime-2.1`, `google/gemini-3.8-live`, `spacexai/grok-voice-3.0`, `elevenlabs/eleven-realtime-v1-max` (AI Gateway WebSocket); `gpt-realtime-2.1-mini` (direct OpenAI WebRTC) |

† Marked `requiresCredits`. On an AI Gateway team without credits these return HTTP 403 `no_providers_available` (observed 2026-12-02). The app shows them with a **credits** tag and reports a plan error in that model's card only; other models in the same comparison still answer. Add AI Gateway credits to the Vercel team to enable them.

Capabilities differ by provider: ElevenLabs has no reasoning model, and xAI speech-to-text is only offered as a streaming model, so Grok is not in the recorded-utterance STT list.

## Local setup

Use Node.js 24 or newer (eve requires it).

```sh
npm ci
```

Configure server-side variables in an untracked `.env.local`. Never put keys in `NEXT_PUBLIC_*` variables.

| Variable | Purpose |
| --- | --- |
| `ELASTICSEARCH_CAPSTONE_URL` | Elasticsearch HTTPS endpoint that holds the `vercel-docs` index |
| `ELASTICSEARCH_CAPSTONE_API_KEY` | API key that can read `vercel-docs` and use its `semantic_text` inference endpoint |
| `AI_GATEWAY_API_KEY` | AI Gateway key for chat, compare, speech-to-text, and text-to-speech. If unset, `AI_GATEWAY_REALTIME_API_KEY` is used, then Vercel OIDC (`vercel env pull` / deployed functions). The eve chat agent uses only this key or OIDC |
| `AI_GATEWAY_REALTIME_API_KEY` | AI Gateway key used to mint short-lived realtime voice tokens |
| `OPENAI_API_KEY` | OpenAI key for the direct WebRTC realtime route |
| `OPENAI_REALTIME_MODEL` | Optional. Direct realtime model, default `gpt-realtime-2.1-mini` |
| `DEMO_PASSWORD` | Basic-auth password (username `demo`, 16+ characters) protecting model routes |
| `DEMO_PASSWORD_ENABLED` | Optional. `false` makes the app shell and search public |
| `DEMO_ACCESS_BYPASS` | Optional. Exactly `true` turns the demo login off everywhere, including paid model routes |
| `NEXT_PUBLIC_SUPPORT_URL` | Optional. HTTPS page for **Talk to a person**, default `https://vercel.com/help` |
| `NEXT_PUBLIC_SUPPORT_EMAIL` | Optional. Recipient for **Send an email** (also copies the conversation to the clipboard in case no mail app opens); unset replaces it with **Copy conversation for support**, which copies the conversation and opens the support page |
| `NEXT_PUBLIC_SUPPORT_PHONE` | Optional. When set, **Talk to a person** becomes a `tel:` link |
| `TELEMETRY_CAPTURE_FULL_CONTENT` | Optional. `true` records prompts, transcripts, spoken text, and feedback text on spans; off by default |
| `TONE_MODEL` | Optional. Model that reads question and feedback tone, any answering or judge model id; default `openai/gpt-5-mini` |
| `TONE_ANALYSIS` | Optional. `off` skips the tone model; the browser's word and pattern check decides instead |
| `ENABLE_OTEL` | Optional. `false` turns off the server OpenTelemetry SDK. It starts on Vercel, or locally when `OTEL_EXPORTER_OTLP_ENDPOINT` is set |
| `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_EXPORTER_OTLP_HEADERS` | Optional. Also send spans, metrics, and logs to an OTLP collector such as Elastic |
| `METRICS_EVAL_TOKEN` | Optional. Shared secret that lets eval scripts publish scores to `/api/telemetry` |

```sh
npm run dev
```

Open [http://localhost:3000](http://localhost:3000). Microphone features need localhost or HTTPS. `next dev` also starts the eve agent (`withEve` in `next.config.ts`) and forwards `/eve/v1/*` to it; `npx eve info` checks the agent's tools, channel, and hooks.

## API

| Route | Purpose |
| --- | --- |
| `GET /api/docs/search?q=` | Hybrid search (semantic and BM25, weighted 70/30) of `vercel-docs`; returns ranked documents with titles, URLs, and passages |
| `/eve/v1/*` | The eve chat agent: sessions, messages, and the event stream used by the Chat view. The agent's own channel checks the demo login |
| `POST /api/chat` | Compare and the eval scripts. `{ models: string[1..4], messages }` → NDJSON stream: `retrieval`, then per-model `start` / `delta` / `done` (metrics) / `error`, then `end` |
| `POST /api/voice/transcribe` | Multipart `audio` + `model` → transcript with latency |
| `POST /api/voice/speech` | `{ model, voice, text }` → MP3 with `X-Zeit-Model`, `X-Zeit-Voice`, and `X-Zeit-Latency-Ms` headers |
| `POST /api/session`, `POST /api/session/gateway?agent=` | Short-lived realtime credentials (direct OpenAI / AI Gateway) |
| `POST /api/evaluate` | `{ question, answer, kind: "text" \| "voice", model, judge?, documents, reference? }` → grade: verdict, 1–5 scores, 0–100 quality, unsupported claims, missed points, and which sources were checked live. `judge` is any answering model or a judge-only model; `reference: { facts, shouldDecline }` (golden set) adds `factCoverage` |
| `POST /api/outcomes` | `{ sessionId, surface, event: "rating" \| "answer_feedback" \| "escalation" \| "escalation_offer" \| "feedback" \| "switch_offer" \| "model_switch" \| "outcome", value, model, questions }` → 204; records a `zeit.outcome` span. `escalation_offer` carries the reason a person was offered, so offers and escalations give an acceptance rate per reason. `switch_offer` carries the reason another model was offered; `model_switch` carries the new model, with `model` the old one |
| `POST /api/tone` | `{ text, previous?: string[0..2], voice?: boolean }` → `{ action, reason, tone, source }`. Reads one question's tone; skips the model when the local check finds no cue or an explicit person request |
| `POST /api/feedback` | `{ sessionId, surface: "chat" \| "realtime", rating, text, recentQuestions?: string[0..3] }` → `{ action, reason, reply: { title, text }, tone, source }`; records a `zeit.feedback` span with the tone (text only with `TELEMETRY_CAPTURE_FULL_CONTENT=true`) |
| `POST /api/telemetry` | Browser telemetry: realtime turn traces, metric samples, and tool calls → spans and custom metrics. Also accepts eval scores with `METRICS_EVAL_TOKEN` |
| `POST /api/task-results` | Saves one task snapshot (mode, model, outcome, timings; no conversation text) to `zeit-docs-task-results` → 204 |
| `GET /api/admin/dashboard?days=7\|14\|30` | Aggregates for the Dashboard view from `zeit-docs-dashboard` |
| `POST /api/admin/task-results` | Paged task report for the Task outcomes view |

Every response is `Cache-Control: private, no-store`. The demo login always guards the session, chat, voice, evaluate, outcomes, feedback, tone, task-results, and telemetry routes. `/api/docs/search` and `/api/admin/*` are guarded only while `DEMO_PASSWORD_ENABLED` is not `false`.

Every model call, including each grade (`operation: evaluation`, with verdict and score), logs a `[zeit.usage]` JSON line (operation, model, latency, tokens, cost, resolved provider) and a `zeit.*` summary span. Chat, transcription, and speech calls are also traced by the AI SDK `@ai-sdk/otel` integration registered in `src/instrumentation.ts` (GenAI semantic-convention spans with usage, audio sizes, and Gateway provider metadata). Prompts, transcripts, and spoken text are recorded on spans only when `TELEMETRY_CAPTURE_FULL_CONTENT=true`. Realtime voice sessions run in the browser, outside the AI SDK telemetry layer. The browser reports each response turn and the session's end to `/api/telemetry`, which emits spans in the same shape: `invoke_agent {model}` > `step {n}` > `chat {model}` and `execute_tool {name}`, with time to first chunk, usage, and finish reasons. Only timings, ids, token counts, and tool names are sent. The NodeSDK registers the `@ai-sdk/otel` `OpenTelemetryIdGenerator` so turns from separate requests join one trace per voice session. Each turn also carries `gen_ai.conversation.id`. Errors are mapped to `plan_restricted`, `rate_limited`, `timeout`, `unauthorized`, `model_unavailable`, `bad_request`, or `upstream_error` with a user-safe message.

## Vercel custom metrics

Open **Observability → Custom Metrics** after the deployment has handled traffic, or run `vercel metrics schema` from the linked project. Use p50/p95 for durations and the mean of the 0/1 samples for rates. Check sample counts, and filter by mode, model, outcome, or transport before comparing.

| Metrics | Measurement source |
| --- | --- |
| `gateway.duration_ms`, `gateway.ttft_ms`, `gateway.error_rate`, `gateway.fallback_rate` | AI SDK call boundaries in chat, grading, transcription, and speech. The fallback rate uses responses carrying Gateway attempt data. |
| `retrieval.duration_ms`, `retrieval.search_took_ms`, `retrieval.search_overhead_ms`, `retrieval.error_rate`, `retrieval.empty_context_rate` | One sample per shared `vercel-docs` lookup. Search overhead is the app's Elasticsearch client elapsed time minus the response's `took`. |
| `voice.stt_ms`, `voice.stt_realtime_factor`, `voice.tts_ms` | Pipeline STT and TTS calls. The real-time factor uses the input WAV duration or the duration reported by the provider. |
| `voice.realtime_connect_ms`, `voice.realtime_connect_error_rate`, `voice.realtime_first_audio_ms`, `voice.playback_start_delay_ms`, `voice.realtime_tool_ms` | Browser connection, audio, and tool events. Raw audio arrival is available on Gateway WebSocket. Direct WebRTC uses observed playback, so first audio arrival and the arrival-to-playback gap are absent on that route. |
| `zeit.voice_switch.success`, `zeit.voice_switch.failure`, `zeit.voice_switch.first_audio_ms` | Sum the 0/1 outcomes for switches attempted while connected. Group by `from_model` or `to_model`. First-audio latency is sampled separately when the new voice produces audio. |
| `turn.first_response_ms`, `turn.completion_ms`, `turn.success_rate`, `turn.cancel_rate` | Text uses the browser's next paint opportunity. Audio uses playback start and drain. Compare records voice generation and playback under separate modes. Cancellations have their own rate and are excluded from the success rate. |

Browser events reuse `/api/telemetry`. Metric samples carry timings and bounded labels. Use the existing traces for individual requests and realtime tool calls.

**Admin → Dashboard** charts retrieval p95, first-response p95, turn success, and Gateway errors over 7, 14, or 30 UTC days. The server saves these four existing signals and the latest outcome for each chat or realtime session in `zeit-docs-dashboard`, scoped to the current deployment environment. The existing Elasticsearch key needs read and document write access to that index. If the key cannot create indices, create `zeit-docs-dashboard` once with an admin key and collection writes to it. Collection starts when the dashboard code is deployed. The report endpoint returns aggregate values only.

The pilot scorecard reads Recall@10 from the saved retrieval eval. Text and voice targets use typed Chat and spoken Realtime samples. Self-service resolution divides resolved sessions by those with an outcome and reports no-signal coverage separately. Cost uses the saved answer eval or graded answers in this browser. The baseline is the starting model (`DEFAULT_REASONING_MODEL`), only Claude Opus 5.5 grades count, and you choose the candidate.

The labeled retrieval eval uses [scripts/vercel-docs-eval.json](scripts/vercel-docs-eval.json). Run the current ranking variant with `node --env-file=.env.local scripts/vercel-docs-eval.mjs --variants linear_70`. Hit@10 and MRR@10 use the queries with at least one expected page present, with incomplete or failed searches counted as misses. Index coverage and the search error rate are published alongside the scores.

For STT word error rate, run `node scripts/voice-wer-eval.mjs <labeled-transcripts.json>` on records with `model`, `reference`, and `hypothesis` strings. Each model's rate is total word edits divided by total reference words. Add `--metrics-url <app-url>` to either eval command to publish numeric scores. Publishing requires the same `METRICS_EVAL_TOKEN` in the script environment and target app, plus `DEMO_PASSWORD` when demo access is gated.

### Offline evals

Four suites with fixed inputs and known answers, for checking a retrieval, prompt, or model change before it ships. Add `--save` to write the run to `src/evals/results/<suite>.json`; the **Admin → Evals** tab renders those committed snapshots. The answer, WER, and tone suites call a running app (`--app-url`, default `http://localhost:3000`), so they exercise the same routes users hit; set `DEMO_PASSWORD` when demo access is gated.

| Suite | Command | Measures |
| --- | --- | --- |
| Chat agent | `npm run eval` | [evals/chat-continuity.eval.ts](evals/chat-continuity.eval.ts) checks that a continued session starts from the earlier session's answered questions only (no model credentials needed). The same 25 golden questions run against the eve agent ([evals/golden.eval.ts](evals/golden.eval.ts)): the turn succeeds, `search_docs` is called, the expected page is retrieved (soft score), and an LLM judge checks the reference facts or the decline. Soft scores also check that answerable questions get no docs-gap report and the out-of-scope declines are reported `out_of_scope`. [evals/docs-gap.eval.ts](evals/docs-gap.eval.ts) requires a `report_docs_gap` call with the right reason for a Vercel question the docs do not answer and for an ask for a person. `EVAL_MODEL=<model id>` picks the answering model. Needs AI Gateway and Elasticsearch credentials; `eve eval --strict` fails on judge scores under 0.7. |
| Retrieval | `node --env-file=.env.local scripts/vercel-docs-eval.mjs --save` | Recall@1/5/10 and MRR for 9 search strategies over 50 labeled questions ([scripts/vercel-docs-eval.json](scripts/vercel-docs-eval.json)). Needs Elasticsearch credentials only. |
| Answer quality | `node --env-file=.env.local scripts/answer-golden-eval.mjs --models openai/gpt-4.1-mini,google/gemini-2.5-flash --save` | 25 golden questions ([scripts/answer-golden.json](scripts/answer-golden.json)) with reference facts taken from the live docs, a follow-up turn, and four questions the docs do not answer. Each answer is graded by every `--judges` model (default GPT-5 mini and Claude Opus 5.5) against the live pages and the reference facts: mean quality, correct rate, reference-fact coverage, declines when it should, false declines, retrieval hit rate, and judge agreement. The saved run feeds the Evals tab and the admin **Cost per correct answer** KPI, which `npm run eval` does not produce: it gates one model per run instead of comparing models and judges. |
| Speech-to-text | `node --env-file=.env.local scripts/voice-wer-eval.mjs --synthesize --save` | Speaks each utterance in [scripts/voice-wer-references.json](scripts/voice-wer-references.json) with every `--voices` speech model, transcribes it with every `--stt` model, and reports WER, exact-match rate, and domain-term recall per model and voice. `--samples-out` keeps the labeled transcripts. Synthetic speech is clean, so its WER is a floor; add an `audio` path to a reference to use a real recording. |
| Tone | `node --env-file=.env.local scripts/tone-eval.mjs` | Sends 36 labeled questions and feedback messages ([scripts/tone-labels.json](scripts/tone-labels.json)) through `/api/tone` and `/api/feedback` on a running app and reports precision and recall for offering a person, and which layer decided each line. Paid: each feedback line and each question with a cue is one tone-model call. Prints only (no `--save`). |

Larger judges (GPT-5.5, Claude Opus 5.5) are judge-only: they appear in Compare's judge picker but not as answering models. They need AI Gateway credits.

## Validation

```sh
npm run lint
```

```sh
npm test
```

```sh
npm run build
```

Unit tests (`tests/*.test.cjs`, Node's built-in runner) mock AI Gateway, OpenAI, and Elasticsearch. They cover the demo access gate, credential minting for both voice routes, the realtime response coordinator (interruptions, parallel tool calls, one continuation per turn), the WebRTC microphone gate and playback drain, Gateway transport replay and errors, retrieval request shape and failures, per-model error isolation in chat, eve chat event handling (turn usage, cost, error classification, citations), outcome and task-result rules, and telemetry redaction. For live checks against a running server or deployment:

```sh
node --env-file=.env.local scripts/check-demo.mjs https://vercel-docs-voice-agent.vercel.app --models
```

The checker covers the homepage, the eve agent's `/eve/v1/health`, a realtime token, two `vercel-docs` searches, and, with `--models`, every registered chat, speech, and transcription model. Models marked `requiresCredits` that return `plan_restricted` are reported as `GATED` rather than failures.

Check every AI Gateway realtime voice model end to end (token → WebSocket → typed question → `searchVercelDocs` tool call → spoken answer with transcript):

```sh
node scripts/check-realtime.mjs https://vercel-docs-voice-agent.vercel.app
```

Neither script uses a microphone. To check capture and playback, open `/realtime` in a browser, select **Connect**, and ask “How do I configure provider fallbacks in AI Gateway?”. Local Gateway realtime sessions need `AI_GATEWAY_REALTIME_API_KEY` (or `AI_GATEWAY_API_KEY`) in `.env.local`. Without one, `/api/session/gateway` returns 503 and only the direct OpenAI route connects.

## Deployment

The Vercel project `vercel-docs-voice-agent` deploys `main` to production at <https://vercel-docs-voice-agent.vercel.app>. Set the variables above per environment; `NEXT_PUBLIC_*` values need a rebuild. A Vercel **Ready** state means the build succeeded, not that model or Elasticsearch calls work. Run the live checker after each deploy.

The `vercel-docs` index is built from Vercel's `llms-full.txt`; the app only reads it. An eve schedule (`agent/schedules/rebuild-docs-index.ts`) rebuilds it every Monday at 08:00 UTC on production, as a workflow with retried steps. Each build goes into a new `vercel-docs-build-<timestamp>` index, and `vercel-docs` is an alias that moves to it only after its checks pass. To rebuild by hand, run `node --env-file=.env.local scripts/vercel-docs-index.mjs index`, and to start the scheduled run now, `vercel schedules invoke <name>`. eve names the schedule `eve.` followed by `rebuild-docs-index`, possibly with the agent's name in between, so check the exact name in the Vercel project's schedules first. See [the design decision](docs/design-decisions.md#rebuild-the-docs-index-on-an-eve-schedule-as-a-workflow-2026-12-08).

**Caching and ISR:** `/realtime`, `/chat`, and `/admin` are static shells but served `private, no-store` so the demo login cannot be bypassed by a CDN copy; `/` only redirects, and every API response is per user or carries a 60-second credential. ISR would only regenerate identical HTML. Model providers already cache the repeated prompt prefix (`gen_ai.usage.cached_tokens`). The candidate is caching retrieval results with `use cache` + `cacheTag`; see [docs/architecture.md](docs/architecture.md#caching-and-isr).

See [architecture](docs/architecture.md) for the request flows.
