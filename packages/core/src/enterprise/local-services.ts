import type {
  ArtifactStore,
  AuditSink,
  IdentityProvider,
  ManagedConfigurationProvider,
  ProviderConnectionTestResult,
  RunArtifact,
  RunEvent,
  SecretsProvider
} from "@orchize/contracts";
import type { TelemetryStore } from "../telemetry/telemetry-store.js";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  scryptSync
} from "node:crypto";
import os from "node:os";
import path from "node:path";

export type LocalSecretSource =
  | "environment"
  | "desktop_secret_storage"
  | "router_local_secret"
  | "router_memory";

export class LocalIdentityProvider implements IdentityProvider {
  async getActor(): Promise<{ id: string; displayName: string }> {
    return { id: "local-user", displayName: "Local User" };
  }
}

export class LocalManagedConfigurationProvider
  implements ManagedConfigurationProvider
{
  constructor(private readonly values: Record<string, unknown> = {}) {}

  async get<T>(key: string): Promise<T | undefined> {
    return this.values[key] as T | undefined;
  }
}

export class MemorySecretsProvider implements SecretsProvider {
  private readonly values = new Map<string, string>();
  private readonly sources = new Map<string, LocalSecretSource>();

  async get(name: string): Promise<string | undefined> {
    return this.values.get(name);
  }

  async set(
    name: string,
    value: string,
    source: LocalSecretSource = "router_memory"
  ): Promise<void> {
    this.values.set(name, value);
    this.sources.set(name, source);
  }

  async delete(name: string): Promise<void> {
    this.values.delete(name);
    this.sources.delete(name);
  }

  status(): Record<string, boolean> {
    return Object.fromEntries(
      [...this.values.keys()].sort().map((key) => [key, true])
    );
  }

  fingerprint(name: string): string | undefined {
    const value = this.values.get(name);
    if (!value) return undefined;
    return createHash("sha256")
      .update("orchize-provider-credential-binding-v1\0", "utf8")
      .update(name, "utf8")
      .update("\0", "utf8")
      .update(value, "utf8")
      .digest("hex");
  }

  replace(values: Record<string, string>): void {
    this.values.clear();
    this.sources.clear();
    for (const [key, value] of Object.entries(values)) {
      if (value) this.values.set(key, value);
      if (value) this.sources.set(key, "router_memory");
    }
  }

  async sync(
    values: Record<string, string>,
    deletedNames: string[] = []
  ): Promise<void> {
    for (const name of deletedNames) {
      await this.delete(name);
    }
    for (const [name, value] of Object.entries(values)) {
      // A key deliberately saved from the mobile/local controller is durable
      // and may be newer than the desktop extension's startup snapshot. The
      // desktop credential editor persists explicit changes through the HTTP
      // credential endpoint, so background reconnects must not roll them back.
      if (this.source(name) === "router_local_secret") continue;
      if (value) await this.set(name, value, "desktop_secret_storage");
    }
  }

  source(name: string): LocalSecretSource | undefined {
    return this.values.has(name) ? this.sources.get(name) : undefined;
  }

  protected secretEntries(): Array<{
    name: string;
    value: string;
    source: LocalSecretSource;
  }> {
    return [...this.values.entries()].map(([name, value]) => ({
      name,
      value,
      source: this.sources.get(name) ?? "router_memory"
    }));
  }
}

interface LocalSecretFile {
  version: 1;
  salt: string;
  iv: string;
  tag: string;
  ciphertext: string;
  updatedAt: string;
}

interface LocalSettingsFile {
  version: 1;
  localModelUrl?: string;
  localModelTest?: {
    endpointUrl: string;
    result: ProviderConnectionTestResult;
  };
  providerTests?: Record<
    string,
    {
      credentialFingerprint: string;
      result: ProviderConnectionTestResult;
    }
  >;
  updatedAt: string;
}

export class PersistentLocalSecretsProvider extends MemorySecretsProvider {
  private loading = false;

