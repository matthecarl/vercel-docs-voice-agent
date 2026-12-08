# Zeit Docs architecture

One knowledge source, many models. Retrieval is fixed: the existing `vercel-docs` Elasticsearch index, queried with hybrid lexical + semantic search. Only the model layer changes, and it is centralized in a registry and served through Vercel AI Gateway.

## Grounded chat and comparison

```mermaid
flowchart LR
  Browser[Browser: Chat / Compare]
  subgraph Vercel Functions
    Chat["/api/chat"]
    Retrieval[retrieveVercelDocs]
  end
  Elastic[(Elasticsearch: vercel-docs)]
  Gateway[AI Gateway]
  Models[OpenAI · Gemini · Grok · Claude · …]
  Browser -->|question + selected models| Chat
  Chat --> Retrieval
  Retrieval <-->|linear 70/30: semantic + multi_match| Elastic
  Chat -->|same system prompt + passages, in parallel| Gateway
  Gateway --> Models
  Chat -->|NDJSON: retrieval, deltas, metrics per model| Browser
```

- Retrieval runs once per request and returns the top ten documents (`RETRIEVAL_SIZE`) with their highlighted `content_semantic` passages. Scores from the `semantic` query and the BM25 `multi_match` are min-max normalized and blended 70/30 toward semantic (`buildSearchRequest` in `retrieval.ts`), which beat the earlier RRF query on `scripts/vercel-docs-eval.mjs`. The same numbered excerpts go into every model's system prompt, so a comparison only varies the model.
- Each model streams independently. One model's failure (for example `plan_restricted` on a team without AI Gateway credits) is reported in its own card and does not stop the others.
- Metrics per answer: retrieval latency, time to first token, total time, input/output/reasoning tokens, Gateway-reported cost, resolved provider, and generation id. They are also logged server-side as `[zeit.usage]` lines and `zeit.*` OpenTelemetry spans; the AI SDK `@ai-sdk/otel` integration adds GenAI semantic-convention spans for chat, transcription, and speech calls. Realtime voice turns are reported by the browser (`lib/realtimeTrace.ts`) and recorded by `/api/telemetry` (`lib/server/realtime-trace.ts`) as `invoke_agent` > `step` > `chat` / `execute_tool` spans in the same shape.

## Voice

Two separate paths, kept separate from reasoning models:

1. **Pipeline (Chat and Compare):** browser recording → 16 kHz WAV → `/api/voice/transcribe` (AI Gateway STT) → grounded chat → `/api/voice/speech` (AI Gateway TTS). Compare sends one recording to every STT model and reads every answer with the same TTS model and voice.
2. **Native realtime (Realtime voice):** the server mints a short-lived credential (AI Gateway realtime token, or a direct OpenAI client secret). The browser connects over WebSocket or WebRTC, and the realtime model calls the `searchVercelDocs` tool, which hits `/api/docs/search`. The voice session closes when you leave the tab.

```mermaid
flowchart LR
  Browser[Browser: Realtime voice]
  Session[Function: short-lived credential]
  Realtime[AI Gateway realtime or OpenAI WebRTC]
  Search["/api/docs/search"]
  Elastic[(vercel-docs)]
  Browser -->|request credential| Session
  Session -->|credential| Browser
  Browser <-->|audio| Realtime
  Browser -->|tool call| Search
  Search <--> Elastic
  Browser -->|tool result| Realtime
```

## Code map

| Concern | Location |
| --- | --- |
| Model registry and provider capabilities | `src/app/lib/models.ts`, `src/app/lib/voice-routes.ts` |
| Retrieval | `src/app/lib/server/retrieval.ts`, `src/app/api/docs/search` |
| Gateway client, error mapping, usage logging | `src/app/lib/server/gateway.ts` |
| Grounding prompt and chat validation | `src/app/lib/server/grounding.ts` |
| Model routes | `src/app/api/chat`, `src/app/api/voice/{transcribe,speech}`, `src/app/api/session` |
| UI | `src/app/components/zeit/*` (Chat, Compare, Realtime views, shared model UI), `src/app/lib/client/zeit.ts` |
| Access control | `src/proxy.ts` (demo Basic auth on model routes) |

## Constraints

- The app never indexes, chunks, or embeds content; it reads the existing `vercel-docs` index.
- API keys stay server-side. The browser receives only short-lived realtime credentials.
- Source pages can be stale. Answers cite the retrieved pages so reviewers can check them.
- Vercel **Ready** does not prove model, Gateway plan, or Elasticsearch health; run `scripts/check-demo.mjs --models` against the deployment.
