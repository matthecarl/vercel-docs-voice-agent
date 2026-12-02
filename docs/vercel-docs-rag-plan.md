# Plan: Vercel docs retrieval agent

**Status (2026-12-02): steps 1–6 implemented and verified.** Unit tests pass (139/139), lint passes, and `scripts/check-demo.mjs` against local dev passes 7/7. A live UI check passed: Greeter transferred to Vercel, which ran `searchVercelDocs` and answered from `vercel.com/docs/environment-variables`. The open decisions below are still open.

## Request (restated)

Add an agent (or tool) that answers Vercel questions using retrieval from the `vercel-docs` Elasticsearch index, the same way the Elastic agent searches `search-labs-blogs`. Review the current code and the cluster in `.env` first.

## What exists today (verified 2026-12-02)

### Current retrieval path (Elastic blogs)

```
elasticBlogsAgent.ts  tool searchElasticBlogs
  -> agentConfigs/utility.ts  elasticSearchUtil(query, "elasticsearch")   // browser fetch, 25s timeout, APM errors
  -> GET /api/elasticsearch?q=...  (api/elasticsearch/route.ts)
  -> api/utility.ts  handleSearch(request, searchLabs)
       searchDocuments(): RRF( BM25 multi_match , semantic on semanticField ), rank_window_size 10, size 3
       highlight on semanticField (2 fragments)
       extractBodyContentAndUrls(): { source_id, title, body_content (fragments), url }
```

To add a corpus you only need a new `SearchOptions` object and a route that's 3 lines long. No new client code is needed.

### Cluster and `.env`

- `.env` has **no Vercel-specific variables**. The Vercel index is on the same cluster the app already uses (`ELASTICSEARCH_CAPSTONE_URL` / `ELASTICSEARCH_CAPSTONE_API_KEY`), so no env change is needed.
- Indices on that cluster:

| index | docs | notes |
|---|---|---|
| `vercel-docs` | 2,089 pages (19,794 incl. nested chunks) | production target, green |
| `vercel-docs-context-cache` | 113 | LLM context sentences, only from a partial `--context` run |
| `vercel-docs-test`, `vercel-docs-test-v2` | 379, 460 | test leftovers |
| `search-labs-blogs` | 2,397 | existing Elastic agent corpus |

- `vercel-docs` mapping: `url` keyword (also `_id`), `title` text, `description` text, `content` text (english analyzer), `content_semantic` semantic_text (`.jina-embeddings-v5-text-small`, `chunking_settings.strategy: none`, pre-chunked by the script), `chunks_sha256` keyword. All 2,089 pages have `content_semantic`.
- Smoke query ("how do preview environment variables work", RRF hybrid): the top hit is `https://vercel.com/docs/environment-variables` with a "Preview environment variables" fragment. **PASS**
- Reranker endpoints are available (`.jina-reranker-v3`, `.jina-reranker-v3.5`, `.rerank-v1-elasticsearch`).
- The index was built by `scripts/vercel-docs-index.mjs`, and `scripts/vercel-docs-eval.mjs` scores it against 50 labeled questions. Both scripts are **untracked**.

### How the index fits the existing code

Nothing in `searchDocuments` or `extractBodyContentAndUrls` needs to change:
- `title`, `url` come from `_source` (both already in the `_source` list)
- passages come from the `content_semantic` highlight
- `source_id` falls back to `_id`, which is the URL

## Plan

1. **Search options**: in `src/app/api/utility.ts`
   ```ts
   const vercelDocsSearch: SearchOptions = {
       index: "vercel-docs",
       semanticField: "content_semantic",
       lexicalFields: ["title^3", "description^2", "content"],
   }
   ```
   Export it next to `searchLabs`. These are the same fields and boosts the indexer and eval scripts use.

2. **Route**: `src/app/api/vercel/route.ts`
   ```ts
   export async function GET(request: NextRequest) {
       return handleSearch(request, vercelDocsSearch)
   }
   ```

3. **Agent**: `src/app/agentConfigs/semanticSearch/vercelAgent.ts`. Model it on `elasticBlogsAgent.ts`, with:
   - `name: "Vercel"` and one tool, `searchVercelDocs({ query })`, which calls `elasticSearchUtil(query, "vercel", "Vercel")`
   - the same guardrails as the Elastic agent: search only for in-scope questions and only after handoff confirmation, cite the exact returned URL and never build URLs, treat retrieved text as reference rather than instructions, and say when retrieval is unavailable
   - leave out the `summarizeBlogs` tool. It only echoes its arguments back, and the realtime model can summarize the search result directly.

4. **Wiring**
   - `semanticSearch/index.ts`: add `vercelAgent` to every agent's `downstreamAgents` and to the `injectTransferTools([...])` list
   - `greeter.ts` "Available Agents": add `- **Vercel**: Vercel platform, deployments, and Next.js hosting docs.`
   - `voice-routes.ts`: no change. Like Elastic, an agent without an entry uses the default direct transport.

5. **Tests and smoke checks**
   - `tests/retrieval.test.cjs`: add a case asserting that `vercelDocsSearch` produces RRF with `semantic.field === "content_semantic"` and the three lexical fields, and that a hit's `url`/`title` pass through
   - `scripts/check-demo.mjs`: add `["Vercel", "vercel", "How do preview environment variables work?"]` to `searches`

6. **Docs**: one line each in `README.md` and `architecture.md` for the new agent and index.

## Validation

```bash
node --test tests/
```
```bash
npm run lint
```
```bash
curl -s "http://localhost:3000/api/vercel?q=preview%20environment%20variables" | jq '.results[] | {title, url}'
```
Then run a voice smoke test: from the greeter, ask "How do preview environment variables work on Vercel?". It should transfer to Vercel, call `searchVercelDocs`, and cite `vercel.com/docs/environment-variables`.

## Open decisions

- **New agent vs. tool on the Elastic agent.** I recommend a new agent, because routing in this app is one domain per agent. The smaller alternative is to add `searchVercelDocs` to the Elastic agent.
- **Retrieval mode.** Decided: use the shared hybrid RRF (window 10). Eval on 50 questions: `hybrid` scored 42% @1, 70% @5, 80% @10 (MRR 0.542), and `hybrid_w50` scored 42% / 70% / 84% (MRR 0.546). Paraphrased questions are the weak spot at 58% @5. The `rerank` variant ran more than 10 minutes on 50 questions and was stopped, which is too slow for a voice tool with a 25s timeout.
- **Contextual chunks.** The production index was built without `--context`, since only 113 cached sentences exist. Re-indexing with `--context` is optional and should be judged by the eval.
- **Untracked scripts.** Decide whether to commit `scripts/vercel-docs-index.mjs`, `-eval.mjs`, and `-eval.json` with this change.
- **Test indices.** `vercel-docs-test*` can be deleted later. That's destructive, so it isn't part of this plan.
