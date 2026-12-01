import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  PersistentLocalSecretsProvider,
  PersistentLocalSettingsProvider
} from "./local-services.js";

describe("PersistentLocalSecretsProvider", () => {
  it("persists router-local secrets without writing raw secret text", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "orchize-secrets-"));
    const filePath = path.join(directory, "secrets.local.json");
    const first = await PersistentLocalSecretsProvider.open(filePath);

    await first.set("openai", "sk-test-secret", "router_local_secret");

    const raw = await readFile(filePath, "utf8");
    assert.doesNotMatch(raw, /sk-test-secret/);
    assert.match(raw, /ciphertext/);

    const second = await PersistentLocalSecretsProvider.open(filePath);
    assert.equal(await second.get("openai"), "sk-test-secret");
    assert.equal(second.source("openai"), "router_local_secret");
  });

  it("does not persist environment-only secrets", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "orchize-secrets-"));
    const filePath = path.join(directory, "secrets.local.json");
    const first = await PersistentLocalSecretsProvider.open(filePath);

    await first.set("openai", "env-secret", "environment");

    const raw = await readFile(filePath, "utf8");
    assert.doesNotMatch(raw, /env-secret/);

    const second = await PersistentLocalSecretsProvider.open(filePath);
    assert.equal(await second.get("openai"), undefined);
  });

  it("preserves a mobile-added key when desktop SecretStorage has no entry", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "orchize-secrets-"));
    const filePath = path.join(directory, "secrets.local.json");
    const first = await PersistentLocalSecretsProvider.open(filePath);
    await first.set("openai", "mobile-secret", "router_local_secret");

    await first.sync({});

    assert.equal(await first.get("openai"), "mobile-secret");
    assert.equal(first.source("openai"), "router_local_secret");
    const second = await PersistentLocalSecretsProvider.open(filePath);
    assert.equal(await second.get("openai"), "mobile-secret");
  });

  it("does not let a stale desktop reconnect overwrite a newer mobile key", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "orchize-secrets-"));
    const filePath = path.join(directory, "secrets.local.json");
    const first = await PersistentLocalSecretsProvider.open(filePath);
    await first.set("openrouter", "new-mobile-secret", "router_local_secret");

    await first.sync({ openrouter: "stale-desktop-secret" });

    assert.equal(await first.get("openrouter"), "new-mobile-secret");
    assert.equal(first.source("openrouter"), "router_local_secret");
    const restarted = await PersistentLocalSecretsProvider.open(filePath);
    assert.equal(await restarted.get("openrouter"), "new-mobile-secret");
  });

  it("labels a startup-only desktop credential without persisting it twice", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "orchize-secrets-"));
    const filePath = path.join(directory, "secrets.local.json");
    const first = await PersistentLocalSecretsProvider.open(filePath);

    await first.sync({ openai: "desktop-secret" });

    assert.equal(await first.get("openai"), "desktop-secret");
    assert.equal(first.source("openai"), "desktop_secret_storage");
    const restarted = await PersistentLocalSecretsProvider.open(filePath);
    assert.equal(await restarted.get("openai"), undefined);
  });

  it("removes a key only when desktop sync explicitly deletes it", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "orchize-secrets-"));
    const filePath = path.join(directory, "secrets.local.json");
    const first = await PersistentLocalSecretsProvider.open(filePath);
    await first.set("openai", "mobile-secret", "router_local_secret");

    await first.sync({}, ["openai"]);

    assert.equal(await first.get("openai"), undefined);
    const second = await PersistentLocalSecretsProvider.open(filePath);
    assert.equal(await second.get("openai"), undefined);
  });
});

