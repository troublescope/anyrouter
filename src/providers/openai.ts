import { checkPayloadError, isRecord, UpstreamError } from "./types";
import type { ProviderAdapter } from "./types";

export function createOpenAICompatibleAdapter(
  url: string,
  modelsUrl = url.replace(/\/chat\/completions$/, "/models"),
): ProviderAdapter {
  return {
    request({ input, upstreamModel }, apiKey) {
      const { search: _search, ...body } = input;
      const streamOptions = body.stream && body.stream_options === undefined
        ? { stream_options: { include_usage: true } }
        : {};
      return {
        url,
        headers: { Authorization: `Bearer ${apiKey}` },
        body: { ...body, ...streamOptions, model: upstreamModel },
      };
    },

    models(apiKey) {
      return { url: modelsUrl, headers: { Authorization: `Bearer ${apiKey}` } };
    },

    completion(body, { input }) {
      checkPayloadError(body);
      if (!isRecord(body) || body.object !== "chat.completion" || typeof body.id !== "string" ||
          !Array.isArray(body.choices) || !body.choices.length) throw new UpstreamError();
      return { ...body, model: input.model };
    },

    stream({ input }) {
      let finished = false;
      return ({ data, event }) => {
        if (data === "[DONE]") {
          if (!finished) throw new UpstreamError();
          return { chunks: [], done: true };
        }
        if (event === "ping") return;
        const chunk: unknown = JSON.parse(data);
        checkPayloadError(chunk, event);
        if (!isRecord(chunk) || chunk.object !== "chat.completion.chunk" || typeof chunk.id !== "string" ||
            !Array.isArray(chunk.choices)) throw new UpstreamError();
        if (chunk.choices.some((choice) => isRecord(choice) && typeof choice.finish_reason === "string")) finished = true;
        return { chunks: [{ ...chunk, model: input.model }] };
      };
    },
  };
}

export const openai = createOpenAICompatibleAdapter("https://api.openai.com/v1/chat/completions");
export const openrouter = createOpenAICompatibleAdapter("https://openrouter.ai/api/v1/chat/completions");
export const agentrouter = createOpenAICompatibleAdapter("https://agentrouter.org/v1/chat/completions");
export const opencode = createOpenAICompatibleAdapter("https://opencode.ai/zen/v1/chat/completions");
export const freepi = createOpenAICompatibleAdapter(
  "https://api.freepi.ai/v1/chat/completions",
  "https://api.freepi.ai/client-version",
);
export const fortytwo = createOpenAICompatibleAdapter("https://api.fortytwo.network/v1/chat/completions");
export const megaseek = createOpenAICompatibleAdapter("https://api.megaseek.dev/v1/chat/completions");
export const nvidia = createOpenAICompatibleAdapter("https://integrate.api.nvidia.com/v1/chat/completions");
export const numes = createOpenAICompatibleAdapter("https://api.numes.ai/api/v1/chat/completions");
