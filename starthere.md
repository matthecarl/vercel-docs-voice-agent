# Start here

> This is the original project brief, kept for history. For how the app works today, read [README.md](README.md) and [architecture.md](architecture.md).
# Project: Transform FedFlow into Zeit Docs

## 1. Project Overview

We are making a significant architectural and product transformation of the existing FedFlow application.

The new application will be called **Zeit Docs**.

The purpose of Zeit Docs is to provide an interactive environment for testing, comparing, and evaluating different AI models and voice technologies using one shared knowledge source: our existing Vercel documentation corpus.

We have already chunked and indexed more than 2,000 Vercel documentation documents. These documents are available in our existing Elasticsearch-backed vector database.

Rather than having individual agents query different knowledge bases, we are going to have every AI model query the exact same Vercel documentation corpus.

The objective is to isolate the AI model as the variable while keeping the underlying knowledge source and retrieval process consistent.

We want to experiment with:

- OpenAI models
- Google Gemini models
- xAI Grok models
- ElevenLabs voice models
- Additional models available through Vercel AI Gateway

We want to be able to interact with these models through voice and text, evaluate their responses, and compare their performance.

**This is not simply a rebranding exercise. It is a major change to the application's architecture, purpose, and user experience.**


## 2. Phase 1: Establish a Shared Knowledge Source

This is the most important architectural change.

### Existing knowledge architecture

The current application has separate agents associated with separate knowledge sources, including:

- IRS
- Bio Guide
- Medicare
- VA

We are eliminating this model.

### New knowledge architecture

All agents and models must query one shared knowledge source:

**Vercel Documentation**

The existing collection contains more than 2,000 chunked documents and is already indexed.

Requirements:

1. Reuse the existing Vercel documentation index.
2. Do not rebuild, re-chunk, or re-embed the existing documents.
3. Do not create separate Elasticsearch indexes for individual models or providers.
4. Stop querying the IRS, Bio Guide, Medicare, and VA indexes.
5. Ensure every model uses the same retrieval pipeline and underlying documentation corpus.
6. Preserve the existing Elasticsearch vector search implementation and relevant retrieval functionality.
7. Preserve document metadata, source references, and citations.

Elasticsearch remains the underlying retrieval and vector search technology in this phase. We are changing the knowledge architecture and application experience, not replacing the existing vector database.

The goal is to ensure that when we ask different models the same question, they receive the same retrieved documentation and context.

## 3. Phase 1: Integrate Vercel AI Gateway

We want to use Vercel AI Gateway as the centralized model access and routing layer.

Instead of directly integrating and managing individual model APIs throughout the application, use AI Gateway wherever the required model capability is supported.

The application should support selectable models and providers.

Initial providers:

- OpenAI
- Google Gemini
- xAI Grok
- ElevenLabs

Additional models should be configurable without requiring a major application rewrite.

Requirements:

1. Centralize model invocation through Vercel AI Gateway.
2. Use the appropriate model identifiers supported by AI Gateway.
3. Make it easy to add or remove supported models.
4. Keep provider credentials and API keys on the server.
5. Support streaming responses where available.
6. Support voice and audio capabilities where available.
7. Handle provider errors, unavailable models, and rate limits gracefully.
8. Log model usage, latency, and token consumption where supported.

Do not hardcode model selections throughout the application. Create a centralized model configuration and provider abstraction.

## 4. Important: Separate Reasoning Models from Voice Models

We need to distinguish between two different things:

**A. The AI reasoning/conversation model**

This is the model responsible for understanding questions, interpreting retrieved documentation, and generating responses.

Examples:
- OpenAI
- Gemini
- Grok

**B. The voice model**

This is responsible for listening to the user, processing speech, and generating spoken responses.

Examples:
- OpenAI audio/voice models
- xAI voice models
- ElevenLabs voice models
- Other available Vercel AI Gateway audio models

Some models support native real-time voice interactions. Others may require a combination of speech-to-text, an LLM, and text-to-speech.

We should support both architectures where available.

Do not assume that every provider offers equivalent capabilities.

The application should allow us to configure and test these components independently where appropriate.

For example:

- OpenAI reasoning + OpenAI voice
- Gemini reasoning + an ElevenLabs voice
- Grok reasoning + Grok voice
- OpenAI reasoning + ElevenLabs voice

Also support native real-time conversational models when available.

The purpose is to understand the differences between the reasoning model, the speech recognition model, and the voice generation model.

## 5. New Application Experience: AI Model Comparison

We should move away from the existing IRS/VA/Medicare/Bio Guide agent selection experience.

The new experience should allow users to select the AI model they want to interact with.

Initial model choices:

- OpenAI
- Gemini
- Grok
- ElevenLabs

Each should have its own configuration and model identity.

The user should be able to:

1. Select an AI provider/model.
2. Start a text or voice conversation.
3. Ask questions about Vercel documentation.
4. Receive answers grounded in the shared documentation corpus.
5. See which documents and chunks were used to generate the answer.
6. Listen to the model's spoken response when voice is enabled.
7. Switch models without changing the underlying knowledge source.

### Comparison mode

Build the application so that it can eventually support comparing multiple models using the same question.

For example, ask:

