# Design decisions

Trade-offs that were considered and decided, with the evidence behind them. Add a new section per decision.

## Voice models get the full search result (2026-12-04)

**Decision:** keep sending realtime voice models the same search result as text chat: up to 10 documents with up to 2 passages each. Do not trim it for voice.

### The problem

When a voice model calls `searchVercelDocs`, the result goes into the realtime conversation and stays there.

- **Size per search:** up to 10 documents × 2 passages × 2,400 characters. The worst case is about 48,000 characters, roughly 12,000 tokens. These are the code's upper bounds (`RETRIEVAL_SIZE`, `number_of_fragments` and `MAX_PASSAGE_CHARS` in `src/app/lib/server/retrieval.ts`), not measured sizes.
- **It accumulates:** every later turn carries the earlier searches too, so a long call gets slower and more expensive as it goes.
- **Voice uses little of it:** the voice prompt asks for a short spoken answer that names one page.

### What trimming would cost

The option considered was to return only the top 5 documents with 1 passage each to voice models. That cuts the worst case by about three quarters, to about 12,000 characters.

The cost is recall. On the labeled retrieval eval (`src/evals/results/retrieval.json`, run 2026-12-04, 50 questions, production strategy `linear_70`):

| Cut-off | Right page is in the result |
| --- | --- |
| Top 1 | 64% |
| Top 5 | 84% |
| Top 10 | 94% |

- **With top 10**, the voice model has the right page for 94% of questions.
- **With top 5**, that drops to 84%. For 1 question in 10, the right page ranks 6th to 10th and the voice model would never see it.
- **MRR (0.743) would barely move.** MRR rewards the right page ranking high, and pages at ranks 6 to 10 add little to it. The eval's MRR also scores the search itself, not what the voice tool forwards. The number that drops is recall.
- **Dropping the second passage has a cost the eval doesn't show.** The eval scores pages, not passages, so it can't say how often the answer sits in the second passage.

### Options considered

| Option | Benefit | Cost |
| --- | --- | --- |
| **Keep the full result (chosen)** | Voice and text models see identical context, so comparisons are fair. Recall stays at 94%. | Up to about 12,000 tokens per search, which accumulate over a call. |
| Trim to top 5 documents, 1 passage each | About three quarters less context per search. | Recall for voice falls from 94% to 84%. Voice and text no longer see the same context. |
| Delete old search results from the conversation after each answer | Stops accumulation and keeps full context for the current question. | Not verified that every AI Gateway realtime provider supports deleting conversation items. |
| Have a text model read the results and hand the voice model a summary | Smallest realtime context, and text tokens are cheaper. | The text model does the reasoning, so the app no longer compares realtime models. Adds a model call before speech and a second failure point. |

### Why

The app exists to compare models on one shared knowledge source. Answer quality depends on the right page being in the context, and a 10-point drop in recall is a larger loss than the cost and latency saved on a demo.

### Revisit when

- Long voice calls are measurably slow or expensive. Measure real payload sizes and per-turn latency first.
- Retrieval improves enough that top 5 recall is close to top 10 recall.
- Deleting old conversation items is confirmed to work on every realtime provider. That option keeps recall and fixes accumulation.

## The session rating is the business metric; Recall@k and MRR are retrieval metrics (2026-12-04)

**Decision:** judge the product by the session rating and the outcome derived from it. Use Recall@k and MRR to judge retrieval changes. Do not use one in place of the other.

### The business metric: session rating and outcome

- **What it is:** the user rates the session **Great**, **Fine** or **Bad**, and can mark an answer helpful or not. From those signals a session is **resolved**, **escalated**, **unresolved** or has no signal (`src/app/lib/outcomes.ts`).
- **Why it is the business metric:** a resolved session is the unit of value, as in outcome-based pricing. It is the only measure that says whether the user got what they came for.
- **Where it is recorded:** in the browser for the Results tab, and on the server as `zeit.outcome` spans and `[zeit.outcome]` log lines through `/api/outcomes`.
- **Its limits:** it depends on retrieval, the model, the voice, latency and the question together. A bad rating does not say which of those failed, and it needs many sessions before the number means anything. It tells you that something is wrong, not what.

