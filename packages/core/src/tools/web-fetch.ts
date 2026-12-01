import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import type { ToolRequest, ToolResult } from "@orchize/contracts";

const MAX_REDIRECTS = 3;
const DEFAULT_MAX_BYTES = 500_000;

export async function executeWebFetch(
  request: ToolRequest,
  signal?: AbortSignal
): Promise<ToolResult> {
  const maxBytes = Math.min(
    1_000_000,
    Math.max(1_024, Number(request.args.maxBytes ?? DEFAULT_MAX_BYTES))
  );
  let url = new URL(String(request.args.url ?? ""));
  let response: Response | undefined;

  for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects += 1) {
    await assertPublicHttpUrl(url);
    response = await fetch(url, {
      method: "GET",
      redirect: "manual",
      headers: {
        Accept: "text/plain, text/html, application/json, application/xml;q=0.9"
      },
      signal
    });
    if (![301, 302, 303, 307, 308].includes(response.status)) break;
    const location = response.headers.get("location");
    if (!location) throw new Error("Web response redirected without a location.");
    if (redirects === MAX_REDIRECTS) {
      throw new Error(`Web fetch exceeded ${MAX_REDIRECTS} redirects.`);
    }
    url = new URL(location, url);
  }

  if (!response) throw new Error("Web fetch did not produce a response.");
  const contentType = response.headers.get("content-type") ?? "application/octet-stream";
  if (!isTextContentType(contentType)) {
    throw new Error(`Web fetch blocked non-text content type ${contentType}.`);
  }
  const declaredLength = Number(response.headers.get("content-length") ?? 0);
  if (declaredLength > maxBytes) {
    throw new Error(
      `Web response declares ${declaredLength} bytes, above the ${maxBytes}-byte limit.`
    );
  }
  const bytes = await readBounded(response, maxBytes);
  const body = new TextDecoder().decode(bytes);
  return {
    requestId: request.id,
    taskId: request.taskId,
    ok: response.ok,
    output: [
      `Status: ${response.status}`,
      `URL: ${url.toString()}`,
      `Content-Type: ${contentType}`,
      "",
      body
    ].join("\n"),
    metadata: {
      status: response.status,
      url: url.toString(),
      contentType,
      bytes: bytes.byteLength
    }
  };
}

async function assertPublicHttpUrl(url: URL): Promise<void> {
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("Web fetch only permits HTTP(S) URLs.");
  }
  if (url.username || url.password) {
    throw new Error("Web fetch does not permit credentials in URLs.");
  }
  const hostname = url.hostname.toLowerCase();
  if (
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname.endsWith(".local")
  ) {
    throw new Error("Web fetch blocks local hostnames.");
  }
  const addresses = isIP(hostname)
    ? [{ address: hostname }]
    : await lookup(hostname, { all: true, verbatim: true });
  if (!addresses.length || addresses.some(({ address }) => !isPublicIp(address))) {
    throw new Error("Web fetch blocks private, loopback, link-local, and reserved addresses.");
  }
}

function isPublicIp(address: string): boolean {
  if (address.includes(":")) {
    const normalized = address.toLowerCase();
    if (
      normalized === "::" ||
      normalized === "::1" ||
      normalized.startsWith("fc") ||
      normalized.startsWith("fd") ||
      /^fe[89ab]/.test(normalized)
    ) {
      return false;
    }
    const mapped = normalized.match(/::ffff:(\d+\.\d+\.\d+\.\d+)$/)?.[1];
    return mapped ? isPublicIp(mapped) : true;
  }
  const parts = address.split(".").map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part))) {
    return false;
  }
  const [a, b] = parts;
  return !(
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b! >= 64 && b! <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b! >= 16 && b! <= 31) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a! >= 224
  );
}

function isTextContentType(contentType: string): boolean {
  const normalized = contentType.toLowerCase();
  return (
    normalized.startsWith("text/") ||
    normalized.includes("json") ||
    normalized.includes("xml") ||
    normalized.includes("javascript")
  );
}

async function readBounded(
  response: Response,
  maxBytes: number
): Promise<Uint8Array> {
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new Error(`Web response exceeded the ${maxBytes}-byte limit.`);
    }
    chunks.push(value);
  }
  const output = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}