"How does Vercel AI Gateway handle model routing and provider fallbacks?"

We should be able to compare the responses generated by:

- GPT
- Gemini
- Grok
- ElevenLabs conversational model

Each model should receive the same user question and the same retrieved documentation context.

Where practical, retrieve the documentation once and distribute the identical retrieval results to all selected models.

Display the results side by side.

Show the model/provider identity, response, citations, and available performance metrics.

When voice is enabled, allow us to listen to each model's response.

For fair voice comparisons, reuse the same recorded user utterance wherever the provider interfaces permit it. Clearly identify differences in transcription, realtime processing, and speech generation so we do not mistake a difference in the audio pipeline for a difference in reasoning quality.

## 6. UI and Branding Changes

We need to rebrand the entire application.

### Application name

Change:

FedFlow

To:

Zeit Docs

Apply this throughout the application, including:

- Application header
- Navigation
- Page titles
- Browser title
- Metadata
- Login and landing screens
- Application branding
- Relevant UI labels

### Replace Elastic branding with Vercel branding

Remove visible Elastic branding throughout the application and replace it with Vercel branding.

This includes:

- Logos
- Icons
- Brand references
- UI terminology
- Visual identity
- Relevant navigation elements

Use Vercel's visual identity as the design direction from https://vercel.com/geist/brands

The underlying Elasticsearch implementation can remain in place. Do not change actual infrastructure identifiers or technical configuration simply to change the branding.

### New product identity

Zeit Docs should feel like a modern AI experimentation platform.

The interface should be clean, minimal, and professional.

Use a Vercel-inspired design language.

Prioritize:

- Clean typography
- Minimal navigation
- Clear model selection
- A modern chat interface
- Voice interaction controls
- Model comparison capabilities
- A clear presentation of retrieved documentation and citations

Avoid carrying over design elements that make the application feel like a federal government document assistant.

This is now an AI model experimentation environment.

## 7. Architecture and Implementation Requirements

Before implementing the changes:

1. Inspect the existing application and understand its architecture.
2. Identify the existing Elasticsearch index containing the Vercel documentation.
3. Identify the current agent configurations and how they connect to individual indexes.
4. Identify the existing chat, voice, and model integration components.
5. Identify how the application currently handles authentication, API keys, and environment variables.
6. Identify which existing components and services can be reused.

Then implement the new architecture.

Keep the architecture modular.

Recommended logical separation:

- **Knowledge Retrieval:** Existing Elasticsearch-backed Vercel documentation index.
- **Retrieval Orchestration:** Shared retrieval pipeline.
- **Model Gateway:** Vercel AI Gateway.
- **Model Registry:** Centralized model and provider configurations.
- **Voice Orchestration:** Audio input, transcription, realtime conversations, and speech generation.
- **Conversation Management:** Chat history, model selection, and session management.
- **Evaluation:** Side-by-side comparisons and performance measurements.
- **Frontend:** Zeit Docs user experience.

Do not introduce unnecessary infrastructure or duplicate functionality that already exists.

Preserve working functionality unless it conflicts with the new architecture.

## 8. Evaluation and Observability

An important objective of this project is to compare the models objectively.

Where supported, capture:

- Selected provider
- Model identifier and version
- Retrieval results
- Response latency
- Time to first token
- Total response time
- Input and output token consumption
- AI Gateway usage and cost
- Speech transcription latency
- Speech generation latency
- Audio response characteristics

We eventually want to evaluate:

- Answer accuracy
- Documentation grounding
- Citation quality
- Reasoning quality
- Response completeness
- Voice naturalness
- Speech recognition accuracy
- Conversational responsiveness
- Interruptions and turn-taking
- Overall user experience

Do not build an elaborate evaluation framework before the foundational architecture works. Preserve the information necessary to support this later.

## 9. Acceptance Criteria for Phase 1

Phase 1 will be considered complete when:

1. The application is renamed Zeit Docs.
2. Visible Elastic branding has been replaced with Vercel branding.
3. The IRS, Bio Guide, Medicare, and VA agents are no longer used as individual knowledge-source agents.
4. All models query the same existing Vercel documentation index.
5. The existing 2,000+ chunked documents remain intact.
6. Vercel AI Gateway is used as the centralized model access layer.
7. We can select and interact with supported OpenAI, Gemini, Grok, and ElevenLabs models.
8. Text-based interactions work.
9. Voice interactions work for the supported audio model configurations.
10. Responses are grounded in the same retrieved Vercel documentation.
11. Citations and source documents remain visible.
12. The application clearly identifies which provider and model generated each response.

## 10. Implementation Discipline

Work incrementally.

Do not attempt to rewrite the entire application without first understanding the existing implementation.

Prioritize preserving working infrastructure and reusing the existing indexed documentation.

Do not rebuild the ingestion pipeline.

Do not create separate knowledge bases for different models.

Do not introduce direct provider integrations when the required capability is supported by Vercel AI Gateway.

Do not assume voice capabilities are identical across providers.

Most importantly, the architecture must make it easy to introduce another model or voice provider in the future without redesigning the application.

**The ultimate objective is to create a model-agnostic AI experimentation platform where we can compare different AI reasoning and voice models while ensuring they all operate against the exact same Vercel documentation corpus.**


