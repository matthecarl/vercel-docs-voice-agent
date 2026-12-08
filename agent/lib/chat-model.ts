import { DEFAULT_REASONING_MODEL, getReasoningModel, type ReasoningModel } from "../../src/app/lib/models"

/** The registry entry for a client-supplied model id, or undefined when it is not a Chat model. */
export function chatModel(id: unknown): ReasoningModel | undefined {
    return getReasoningModel(Array.isArray(id) ? id[0] : id)
}

/** eve's model selection for a Chat turn: the chosen model, or the default, with its provider options. */
export function chatModelSelection(id: unknown) {
    const model = chatModel(id) ?? getReasoningModel(DEFAULT_REASONING_MODEL)!
    return {
        model: model.id,
        ...(model.providerOptions && { modelOptions: { providerOptions: model.providerOptions } }),
    }
}
