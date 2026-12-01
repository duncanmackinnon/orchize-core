import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { MockProvider } from "../providers/mock-provider.js";
import { ProviderRegistry } from "../providers/provider-registry.js";
import { CompletionService } from "./completion-service.js";

describe("CompletionService", () => {
  it("uses a FIM-capable route and returns cache hits without another request", async () => {
    const mock = new MockProvider();
    const registry = new ProviderRegistry([mock]);
    registry.seedModels(await mock.listModels());
    const observations: Array<{ cacheHit: boolean; id: string }> = [];
    const service = new CompletionService(registry, "mock-model", {
      onObservation: ({ request, cacheHit }) => {
        observations.push({ cacheHit, id: request.id });
      }
    });
    const request = {
      id: "completion-1",
      languageId: "typescript",
      filePath: "src/a.ts",
      prefix: "//",
      suffix: "",
      cursorOffset: 2,
      maxTokens: 16,
      privacyClass: "workspace" as const
    };
    const first = await service.complete(request);
    const second = await service.complete({ ...request, id: "completion-2" });
    assert.equal(first[0]?.provider, "mock");
    assert.equal(first[0]?.cacheHit, false);
    assert.equal(second[0]?.cacheHit, true);
    assert.equal(second[0]?.latencyMs, 0);
    assert.deepEqual(observations, [
      { cacheHit: false, id: "completion-1" },
      { cacheHit: true, id: "completion-2" }
    ]);
  });

  it("honors the configured completion model instead of an arbitrary faster model", async () => {
    const mock = new MockProvider();
    const registry = new ProviderRegistry([mock]);
    const models = await mock.listModels();
    registry.seedModels(
      models.map((model) => ({
        ...model,
        health: {
          ...model.health,
          p50LatencyMs: model.id === "mock-model" ? 500 : 1
        },
        pricing:
          model.id === "mock-model"
            ? { inputPerMillionUsd: 10, outputPerMillionUsd: 10 }
            : { inputPerMillionUsd: 0, outputPerMillionUsd: 0 }
      }))
    );
    const service = new CompletionService(registry, "mock-model", {
      defaultProvider: "mock"
    });

    const [candidate] = await service.complete({
      id: "configured-completion",
      languageId: "typescript",
      filePath: "src/a.ts",
      prefix: "//",
      suffix: "",
      cursorOffset: 2,
      maxTokens: 16,
      privacyClass: "workspace"
    });

    assert.equal(candidate?.provider, "mock");
    assert.equal(candidate?.model, "mock-model");
  });
});
