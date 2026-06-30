# Codex Translator

A local proxy that translates OpenAI [Codex CLI](https://github.com/openai/codex)'s Responses API calls into standard Chat Completions API calls, enabling Codex to work with any OpenAI-compatible provider (DeepSeek, Mistral, local models, etc.).

## The Problem

Codex CLI exclusively uses OpenAI's **Responses API** (`/v1/responses`), which most third-party and open-source model providers don't support — they only implement the **Chat Completions API** (`/v1/chat/completions`).

## The Solution

This proxy sits between Codex CLI and your model provider, translating on the fly:

```
Codex CLI                  Proxy                   Provider
┌──────────┐     POST      ┌──────────┐    POST     ┌──────────┐
│          │  /v1/responses │          │  /v1/chat   │          │
│  Codex   │ ──────────────→│  Proxy   │───────────→│ DeepSeek │
│   CLI    │                │          │  completions│   API    │
│          │ ←──────────────│          │←───────────│          │
└──────────┘  stream/text   └──────────┘  choices    └──────────┘
```

## Quickstart

### 1. Clone & start the proxy

```powershell
# Set your DeepSeek API key
$env:DEEPSEEK_API_KEY = "sk-your-key-here"

# Start the proxy
node proxy.js
```

The proxy listens on `http://127.0.0.1:9001`.

### 2. Configure Codex CLI

Add this to `~/.codex/config.toml`:

```toml
model = "deepseek-chat"
model_provider = "deepseek"

[model_providers.deepseek]
name = "DeepSeek (via proxy)"
base_url = "http://127.0.0.1:9001/v1"
```

### 3. Run Codex

```
codex
```

## Supported Providers

Any OpenAI-compatible API that implements:

- `GET /v1/models`
- `POST /v1/chat/completions` (streaming + non-streaming)

Tested with:
- DeepSeek (`deepseek-chat`, `deepseek-reasoner`)

## Translation Details

### Request (Responses → Chat)

| Responses API | Chat Completions API |
|---|---|
| `input` array | `messages` array |
| `instructions` | System message prepended to messages |
| `max_output_tokens` | `max_tokens` |
| `tools`, `tool_choice`, `temperature` | Passed through unchanged |

### Response (Chat → Responses)

- Standard responses: `choices[].message` → `output[]` items
- Streaming (SSE): `choices[].delta` → `response.output_text.delta` events
- Tool calls: `choices[].message.tool_calls` → `output[]` function_call items

## License

MIT
