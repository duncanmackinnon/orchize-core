# Configuration & Provider Adapters

Orchize Open-Core runs completely offline out of the box using `MockProvider` and deterministic local executors. Live providers are strictly opt-in via environment variables or programmatic configuration.

## Environment variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `ORCHIZE_HOST` | `127.0.0.1` | Bind host for `OrchizeCoreServer` (loopback enforced by default) |
| `ORCHIZE_PORT` | `4310` | TCP port for `orchize gateway` (`0` picks an ephemeral port) |
| `ORCHIZE_DATA_DIR` | `~/.orchize/core` | Directory for `telemetry.sqlite` and encrypted local secret store |
| `ORCHIZE_AUTH_TOKEN` | random 32-byte hex | Bearer token required on authenticated endpoints |
| `OPENAI_API_KEY` | unset | Enables `OpenAIResponsesProvider` |
| `OPENAI_BASE_URL` | `https://api.openai.com/v1` | Custom base URL for OpenAI-compatible API |
| `ANTHROPIC_API_KEY` | unset | Enables `AnthropicProvider` |
| `GOOGLE_API_KEY` / `GEMINI_API_KEY` | unset | Enables `GoogleProvider` |
| `OPENROUTER_API_KEY` | unset | Enables `OpenRouterProvider` |
| `ORCHIZE_LOCAL_MODEL_URL` | `http://127.0.0.1:1234/v1` | Local OpenAI-compatible endpoint (Ollama, LM Studio, vLLM, llama.cpp) |
| `ORCHIZE_LOCAL_MODEL` | `local-model` | Default model identifier for local endpoint |

## Supported Open-Core provider adapters

| Adapter | Protocol | Notes |
| --- | --- | --- |
| `MockProvider` | In-process | Deterministic zero-spend testing & offline demo |
| `OpenAIResponsesProvider` | OpenAI Responses API | Metered BYOK key |
| `AnthropicProvider` | Anthropic Messages API | Metered BYOK key |
| `GoogleProvider` | Gemini REST API | Metered BYOK key |
| `OpenRouterProvider` | OpenRouter API | Multi-model metered BYOK key |
| `OpenAICompatibleProvider` | OpenAI Chat Completions | Ollama, vLLM, llama.cpp, LM Studio, or enterprise gateways |

## OpenAI-compatible gateway usage

Start the local gateway:

```sh
npm run gateway
```

Point any OpenAI SDK client at `http://127.0.0.1:4310/v1` using the printed Bearer token:

```sh
curl -s http://127.0.0.1:4310/v1/chat/completions \
  -H "Authorization: Bearer <TOKEN>" \
  -H "Content-Type: application/json" \
  -d '{"model":"mock-cheap","messages":[{"role":"user","content":"Hello"}]}'
```

Inspect persisted receipts and outcome cost at any time:

```sh
curl -s http://127.0.0.1:4310/orchize/v1/receipts \
  -H "Authorization: Bearer <TOKEN>"
```
