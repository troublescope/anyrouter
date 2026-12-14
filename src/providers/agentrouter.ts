import { toResponsesBody, responsesToCompletion, responsesStream } from "./responses";
import { createOpenAICompatibleAdapter } from "./openai";
import { isRecord } from "./types";
import type { ProviderAdapter } from "./types";

const BASE_URL = "https://agentrouter.org/v1";
const RESPONSES_URL = `${BASE_URL}/responses`;
const CHAT_URL = `${BASE_URL}/chat/completions`;
const MODELS_URL = `${BASE_URL}/models`;

const AGENTROUTER_HEADERS: Record<string, string> = {
  "User-Agent": "codex_cli_rs/0.149.1",
  originator: "codex_cli_rs",
};

const chatFallback = createOpenAICompatibleAdapter(CHAT_URL, MODELS_URL, AGENTROUTER_HEADERS);
const responsesModels = new Set<string>();

function isResponsesModel(model: string): boolean {
  if (responsesModels.has(model)) return true;
  return /^(gpt-|codex|o[134](?:-|$))/i.test(model);
}

// The Chat Completions fallback can expose the same field under `reasoning`.
function normalizeChatReasoning(body: object, field: "message" | "delta") {
  if (!isRecord(body) || !Array.isArray(body.choices)) return;
  for (const choice of body.choices) {
    const part = isRecord(choice) ? choice[field] : undefined;
    if (!isRecord(part) || typeof part.reasoning !== "string") continue;
    if (typeof part.reasoning_content !== "string") part.reasoning_content = part.reasoning;
    delete part.reasoning;
  }
}

export const agentrouter: ProviderAdapter = {
  isRouter: true,
  request(call, apiKey) {
    if (isResponsesModel(call.upstreamModel)) {
      return {
        url: RESPONSES_URL,
        headers: { ...AGENTROUTER_HEADERS, Authorization: `Bearer ${apiKey}` },
        body: toResponsesBody(call.input, call.upstreamModel),
      };
    }
    return chatFallback.request(call, apiKey);
  },

  models(apiKey) {
    return { url: MODELS_URL, headers: { ...AGENTROUTER_HEADERS, Authorization: `Bearer ${apiKey}` } };
  },

  async recover(call, _apiKey, status, errorBody) {
    if (status === 400 && !isResponsesModel(call.upstreamModel) && errorBody?.includes("/v1/responses")) {
      responsesModels.add(call.upstreamModel);
      return true;
    }
    return false;
  },

  completion(body, call) {
    if (isRecord(body) && body.object === "response") {
      return responsesToCompletion(body, call);
    }
    const completion = chatFallback.completion(body, call);
    normalizeChatReasoning(completion, "message");
    return completion;
  },

  stream(call) {
    if (isResponsesModel(call.upstreamModel)) {
      return responsesStream(call);
    }
    const mapEvent = chatFallback.stream(call);
    return (event) => {
      const packet = mapEvent(event);
      for (const chunk of packet?.chunks ?? []) normalizeChatReasoning(chunk, "delta");
      return packet;
    };
  },
};
