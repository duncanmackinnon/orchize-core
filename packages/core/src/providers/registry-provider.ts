import type {
  CompletionCandidate,
  CompletionRequest,
  ModelDescriptor,
  ProviderRequest,
  ProviderResponse
} from "@orchize/contracts";
import type { ModelProvider } from "./model-provider.js";
import type { ProviderRegistry } from "./provider-registry.js";
import { parseModelReference } from "../config.js";

/**
 * Presents a multi-provider registry through the legacy ModelProvider surface.
 * Model ownership is resolved from cached metadata and falls back to the
 * configured provider until metadata has been refreshed.
 */
export class RegistryProvider implements ModelProvider {
  readonly id = "registry";

  constructor(
    private readonly registry: ProviderRegistry,
    private readonly defaultProvider: string
  ) {}

  isAvailable(): boolean {
    return this.registry.listProviders().some((provider) => provider.isAvailable());
  }

  listModels(): Promise<ModelDescriptor[]> {
    return Promise.resolve(this.registry.listModels());
  }

  complete(request: ProviderRequest): Promise<ProviderResponse> {
    const parsed = parseModelReference(request.model);
    return this.registry.complete(this.providerFor(request.model), {
      ...request,
      model: parsed.id
    });
  }

  completeFim(
    request: CompletionRequest,
    model: string
  ): Promise<CompletionCandidate[]> {
    const parsed = parseModelReference(model);
    return this.registry.completeFim(this.providerFor(model), request, parsed.id);
  }

  private providerFor(model: string): string {
    const parsed = parseModelReference(model);
    return parsed.provider ?? this.registry.descriptor(model)?.provider ?? this.defaultProvider;
  }
}
