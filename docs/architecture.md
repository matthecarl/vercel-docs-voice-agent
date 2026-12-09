# Zeit Docs architecture

One knowledge source, many models. Retrieval is fixed: the `vercel-docs` Elasticsearch index, queried with one hybrid (semantic + BM25) search. Only the model layer changes. Models are listed in a registry and called through Vercel AI Gateway, except the direct OpenAI WebRTC voice route.

Next.js 16 App Router on Vercel Functions (Node.js runtime). `/realtime`, `/chat`, and `/admin` share one layout (`src/app/(views)/layout.tsx`) that renders the client app (`src/app/App.tsx`); `/` redirects to `/realtime`, and older `/?view=` links redirect to the matching route. Server-side code is route handlers under `src/app/api`, plus one [eve](https://eve.dev) agent under `agent/` for text chat. `withEve` in `next.config.ts` builds the agent as its own service and forwards `/eve/v1/*` to it.

## Realtime voice (the landing view)

The browser talks to the voice model directly. The server only mints a short-lived credential and answers the model's search tool calls.

```mermaid
sequenceDiagram
  participant B as Browser (RealtimeView)
  participant S as /api/session or /api/session/gateway
  participant M as Realtime model (AI Gateway WebSocket or OpenAI WebRTC)
  participant D as /api/docs/search
  participant E as Elasticsearch vercel-docs
  participant T as /api/telemetry
  B->>S: request credential (demo login required)
  S-->>B: credential valid 60 s
  B->>M: connect, stream microphone audio
  M-->>B: function call searchVercelDocs(query)
  B->>D: GET ?q=query
  D->>E: hybrid linear retriever, top 10
  E-->>D: ranked pages + passages
  D-->>B: documents
  B->>M: function output, then one response.create
  M-->>B: spoken answer + transcript
  B->>T: turn timings, token counts, tool names (no audio, no text by default)
```

Two transports, chosen per voice route in `src/app/lib/voice-routes.ts`:

| Route | Credential | Transport | Models |
| --- | --- | --- | --- |
| AI Gateway | `POST /api/session/gateway?agent=` mints a model-bound token with `gateway.experimental_realtime.getToken` (`expiresAfterSeconds: 60`) | WebSocket, `src/app/hooks/gatewayRealtimeTransport.ts` (AI SDK `experimental_realtime` session, which captures the microphone and plays audio). | `openai/gpt-realtime-2.1`, `google/gemini-3.8-live`, `spacexai/grok-voice-3.0`, `elevenlabs/eleven-realtime-v1-max` |
| Direct OpenAI | `POST /api/session` creates an OpenAI client secret (`expires_after: 60 s`) | WebRTC, `src/app/lib/realtimeConnection.ts`. A microphone-gate AudioWorklet (`public/zeit-microphone.worklet.js`, wrapped by `src/app/lib/webrtcMicrophoneGate.ts`) holds caller speech while a reply is playing and replays it in order. | `gpt-realtime-2.1-mini` (`OPENAI_REALTIME_MODEL`) |

How one turn works in code:

1. `src/app/components/zeit/RealtimeView.tsx` renders `Main` (session strip, transcript, events pane) and drives `useRealtimeConnection`.
2. `src/app/hooks/useRealtimeConnection.ts` fetches the credential, opens the transport, sends the session config (instructions and the AI SDK tools from `src/app/agentConfigs/zeitDocs.ts`, as JSON from `realtimeToolDefinitions` in `src/app/lib/realtimeTools.ts`), and routes every server event to `useHandleServerEvent`.
3. `src/app/hooks/useHandleServerEvent.ts` builds the transcript, runs tool calls (`runRealtimeTool` checks the arguments against the tool's schema, then its `execute` runs: `searchVercelDocsUtil` in `src/app/agentConfigs/utility.ts` → `/api/docs/search`), and records one `tool_call` telemetry event per call.
4. `src/app/lib/realtimeResponseCoordinator.ts` serializes `response.create` and `response.cancel`: parallel tool calls finish before exactly one continuation, interruptions wait for the cancelled response to complete, and queued speech is replayed once.
5. `src/app/lib/realtimeTrace.ts` collects per-turn timings and usage. `src/app/lib/client-telemetry.ts` posts them to `/api/telemetry`, and `src/app/lib/server/realtime-trace.ts` turns them into OpenTelemetry spans: `invoke_agent {model}` > `step {n}` > `chat {model}` / `execute_tool {name}`.

Leaving `/realtime` unmounts the view and closes the session. The demo password gate always applies to `/api/session*` and `/api/telemetry`, even when the rest of the app is public.

## Text chat (eve agent)

The Chat view talks to a durable eve agent instead of a route handler. The agent owns the conversation, so the browser sends only the new question.

```mermaid
sequenceDiagram
  participant B as Browser (ChatView, useEveAgent)
  participant C as eve channel (agent/channels/eve.ts)
  participant A as eve agent (model from the registry)
  participant T as search_docs tool
  participant E as Elasticsearch vercel-docs
  B->>C: POST /eve/v1 message, clientContext { model }
  C->>C: demo login, validate model, pin it to the session
  C->>A: turn (client context dropped)
  A->>T: search_docs(query)
  T->>E: hybrid linear retriever, top 10
  E-->>T: ranked pages + passages
  T-->>A: numbered excerpts
  A-->>B: streamed answer with [n] citations, usage and cost events
```

| Piece | File | What it does |
| --- | --- | --- |
| Agent | `agent/agent.ts` | `defineDynamic` reads the session's pinned model and returns its id and provider options from `src/app/lib/models.ts`. eve's default tools and its built-in `tool` capability are off, so the only capabilities are `search_docs` and `report_docs_gap`. |
| Instructions | `agent/instructions.ts` | Persona and grounding rules shared with `/api/chat` (`src/app/lib/docs-instructions.ts`), plus when to search. |
| Tool | `agent/tools/search_docs.ts` | Calls `retrieveVercelDocs`, keeps the full documents for the browser's source list, and gives the model only the numbered excerpts (`toModelOutput`). |
| Docs-gap report | `agent/tools/report_docs_gap.ts` | Its input schema, `docsGapInput` in `src/app/lib/outcomes.ts`, is shared with the voice tool. The model records why it cannot answer (`not_in_docs`, `asked_for_person`, `out_of_scope`) before it replies. Hidden from activity (`label: false`); it contacts no one. `turnAnswer` in `src/app/lib/client/eve-chat.ts` reads the call, and Chat's handoff rules decide what to offer. Every `search_docs` result ends with a reminder to call it. |
| Channel | `agent/channels/eve.ts` | The same demo Basic-auth check as `src/proxy.ts` (`src/app/lib/demo-access.ts`), cross-origin rejection against the forwarded host, `localDev()` for `eve eval`, and model validation. The proxy skips `/eve/` so the agent sees the `Authorization` header. |
| Continuity | `agent/lib/prior-history.ts` | A new session's first message may name the session it continues (`continueFrom`). The channel reads that session with `sessions.attach()` and `transcriptOf()`, checks that the same principal started it, and seeds the answered questions and replies as `history`. Chat uses it after a failed model call ends a session and for **Try another model**, so the failed attempt is not in the model's history. |
| Hook | `agent/hooks/gateway-usage.ts` | Per model call: `gateway.*` custom metrics and `[zeit.usage]` log lines with latency, tokens, and cost. |
| Browser | `src/app/components/zeit/ChatView.tsx`, `src/app/lib/client/eve-chat.ts` | `useEveAgent` streams messages. A small reducer maps eve events (delivery → turn, usage, settled outcome) to the per-answer metrics, sources, and error messages the view already showed. |
| Evals | `evals/golden.eval.ts`, `evals/docs-gap.eval.ts`, `evals/chat-continuity.eval.ts` | The golden set run through the agent with `eve eval` (no docs-gap report on answerable questions, `out_of_scope` on the declines), the docs-gap reports, and the seeded-history check. |

All demo users share one eve principal, so anyone with the demo password can open a session whose id they know. Session ids are random and only held by the browser that made them.

## Grounded comparison (Admin)

```mermaid
flowchart LR
  Browser[Browser: Compare]
  subgraph Vercel Functions
    Chat["/api/chat"]
    Retrieval[retrieveVercelDocs]
  end
  Elastic[(Elasticsearch: vercel-docs)]
  Gateway[AI Gateway]
  Models[OpenAI · Gemini · Grok · Claude · …]
  Browser -->|question + selected models| Chat
  Chat --> Retrieval
  Retrieval <-->|linear retriever: 0.7 semantic + 0.3 BM25| Elastic
  Chat -->|same system prompt + passages, in parallel| Gateway
  Gateway --> Models
  Chat -->|NDJSON: retrieval, deltas, metrics per model| Browser
```

- Retrieval (`src/app/lib/server/retrieval.ts`) runs once per request: an Elasticsearch `linear` retriever over a `semantic` query (weight 0.7) and a `multi_match` BM25 query (weight 0.3), each min-max normalized, `rank_window_size` 50, top 10 documents (`RETRIEVAL_SIZE`) with highlighted passages. Short follow-ups reuse the previous question's topic. The same numbered excerpts go into every model's system prompt (`src/app/lib/server/grounding.ts`), so a comparison varies only the model.
- Each model is an AI SDK `ToolLoopAgent` (`answerAgent` in `src/app/api/chat/route.ts`): the shared excerpts as instructions, no tools, `stopWhen: isStepCount(1)`, `maxOutputTokens: 1500`, and `timeout: { totalMs: 90_000 }`. Grading and tone are one structured call each, so they stay on `generateText` with `Output.object`.
- Each model streams independently. One model's failure (for example `plan_restricted` on a team without AI Gateway credits) is reported in its own card and does not stop the others.
- Pipeline voice in Chat and Compare: browser recording → 16 kHz WAV → `/api/voice/transcribe` (Gateway STT) → grounded answer (the eve agent in Chat, `/api/chat` in Compare) → `/api/voice/speech` (Gateway TTS).
- Grading (`/api/evaluate`, `src/app/lib/server/evaluation.ts`): a judge model scores each answer against the passages and the live `vercel.com/docs/<page>.md`.

## Measurement

| Signal | Written by | Stored in |
| --- | --- | --- |
| GenAI spans for Compare chat, STT, TTS, grading | AI SDK `@ai-sdk/otel`, registered in `src/instrumentation.ts` | Vercel tracing; OTLP endpoint if `OTEL_EXPORTER_OTLP_ENDPOINT` is set (`src/instrumentation.node.ts`) |
| eve chat spans (`invoke_agent` > `chat` > `execute_tool`) | eve runtime | Vercel tracing |
| Realtime voice spans | Browser → `/api/telemetry` → `src/app/lib/server/realtime-trace.ts` | Same |
| `[zeit.usage]` log lines, `zeit.*` spans | `src/app/lib/server/gateway.ts` | Vercel logs and tracing |
| Custom metrics (`gateway.*`, `retrieval.*`, `voice.*`, `turn.*`) | `src/app/lib/server/metrics.ts`, browser samples via `/api/telemetry` | Vercel Observability → Custom Metrics |
| Dashboard series and session outcomes | `src/app/lib/server/dashboard-store.ts` | Elasticsearch `zeit-docs-dashboard`, read by `/api/admin/dashboard` |
| Task outcomes (did the user say it solved their task) | Browser → `/api/task-results` | Elasticsearch `zeit-docs-task-results`, read by `/api/admin/task-results` |
| Session outcome events | Browser → `/api/outcomes` | `zeit.outcome` spans and log lines |
| Chat agent evals | `npm run eval` (`eve eval`) | `.eve/` run artifacts (untracked) |
| Offline eval snapshots | `scripts/*-eval.mjs --save` | `src/evals/results/*.json` (committed), rendered by the Evals view |

Telemetry never carries audio. Prompts, transcripts and spoken text are recorded only when `TELEMETRY_CAPTURE_FULL_CONTENT=true`; credentials are redacted (`src/app/lib/telemetry-safety.ts`).

## Caching and ISR

Short answer: there is nothing for ISR to regenerate, and response caching is off on purpose. The cache worth adding is retrieval results. The cheapest win, prompt caching, already happens at the model provider.

| Layer | Today | Why |
| --- | --- | --- |
| Pages `/realtime`, `/chat`, `/admin` | Prerendered at build (`○` in `next build` output). Served with `Cache-Control: private, no-store` by `src/proxy.ts`. `/` is a dynamic redirect. | The pages are a client app with no server data, so they are already static. ISR would regenerate identical HTML. `no-store` stops a shared CDN copy from bypassing the demo password. |
| Build assets `/_next/static/*` | Immutable, cached by the Vercel CDN and the browser. | The proxy matcher skips them, so they keep Next.js's long-lived cache headers. |
| API routes `/api/*` | Dynamic (`ƒ`), `private, no-store`. | Every response is per user, per question, paid, or carries a short-lived credential. |
| Realtime credentials | Never cached; they expire after 60 s. | A cached token would let one caller reuse another's session. |
| Retrieval (`retrieveVercelDocs`) | Not cached: one Elasticsearch query per question. | Candidate, see below. |
| Model prompt prefix | Cached by the provider automatically. Realtime usage reports `cached_tokens`, recorded as `gen_ai.usage.cached_tokens`. | Instructions and tool definitions are identical on every turn, so repeat turns bill the cached input rate. |

Options, in order of value:

1. **Cache retrieval by normalized query** with `use cache` + `cacheLife("hours")` + `cacheTag("vercel-docs")`, and call `revalidateTag("vercel-docs")` after `scripts/vercel-docs-index.mjs` reindexes. This needs `cacheComponents: true` in `next.config.ts` (a repo-wide rendering-model change) or the older `unstable_cache`. Hit rate is the open question: spoken questions rarely repeat word for word, but the suggested questions do. Check `retrieval.duration_ms` sample counts per query first. The default in-memory cache is per function instance; `use cache: remote` is shared across instances, at the cost of a network round trip.
2. **Cache the admin dashboard aggregate** (`/api/admin/dashboard?days=`) for a minute. Low traffic, so low value.
3. **Let the CDN cache the page shells** only if the demo gate is turned off for good (`DEMO_ACCESS_BYPASS=true`). The proxy still runs on every request, so this saves only a small HTML response.

## Code map

| Concern | Location |
| --- | --- |
| Page shell and views | `src/app/page.tsx` (redirect), `src/app/(views)/*`, `src/app/App.tsx`, `src/app/components/Header.tsx`, `src/app/components/zeit/*View.tsx` |
| Realtime voice UI | `src/app/components/zeit/RealtimeView.tsx`, `src/app/components/{Main,Transcript,Events,AudioDancerComponent}.tsx`, `src/app/components/BottomToolbar.tsx` (push-to-talk), `src/app/hooks/useAgentSelection.ts` (voice profile picker), `src/app/contexts/*` |
| Realtime voice engine | `src/app/hooks/useRealtimeConnection.ts`, `src/app/hooks/useHandleServerEvent.ts`, `src/app/hooks/gatewayRealtimeTransport.ts`, `src/app/lib/realtimeConnection.ts`, `src/app/lib/webrtcMicrophoneGate.ts`, `src/app/lib/realtimeResponseCoordinator.ts` |
| Voice agent instructions and tools | `src/app/agentConfigs/zeitDocs.ts`, `src/app/agentConfigs/utility.ts`, `src/app/lib/realtimeTools.ts` |
| Model registry | `src/app/lib/models.ts`, `src/app/lib/voice-routes.ts` |
| Retrieval | `src/app/lib/server/retrieval.ts`, `src/app/api/docs/search`, `src/app/lib/server/elasticsearch.ts` (one cached client for retrieval, dashboards and task results) |
| Gateway client, error mapping, usage logging | `src/app/lib/server/gateway.ts` |
| Chat agent | `agent/` (agent, instructions, `search_docs` and `report_docs_gap` tools, channel, usage hook), `evals/` |
| Grounding prompt and chat validation | `src/app/lib/docs-instructions.ts` (shared rules), `src/app/lib/server/grounding.ts` |
| Model routes | `src/app/api/chat`, `src/app/api/voice/{transcribe,speech}`, `src/app/api/session`, `src/app/api/session/gateway`, `src/app/api/evaluate` |
| Telemetry | `src/instrumentation.ts`, `src/instrumentation.node.ts`, `src/app/api/telemetry`, `src/app/lib/realtimeTrace.ts`, `src/app/lib/client-telemetry.ts`, `src/app/lib/server/{realtime-trace,metrics,client-metrics}.ts` |
| Outcomes and dashboards | `src/app/hooks/useSessionOutcome.ts` (session history and outcome events for Chat and Realtime), `src/app/api/{outcomes,task-results}`, `src/app/api/admin/{dashboard,task-results}`, `src/app/lib/server/{dashboard-store,task-results}.ts` |
| Access control | `src/proxy.ts` and `agent/channels/eve.ts`, both through `src/app/lib/demo-access.ts` (demo Basic auth) |
| Indexer and evals | `agent/lib/vercel-docs-index.ts` (shared indexer), `agent/schedules/rebuild-docs-index.ts` and `agent/lib/rebuild-docs-index.ts` (weekly rebuild workflow), `scripts/vercel-docs-index.mjs`, `scripts/*-eval.mjs`, `scripts/check-*.mjs` |

## Constraints and known gaps

- The app reads `vercel-docs`; it does not write it. A weekly eve schedule, or `scripts/vercel-docs-index.mjs` by hand, builds a new `vercel-docs-build-<timestamp>` index from Vercel's `llms-full.txt` (chunks with title and heading context, `semantic_text` embeddings). It then moves the `vercel-docs` alias to the new index in one atomic call. See [design decisions](design-decisions.md#rebuild-the-docs-index-on-an-eve-schedule-as-a-workflow-2026-12-08).
- API keys stay server-side. The browser receives only 60-second realtime credentials.
- With `DEMO_PASSWORD_ENABLED=false`, `/api/docs/search` and `/api/admin/*` are public; only paid model routes, credentials, outcomes, task results and telemetry stay gated.
- Source pages can be stale. Answers cite the retrieved pages so reviewers can check them.
- A Vercel **Ready** deployment does not prove model, Gateway plan, or Elasticsearch health. Run `scripts/check-demo.mjs --models` and `scripts/check-realtime.mjs` against it.
