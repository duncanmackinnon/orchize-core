import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { AnthropicProvider } from "./anthropic-provider.js";
import { GoogleProvider } from "./google-provider.js";
import {
  OpenAICompatibleProvider,
  parseOpenAIEventStream
} from "./openai-compatible-provider.js";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("provider model discovery", () => {
  it("discovers current Anthropic models from the provider models API", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input), init });
      return jsonResponse({
        data: [
          {
            id: "claude-opus-4-8-20260710",
            display_name: "Claude Opus 4.8",
            max_input_tokens: 200_000,
            max_tokens: 16_384,
            capabilities: { tool_use: true }
          }
        ]
      });
    }) as typeof fetch;

    const provider = new AnthropicProvider(async () => "anthropic-key");
    const models = await provider.listModels();

    assert.equal(calls[0]?.url, "https://api.anthropic.com/v1/models");
    assert.equal(models.length, 1);
    assert.equal(models[0]?.provider, "anthropic");
    assert.equal(models[0]?.id, "claude-opus-4-8-20260710");
    assert.equal(models[0]?.contextWindow, 200_000);
    assert.equal(models[0]?.maxOutputTokens, 16_384);
    assert.equal(models[0]?.metadata?.source, "provider_models_api");
    assert.deepEqual(models[0]?.supportedReasoningEfforts, [
      "low",
      "medium",
      "high",
      "xhigh",
      "max"
    ]);
  });

  it("discovers current Google generation models and skips embedding-only models", async () => {
    const calls: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      calls.push(String(input));
      return jsonResponse({
        models: [
          {
            name: "models/gemini-3.1-pro-preview",
            displayName: "Gemini 3.1 Pro Preview",
            inputTokenLimit: 1_000_000,
            outputTokenLimit: 65_536,
            supportedGenerationMethods: ["generateContent", "countTokens"]
          },
          {
            name: "models/text-embedding-test",
            displayName: "Embedding Test",
            supportedGenerationMethods: ["embedContent"]
          }
        ]
      });
    }) as typeof fetch;

    const provider = new GoogleProvider(async () => "google-key");
    const models = await provider.listModels();

    assert.match(calls[0] ?? "", /generativelanguage\.googleapis\.com\/v1beta\/models/);
    assert.match(calls[0] ?? "", /key=google-key/);
    assert.equal(models.length, 1);
    assert.equal(models[0]?.provider, "google");
    assert.equal(models[0]?.id, "gemini-3.1-pro-preview");
    assert.equal(models[0]?.contextWindow, 1_000_000);
    assert.equal(models[0]?.maxOutputTokens, 65_536);
    assert.equal(models[0]?.metadata?.source, "provider_models_api");
    assert.deepEqual(models[0]?.supportedReasoningEfforts, [
      "minimal",
      "low",
      "medium",
      "high"
    ]);
  });

  it("maps exact reasoning effort to Anthropic and Google native fields", async () => {
    let anthropicBody: Record<string, unknown> | undefined;
    let googleBody: Record<string, unknown> | undefined;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      if (url.includes("anthropic.com")) {
        anthropicBody = body;
        return jsonResponse({
          model: "claude-opus-4-8",
          content: [{ type: "text", text: "ok" }],
          usage: { input_tokens: 3, output_tokens: 1 },
          stop_reason: "end_turn"
        });
      }
      googleBody = body;
      return jsonResponse({
        candidates: [
          { content: { parts: [{ text: "ok" }] }, finishReason: "STOP" }
        ],
        usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 1 }
      });
    }) as typeof fetch;

    await new AnthropicProvider(async () => "anthropic-key").complete({
      model: "claude-opus-4-8",
      executionSettings: { reasoningEffort: "xhigh" },
      messages: [{ role: "user", content: "Solve this." }]
    });
    await new GoogleProvider(async () => "google-key").complete({
      model: "gemini-3.1-pro-preview",
      executionSettings: { reasoningEffort: "high" },
      messages: [{ role: "user", content: "Solve this." }]
    });

    assert.deepEqual(anthropicBody?.output_config, { effort: "xhigh" });
    assert.deepEqual(
      (googleBody?.generationConfig as Record<string, unknown>)?.thinkingConfig,
      { thinkingLevel: "HIGH" }
    );
  });

  it("uses the current OpenAI-compatible base URL without restart", async () => {
    const calls: string[] = [];
    let baseUrl = "http://127.0.0.1:1234/v1";
    globalThis.fetch = (async (input: string | URL | Request) => {
      calls.push(String(input));
      return jsonResponse({
        data: [{ id: calls.length === 1 ? "first-local" : "second-local" }]
      });
    }) as typeof fetch;

    const provider = new OpenAICompatibleProvider({
      id: "local",
      baseUrl: () => baseUrl,
      defaultModels: ["fallback-local"],
      local: true
    });

    const first = await provider.listModels();
    baseUrl = "http://127.0.0.1:11434/v1";
    const second = await provider.listModels();

    assert.equal(calls[0], "http://127.0.0.1:1234/v1/models");
    assert.equal(calls[1], "http://127.0.0.1:11434/v1/models");
    assert.equal(first[0]?.id, "first-local");
    assert.equal(second[0]?.id, "second-local");
  });

  it("applies the bounded local profile and disables hidden reasoning", async () => {
    let requestBody: Record<string, unknown> | undefined;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).endsWith("/models")) {
        return jsonResponse({
          data: [{ id: "orchize-qwen3.5-4b:q4_k_m" }]
        });
      }
      requestBody = JSON.parse(String(init?.body ?? "{}")) as Record<
        string,
        unknown
      >;
      return jsonResponse({
        model: "orchize-qwen3.5-4b:q4_k_m",
        choices: [
          {
            message: { content: "ok" },
            finish_reason: "stop"
          }
        ],
        usage: { prompt_tokens: 10, completion_tokens: 1 }
      });
    }) as typeof fetch;

    const provider = new OpenAICompatibleProvider({
      id: "local",
      baseUrl: "http://127.0.0.1:11434/v1",
      defaultModels: ["orchize-qwen3.5-4b:q4_k_m"],
      local: true,
      contextWindow: 8_192,
      maxOutputTokens: 4_096,
      reasoningEffort: "none"
    });
    const fallbackModels = await provider.listModels();
    await provider.complete({
      model: "orchize-qwen3.5-4b:q4_k_m",
      messages: [{ role: "user", content: "Reply with ok." }],
      maxTokens: 128
    });

    assert.equal(fallbackModels[0]?.contextWindow, 8_192);
    assert.equal(fallbackModels[0]?.maxOutputTokens, 4_096);
    assert.equal(requestBody?.reasoning_effort, "none");
    assert.equal(requestBody?.stream, true);
  });

  it("reassembles streamed local content, usage, and tool-call arguments", () => {
    const body = parseOpenAIEventStream(
      [
        'data: {"model":"local-model","choices":[{"delta":{"content":"hel","tool_calls":[{"index":0,"id":"call-1","type":"function","function":{"name":"read_","arguments":"{\\"pa"}}]},"finish_reason":null}]}',
        'data: {"choices":[{"delta":{"content":"lo","tool_calls":[{"index":0,"function":{"name":"file","arguments":"th\\":\\"README.md\\"}"}}]},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":12,"completion_tokens":7}}',
        "data: [DONE]"
      ].join("\n\n")
    );

    assert.equal(body.model, "local-model");
    assert.equal(body.choices?.[0]?.message?.content, "hello");
    assert.equal(body.choices?.[0]?.message?.tool_calls?.[0]?.function?.name, "read_file");
    assert.equal(
      body.choices?.[0]?.message?.tool_calls?.[0]?.function?.arguments,
      '{"path":"README.md"}'
    );
    assert.equal(body.usage?.prompt_tokens, 12);
    assert.equal(body.usage?.completion_tokens, 7);
  });

  it("recovers a local server tool-argument failure as a structured text action", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      bodies.push(
        JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>
      );
      if (bodies.length === 1) {
        return {
          ok: false,
          status: 500,
          text: async () =>
            '{"error":{"message":"invalid tool call arguments: unexpected end of JSON input"}}'
        } as Response;
      }
      return jsonResponse({
        model: "orchize-qwen3.5-4b:q4_k_m",
        choices: [
          {
            message: {
              content:
                '{"type":"tool","tool":"write_file","args":{"path":"proof.txt","content":"ok\\n"}}'
            },
            finish_reason: "stop"
          }
        ],
        usage: { prompt_tokens: 20, completion_tokens: 10 }
      });
    }) as typeof fetch;
    const provider = new OpenAICompatibleProvider({
      id: "local",
      baseUrl: "http://127.0.0.1:11434/v1",
      local: true
    });

    const response = await provider.complete({
      model: "orchize-qwen3.5-4b:q4_k_m",
      messages: [{ role: "user", content: "Write proof.txt." }],
      tools: [
        {
          name: "write_file",
          description: "Write one file.",
          inputSchema: {
            type: "object",
            properties: { path: { type: "string" } },
            required: ["path"]
          },
          outputSchema: { type: "object" },
          sideEffects: ["write_workspace"],
          minimumTrust: "supervised",
          approvalClass: "always",
          timeoutMs: 1_000,
          idempotent: true,
          controllerOnlyWrite: true,
          redactOutput: false
        }
      ],
      idempotencyKey: "turn-5"
    });

    assert.equal(bodies.length, 2);
    assert.equal(bodies[1]?.tool_choice, "none");
    assert.equal(bodies[1]?.tools, undefined);
    assert.deepEqual(bodies[1]?.response_format, { type: "json_object" });
    const retryMessages = bodies[1]?.messages as Array<{
      role?: string;
      content?: string;
    }>;
    assert.equal(retryMessages[0]?.role, "system");
    assert.equal(
      retryMessages.filter((message) => message.role === "system").length,
      1
    );
    assert.match(
      retryMessages[0]?.content ?? "",
      /native tool serialization failed/i
    );
    assert.match(response.content, /write_file/);
  });

  it("lets an exact route setting override a provider default", async () => {
    let requestBody: Record<string, unknown> | undefined;
    globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      requestBody = JSON.parse(String(init?.body ?? "{}")) as Record<
        string,
        unknown
      >;
      return jsonResponse({
        model: "reasoning-model",
        choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 3, completion_tokens: 1 }
      });
    }) as typeof fetch;
    const provider = new OpenAICompatibleProvider({
      id: "compatible",
      baseUrl: "https://compatible.test/v1",
      reasoningEffort: "none"
    });

    await provider.complete({
      model: "reasoning-model",
      executionSettings: { reasoningEffort: "high" },
      messages: [{ role: "user", content: "Solve this." }]
    });

    assert.equal(requestBody?.reasoning_effort, "high");
  });
});

function jsonResponse(body: unknown): Response {
  return {
    ok: true,
    status: 200,
    json: async () => body
  } as Response;
}
