import {
  createCipheriv,
  createDecipheriv,
  hkdfSync,
  randomBytes,
  createHash
} from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";

const FORMAT_VERSION = 1;
const ARTIFACT_ID = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

export interface TreasuryEnvelopeMetadata {
  artifactId: string;
  outcomeId: string;
  workspaceId?: string;
  resourceId?: string;
  dataPolicyFingerprint: string;
  mimeType: string;
  contentHash: string;
  sizeBytes: number;
  createdAt: string;
  updatedAt: string;
}

interface EncryptedEnvelope {
  version: number;
  metadata: TreasuryEnvelopeMetadata;
  salt: string;
  iv: string;
  authTag: string;
  ciphertext: string;
}

export class TreasuryUnavailableError extends Error {
  readonly code = "TREASURY_UNAVAILABLE";

  constructor() {
    super("Context Treasury is locked. Reconnect the desktop SecretStorage broker.");
    this.name = "TreasuryUnavailableError";
  }
}

export class InMemoryTreasuryKeyBroker {
  private keyValue?: Buffer;

  setBase64(value: string): void {
    const key = Buffer.from(value, "base64");
    if (key.length !== 32) throw new Error("Treasury master key must be 32 bytes.");
    this.clear();
    this.keyValue = Buffer.from(key);
    key.fill(0);
  }

  key(): Buffer {
    if (!this.keyValue) {
      throw new TreasuryUnavailableError();
    }
    return Buffer.from(this.keyValue);
  }

  clear(): void {
    this.keyValue?.fill(0);
    this.keyValue = undefined;
  }
}

export class ContextTreasury {
  constructor(
    private readonly rootDir: string,
    private readonly getMasterKey: () => Buffer
  ) {}

  /**
   * Proves the desktop-held master key is available without reading or writing
   * artifact content. Call this before any executor can spend money or mutate
   * an external resource.
   */
  assertReady(): void {
    let master: Buffer | undefined;
    try {
      master = this.getMasterKey();
      if (master.length !== 32) throw new TreasuryUnavailableError();
    } catch (error) {
      if (error instanceof TreasuryUnavailableError) throw error;
      throw new TreasuryUnavailableError();
    } finally {
      master?.fill(0);
    }
  }

