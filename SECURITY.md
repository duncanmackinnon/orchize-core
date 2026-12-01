# Security Model & Reporting

## Supported trust boundary

Orchize Open-Core is designed and verified as a **single-user local runtime on a trusted developer machine**.

Do **not** expose `OrchizeCoreServer` directly to the public internet or behind a multi-tenant reverse proxy without adding an external authentication layer, network policy, tenant isolation, and secret lifecycle controls.

## Enforced runtime invariants

1. **Loopback binding by default.** `OrchizeCoreServer.listen()` refuses any non-loopback host (`127.0.0.1`, `localhost`, `::1`) unless the caller explicitly passes `allowNonLoopbackBind: true`.
2. **Constant-time Bearer authentication.** Every route except liveness `GET /orchize/v1/health` requires `Authorization: Bearer <token>`, validated with `crypto.timingSafeEqual`. If no token is supplied in configuration, a 32-byte cryptographically random token is generated on startup.
3. **No caching of sensitive responses.** All authenticated responses set `Cache-Control: no-store`.
4. **Hard budget fail-closed checks.** Metered runs track idempotent charges in SQLite and abort if a task's hard cash, token, turn, or tool limit is exceeded. Zero-cash subscription/local runs refuse silent fallback to paid API routes.
5. **Approval-gated local workspace actions.** File writes, diffs, and host process executions require explicit policy/approval binding inside an attached workspace root with canonical path and junction/symlink escape checks (`tools/local-tool-executor.ts`).
6. **Fail-closed sealed execution for untrusted benchmark/generated code.** `SealedDockerRunner` enforces immutable image digests, non-root execution, read-only rootfs, no network (`--network none`), dropped Linux capabilities, scrubbed environment variables, and refuses host fallback when Docker is unavailable.
7. **Zero silent telemetry.** Orchize Open-Core transmits no analytics or telemetry to any vendor server. All receipts live in local SQLite (`telemetry.sqlite`) inside your configured `dataDir`. Treat that directory as sensitive user data.

## Known limitations

* **Prompt injection & hostile repositories.** Model outputs are treated as untrusted input and schema-validated before tool execution, but broad autonomy over untrusted repositories still requires OS-level or container-level isolation (`SealedDockerRunner`).
* **Provider cost estimates vs invoices.** Pre-dispatch cost calculations use configured pricing tables and token estimates; actual provider invoices can differ due to billing rounding, caching rules, or mid-flight retries.
* **Local secrets storage.** `PersistentLocalSecretsProvider` encrypts local BYOK API keys at rest on the host filesystem, which still operates within the local OS user's trust boundary.

## Reporting a vulnerability

Do not open public GitHub issues for suspected security vulnerabilities, credential exposures, or sandbox escapes.

Report vulnerabilities privately through GitHub Security Advisories:

- **Private Vulnerability Reporting:** https://github.com/duncanmackinnon/orchize-core/security/advisories/new

Include reproduction steps, affected files or versions, and potential impact. Maintainer triage targets an initial acknowledgment within 5 business days and coordinated disclosure once a fix is verified.
