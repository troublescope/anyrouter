---
name: anyrouter-webfetch
description: Fetch and extract clean markdown, HTML, or links from public web pages through Anyrouter's Firecrawl-backed /v1/webfetch endpoint (with KV caching and SSRF protection). Use when an agent needs to read documentation, web pages, or articles via Anyrouter.
---

# Anyrouter WebFetch

Use Anyrouter's `/v1/webfetch` endpoint to scrape public `http://` or `https://` URLs into clean Markdown, HTML, or extracted links via Firecrawl, with automatic 15-minute Cloudflare KV caching.

## Prerequisites

- **Base URL:** `https://anyrouter.thekai.workers.dev/v1` (or `ANYROUTER_BASE_URL` if overridden)
- **API Key:** Bearer token (`ar_...` router key, e.g. `ANYROUTER_API_KEY`)
- **Firecrawl Key:** Must be configured in the Anyrouter `/admin` dashboard under **WebFetch & Search** (or as `FIRECRAWL_API_KEY` Worker secret).

## Usage

### Fetch a Page as Markdown

```sh
curl -sS https://anyrouter.thekai.workers.dev/v1/webfetch \
  -H "Authorization: Bearer $ANYROUTER_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "url": "https://example.com",
    "formats": ["markdown"],
    "onlyMainContent": true
  }'
```

### Request Parameters

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `url` | `string` (required) | — | Public `http://` or `https://` URL (max 2048 chars). Localhost/private IPs are blocked. |
| `formats` | `("markdown" \| "html" \| "links")[]` | `["markdown"]` | Output formats to return (1–3 items). |
| `onlyMainContent` | `boolean` | `true` | Strip navigation, headers, footers, and boilerplate when `true`. |

### Response Shape

```json
{
  "url": "https://example.com/",
  "title": "Example Domain",
  "markdown": "# Example Domain\n...",
  "cached": false
}
```

- `cached: true` indicates the response was served from Cloudflare KV (`15m` TTL).

## Error Handling

- `400 invalid_url` / `blocked_url`: Invalid URL or private/local network address.
- `401 invalid_api_key`: Missing or invalid Anyrouter Bearer key.
- `429`: Firecrawl upstream rate limit reached.
- `503 firecrawl_not_configured`: Set the Firecrawl API key in `/admin` → **WebFetch & Search**.

## Alternative: Chat with `search: "auto"`

For non-streaming `/v1/chat/completions` requests (`"stream": false`), you can pass `"search": "auto"` to let the model automatically invoke `web_fetch` and `web_search` via Firecrawl (up to 3 tool rounds).