  async put(
    input: Omit<TreasuryEnvelopeMetadata, "contentHash" | "sizeBytes" | "createdAt" | "updatedAt">,
    content: Uint8Array
  ): Promise<TreasuryEnvelopeMetadata> {
    assertArtifactId(input.artifactId);
    await mkdir(this.rootDir, { recursive: true });
    const now = new Date().toISOString();
    const metadata: TreasuryEnvelopeMetadata = {
      ...input,
      contentHash: createHash("sha256").update(content).digest("hex"),
      sizeBytes: content.byteLength,
      createdAt: now,
      updatedAt: now
    };
    const master = this.getMasterKey();
    const salt = randomBytes(32);
    const iv = randomBytes(12);
    const key = deriveArtifactKey(master, salt, input.artifactId);
    master.fill(0);
    const aad = Buffer.from(JSON.stringify(metadata), "utf8");
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(aad);
    const ciphertext = Buffer.concat([cipher.update(content), cipher.final()]);
    const envelope: EncryptedEnvelope = {
      version: FORMAT_VERSION,
      metadata,
      salt: salt.toString("base64"),
      iv: iv.toString("base64"),
      authTag: cipher.getAuthTag().toString("base64"),
      ciphertext: ciphertext.toString("base64")
    };
    key.fill(0);
    const target = this.pathFor(input.artifactId);
    const temporary = `${target}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
    await writeFile(temporary, JSON.stringify(envelope), { encoding: "utf8", mode: 0o600 });
    await rename(temporary, target);
    return metadata;
  }

  async get(artifactId: string): Promise<{ metadata: TreasuryEnvelopeMetadata; content: Buffer }> {
    assertArtifactId(artifactId);
    const envelope = JSON.parse(
      await readFile(this.pathFor(artifactId), "utf8")
    ) as EncryptedEnvelope;
    validateEnvelope(envelope, artifactId);
    const master = this.getMasterKey();
    const salt = Buffer.from(envelope.salt, "base64");
    const key = deriveArtifactKey(master, salt, artifactId);
    master.fill(0);
    const decipher = createDecipheriv(
      "aes-256-gcm",
      key,
      Buffer.from(envelope.iv, "base64")
    );
    decipher.setAAD(Buffer.from(JSON.stringify(envelope.metadata), "utf8"));
    decipher.setAuthTag(Buffer.from(envelope.authTag, "base64"));
    try {
      const content = Buffer.concat([
        decipher.update(Buffer.from(envelope.ciphertext, "base64")),
        decipher.final()
      ]);
      const hash = createHash("sha256").update(content).digest("hex");
      if (hash !== envelope.metadata.contentHash || content.byteLength !== envelope.metadata.sizeBytes) {
        content.fill(0);
        throw new Error("Treasury artifact integrity check failed.");
      }
      return { metadata: envelope.metadata, content };
    } finally {
      key.fill(0);
    }
  }

  async list(): Promise<TreasuryEnvelopeMetadata[]> {
    await mkdir(this.rootDir, { recursive: true });
    const files = (await readdir(this.rootDir)).filter((file) => file.endsWith(".treasury"));
    const metadata: TreasuryEnvelopeMetadata[] = [];
    for (const file of files) {
      try {
        const envelope = JSON.parse(
          await readFile(path.join(this.rootDir, file), "utf8")
        ) as EncryptedEnvelope;
        if (envelope.version === FORMAT_VERSION) metadata.push(envelope.metadata);
      } catch {
        // Corrupt envelopes are intentionally not decrypted or exposed by listing.
      }
    }
    return metadata.sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  }

  async exportArtifact(artifactId: string, destination: string): Promise<void> {
    const { content } = await this.get(artifactId);
    try {
      const parent = path.dirname(path.resolve(destination));
      await mkdir(parent, { recursive: true });
      await writeFile(path.resolve(destination), content, { mode: 0o600 });
    } finally {
      content.fill(0);
    }
  }

  async purgeResource(resourceId: string): Promise<number> {
    const artifacts = (await this.list()).filter((item) => item.resourceId === resourceId);
    for (const artifact of artifacts) await this.delete(artifact.artifactId);
    return artifacts.length;
  }

  async delete(artifactId: string): Promise<void> {
    assertArtifactId(artifactId);
    await rm(this.pathFor(artifactId), { force: true });
  }

  async clear(): Promise<number> {
    const artifacts = await this.list();
    for (const artifact of artifacts) await this.delete(artifact.artifactId);
    return artifacts.length;
  }

  async exists(artifactId: string): Promise<boolean> {
    try {
      await stat(this.pathFor(artifactId));
      return true;
    } catch {
      return false;
    }
  }

  private pathFor(artifactId: string): string {
    assertArtifactId(artifactId);
    return path.join(this.rootDir, `${artifactId}.treasury`);
  }
}

function deriveArtifactKey(master: Buffer, salt: Buffer, artifactId: string): Buffer {
  return Buffer.from(
    hkdfSync("sha256", master, salt, Buffer.from(`orchize-treasury:${artifactId}`, "utf8"), 32)
  );
}

function assertArtifactId(artifactId: string): void {
  if (!ARTIFACT_ID.test(artifactId)) throw new Error("Invalid Treasury artifact ID.");
}

function validateEnvelope(envelope: EncryptedEnvelope, artifactId: string): void {
  if (envelope.version !== FORMAT_VERSION || envelope.metadata?.artifactId !== artifactId) {
    throw new Error("Unsupported or mismatched Treasury artifact envelope.");
  }
  if (
    Buffer.from(envelope.salt, "base64").length !== 32 ||
    Buffer.from(envelope.iv, "base64").length !== 12 ||
    Buffer.from(envelope.authTag, "base64").length !== 16
  ) {
    throw new Error("Treasury artifact encryption metadata is invalid.");
  }
}
