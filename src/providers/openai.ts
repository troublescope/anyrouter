import { checkPayloadError, isRecord, UpstreamError } from "./types";
import type { ProviderAdapter, UpstreamUsage } from "./types";

export function createOpenAICompatibleAdapter(
  url: string,
  modelsUrl = url.replace(/\/chat\/completions$/, "/models"),
  extraHeaders: Record<string, string> = {},
): ProviderAdapter {
  return {
    request({ input, upstreamModel }, apiKey) {
      const { search: _search, ...body } = input;
      const streamOptions = body.stream ? { stream_options: { include_usage: true } } : {};
      return {
        url,
        headers: { ...extraHeaders, Authorization: `Bearer ${apiKey}` },
        body: { ...body, ...streamOptions, model: upstreamModel },
      };
    },

    models(apiKey) {
      return { url: modelsUrl, headers: { ...extraHeaders, Authorization: `Bearer ${apiKey}` } };
    },

    completion(body, { input }) {
      checkPayloadError(body);
      if (!isRecord(body) || body.object !== "chat.completion" || typeof body.id !== "string" ||
          !Array.isArray(body.choices) || !body.choices.length) throw new UpstreamError();
      return { ...body, model: input.model };
    },

    stream({ input }) {
      return ({ data, event }) => {
        if (event === "ping") return;
        const chunk: unknown = JSON.parse(data);
        checkPayloadError(chunk, event);
        if (!isRecord(chunk) || chunk.object !== "chat.completion.chunk" || typeof chunk.id !== "string" ||
            !Array.isArray(chunk.choices)) throw new UpstreamError();
        const { usage, ...output } = chunk;
        return {
          chatCompletion: true,
          chunks: chunk.choices.length ? [{ ...output, model: input.model }] : [],
          usage: isRecord(usage) ? usage as UpstreamUsage : undefined,
          terminal: chunk.choices.some((choice) => isRecord(choice) && typeof choice.finish_reason === "string"),
        };
      };
    },
  };
}

/** API roots of the OpenAI-compatible built-ins; passthrough endpoints derive from these. */
export const OPENAI_COMPATIBLE_BASES: Record<string, string> = {
  openai: "https://api.openai.com/v1",
  openrouter: "https://openrouter.ai/api/v1",
  opencode: "https://opencode.ai/zen/v1",
  fortytwo: "https://api.fortytwo.network/v1",
  megaseek: "https://api.megaseek.dev/v1",
  nvidia: "https://integrate.api.nvidia.com/v1",
  numes: "https://api.numes.ai/api/v1",
  pirouter: "https://api.pirouter.ai/v1",
};

export const openai = createOpenAICompatibleAdapter(`${OPENAI_COMPATIBLE_BASES.openai}/chat/completions`);
export const openrouter: ProviderAdapter = {
  ...createOpenAICompatibleAdapter(`${OPENAI_COMPATIBLE_BASES.openrouter}/chat/completions`),
  isRouter: true,
};
// agentrouter lives in ./agentrouter (CLI-shaped User-Agent + /v1/responses support).
export const opencode = createOpenAICompatibleAdapter(`${OPENAI_COMPATIBLE_BASES.opencode}/chat/completions`);
// freepi lives in ./freepi (dedicated adapter: CLI-shaped headers/session/turn).
export const fortytwo = createOpenAICompatibleAdapter(`${OPENAI_COMPATIBLE_BASES.fortytwo}/chat/completions`);
export const megaseek = createOpenAICompatibleAdapter(`${OPENAI_COMPATIBLE_BASES.megaseek}/chat/completions`);
export const nvidia = createOpenAICompatibleAdapter(`${OPENAI_COMPATIBLE_BASES.nvidia}/chat/completions`);
export const numes = createOpenAICompatibleAdapter(`${OPENAI_COMPATIBLE_BASES.numes}/chat/completions`);
// PiRouter is a router aggregator (vendor/model ids, sk-pi- Bearer keys) on
// the stock OpenAI chat/models shapes — same treatment as OpenRouter.
export const pirouter: ProviderAdapter = {
  ...createOpenAICompatibleAdapter(`${OPENAI_COMPATIBLE_BASES.pirouter}/chat/completions`),
  isRouter: true,
};