describe("PersistentLocalSettingsProvider", () => {
  it("persists and clears the local model endpoint URL", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "orchize-settings-"));
    const filePath = path.join(directory, "settings.local.json");
    const first = await PersistentLocalSettingsProvider.open(filePath);

    await first.setLocalModelUrl(" http://127.0.0.1:1234/v1/ ");
    assert.equal(first.localModelUrl(), "http://127.0.0.1:1234/v1/");

    const second = await PersistentLocalSettingsProvider.open(filePath);
    assert.equal(second.localModelUrl(), "http://127.0.0.1:1234/v1/");

    await second.setLocalModelUrl("");
    const third = await PersistentLocalSettingsProvider.open(filePath);
    assert.equal(third.localModelUrl(), undefined);
  });

  it("persists a successful local-model test only for the tested endpoint", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "orchize-settings-"));
    const filePath = path.join(directory, "settings.local.json");
    const first = await PersistentLocalSettingsProvider.open(filePath);
    await first.setLocalModelUrl("http://127.0.0.1:11434/v1");
    await first.setLocalModelTestResult({
      provider: "local",
      ok: true,
      model: "qwen2.5-coder:3b-instruct-q4_K_M",
      latencyMs: 1200,
      estimatedCostUsd: 0,
      message: "Connected and completed a minimal test request.",
      testedAt: new Date().toISOString()
    });

    const restarted = await PersistentLocalSettingsProvider.open(filePath);
    assert.equal(restarted.localModelTestResult()?.ok, true);
    assert.equal(
      restarted.localModelTestResult()?.model,
      "qwen2.5-coder:3b-instruct-q4_K_M"
    );

    await restarted.setLocalModelUrl("http://127.0.0.1:1234/v1");
    assert.equal(restarted.localModelTestResult(), undefined);
    const changedEndpoint = await PersistentLocalSettingsProvider.open(filePath);
    assert.equal(changedEndpoint.localModelTestResult(), undefined);
  });

  it("persists readiness for an endpoint supplied by the environment", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "orchize-settings-"));
    const filePath = path.join(directory, "settings.local.json");
    const endpoint = "http://127.0.0.1:11434/v1";
    const first = await PersistentLocalSettingsProvider.open(filePath);

    await first.setLocalModelTestResult(
      {
        provider: "local",
        ok: true,
        model: "orchize-qwen3.5-4b:q4_k_m",
        latencyMs: 900,
        estimatedCostUsd: 0,
        message: "Connected and completed a minimal test request.",
        testedAt: new Date().toISOString()
      },
      endpoint
    );

    const restarted = await PersistentLocalSettingsProvider.open(filePath);
    assert.equal(restarted.localModelUrl(), undefined);
    assert.equal(restarted.localModelTestResult(endpoint)?.ok, true);
    assert.equal(
      restarted.localModelTestResult("http://127.0.0.1:1234/v1"),
      undefined
    );
  });

  it("restores a remote provider test only for the same credential binding", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "orchize-settings-"));
    const filePath = path.join(directory, "settings.local.json");
    const first = await PersistentLocalSettingsProvider.open(filePath);
    await first.setProviderTestResult("openai", "binding-a", {
      provider: "openai",
      ok: true,
      model: "gpt-4o-mini",
      latencyMs: 900,
      estimatedCostUsd: 0.000003,
      message: "Connected and completed a minimal test request.",
      testedAt: new Date().toISOString(),
      credentialCheck: {
        provider: "openai",
        valid: true,
        accountState: "funded_or_unlimited",
        message: "Credential accepted.",
        checkedAt: new Date().toISOString()
      }
    });

    const raw = await readFile(filePath, "utf8");
    assert.doesNotMatch(raw, /funded_or_unlimited/);
    const restarted = await PersistentLocalSettingsProvider.open(filePath);
    assert.equal(restarted.providerTestResult("openai", "binding-a")?.ok, true);
    assert.equal(
      restarted.providerTestResult("openai", "binding-a")?.estimatedCostUsd,
      0.000003
    );
    assert.equal(
      restarted.providerTestResult("openai", "binding-a")?.credentialCheck,
      undefined
    );
    assert.equal(
      restarted.providerTestResult("openai", "different-binding"),
      undefined
    );

    await restarted.clearProviderTestResult("openai");
    const cleared = await PersistentLocalSettingsProvider.open(filePath);
    assert.equal(cleared.providerTestResult("openai", "binding-a"), undefined);
  });
});