  private constructor(private readonly filePath: string) {
    super();
  }

  static async open(filePath: string): Promise<PersistentLocalSecretsProvider> {
    const provider = new PersistentLocalSecretsProvider(filePath);
    await provider.load();
    return provider;
  }

  override async set(
    name: string,
    value: string,
    source: LocalSecretSource = "router_memory"
  ): Promise<void> {
    await super.set(name, value, source);
    if (!this.loading) await this.persist();
  }

  override async delete(name: string): Promise<void> {
    await super.delete(name);
    if (!this.loading) await this.persist();
  }

  private async load(): Promise<void> {
    this.loading = true;
    try {
      const raw = await readFile(this.filePath, "utf8").catch((error: unknown) => {
        if ((error as { code?: string }).code === "ENOENT") return undefined;
        throw error;
      });
      if (!raw) return;
      const parsed = JSON.parse(raw) as LocalSecretFile;
      const values = decryptLocalSecrets(parsed);
      for (const [name, value] of Object.entries(values)) {
        if (value) await super.set(name, value, "router_local_secret");
      }
    } finally {
      this.loading = false;
    }
  }

  private async persist(): Promise<void> {
    const persisted = Object.fromEntries(
      this.secretEntries()
        .filter((entry) => entry.source === "router_local_secret")
        .map((entry) => [entry.name, entry.value])
    );
    await mkdir(path.dirname(this.filePath), { recursive: true });
    await writeFile(
      this.filePath,
      `${JSON.stringify(encryptLocalSecrets(persisted), null, 2)}\n`,
      { encoding: "utf8", mode: 0o600 }
    );
  }
}

export class PersistentLocalSettingsProvider {
  private localModelUrlValue: string | undefined;
  private localModelTestValue:
    | { endpointUrl: string; result: ProviderConnectionTestResult }
    | undefined;
  private providerTestValues: NonNullable<LocalSettingsFile["providerTests"]> = {};

  private constructor(private readonly filePath: string) {}

  static async open(filePath: string): Promise<PersistentLocalSettingsProvider> {
    const provider = new PersistentLocalSettingsProvider(filePath);
    await provider.load();
    return provider;
  }

  localModelUrl(): string | undefined {
    return this.localModelUrlValue;
  }

  localModelTestResult(
    endpointUrl = this.localModelUrlValue
  ): ProviderConnectionTestResult | undefined {
    if (
      !this.localModelTestValue ||
      this.localModelTestValue.endpointUrl !== normalizeOptionalString(endpointUrl)
    ) {
      return undefined;
    }
    return structuredClone(this.localModelTestValue.result);
  }

  async setLocalModelUrl(value: string | undefined): Promise<void> {
    const normalized = normalizeOptionalString(value);
    if (normalized !== this.localModelUrlValue) {
      this.localModelTestValue = undefined;
    }
    this.localModelUrlValue = normalized;
    await this.persist();
  }

  async setLocalModelTestResult(
    result: ProviderConnectionTestResult | undefined,
    endpointUrl = this.localModelUrlValue
  ): Promise<void> {
    const normalizedEndpoint = normalizeOptionalString(endpointUrl);
    this.localModelTestValue =
      result && normalizedEndpoint
        ? {
            endpointUrl: normalizedEndpoint,
            result: structuredClone(result)
          }
        : undefined;
    await this.persist();
  }

  providerTestResult(
    provider: string,
    credentialFingerprint: string
  ): ProviderConnectionTestResult | undefined {
    const saved = this.providerTestValues[provider];
    if (!saved || saved.credentialFingerprint !== credentialFingerprint) {
      return undefined;
    }
    return structuredClone(saved.result);
  }

  async setProviderTestResult(
    provider: string,
    credentialFingerprint: string,
    result: ProviderConnectionTestResult
  ): Promise<void> {
    this.providerTestValues[provider] = {
      credentialFingerprint,
      result: persistentProviderTestResult(result)
    };
    await this.persist();
  }

