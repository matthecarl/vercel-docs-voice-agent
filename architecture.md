# FedFlow architecture

FedFlow connects a Next.js research interface on Vercel to an existing Elasticsearch knowledge base. The Greeter uses direct OpenAI Realtime. Four specialists use distinct AI Gateway realtime models. A separate, reviewer-approved handoff uses Vercel AI SDK, AI Gateway, and Workflows.

## Conversation and retrieval

```mermaid
flowchart LR
  Browser[Browser: voice and typed messages]
  Realtime[OpenAI Realtime or AI Gateway]
  Elastic[External Elasticsearch]
  subgraph Vercel
    Session[Function: short-lived credential]
    Search[Function: retrieval API]
  end
  Browser -->|request credential| Session
  Session -->|server-side authentication| Realtime
  Session -->|short-lived credential| Browser
  Browser <-->|WebRTC or WebSocket| Realtime
  Browser -->|execute retrieval tool call| Search
  Search <-->|authenticated HTTPS search| Elastic
  Search -->|passages and source URLs| Browser
  Browser -->|tool result| Realtime
```

The OpenAI, Gateway, and Elasticsearch API keys remain server-side. The browser receives a short-lived credential for its selected voice route and sends retrieval tool calls through the Next.js search API. A model change starts a new voice session. FedFlow retains the transcript and supplies the receiving specialist with the transfer question and context.

The assessment uses the existing congressional `person` index and its `profileText_semantic` field. The other specialist routes, including the transfer-only Vercel specialist and its `vercel-docs` index, read their configured indices on the same external service. The app does not crawl source sites, populate indices, or replace Elasticsearch ingestion and relevance management.

## Durable support handoff

```mermaid
flowchart LR
  Browser[Browser: approved excerpt]
  Elastic[External Elasticsearch: congressional biographies]
  DraftModel[OpenAI: GPT-5 mini]
  subgraph Vercel
    API[Functions: start and read handoff]
    Workflow[Workflow: retrieve then generate]
    Gateway[AI Gateway]
  end
  Browser -->|question and reviewed excerpt| API
  API -->|start run| Workflow
  API -->|signed receipt| Browser
  Workflow <-->|read-only retrieval| Elastic
  Workflow -->|AI SDK structured generation| Gateway
  Gateway -->|model request| DraftModel
  Browser -->|poll with receipt| API
  API -->|run status and result| Browser
```

The Workflow checkpoints the retrieval and generation steps and owns their bounded retry budget. The approved excerpt, retrieved evidence, and draft are part of the run data. A signed, expiring receipt stored in the browser tab lets it read the same run after a refresh. The recovered handoff is separate from the live audio session, which ends on reload.

The server accepts only citation IDs from the retrieved evidence and returns validated Biographical Directory URLs. It rejects malformed drafts and can return insufficient evidence. A human must still verify that the recommendation is supported. The sample call uses synthetic text with the same live retrieval and generation path.

## Vercel responsibilities

| Feature | Responsibility |
| --- | --- |
| AI SDK | Structured generation and usage metadata for the handoff |
| AI Gateway | Realtime sessions for IRS, VA, Medicare, and BioGuide, plus the handoff’s `openai/gpt-5-mini` call |
| Workflows | Persistent handoff run and step execution |
| Vercel Functions | Next.js credential, retrieval, and handoff API routes |
| Preview Deployments | Commit-specific verification before promotion |
| Vercel Board — development only | Private task coordination and review evidence for coding agents |

The Greeter connects directly to OpenAI. The other voice routes and the durable handoff use independent Gateway requests. Elasticsearch remains the knowledge source. Board belongs to the development process. A separate OpenTelemetry path exports preview conversation spans to the configured Elastic APM destination.

## Access, failures, and validation

- HTTP Basic authentication protects the demo; the handoff API always requires the demo login. The Workflow queue callback uses the SDK's own authentication.
- User-facing API responses are private and uncached. Deployment readiness does not prove upstream model, credential, or retrieval health.
- A failed browser poll can resume the existing run using its receipt. A failed initial submission can require a new request; submission retries are not an exactly-once guarantee.
- Source content can be stale or insufficient. Retrieval failures and generation failures have separate bounded retries and sanitized errors.
- The demo uses public or synthetic data. A production pilot needs individual identity, run authorization, explicit retention and residency decisions, and usage controls.

For the reviewer script, pilot measures, and rollout plan, see [assessment notes](docs/assessment.md). For setup and exact verification commands, see [README](README.md).
