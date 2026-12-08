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
