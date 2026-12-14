import { responsesStream, responsesToCompletion, toResponsesBody } from "./responses";
import type { ProviderAdapter } from "./types";

const base = "https://api.xingchiapi.com/v1";

export const xingchi: ProviderAdapter = {
  isRouter: true,
  models(apiKey) {
    return { url: `${base}/models`, headers: { Authorization: `Bearer ${apiKey}` } };
  },
  request(call, apiKey) {
    return {
      url: `${base}/responses`,
      headers: { Authorization: `Bearer ${apiKey}` },
      body: { ...toResponsesBody(call.input, call.upstreamModel), store: false },
    };
  },
  completion: responsesToCompletion,
  stream: responsesStream,
};
