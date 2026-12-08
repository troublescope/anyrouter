import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const DEFAULT_BASE_URL = "https://anyrouter.thekai.workers.dev/v1";
const MAX_OUTPUT_CHARS = 30_000;

export default function (pi: ExtensionAPI) {
  pi.registerTool({
    name: "web_fetch",
    label: "Web Fetch",
    description: "Fetch and extract clean markdown content from a public http or https URL via Anyrouter's Firecrawl-backed /v1/webfetch endpoint.",
    parameters: Type.Object({
      url: Type.String({ description: "Public http or https URL to fetch" }),
      onlyMainContent: Type.Optional(Type.Boolean({ description: "Extract only main content (default true)" })),
    }),
    async execute(_toolCallId, params, signal) {
      const apiKey = process.env.ANYROUTER_API_KEY?.trim();
      if (!apiKey) {
        throw new Error("ANYROUTER_API_KEY is not set in the environment. Run `source ~/.zshrc` before starting Pi.");
      }
      const baseUrl = (process.env.ANYROUTER_BASE_URL || DEFAULT_BASE_URL).replace(/\/+$/, "");
      const res = await fetch(`${baseUrl}/webfetch`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          url: params.url,
          formats: ["markdown"],
          onlyMainContent: params.onlyMainContent ?? true,
        }),
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(20_000)]) : AbortSignal.timeout(20_000),
      });

      const payload = await res.json<{
        url?: string;
        title?: string;
        markdown?: string;
        cached?: boolean;
        error?: { message?: string };
      }>().catch(() => ({} as { error?: { message?: string } }));

      if (!res.ok) {
        throw new Error(payload.error?.message ?? `Anyrouter webfetch failed (${res.status})`);
      }

      const raw = payload.markdown ?? "";
      const markdown = raw.length > MAX_OUTPUT_CHARS
        ? `${raw.slice(0, MAX_OUTPUT_CHARS)}\n\n[Truncated at ${MAX_OUTPUT_CHARS} characters]`
        : raw;
      const header = payload.title ? `# ${payload.title}\nSource: ${payload.url ?? params.url}\n\n` : "";

      return {
        content: [{ type: "text", text: `${header}${markdown || "(No markdown content returned)"}` }],
        details: { url: payload.url ?? params.url, title: payload.title, cached: Boolean(payload.cached) },
      };
    },
  });
}
