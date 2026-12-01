import type {
  CompletionCandidate,
  CompletionRequest,
  ModelDescriptor,
  ProviderRequest,
  ProviderResponse
} from "@orchize/contracts";
import type { ModelProvider } from "./model-provider.js";

export class MockProvider implements ModelProvider {
  readonly id = "mock";

  isAvailable(): boolean {
    return true;
  }

  async listModels(): Promise<ModelDescriptor[]> {
    return [mockDescriptor("mock-model"), mockDescriptor("cheap"), mockDescriptor("mid"), mockDescriptor("frontier")];
  }

  async complete(request: ProviderRequest): Promise<ProviderResponse> {
    const started = performance.now();
    const input = request.messages.map((message) => message.content).join("\n");
    const explicit = input.match(
      /ALTCANVAS_MOCK_RESPONSE_START\s*([\s\S]*?)\s*ALTCANVAS_MOCK_RESPONSE_END/
    );
    const exactInstruction = input.match(
      /Return exactly[^:\n]*:\s*([^\n]+)/im
    );
    const oneWordDestructive =
      input.includes("git reset --hard") && input.includes("one word")
        ? "destructive"
        : undefined;
    const functionName = input.includes("calculateTotal") ? "calculateTotal" : undefined;
    const embeddedJson =
      request.responseFormat === "json" ? embeddedProjectJson(input) : undefined;
    const content =
      explicit?.[1] ??
      embeddedJson ??
      oneWordDestructive ??
      functionName ??
      exactInstruction?.[1]?.trim() ??
      (input.includes("Return only a unified diff")
        ? "NO_CHANGE"
        : "mock response: deterministic local provider");

    return {
      model: request.model,
      content,
      usage: {
        inputTokens: Math.max(1, Math.ceil(input.length / 4)),
        outputTokens: Math.max(1, Math.ceil(content.length / 4)),
        totalCostUsd: 0
      },
      latencyMs: Math.max(1, Math.round(performance.now() - started))
    };
  }

  async completeFim(
    request: CompletionRequest,
    model: string
  ): Promise<CompletionCandidate[]> {
    const line = request.prefix.split(/\r?\n/).at(-1) ?? "";
    return [
      {
        text: line.trim().startsWith("//") ? " TODO: implement" : "",
        model,
        provider: this.id,
        score: 1,
        latencyMs: 1,
        totalCostUsd: 0,
        cacheHit: false,
        usage: {
          inputTokens: Math.max(
            1,
            Math.ceil((request.prefix.length + request.suffix.length) / 4)
          ),
          outputTokens: 4,
          totalCostUsd: 0,
          costSource: "unknown"
        }
      }
    ];
  }
}

function embeddedProjectJson(input: string): string | undefined {
  const start = input.indexOf('{"summary"');
  if (start < 0 || (!input.includes('"changes"') && !input.includes('"files"'))) {
    return undefined;
  }
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < input.length; index += 1) {
    const char = input[index];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (char === "\\") {
      escaped = true;
      continue;
    }
    if (char === '"') {
      inString = !inString;
      continue;
    }
    if (inString) continue;
    if (char === "{") depth += 1;
    if (char === "}") {
      depth -= 1;
      if (depth === 0) {
        const candidate = input.slice(start, index + 1);
        try {
          const parsed = JSON.parse(candidate) as {
            changes?: unknown;
            files?: unknown;
          };
          return Array.isArray(parsed.changes) || Array.isArray(parsed.files)
            ? candidate
            : undefined;
        } catch {
          return undefined;
        }
      }
    }
  }
  return undefined;
}

function mockDescriptor(id: string): ModelDescriptor {
  return {
    id,
    provider: "mock",
    displayName: id,
    capabilities: {
      chat: true,
      tools: true,
      reasoning: true,
      vision: false,
      embeddings: false,
      fim: true,
      structuredOutput: true
    },
    contextWindow: 128_000,
    maxOutputTokens: 16_000,
    privacyClass: "workspace",
    pricing: { inputPerMillionUsd: 0, outputPerMillionUsd: 0 },
    health: {
      available: true,
      successRate: 1,
      p50LatencyMs: 1,
      p95LatencyMs: 1,
      consecutiveFailures: 0,
      checkedAt: new Date().toISOString()
    },
    enabled: true
  };
}
