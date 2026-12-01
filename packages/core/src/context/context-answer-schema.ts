import type { ProviderJsonSchema } from "@orchize/contracts";

/** The existing final-answer contract, enforced by providers that support it. */
export const CONTEXT_ANSWER_SCHEMA: ProviderJsonSchema = {
  name: "context_final_answer", strict: true,
  schema: {
    type: "object", additionalProperties: false, required: ["type", "answer", "citations"],
    properties: {
      type: { type: "string", enum: ["final"] }, answer: { type: "string" },
      citations: {
        type: "array", minItems: 1, maxItems: 32,
        items: {
          type: "object", additionalProperties: false, required: ["sourceId", "start", "end", "quote"],
          properties: {
            sourceId: { type: "string" }, start: { type: "integer", minimum: 0 },
            end: { type: "integer", minimum: 1 }, quote: { type: "string", maxLength: 1000 }
          }
        }
      }
    }
  }
};