  async clearProviderTestResult(provider: string): Promise<void> {
    if (!(provider in this.providerTestValues)) return;
    delete this.providerTestValues[provider];
    await this.persist();
  }

  private async load(): Promise<void> {
    const raw = await readFile(this.filePath, "utf8").catch((error: unknown) => {
      if ((error as { code?: string }).code === "ENOENT") return undefined;
      throw error;
    });
    if (!raw) return;
    const parsed = JSON.parse(raw) as LocalSettingsFile;
    if (parsed.version !== 1) {
      throw new Error("Unsupported local settings file version.");
    }
    this.localModelUrlValue = normalizeOptionalString(parsed.localModelUrl);
    this.localModelTestValue = parsed.localModelTest;
    this.providerTestValues = parsed.providerTests ?? {};
  }

  private async persist(): Promise<void> {
    const payload: LocalSettingsFile = {
      version: 1,
      localModelUrl: this.localModelUrlValue,
      localModelTest: this.localModelTestValue,
      providerTests: this.providerTestValues,
      updatedAt: new Date().toISOString()
    };
    await mkdir(path.dirname(this.filePath), { recursive: true });
    await writeFile(this.filePath, `${JSON.stringify(payload, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600
    });
  }
}

function persistentProviderTestResult(
  result: ProviderConnectionTestResult
): ProviderConnectionTestResult {
  return {
    provider: result.provider,
    ok: result.ok,
    model: result.model,
    latencyMs: result.latencyMs,
    estimatedCostUsd: result.estimatedCostUsd,
    message: result.message,
    testedAt: result.testedAt
  };
}

function encryptLocalSecrets(values: Record<string, string>): LocalSecretFile {
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = localSecretKey(salt);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([
    cipher.update(JSON.stringify(values), "utf8"),
    cipher.final()
  ]);
  return {
    version: 1,
    salt: salt.toString("base64"),
    iv: iv.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
    ciphertext: ciphertext.toString("base64"),
    updatedAt: new Date().toISOString()
  };
}

function decryptLocalSecrets(file: LocalSecretFile): Record<string, string> {
  if (file.version !== 1) throw new Error("Unsupported local secret file version.");
  const salt = Buffer.from(file.salt, "base64");
  const iv = Buffer.from(file.iv, "base64");
  const key = localSecretKey(salt);
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(Buffer.from(file.tag, "base64"));
  const plaintext = Buffer.concat([
    decipher.update(Buffer.from(file.ciphertext, "base64")),
    decipher.final()
  ]).toString("utf8");
  const parsed = JSON.parse(plaintext) as Record<string, unknown>;
  return Object.fromEntries(
    Object.entries(parsed)
      .filter(([, value]) => typeof value === "string" && value.length > 0)
      .map(([name, value]) => [name, value as string])
  );
}

function normalizeOptionalString(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function localSecretKey(salt: Buffer): Buffer {
  const user = os.userInfo().username;
  const material = [
    "orchize-router-local-secrets-v1",
    user,
    os.hostname(),
    os.homedir()
  ].join("|");
  return scryptSync(material, salt, 32);
}

export class LocalAuditSink implements AuditSink {
  constructor(private readonly telemetry: TelemetryStore) {}

  async write(event: RunEvent): Promise<void> {
    await this.telemetry.appendRunEvent(event);
  }
}

export class LocalArtifactStore implements ArtifactStore {
  constructor(private readonly telemetry: TelemetryStore) {}

  async put(artifact: RunArtifact): Promise<void> {
    await this.telemetry.saveArtifact(artifact);
  }

  async get(id: string): Promise<RunArtifact | undefined> {
    for (const run of this.telemetry.listRuns()) {
      const found = this.telemetry
        .listArtifacts(run.id)
        .find((artifact) => artifact.id === id);
      if (found) return found;
    }
    return undefined;
  }
}
