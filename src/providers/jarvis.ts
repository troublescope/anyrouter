import { responsesStream, responsesToCompletion, toResponsesBody } from "./responses";
import type { ProviderAdapter } from "./types";

const base = "https://jarvisai.to/v1";

// Jarvis AI only speaks the Responses API and rejects non-streaming
// requests, so the adapter always streams; the executor collects the
// stream back into a JSON completion for non-streaming clients.
export const jarvis: ProviderAdapter = {
  isRouter: true,
  forceStream: true,
  models(apiKey) {
    return { url: `${base}/models`, headers: { Authorization: `Bearer ${apiKey}` } };
  },
  request(call, apiKey) {
    return {
      url: `${base}/responses`,
      headers: { Authorization: `Bearer ${apiKey}` },
      body: { ...toResponsesBody(call.input, call.upstreamModel), stream: true, store: false },
    };
  },
  completion: responsesToCompletion,
  stream: responsesStream,
};
