import { responsesStream, responsesToCompletion, toResponsesBody } from "./responses";
import type { ProviderAdapter } from "./types";

export const XINGCHI_BASE = "https://api.xingchiapi.com/v1";

export const xingchi: ProviderAdapter = {
  isRouter: true,
  models(apiKey) {
    return { url: `${XINGCHI_BASE}/models`, headers: { Authorization: `Bearer ${apiKey}` } };
  },
  request(call, apiKey) {
    return {
      url: `${XINGCHI_BASE}/responses`,
      headers: { Authorization: `Bearer ${apiKey}` },
      body: { ...toResponsesBody(call.input, call.upstreamModel), store: false },
    };
  },
  completion: responsesToCompletion,
  stream: responsesStream,
};
