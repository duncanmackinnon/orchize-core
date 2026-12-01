import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  defaultModelReferences,
  modelReferenceValue,
  parseModelReference,
  readConfig
} from "./config.js";

describe("router config model references", () => {
  it("parses provider-qualified model references", () => {
    assert.deepEqual(parseModelReference("openai:gpt-5.5"), {
      provider: "openai",
      id: "gpt-5.5"
    });
    assert.deepEqual(parseModelReference("openai/gpt-5.5"), {
      provider: undefined,
      id: "openai/gpt-5.5"
    });
    assert.equal(
      modelReferenceValue({
        provider: "openrouter",
        id: "openai/gpt-5.5"
      }),
      "openrouter:openai/gpt-5.5"
    );
  });

  it("builds BYOK defaults and catalog overrides from env", () =>
    withEnv(
      {
        ALTCANVAS_DEFAULT_PROVIDER: "openai",
        ALTCANVAS_CHEAP_MODEL: "openrouter:google/gemini-2.5-flash",
        ALTCANVAS_COMPLETION_MODEL: "local:local-code",
        ALTCANVAS_MODEL_CATALOG_JSON: JSON.stringify([
          {
            id: "kimi-k2",
            provider: "openrouter",
            displayName: "Kimi K2 via OpenRouter",
            capabilities: {
              chat: true,
              tools: true,
              reasoning: true,
              vision: false,
              embeddings: false,
              fim: false,
              structuredOutput: true
            },
            contextWindow: 128000,
            maxOutputTokens: 16000,
            privacyClass: "confidential",
            pricing: {
              inputPerMillionUsd: 0.15,
              outputPerMillionUsd: 2.5
            },
            enabled: true
          }
        ])
      },
      () => {
        const config = readConfig([]);
        assert.equal(config.defaultProvider, "openai");
        assert.equal(config.models.cheap, "google/gemini-2.5-flash");
        assert.equal(config.modelProviders?.cheap, "openrouter");
        assert.equal(config.completionModel, "local-code");
        assert.equal(config.modelProviders?.completion, "local");
        assert.ok(
          config.modelCatalog?.some(
            (model) => model.provider === "openrouter" && model.id === "kimi-k2"
          )
        );
      }
    ));

  it("auto-selects a configured real provider instead of forcing mock", () =>
    withEnv(
      {
        ALTCANVAS_DEFAULT_PROVIDER: "auto",
        OPENROUTER_API_KEY: undefined,
        OPENAI_API_KEY: "test-openai-key",
        ANTHROPIC_API_KEY: undefined,
        GOOGLE_API_KEY: undefined,
        ALTCANVAS_LOCAL_MODEL_URL: undefined
      },
      () => {
        const config = readConfig([]);
        assert.equal(config.defaultProvider, "openai");
      }
    ));

  it("keeps every subscription default role on Codex without advertising FIM support", () =>
    withEnv(
      {
        ALTCANVAS_DEFAULT_PROVIDER: "codex",
        ALTCANVAS_CHEAP_MODEL: undefined,
        ALTCANVAS_MID_MODEL: undefined,
        ALTCANVAS_FRONTIER_MODEL: undefined,
        ALTCANVAS_JUDGE_MODEL: undefined,
        ALTCANVAS_COMPLETION_MODEL: undefined,
        ALTCANVAS_MODEL_CATALOG_JSON: undefined
      },
      () => {
        const config = readConfig([]);
        assert.equal(config.defaultProvider, "codex");
        for (const ref of Object.values(defaultModelReferences(config))) {
          assert.equal(ref.provider, "codex");
          assert.equal(ref.id, "codex-subscription-auto");
          assert.equal(modelReferenceValue(ref), "codex:codex-subscription-auto");
        }
        const descriptor = config.modelCatalog?.find(
          (model) => model.provider === "codex" && model.id === "codex-subscription-auto"
        );
        assert.ok(descriptor);
        assert.equal(descriptor.capabilities.fim, false);
      }
    ));

  it("preserves explicit model overrides when Codex is the default provider", () =>
    withEnv(
      {
        ALTCANVAS_DEFAULT_PROVIDER: "codex",
        ALTCANVAS_CHEAP_MODEL: "codex:gpt-test:reasoning-low",
        ALTCANVAS_FRONTIER_MODEL: "openai:gpt-explicit",
        ALTCANVAS_COMPLETION_MODEL: "local:local-completion"
      },
      () => {
        const refs = defaultModelReferences(readConfig([]));
        assert.equal(modelReferenceValue(refs.cheap), "codex:gpt-test:reasoning-low");
        assert.equal(modelReferenceValue(refs.frontier), "openai:gpt-explicit");
        assert.equal(modelReferenceValue(refs.completion), "local:local-completion");
      }
    ));

  it("ships current benchmarked OpenRouter routes with exact effort and pricing metadata", () => {
    const catalog = readConfig([]).modelCatalog ?? [];
    for (const expected of [
      ["moonshotai/kimi-k3", "max", 3, 15],
      ["x-ai/grok-4.5", "high", 2, 6],
      ["google/gemini-3.6-flash", "high", 1.5, 7.5]
    ] as const) {
      const model = catalog.find(
        (candidate) =>
          candidate.provider === "openrouter" && candidate.id === expected[0]
      );
      assert.ok(model, `missing current route ${expected[0]}`);
      assert.ok(model.supportedReasoningEfforts?.includes(expected[1]));
      assert.equal(model.pricing.inputPerMillionUsd, expected[2]);
      assert.equal(model.pricing.outputPerMillionUsd, expected[3]);
    }
  });

  it("ships officially sourced prices for current direct OpenAI routes", () => {
    const catalog = readConfig([]).modelCatalog ?? [];
    for (const expected of [
      ["gpt-5.6-sol", 4, 20, 0.4],
      ["gpt-5.6-terra", 2, 12, 0.2],
      ["gpt-5.6-luna", 0.2, 1.2, 0.02],
      ["gpt-5.5", 5, 30, 0.5],
      ["gpt-5.4", 2.5, 15, 0.25],
      ["gpt-5.4-mini", 0.75, 4.5, 0.075],
      ["gpt-5.4-nano", 0.2, 1.25, 0.02]
    ] as const) {
      const model = catalog.find(
        (candidate) =>
          candidate.provider === "openai" && candidate.id === expected[0]
      );
      assert.ok(model, `missing current OpenAI route ${expected[0]}`);
      assert.equal(model.pricing.inputPerMillionUsd, expected[1]);
      assert.equal(model.pricing.outputPerMillionUsd, expected[2]);
      assert.equal(model.pricing.cacheReadPerMillionUsd, expected[3]);
      assert.equal(model.metadata?.pricingStatus, "official");
      assert.match(String(model.metadata?.pricingSourceUrl), /^https:\/\/developers\.openai\.com\//);
    }
  });

  it("uses the named Qwen3.5 profile for a local-first launch", () =>
    withEnv(
      {
        ALTCANVAS_DEFAULT_PROVIDER: "local",
        ALTCANVAS_LOCAL_MODEL: "orchize-qwen3.5-4b:q4_k_m",
        ALTCANVAS_CHEAP_MODEL: undefined,
        ALTCANVAS_MID_MODEL: undefined,
        ALTCANVAS_FRONTIER_MODEL: undefined,
        ALTCANVAS_JUDGE_MODEL: undefined,
        ALTCANVAS_COMPLETION_MODEL: undefined
      },
      () => {
        const config = readConfig([]);
        assert.equal(config.defaultProvider, "local");
        assert.equal(config.models.cheap, "orchize-qwen3.5-4b:q4_k_m");
        assert.equal(config.models.mid, "orchize-qwen3.5-4b:q4_k_m");
        assert.equal(config.completionModel, "orchize-qwen3.5-4b:q4_k_m");
        assert.equal(config.modelProviders?.cheap, "local");
      }
    ));
});

function withEnv(
  values: Record<string, string | undefined>,
  run: () => void
): void {
  const previous = new Map<string, string | undefined>();
  for (const key of Object.keys(values)) {
    previous.set(key, process.env[key]);
    const value = values[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    run();
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}
