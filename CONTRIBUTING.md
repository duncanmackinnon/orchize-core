# Contributing to Orchize Open-Core

We welcome issues, reproducible benchmarks, provider adapters, verifiers, and pull requests that strengthen Orchize's core mission: optimizing **cost per independently accepted outcome**.

## Development setup

Requirements: **Node.js >= 22** (Node.js 24 recommended) and npm.

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm run typecheck
npm run build
npm test
```

Run the zero-API-key verification flows before opening a PR:

```sh
npm run demo
npm run eval
```

## Engineering bar

* **No fabricated metrics or claims.** Distinguish offline synthetic benchmarks (`$0` fixture runs) from live provider experiments. Always retain failed, held, and cancelled attempts in evaluation denominators.
* **Zero-LLM admission discipline.** Core admission, classification, capacity pacing, and contract verification must remain deterministic and incur zero model calls.
* **Preserve open-core boundaries.** Keep core runtime modules free of vendor-specific consumer-subscription scraping, private infrastructure paths, or undocumented local DB reverse engineering. Add new capabilities behind clean interfaces (`ModelProvider`, `CapacityRateLimitReader`, `OrchizeServerExtension`).
* **Test every bug fix.** Include a fast, offline regression test (no live API keys required) in `*.test.ts`.
* **No secrets in fixtures.** Never commit real API keys, bearer tokens, account emails, or private endpoints.

## Pull request checklist

1. `npm run typecheck` passes with zero errors.
2. `npm test` passes with zero regressions.
3. `npm run demo` and `npm run eval` run cleanly with `$0` provider spend.
4. Any significant architectural trade-off includes a short ADR in `docs/adr/`.
