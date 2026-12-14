# Connect a coding client to AnyRouter

## Choose a model

1. Open **Providers → Add provider**. For a custom gateway choose OpenAI-compatible or Anthropic-compatible. Enter the provider key and a public HTTPS base URL. Full URLs ending in `/v1/chat/completions`, `/v1/responses` or `/v1/messages` work with the matching provider type.
2. Choose **Auto-configure and fetch models**. This checks the models endpoint and imports new entries into the draft. Review authentication, model IDs and capabilities before saving. If the service has no model list, add its exact model ID manually. Use **Test** on the saved account to check generation.
3. In **Models**, copy the published ID. Custom prefixes default to `oa` for OpenAI and `cl` for Anthropic. With prefix `lab`, `openrouter:deepsek` becomes `lab/deepsek`. A model alias overrides automatic shortening. If two names shorten to the same ID, the longer names stay visible. Use different prefixes to isolate accounts. Accounts sharing a prefix and model name can serve the same requests.
4. Open **Agents** and select a coding tool and a model or route. Create a router key or use one that allows the exact ID. **Test connection** sends a small generation request that can incur provider charges. The test field is kept in memory and excluded from copied text.

Every provider account supports **Providers → Edit → Model prefix**. Enter `xc` to publish `xingchi/gpt-6.1-sol` as `xc/gpt-6.1-sol`. Leave the field blank to restore the default. Use up to 32 letters, digits, underscores or hyphens, starting with a letter. Prefixes are saved in lowercase.

Original provider IDs such as `xingchi/…`, `openai-compatible/…` and `anthropic-compatible/…` still work. Keys scoped to those IDs keep the old listing. When changing a prefix, update clients and scopes that use the previous short ID.

## Manual setup

Choose **Manual setup**, copy the configuration, and merge it into the file or settings shown for your operating system. Keep unrelated settings. Supply the router key locally as shown below. Restart the client and send a short message.

| Client | Where the key goes | API path |
|---|---|---|
| OpenCode | `ANYROUTER_API_KEY` | `/v1/chat/completions` |
| Cline or Roo Code | OpenAI Compatible API key field | `/v1/chat/completions` |
| Continue | Replace the placeholder in your private local configuration | `/v1/chat/completions` |
| Aider | `OPENAI_API_KEY` | `/v1/chat/completions` |
| Codex CLI | `ANYROUTER_API_KEY` | `/v1/responses` |
| Claude Code | `ANTHROPIC_AUTH_TOKEN` | `/v1/messages` |

Use the dashboard origin with `/v1` for OpenAI clients. Claude Code adds `/v1/messages` to the origin itself. Keep client-specific prefixes such as `anyrouter/` in the generated configuration.

## AI-assisted setup

Choose **AI agent → Copy setup prompt**. Paste it into the agent that can edit the client's settings. The prompt includes the selected tool, model, endpoint, file locations and configuration. Enter the key yourself in the local environment or settings. Ask the agent to verify a short reply and report any manual steps. Keep secrets out of chat and version control.

If the test returns 401, check that the router key belongs to this gateway and is active. For 404, compare the selected ID with `/v1/models` using the same key and review its scope. For 502 or 503, check provider health and the configured API type.
