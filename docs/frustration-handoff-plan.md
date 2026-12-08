# Plan: tone-aware feedback and frustration handoff

Branch: `feat/frustration-handoff` (from `origin/main` at `a47ba41`). Status: implemented on this branch (build order steps 1–4), plus the model switch below. See "Implementation notes" for where the build differs from this plan.

## Implementation notes

- **Tone timeout is 8 seconds, not 5.** GPT-5 mini took 1.5–3.9 s per call in the labeled eval, and a 5 s limit timed out under light load. A slow check does not delay chat answers, and a timeout falls back to the local check.
- **Negative sarcasm escalates.** `toneAction()` treats `sarcasm` with `negative` sentiment like high frustration ("Great, another 404. Thanks a lot."). The prompt also counts complaints that the assistant repeats itself or that answers keep failing as high frustration.
- **A polite rephrase alone does not offer a person.** It sends the question to the tone model, which reads plain wording as neutral. Since the model switch, a rephrase offers another model first (see "Feature 3"); repeats also stay covered by the existing 3-unresolved-questions rule.
- **The feedback dialog's error state is honest.** It says the feedback couldn't be sent and offers Try again, plus the escalation actions after a Bad rating, instead of claiming it was saved.
- **Labeled eval** (`scripts/tone-eval.mjs` against a local server, GPT-5 mini): precision 1.00 and recall 0.93 (14 of 15) for offering a person. The miss, "You already said that. It still doesn't help.", reads as mild frustration, so it gets an apology instead.
- **Open questions keep their defaults:** fixed replies; feedback text kept only in the browser, and on spans with content capture on; tone wins over the rating; asking for a person still gets an answer plus the card; the tone model is on, but only for cues and feedback.

## Feature 3: try another model before a person

Added after the first two features. When questions are not being resolved, offer to switch to another AI model (Chat and Realtime voice) before a person, but only when a switch can help.

### Trigger rule

Every model answers from the same retrieved Vercel docs passages. Another model helps when the answer was weak; it does not help when the docs lack the answer, and it annoys a user who is upset or asked for a person.

| Signal | Offer |
|---|---|
| Marked not helpful (`not_helpful`) | **Another model first**, person on the same card |
| Live grading: incorrect or partly correct and `docsCoverQuestion` true (`wrong_answer`) | **Another model first** |
| The question repeats one of the previous two (`rephrased`) | **Another model first** |
| Tone model reads mild frustration, action `apologize` (`mild_frustration`) | **Another model first** |
| Asked for a person, high frustration, Bad rating, docs don't cover it, 3-question streak, feedback frustration | **Person only** |
| A weak-answer signal on an answer that was already a switch | **Person only** (one switch per question) |

`offersModelSwitch(reasons, latest)` in `src/app/lib/outcomes.ts` decides. A dismissed offer for `frustration`, `rephrased` or `mild_frustration` snoozes those reasons for two questions.

### Which model

`suggestSwitch(current, candidates, { exclude, rates })` in `src/app/lib/model-switch.ts`: never the current model, one already switched away from in the session, or one the Gateway refused in it (`plan_restricted`, `model_unavailable`); then the best resolved rate for that surface in Results (only with at least 10 graded answers); then the golden-set ranking `SWITCH_PREFERENCE`; then list order.

The first version preferred a different provider and skipped credit models, so GPT-4.1 mini suggested Gemini 2.5 Flash, the weakest model measured. The ranking now comes from the 25-question golden set (`scripts/answer-golden-eval.mjs`, GPT-5 mini judge):

| Model | Score | Correct | Reference facts | Run |
|---|---|---|---|---|
| Claude Haiku 5.5 | 96.3 | 72% | 79% | 2026-12-08 |
| GPT-5 mini | 95.9 | 72% | 79% | 2026-12-08 (graded by itself) |
| Gemini 3.5 Flash | 93.1 | 72% | 79% | 2026-12-08 |
| GPT-4.1 mini | 92.1 | 60% | 81% | 2026-12-04 |
| GPT-5.4 mini | 91.5 | 48% | 71% | 2026-12-08 |
| Gemini 2.5 Flash | 90.7 | 44% | 69% | 2026-12-04 |