### The retrieval metrics: Recall@k and MRR

Both come from the labeled retrieval eval: 50 questions with known answer pages (`scripts/vercel-docs-eval.mjs`, saved to `src/evals/results/retrieval.json`, shown in Admin → Evals).

| Metric | Question it answers | Matters most when | Current value (`linear_70`, 2026-12-04) |
| --- | --- | --- | --- |
| **Recall@k** (hit rate) | Is the right page anywhere in the top k results? | The model reads the whole list. That is this app: every model gets all 10 documents. | 64% at top 1, 84% at top 5, 94% at top 10 |
| **MRR** | How near the top is the right page? | Only the first result or two get used. | 0.743 |

- **Recall@k sets the ceiling on answer quality.** If the right page is not in the context, no model can answer correctly from the docs.
- **MRR was the tie-breaker for ranking strategy.** The linear 70/30 blend replaced RRF because it scored MRR 0.743 against 0.660 in the saved run, with Recall@10 at 94% against 86%.
- **They move differently.** Cutting the list from 10 to 5 drops recall by 10 points and barely moves MRR, because pages at ranks 6 to 10 add little to it.

### How they connect

Recall@k and MRR are inputs. The rating is the result. A retrieval change should first hold or raise Recall@k on the eval, and then show up as more resolved sessions over time.

Signals from live traffic that sit between the two, for telling a retrieval problem from a model problem:

- **`docsCoverQuestion`** from the judge, when grading is on: whether the docs the model saw contain the answer.
- **Unanswered rate:** answers the model reports as not in the docs (`report_docs_gap`), or, without a report, that say the docs do not cover the question (`looksUnanswered`); the `unknown_answer` escalation reason. A question reported `out_of_scope` does not count.
- **`retrieval.empty_context_rate`:** searches that returned no passages.
- **`retrievalHitRate`** in the golden answer eval: recall on the 25 golden questions.

### Known gap

Only `retrieval.hit_at_10` and `retrieval.mrr_at_10` are published as live metrics. Recall@5 is in the script output and the saved JSON but is not published. Publish it if voice is ever trimmed to 5 documents.

## Rebuild the docs index on an eve schedule, as a workflow (2026-12-08)

**Decision:** rebuild `vercel-docs` every week with an eve schedule (`agent/schedules/rebuild-docs-index.ts`) that starts a Workflow run (`agent/lib/rebuild-docs-index.ts`). Each run builds a new index and then points the `vercel-docs` alias at it. The manual script stays for one-off runs, the first migration and `--context` builds. It uses the same code (`agent/lib/vercel-docs-index.ts`) and the same build-then-swap steps.

### The problem

`node --env-file=.env.local scripts/vercel-docs-index.mjs index` was the only way to refresh the index.

- **Manual:** the index is only as fresh as the last time someone ran the script.
- **One long run, no retries:** it downloads 13 MB, chunks about 2,100 pages, and embeds every changed page in a single process. A dropped connection or timeout means starting again by hand.
- **In place:** it upserted changed pages into the live `vercel-docs` index. A run that stopped halfway left some pages new and some old, and it deleted removed pages before the run was known to be complete.

### Options considered

| | Plain Vercel cron | eve schedule that starts a workflow |
| --- | --- | --- |
| Trigger | `vercel.json` cron hits a Next.js route; needs `CRON_SECRET` | `defineSchedule` in `agent/`; Vercel runs it as a private function, so no secret is needed |
| Duration | One function invocation must download, chunk, embed and swap the whole corpus | Each step is its own invocation: one download and check, one batch of 100 pages, one promote |
| Failure | Failed cron invocations are not retried; the next run is a week away | A failed step is retried (Workflow default: 3 retries), and the run resumes after the last finished batch |
| New dependencies | The `workflow` package and `withWorkflow` in Next.js if we want steps, beside eve's bundled copy | None: eve already bundles Workflow and runs Chat sessions on it |
| Observability | Function logs | `vercel schedules executions list <eve.… name>`, plus the workflow run and its steps |

### Why eve

