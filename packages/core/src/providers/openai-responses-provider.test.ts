import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { OpenAIResponsesProvider } from "./openai-responses-provider.js";

describe("OpenAIResponsesProvider", () => {
  it("attaches current official pricing to discovered OpenAI models", async () => {
    const provider = new OpenAIResponsesProvider({
      getSecret: async () => "test-key",
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            data: [
              { id: "gpt-4o-mini-2024-07-18" },
              { id: "gpt-5.6-terra" },
              { id: "future-unpriced-model" }
            ]
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )) as typeof fetch
    });

    const models = await provider.listModels();
    const mini = models.find((model) => model.id === "gpt-4o-mini-2024-07-18");
    const terra = models.find((model) => model.id === "gpt-5.6-terra");
    const unknown = models.find((model) => model.id === "future-unpriced-model");

    assert.equal(mini?.pricing.inputPerMillionUsd, 0.15);
    assert.equal(mini?.pricing.outputPerMillionUsd, 0.6);
    assert.equal(mini?.contextWindow, 128_000);
    assert.equal(terra?.pricing.inputPerMillionUsd, 2);
    assert.equal(terra?.pricing.outputPerMillionUsd, 12);
    assert.equal(terra?.pricing.cacheReadPerMillionUsd, 0.2);
    assert.equal(terra?.maxOutputTokens, 128_000);
    assert.equal(terra?.metadata?.pricingStatus, "official");
    assert.equal(unknown?.pricing.inputPerMillionUsd, 0);
    assert.equal(unknown?.metadata?.pricingStatus, "unknown");
  });

  it("clamps supplied output limits to the Responses API minimum", async () => {
    let sentBody: Record<string, unknown> | undefined;
    const provider = new OpenAIResponsesProvider({
      getSecret: async () => "test-key",
      fetchImpl: (async (_input, init) => {
        sentBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return successfulResponse();
      }) as typeof fetch
    });
    const response = await provider.complete({
      model: "gpt-test",
      messages: [{ role: "user", content: "Reply with exactly: ok" }],
      maxTokens: 8,
      temperature: 0
    });

    assert.equal(response.content, "ok");
    assert.equal(sentBody?.max_output_tokens, 16);
  });

  it("retries without temperature and remembers models that reject it", async () => {
    const sentBodies: Array<Record<string, unknown>> = [];
    let requestCount = 0;
    const provider = new OpenAIResponsesProvider({
      getSecret: async () => "test-key",
      fetchImpl: (async (_input, init) => {
        requestCount += 1;
        sentBodies.push(
          JSON.parse(String(init?.body)) as Record<string, unknown>
        );
        if (requestCount === 1) {
          return new Response(
            JSON.stringify({
              error: {
                message:
                  "Unsupported parameter: 'temperature' is not supported with this model.",
                param: "temperature"
              }
            }),
            { status: 400, headers: { "Content-Type": "application/json" } }
          );
        }
        return successfulResponse();
      }) as typeof fetch
    });
    const request = {
      model: "gpt-modern",
      messages: [{ role: "user" as const, content: "Reply with exactly: ok" }],
      maxTokens: 16,
      temperature: 0
    };

    const first = await provider.complete(request);
    const second = await provider.complete(request);

    assert.equal(first.content, "ok");
    assert.equal(second.content, "ok");
    assert.equal(requestCount, 3);
    assert.equal(sentBodies[0]?.temperature, 0);
    assert.equal("temperature" in sentBodies[1]!, false);
    assert.equal("temperature" in sentBodies[2]!, false);
  });

  it("maps a provider JSON schema to Responses text.format", async () => {
    let sentBody: Record<string, unknown> | undefined;
    const provider = new OpenAIResponsesProvider({
      getSecret: async () => "test-key",
      fetchImpl: (async (_input, init) => {
        sentBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return successfulResponse();
      }) as typeof fetch
    });
    const schema = {
      type: "object",
      properties: { summary: { type: "string" } },
      required: ["summary"],
      additionalProperties: false
    };

    await provider.complete({
      model: "gpt-modern",
      messages: [{ role: "user", content: "Return a summary." }],
      responseFormat: "json",
      responseJsonSchema: {
        name: "project_summary",
        description: "A project summary.",
        schema,
        strict: true
      }
    });

    assert.deepEqual(sentBody?.text, {
      format: {
        type: "json_schema",
        name: "project_summary",
        description: "A project summary.",
        schema,
        strict: true
      }
    });
  });

  it("sends the exact route-level reasoning effort", async () => {
    let sentBody: Record<string, unknown> | undefined;
    const provider = new OpenAIResponsesProvider({
      getSecret: async () => "test-key",
      fetchImpl: (async (_input, init) => {
        sentBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return successfulResponse();
      }) as typeof fetch
    });

    await provider.complete({
      model: "gpt-5.6-terra",
      executionSettings: { reasoningEffort: "xhigh" },
      messages: [{ role: "user", content: "Solve this." }]
    });

    assert.deepEqual(sentBody?.reasoning, { effort: "xhigh" });
  });
});

function successfulResponse(): Response {
  return new Response(
    JSON.stringify({
      model: "gpt-test",
      output_text: "ok",
      usage: { input_tokens: 3, output_tokens: 1 },
      status: "completed"
    }),
    {
      status: 200,
      headers: { "Content-Type": "application/json" }
    }
  );
}
