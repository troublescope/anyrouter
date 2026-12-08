---
name: anyrouter-setup
description: Auto-configure and deploy Anyrouter on Cloudflare Workers, and automatically wire up coding agents (OpenCode, Pi Coding Agent, or any OpenAI-compatible client) with a Router Key, discovered models, and WebFetch skill. Use when setting up Anyrouter from scratch or connecting a client to an existing Anyrouter deployment.
---

# Anyrouter Auto-Configure

Use this skill to deploy Anyrouter to Cloudflare Workers and automatically configure coding agents to use it.

## Mode 1: Deploy Anyrouter to Cloudflare Workers

1. **Check prerequisites and auth:**
   - Verify Node.js `>= 22.12` and run `npx wrangler whoami` (on Termux/Android arm64, use the global `wrangler` binary if `node_modules` `workerd` reports `Unsupported platform`).
   - If not logged in, ask the user to run `wrangler login`.
2. **Provision Cloudflare resources (skip if already in `wrangler.toml` for the same account):**
   ```sh
   wrangler d1 create anyrouter
   wrangler kv namespace create search-cache
   ```
   Update `database_id` and KV `id` in `wrangler.toml`, then apply all migrations:
   ```sh
   wrangler d1 migrations apply DB --remote
   ```
3. **Set required Worker secrets (never commit secrets):**
   - `ADMIN_CREDENTIALS_KEY`: 32 random bytes base64 (`openssl rand -base64 32`) — **never regenerate on redeploy**, or stored encrypted credentials become unreadable.
   - `ADMIN_PASSWORD`: strong password for HTTP Basic Auth on `/admin` (username defaults to `ADMIN_USERNAME = "admin"` in `wrangler.toml`).
   - `PROVIDER_API_KEYS`: `{}` (provider keys can be managed encrypted in `/admin`).
4. **Verify, build, and deploy:**
   ```sh
   npm run typecheck
   npm run admin:build
   wrangler deploy
   ```

## Mode 2: Auto-Configure a Coding Agent Client

Ask for (or detect) the Anyrouter base URL (e.g. `https://<worker>.workers.dev/v1`) and a Router Key (`ar_...`). If no Router Key exists yet, create one in `/admin` → **Router keys** or via `npm run key:generate` + D1 insert.

### 1. Export `ANYROUTER_API_KEY` in the User's Shell

Detect the user's shell (`$SHELL` — `~/.zshrc` for zsh, `~/.bashrc` for bash) and export:
```sh
export ANYROUTER_API_KEY="ar_..."
```

### 2. Fetch Live Model Catalog

Query `GET $BASE_URL/models` with `Authorization: Bearer $ANYROUTER_API_KEY` to discover `auto`, custom combos, and prefixed provider models (e.g. `freepi/particle`, `openrouter/...`).

### 3. Configure OpenCode (`~/.config/opencode/opencode.json`)

```json
{
  "$schema": "https://opencode.ai/config.json",
  "model": "anyrouter/auto",
  "provider": {
    "anyrouter": {
      "npm": "@ai-sdk/openai-compatible",
      "name": "Anyrouter",
      "options": {
        "baseURL": "https://<worker>.workers.dev/v1",
        "apiKey": "{env:ANYROUTER_API_KEY}"
      },
      "models": {
        "auto": { "name": "Auto (Load Balanced)" }
      }
    }
  }
}
```
Populate `"models"` with the user's selected or top discovered models from `/v1/models`, and set file permissions to `0600`.

### 4. Configure Pi Coding Agent (`~/.pi/agent/models.json`)

Merge an `"anyrouter"` entry into `"providers"` (preserving existing providers):
```json
"anyrouter": {
  "baseUrl": "https://<worker>.workers.dev/v1",
  "api": "openai-completions",
  "apiKey": "ANYROUTER_API_KEY",
  "models": [
    {
      "id": "auto",
      "name": "Auto (Load Balanced)",
      "reasoning": true,
      "input": ["text"],
      "contextWindow": 131072,
      "maxTokens": 16384
    }
  ]
}
```

### 5. Install the WebFetch Skill

Copy `skills/anyrouter-webfetch/SKILL.md` from this repository to `~/.agents/skills/anyrouter-webfetch/SKILL.md` so the coding agent can use `/v1/webfetch`.
