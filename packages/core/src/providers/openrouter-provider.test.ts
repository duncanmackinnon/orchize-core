import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { OpenRouterProvider } from "./openrouter-provider.js";

describe("OpenRouterProvider reasoning routes", () => {
  it("discovers supported efforts and sends the selected effort", async () => {
    let requestBody: Record<string, unknown> | undefined;
    const provider = new OpenRouterProvider(
      async () => "test-key",
      "https://openrouter.test/api/v1",
      (async (input, init) => {
        if (String(input).endsWith("/models")) {
          return jsonResponse({
            data: [
              {
                id: "google/gemini-3.1-pro-preview",
                supported_parameters: ["reasoning", "tools"],
                reasoning: {
                  supported_efforts: ["minimal", "low", "medium", "high"],
                  default_effort: "medium"
                }
              }
            ]
          });
        }
        requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return jsonResponse({
          model: "google/gemini-3.1-pro-preview",
          choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 3, completion_tokens: 1, cost: 0.001 }
        });
      }) as typeof fetch
    );

    const models = await provider.listModels();
    await provider.complete({
      model: "google/gemini-3.1-pro-preview",
      executionSettings: { reasoningEffort: "high" },
      messages: [{ role: "user", content: "Solve this." }]
    });

    assert.deepEqual(models[0]?.supportedReasoningEfforts, [
      "minimal",
      "low",
      "medium",
      "high"
    ]);
    assert.deepEqual(requestBody?.reasoning, { effort: "high" });
  });
});

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" }
  });
}