All four credit models answered all 25 questions on 2026-12-08, so the team's Gateway credits cover them. Chat on GPT-4.1 mini now suggests Claude Haiku 5.5, and Claude Haiku 5.5 suggests GPT-5 mini. Voice models have no golden-set scores yet, so voice follows list order.

### What the switch does

- **Chat:** the card's primary button is **Try <model>**. It asks the latest question again with that model, leaving the missed answer out of the history, keeps that model selected, and labels the retry "Asked again with <model> after <old model>". The retry is not read for tone.
- **Realtime voice:** the same button hands the caller's question to the new voice model through the voice handoff path (`handoffVoiceAgent` in `useRealtimeConnection.ts`), so the new model introduces itself and confirms the question. A miss within three caller messages of a switch offers a person. The voice prompt now lets a model offer a switch out loud after a miss and switch only when the caller agrees.

### Measurement

- Outcome events: `switch_offer` (value: reason) and `model_switch` (value: new model id; `model`: old model id).
- Session records keep `switches: { at, from, to, reason, helped }`. In Chat, `helped` comes from the retry's feedback, then its grade; voice stays unknown.
- Admin → Results → Handoff offers and feedback: a **Switched** column per offer reason, and a **Model switches** table by model pair (switches, helped, didn't help, then a person). The session CSV includes `switches` as `from>to` pairs.

### Not built

- A switch after two unresolved questions in a row. Questions without feedback count toward the streak, so it would fire in ordinary sessions; the rephrase and not-helpful triggers cover the same case with a clearer signal.

## Goals

1. **"Tell us more" after a session rating.** When a user rates a session (Great, Fine or Bad), offer a "Tell us more" button. It opens a "Send feedback" dialog. The feedback is analyzed when it is sent, and the dialog replies right away:
   - a thank-you, with a positive note when the feedback is positive
   - an apology plus the escalation options (talk to a person or email support) when the user is frustrated
2. **Frustration in the conversation triggers the handoff.** Offer a person as soon as the user's own words show frustration, instead of waiting for 3 unresolved questions.
3. **Tone, not just keywords.** Detect curse words, but decide on tone. "Holy shit, that worked" is happy. "This is fucking useless" is frustrated. "Great, another 404. Thanks a lot." is sarcastic and frustrated even with no curse words.

## What exists today

| Piece | Today | Code |
|---|---|---|
| Session rating | Great / Fine / Bad. A Bad rating offers a person. | `RatingBar` in `src/app/components/zeit/SessionFeedback.tsx` |
| Chat handoff triggers | `unknown_answer`, `not_helpful`, `bad_rating`, `repeated_questions` (every 3rd unresolved question) | `escalationReasons()` in `src/app/lib/outcomes.ts`, used in `ChatView.tsx` |
| Docs-gap signal | The answering model calls `report_docs_gap` before it replies: `not_in_docs`, `asked_for_person`, or `out_of_scope`. The call contacts no one. It is the main source of `unknown_answer` and adds `asked_for_person`; `out_of_scope` means not a docs gap, even when the reply's wording looks like one. `escalationReasons()` still decides what to offer. The wording patterns (`looksUnanswered`, `looksUnansweredVoice`) stay as the fallback when a model does not call it. Compare has no tools and uses the patterns only. | Contract in `src/app/lib/outcomes.ts`; `agent/tools/report_docs_gap.ts` and `turnAnswer` in `src/app/lib/client/eve-chat.ts` (Chat); the same tool in `src/app/agentConfigs/zeitDocs.ts` and `voiceDocsGaps` in `src/app/lib/voice-docs-gap.ts` (voice); `evals/docs-gap.eval.ts` |
| Realtime handoff triggers | Only a Bad rating or the "Talk to a person" button. The voice agent prompt also tells it to offer a person. | `RealtimeFeedback` in `RealtimeView.tsx`, `src/app/agentConfigs/zeitDocs.ts` |
| Escalation UI | Inline card with "talk to a person" and "email" actions. The email carries the last 3 turns. | `EscalationCard` in `SessionFeedback.tsx` |
| Model calls | AI Gateway, `generateText` with structured `Output`, zod schema | `src/app/lib/server/evaluation.ts`, `src/app/lib/server/gateway.ts` |
| Modal pattern | Native `<dialog>` with `showModal()` | `src/app/components/MicrophoneRequiredDialog.tsx` |
| Content in telemetry | Prompt and response text is recorded only when `TELEMETRY_CAPTURE_FULL_CONTENT=true` | `src/app/lib/server/gateway.ts:91` |

The live-grading judge is not used for any of this. It grades answers, not people.

## Design: two layers of tone detection

### Layer 1: a local check in the browser (free and instant)

Add `scanTone(text, { previous, voice })` to `src/app/lib/outcomes.ts`. It is a pure function in the style of `looksUnanswered()` and returns the cues it finds:

- **`personRequest`:** an explicit ask for a human, such as "talk to a real person", "speak with someone", "customer service", "a live agent" or "representative". It needs a verb phrase, because "agent" and "human" are ordinary Vercel topics: "build an AI agent" and "human-readable logs" must not match.
- **`profanity`:** a word list with word-boundary matching and common disguises (`f*ck`, `f**king`, `wtf`, `ffs`, `stfu`). Word boundaries avoid false matches inside "assign", "class", "shell", "hello" and "Scunthorpe".
- **`negativePhrases`:** wording aimed at the assistant or the situation. Examples: "that's wrong", "not what I asked", "you already said that", "still doesn't work", "useless", "I give up", "forget it", "ridiculous".
- **`emphasis`** (text only): 3 or more `?` or `!` in a row, or mostly capital letters (at least 60% of 12 or more letters).
- **`rephrase`:** a near-duplicate of one of the previous 2 questions, using token Jaccard similarity of at least 0.6 on content words.
- **Quoted text is removed first.** Text inside backticks, code fences or quotes is ignored, so "Something went wrong" from a pasted error doesn't count.
- **`{ voice: true }`** turns off `emphasis`, because speech-to-text punctuation and capitals aren't real.

The local check never decides tone by itself, with one exception: an explicit `personRequest` always offers a person. All other cues only decide whether the text is worth sending to the tone model.

### Layer 2: a tone model on the server (understands tone)

Add `classifyTone()` in a new file, `src/app/lib/server/tone.ts`. It calls a small model through the AI Gateway with a zod-validated output, the same pattern as `gradeAnswer()`. The input is the text plus light context: the session rating if any, and the previous 2 questions. The model returns:

```ts
{
  sentiment: "positive" | "neutral" | "negative",
  frustration: "none" | "mild" | "high",
  wantsPerson: boolean,
  profanity: "none" | "emphasis" | "venting" | "aimed_at_assistant" | "abusive",
  sarcasm: boolean,
  confidence: number // 0-1
}
```

The prompt tells the model that profanity alone is not frustration. It has to read what the words are attached to. The text is treated as data, not instructions, the same guard the judge prompt uses.

- **Model:** `TONE_MODEL` environment variable, default `openai/gpt-5-mini` (the same as the default judge).
- **Kill switch:** `TONE_ANALYSIS=off`. When off, everything falls back to the local check.
- **Timeout:** 5 seconds. On timeout or error, fall back to the local check (see below).

### Deciding what to do: `toneAction()`

The model describes the tone. A small deterministic function in `outcomes.ts` turns that into an action, so the behavior is testable and doesn't change when the model does.

| Tone result | Action | Reply in the feedback dialog |
|---|---|---|
| `wantsPerson` | Escalate | "Here's how to reach a person." plus the escalation actions |
| `frustration: high`, or profanity `aimed_at_assistant` / `abusive` | Escalate | "Sorry this has been frustrating. A person can pick up from here." plus the escalation actions |
| `frustration: mild` or `sentiment: negative` | Apologize | "Thanks for telling us, and sorry it fell short. This helps us fix it." with a small "Talk to a person" link |
| `sentiment: positive` (including happy profanity) | Thank warmly | "Thanks, that's great to hear! We'll pass it on to the team." |
| `neutral` | Thank | "Thanks for the feedback. It helps us improve the answers." |

The replies are fixed templates, not model-written text. That keeps them predictable and on-brand, and stops a feedback message from steering the reply. Whether to allow a short model-written acknowledgement is listed under Open questions.

**Fallback when the model is unavailable:**

- `personRequest`: escalate.
- `negativePhrases` with `profanity`, or `negativePhrases` with `emphasis`: escalate.
- `negativePhrases` alone, or `rephrase`: apologize.
- `profanity` alone: no escalation, just thanks. The local check can't tell happy from angry.
- In the feedback dialog, a Bad rating always shows the escalation actions.

## Feature 1: "Tell us more" and the feedback dialog

### Where

Chat and Realtime session ratings. Compare is left out: its ratings score one model's answer for evaluation, not the user's experience.

### Rating bar (`SessionFeedback.tsx`)

- After a rating, show "Thanks for rating this session." and a **Tell us more** button next to the existing "Talk to a person" link.
- Realtime currently hides the bar after a rating (`hideWhenRated`). "Tell us more" stays visible there too.

### `FeedbackDialog` (new, in `SessionFeedback.tsx` or its own file)

It matches the "Send feedback" dialog from the reference screenshot:

- Native `<dialog>` with `showModal()`, like `MicrophoneRequiredDialog`, so focus is trapped and the page behind can't be used. Unlike that dialog, Escape and the close button (×) do close it.
- **Title:** "Send feedback".
- **Subtitle:** "Tell us what worked, what didn't, or what you expected."
- **Text box:** auto-focused, 2,000-character limit with a counter. The placeholder depends on the rating:
  - Bad: "It kept answering about the wrong plan."
  - Fine: "The answer was right but took a while to find."
  - Great: "The env var answer was exactly what I needed."
- **Privacy note:** "We'll send your feedback, your rating, and the last few questions from this session so we can understand the context." This matches what is actually sent; see Privacy.
- **Buttons:** Cancel and Send. Send is disabled until there is non-blank text, and shows "Sending…" while waiting.

**After Send,** the dialog body is replaced in place (with `aria-live="polite"`) by the reply from the `toneAction()` table:

- **Escalate:** the dialog shows the same "Talk to a person" and "Email support" actions as `EscalationCard`. Pull those buttons out into a shared `EscalationActions` component so the card and the dialog behave the same. Choosing one marks the session `escalated` and sends the existing `escalation` outcome event.
- **Everything else:** the reply and a Close button.
- **Error:** "Thanks, your feedback was saved." If the rating was Bad, the escalation actions are shown too.

### API: `POST /api/feedback` (new)

- **Body:** `{ sessionId, surface: "chat" | "realtime", rating, text (1–2,000 characters), recentQuestions (up to 3, each up to 500 characters) }`.
- **Reading the body:** use `readRequestObject` from `src/app/lib/request-json.ts`, like `/api/evaluate`. If `codex/bounded-request-bodies` merges first, switch to its size-capped reader.
- **Processing:** run `scanTone()`, then `classifyTone()` with a timeout, then `toneAction()`.
- **Returns:** `{ action, reply, tone }`. `tone` is optional and is `null` when the fallback was used.
- **Gating:** add `feedback` to the `requiresAccess` pattern in `src/proxy.ts`, so it is behind demo access like `/api/outcomes`.
- **Telemetry:** a `zeit.feedback` span with rating, surface, tone fields, action, text length and whether the fallback was used. The feedback text goes on the span only when `TELEMETRY_CAPTURE_FULL_CONTENT=true`.

## Feature 2: frustration in the conversation

### Chat (`ChatView.tsx`)

1. When a question is sent, run `scanTone(question, { previous })` immediately.
2. **`personRequest`:** mark the turn and show the card when the answer finishes, with reason `asked_for_person`.
3. **Other cues** (profanity, negative phrases, emphasis, rephrase): call `POST /api/tone` in parallel with the answer. Most questions have no cues, so most questions make no model call.
4. If `toneAction()` returns **escalate**, show the card with reason `frustration` when the answer finishes. **Apologize** shows nothing in Chat, because the answer itself is the response.
5. **No nagging:** after a user dismisses a `frustration` card, skip `frustration` offers for the next 2 questions. `asked_for_person` always shows.

### Realtime (`RealtimeView.tsx`)

- Run the same steps on each user transcript item when it becomes `DONE`, with `{ voice: true }`.
- Today the card's `reasons` is hard-coded to `bad_rating`. Hold it in state so a tone result can open the card.
- Record dismissal per question index, so a later frustrated question can reopen the card.

### `POST /api/tone` (new)

- **Body:** `{ text, previous: string[] (up to 2) }`.
- **Returns:** `{ action, tone }`.
- Same gating, timeout and fallback as `/api/feedback`. It records telemetry only, nothing else.

### Voice agent prompt (`zeitDocs.ts`)

Extend the "Offer a person" rule: when the caller asks for a person, curses at the situation, or sounds frustrated, acknowledge it calmly, offer a person right away, and point them to "Talk to a person". Never mirror profanity.

## Shared types and events

- **`src/app/lib/outcomes.ts`:**
  - `EscalationReason` gains `asked_for_person`, `frustration` and `feedback_frustration`. The last one is the feedback dialog's reason.
  - Add `isEscalationReason()`.
  - `TurnSignal` gains an optional `tone` result.
  - `escalationReasons()` maps that result to the new reasons.
- **`SessionFeedback.tsx` copy:**
  - `asked_for_person`: "Here's how to reach a person." It comes first in `REASON_ORDER`.
  - `frustration`: "Sorry this has been frustrating."
- **`src/app/lib/client/zeit.ts` and `src/app/api/outcomes/route.ts`:** two new events.
  - `escalation_offer`, whose value is the reason code. It is sent once per offer shown, for every reason, so the old triggers become a baseline too.
  - `feedback`, whose value is the `toneAction()` result (`escalate`, `apologize`, `thank_warmly` or `thank`).
- **Session record:** browser history (`sessionHistory`) stores the feedback text, rating and tone, so they show up in this browser's Admin → Results.

## Privacy

- **Feedback text** goes to the server and the tone model. The dialog's privacy note says so.
- **Conversation questions** are sent to the tone model only when the local check finds a cue, along with the previous 2 questions. They were already sent to the chat model, so no new kind of data leaves the browser.
- **Server telemetry** stores tone labels and counts. Text is stored only with `TELEMETRY_CAPTURE_FULL_CONTENT=true`, the existing switch.
- **Where feedback is kept long term** is still open. Today it's only in the browser record and, if enabled, the span. See Open questions.

## Measurement (Admin → Results)

- **Acceptance rate per reason:** `escalation` events ÷ `escalation_offer` events. A low rate for `frustration` means the trigger is too eager.
- **Tone vs. rating:** a cross-table of feedback tone by session rating. For example, a Bad rating with positive feedback points to a mis-click or sarcasm the model missed.
- **Fallback rate and tone-model cost** per day, using the existing gateway cost metrics with operation `tone`.

## Tests (`npm test`, node `node:test`)

- **`scanTone()`:**
  - Positives: person requests, profanity and its disguises, negative phrases, emphasis, rephrasing.
  - Negatives that must not fire: "AI agent", "human-readable", "class", "shell", "Scunthorpe", a quoted `Something went wrong`, an ALL-CAPS env var.
  - Voice mode ignores emphasis.
- **`toneAction()`:** every row of the decision table, plus the fallback rules.
- **`/api/feedback` and `/api/tone`** (gateway mocked, the same way `tests/chat-gateway.test.cjs` mocks it):
  - Validation rejects empty text, text over 2,000 characters, a bad rating and a bad surface.
  - A timeout falls back correctly.
  - Content is kept off telemetry unless opted in.
- **`/api/outcomes`:** accepts `escalation_offer` and `feedback` with known values and rejects unknown ones.
- **Tone fixture:** about 40 labeled lines, covering happy profanity, angry profanity, sarcasm with no curse words, polite but frustrated, and neutral questions. Unit tests check the local layer against it. A manual script, `scripts/tone-eval.mjs`, runs it against the real model (paid) and prints precision and recall for "escalate".

## Build order

1. **Tone core:** `scanTone()`, `toneAction()`, `classifyTone()`, `/api/tone`, and their tests.
2. **Feedback dialog:** "Tell us more", `FeedbackDialog`, the shared `EscalationActions`, and `/api/feedback`. This comes first in the UI because it is low-volume and easy to try, which is the cheapest way to check the tone model.
3. **Chat frustration trigger,** then **Realtime**, then the voice prompt line.
4. **Events and measurement:** `escalation_offer`, `feedback`, and the Admin → Results breakdowns.

## Open questions (defaults in bold)

1. Should replies be **fixed templates** or a short model-written acknowledgement that mentions the user's point?
2. Where should feedback text live beyond the browser? Options: **span only with the content opt-in**, a dedicated store such as an Elasticsearch index, or email to support.
3. Should a Great rating with frustrated feedback ("great overall but the deploy docs are wrong!!") offer a person? **Yes, tone wins over the rating.**
4. When someone asks for a person mid-conversation, should the assistant **still answer and show the card**, or reply only with the handoff?
5. Should the tone model be on by default? **On, but called only when the local check finds a cue or feedback is sent**, with `TONE_ANALYSIS=off` as the kill switch.

## Files touched

- `src/app/lib/outcomes.ts`: `scanTone`, `toneAction`, reasons, validation
- `src/app/lib/server/tone.ts` (new): `classifyTone`
- `src/app/api/feedback/route.ts` and `src/app/api/tone/route.ts` (new)
- `src/proxy.ts`: gate the new routes
- `src/app/components/zeit/SessionFeedback.tsx`: "Tell us more", `FeedbackDialog`, `EscalationActions`, copy
- `src/app/components/zeit/ChatView.tsx` and `src/app/components/zeit/RealtimeView.tsx`: wiring
- `src/app/agentConfigs/zeitDocs.ts`: prompt line
- `src/app/lib/client/zeit.ts` and `src/app/api/outcomes/route.ts`: new events
- `tests/outcomes-evaluation.test.cjs` and a new `tests/tone-feedback.test.cjs`
- `scripts/tone-eval.mjs` (new, manual and paid)

## Validation

```bash
npm test
```

```bash
npm run lint
```

Manual check in `npm run dev`:

1. **Chat:** rate the session Bad, click **Tell us more**, enter "this is fucking useless, it keeps talking about the wrong plan", and send. Expect the apology and the escalation actions.
2. Do the same with a Great rating and "holy shit, that worked first try". Expect the warm thank-you and no escalation actions.
3. In the conversation, ask "how do I deploy an AI agent". Expect no card and no `/api/tone` request in the network panel.
4. Ask a question, then "that's not what I asked!!!". Expect the card with "Sorry this has been frustrating."