- **Steps fit the work.** Batches of pages are independent and idempotent (the document id is the page URL), so a retried batch rewrites the same documents in the new index.
- **No second Workflow SDK.** eve forbids bare `workflow` imports in agent code and ships its own copy. Adding `withWorkflow` to Next.js for a cron route would bring a second copy.
- **Checked, not assumed:** the docs say to call `start()` from routes or steps, not from a schedule. A throwaway schedule that called `start(workflow)` ran its step under `eve build && eve start`. The same call through `eve dev`'s `POST /eve/v1/dev/schedules/:id` route fails with `'start' received an invalid workflow function`: the dev server doesn't compile the schedule module for workflows. To test locally, run the script, or build and start the app.
- **End-to-end run:** the real schedule, built with its cron set to every minute and run with `VERCEL_ENV=production`, started the workflow under `eve start`. Its prepare step stopped with a `FatalError` naming the migration command, before downloading or writing anything, and was not retried. The `vercel-docs*` index list and document counts were the same afterwards.
- **A build rule to keep:** the workflow body is bundled without Node.js. The bundler drops an import that only `"use step"` bodies use, but keeps one that any other function in the module uses. A shared `client()` helper pulled `@elastic/elasticsearch` and `node:crypto` into the body bundle, and `eve build` failed. So every step creates its own client, and the body imports only `eve/workflow` and the steps.

### How a run stays safe

- **Build, then swap.** Each run writes to `vercel-docs-build-<UTC timestamp>`. One `_aliases` call removes the alias from the old index and adds it to the new one, so searches see either the old index or the complete new one.
- **Checks before the swap.** The new index must hold one document per page. It must not be more than 10% smaller than the index it replaces, which catches a truncated `llms-full.txt`.
- **One snapshot.** Every batch downloads `llms-full.txt` again, so step inputs stay small, and checks its SHA-256 against the first download. If Vercel publishes new docs mid-run, the run stops rather than mixing two versions. The next run picks the new version up.
- **Cleanup.** A failed run deletes its own build index. After a swap, the previous index is kept for rollback, and older `vercel-docs-build-*` indices more than a day old are deleted. Nothing outside that prefix is ever deleted, such as `vercel-docs-context-cache` or `vercel-docs-v2`.
- **Production only.** Preview deployments share the cluster, so the schedule does nothing unless `VERCEL_ENV` is `production`.

### What it costs

- **Every run embeds every chunk.** The old script skipped unchanged pages by hash, but a new index starts empty. The 2026-12-08 `dry-run` counted 2,141 pages and 18,487 chunks, all embedded with `.jina-embeddings-v5-text-small` on every run. That is why the schedule is weekly rather than daily.
- **No context sentences on scheduled builds.** `--context` needs the whole corpus in memory to prune its cache, so it stays a script option. The live index was not built with it: on 2026-12-08 `vercel-docs-context-cache` held 113 sentences, about what one `--limit` test run writes.

### One-time migration

Until 2026-12-08, `vercel-docs` was a concrete index (2,089 pages, 19,794 Lucene documents including the semantic chunks, created 2026-12-02), not an alias. An alias can't take a name an index already holds, so the schedule refuses to run while that is true. The migration command:

```bash
node --env-file=.env.local scripts/vercel-docs-index.mjs index --replace-index
```

It builds `vercel-docs-build-<timestamp>`, checks it, then in one `_aliases` call deletes the `vercel-docs` index and adds the alias. The deleted index can't be restored. Rollback means rebuilding, or pointing the alias at `vercel-docs-v2` (created 2026-12-04, still on the cluster).

**Done 2026-12-08, 22:36 UTC.** The run took 1 minute 36 seconds. It indexed 2,141 pages and 18,487 chunks into `vercel-docs-build-20261208-223618` with no failures, then moved the alias to it. The retrieval eval (`linear_70`, 50 questions, not saved) went from 64% to 66% at top 1 and from 0.743 to 0.754 MRR; top 5 (84%) and top 10 (94%) were unchanged.

### Revisit when

- **Embedding cost:** if it matters, copy unchanged pages from the live index with `_reindex`. This only helps if ES 9.5 keeps the stored embeddings of `semantic_text` fields, which is untested.
- **Indexer key:** the app's runtime key can create, delete and manage `vercel-docs*` indices, and the schedule uses it. Give the indexer its own key, and take those rights off the app's key.
