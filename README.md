# Zeit Docs — compare AI models on the Vercel docs

Zeit Docs is a model-agnostic experimentation app. Every model answers from the same knowledge source: the existing `vercel-docs` Elasticsearch index (2,089 Vercel documentation pages). Swap reasoning, speech-to-text, text-to-speech, and realtime voice models without touching retrieval, then compare them side by side on identical context.

All model traffic goes through [Vercel AI Gateway](https://vercel.com/docs/ai-gateway) except the optional direct OpenAI Realtime route. Credentials stay on the server.

## What you can do

| View | What it does |
| --- | --- |
| **Chat** | Pick any registered reasoning model. Each question searches `vercel-docs` once, then the model streams an answer with `[n]` citations linked to the source pages. Every answer shows time to first token, total time, tokens, cost, retrieval time, and the provider that served it. Speak a question (record → speech-to-text → answer) and play answers through any speech model. |
| **Compare** | Pick up to four models. Retrieval runs once and every model receives the identical system prompt, passages, and token limit, concurrently. Answers appear side by side with a summary table that highlights the best latency and cost. A spoken question is transcribed by every speech-to-text model, so you can compare transcripts of the same recording. Text answers are read by the same speech model and voice. Add up to four **voice models** (GPT Realtime, Gemini Live, Grok Voice, ElevenLabs via AI Gateway): each gets the same retrieved passages and answers in its own voice, with time to first audio, total time, and answer length. A spoken question is sent to every voice model as the same recording. |
| **Realtime voice** | Native speech-to-speech sessions (OpenAI, Gemini, Grok, ElevenLabs via AI Gateway, plus direct OpenAI WebRTC). Each realtime model calls the same `searchVercelDocs` tool against the same index. When it cannot answer, or a question stays unresolved, the voice agent offers a person and points to **Talk to a person** below the conversation. |
| **Results** | Results across runs, kept in this browser. **Answer quality**: median quality, resolved rate (share graded correct), median time to first response, and cost per resolved answer for every model, with charts and CSV export. **Session outcomes**: resolved, escalated, unresolved, or no signal per model, plus session ratings. Also a short guide to picking a model. |

Realtime voice is the landing view. Deep links: `/?view=chat`, `/?view=compare`, `/?view=results`.

### Grading answers against the Vercel docs

With **Grading** on in Compare (default), every finished text and voice answer goes to a judge model (default GPT-5 mini; any reasoning model can judge). The judge reads the question, the passages the model was given, the answer, and the **current** page for each source, fetched as Markdown from `https://vercel.com/docs/<page>.md`. Only `vercel.com/docs` URLs are fetched; a page that cannot be fetched falls back to its indexed excerpt and is marked so. The judge scores correctness (against the live page), groundedness (against the excerpts), completeness, and citations from 1 to 5 and returns a verdict: correct, partly correct, incorrect, or declined. It also reports whether the docs contain the answer at all, so a retrieval gap is not blamed on the model. Quality (0–100) weights correctness 40%, groundedness 30%, completeness 20%, and citations 10%. Each grade is one extra model call, shown with its cost. A judge can favor its own provider, so cross-check close results with a judge from another provider.

The **Scorecard** charts each answer's quality and plots quality against time to first token (text) or first audio (voice). The Summary tables gain Quality and Verdict columns.

### Outcomes, satisfaction, and human handoff

An outcome is the proxy for value, as in outcome-based pricing: a session that resolved the user's question is what you would pay for. Chat asks **Did this answer your question?** under each answer and **How are we doing?** (Great, Fine, Bad) for the session; Realtime voice shows the session rating. A session is **resolved** when rated great or fine or an answer was marked helpful, **escalated** when the user chose a person or email, **unresolved** when rated bad or the last answer was unhelpful or could not be answered, and **no signal** otherwise.

Chat offers **Talk to a person** or **Send an email** (a `mailto:` carrying the last three questions, answers, and sources) when:

- the answer says the docs do not cover the question, nothing was retrieved, or the answer failed;
- the user marks the answer unhelpful or rates the session bad;
- three questions in a row (and every third after) pass without a helpful answer or a great or fine rating.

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

Use Node.js 22 or newer.

```sh
npm ci
```

Configure server-side variables in an untracked `.env.local`. Never put keys in `NEXT_PUBLIC_*` variables.

| Variable | Purpose |
| --- | --- |
| `ELASTICSEARCH_CAPSTONE_URL` | Elasticsearch HTTPS endpoint that holds the `vercel-docs` index |
| `ELASTICSEARCH_CAPSTONE_API_KEY` | API key that can read `vercel-docs` and use its `semantic_text` inference endpoint |
| `AI_GATEWAY_API_KEY` | AI Gateway key for chat, compare, speech-to-text, and text-to-speech. If unset, `AI_GATEWAY_REALTIME_API_KEY` is used, then Vercel OIDC (`vercel env pull` / deployed functions) |
| `AI_GATEWAY_REALTIME_API_KEY` | AI Gateway key used to mint short-lived realtime voice tokens |
| `OPENAI_API_KEY` | OpenAI key for the direct WebRTC realtime route |
| `OPENAI_REALTIME_MODEL` | Optional. Direct realtime model, default `gpt-realtime-2.1-mini` |
| `DEMO_PASSWORD` | Basic-auth password (username `demo`, 16+ characters) protecting model routes |
| `DEMO_PASSWORD_ENABLED` | Optional. `false` makes the app shell and search public |
| `DEMO_ACCESS_BYPASS` | Optional. Exactly `true` turns the demo login off everywhere, including paid model routes |
| `NEXT_PUBLIC_SUPPORT_URL` | Optional. HTTPS page for **Talk to a person**, default `https://vercel.com/help` |
| `NEXT_PUBLIC_SUPPORT_EMAIL` | Optional. Recipient for **Send an email**; unset leaves the recipient blank in the user's mail app |
| `NEXT_PUBLIC_SUPPORT_PHONE` | Optional. When set, **Talk to a person** becomes a `tel:` link |

```sh
npm run dev
```

Open [http://localhost:3000](http://localhost:3000). Microphone features need localhost or HTTPS.

## API

| Route | Purpose |
| --- | --- |
| `GET /api/docs/search?q=` | Hybrid (BM25 + semantic, RRF) search of `vercel-docs`; returns ranked documents with titles, URLs, and passages |
| `POST /api/chat` | `{ models: string[1..4], messages }` → NDJSON stream: `retrieval`, then per-model `start` / `delta` / `done` (metrics) / `error`, then `end` |
| `POST /api/voice/transcribe` | Multipart `audio` + `model` → transcript with latency |
| `POST /api/voice/speech` | `{ model, voice, text }` → MP3 with `X-Zeit-Model`, `X-Zeit-Voice`, and `X-Zeit-Latency-Ms` headers |
| `POST /api/session`, `POST /api/session/gateway?agent=` | Short-lived realtime credentials (direct OpenAI / AI Gateway) |
| `POST /api/evaluate` | `{ question, answer, kind: "text" \| "voice", model, judge?, documents }` → grade: verdict, 1–5 scores, 0–100 quality, unsupported claims, missed points, and which sources were checked live |
| `POST /api/outcomes` | `{ sessionId, surface, event: "rating" \| "answer_feedback" \| "escalation" \| "outcome", value, model, questions }` → 204; records a `zeit.outcome` span |

Every model call, including each grade (`operation: evaluation`, with verdict and score), logs a `[zeit.usage]` JSON line (operation, model, latency, tokens, cost, resolved provider) and a `zeit.*` summary span. Chat, transcription, and speech calls are also traced by the AI SDK `@ai-sdk/otel` integration registered in `src/instrumentation.ts` (GenAI semantic-convention spans with usage, audio sizes, and Gateway provider metadata). Prompts, transcripts, and spoken text are recorded on spans only when `TELEMETRY_CAPTURE_FULL_CONTENT=true`. Realtime voice sessions run in the browser, outside the AI SDK telemetry layer. The browser reports each response turn and the session's end to `/api/telemetry`, which emits spans in the same shape: `invoke_agent {model}` > `step {n}` > `chat {model}` and `execute_tool {name}`, with time to first chunk, usage, and finish reasons. Only timings, ids, token counts, and tool names are sent. The NodeSDK registers the `@ai-sdk/otel` `OpenTelemetryIdGenerator` so turns from separate requests join one trace per voice session; without it (for example the EDOT `--require` build), each turn is its own trace, correlated by `gen_ai.conversation.id`. Errors are mapped to `plan_restricted`, `rate_limited`, `timeout`, `unauthorized`, `model_unavailable`, `bad_request`, or `upstream_error` with a user-safe message.

## Validation

```sh
npm run lint
```

```sh
node --test tests/*.test.cjs
```

```sh
npm run build
```

Unit tests mock AI Gateway and Elasticsearch. They cover retrieval request shape, retrieve-once fan-out, per-model error isolation, voice validation, realtime transport, answer grading, outcome and escalation rules, and access control. For live checks against a running server or deployment:

```sh
node --env-file=.env.local scripts/check-demo.mjs https://vercel-docs-voice-agent.vercel.app --models
```

The checker covers the homepage, a realtime token, two `vercel-docs` searches, and, with `--models`, every registered chat, speech, and transcription model. Models marked `requiresCredits` that return `plan_restricted` are reported as `GATED` rather than failures.

Check every AI Gateway realtime voice model end to end (token → WebSocket → typed question → `searchVercelDocs` tool call → spoken answer with transcript):

```sh
node scripts/check-realtime.mjs https://vercel-docs-voice-agent.vercel.app
```

Neither script uses a microphone. To check capture and playback, open **Realtime voice** in a browser, select **Connect**, and ask “How do I configure provider fallbacks in AI Gateway?”. Local Gateway realtime sessions need `AI_GATEWAY_REALTIME_API_KEY` (or `AI_GATEWAY_API_KEY`) in `.env.local`. Without one, `/api/session/gateway` returns 503 and only the direct OpenAI route connects.

## Deployment

The Vercel project `vercel-docs-voice-agent` deploys `main` to production at <https://vercel-docs-voice-agent.vercel.app>. Set the variables above per environment; `NEXT_PUBLIC_*` values need a rebuild. A Vercel **Ready** state means the build succeeded, not that model or Elasticsearch calls work. Run the live checker after each deploy.

See [architecture](architecture.md) for the request flows.
