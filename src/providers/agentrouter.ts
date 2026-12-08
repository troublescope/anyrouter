import type { ChatRequest } from "../api/chat-schema";
import { createOpenAICompatibleAdapter } from "./openai";
import { checkPayloadError, isRecord, UpstreamError } from "./types";
import type { EventMapper, ProviderAdapter, ProviderCall } from "./types";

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

function textFromContent(content: string | { type: "text"; text: string }[] | null | undefined): string {
  if (!content) return "";
  if (typeof content === "string") return content;
  return content.map((part) => part.text).join("");
}

function toResponsesBody(input: ChatRequest, upstreamModel: string): object {
  const instructions: string[] = [];
  const items: object[] = [];

  for (const msg of input.messages) {
    if (msg.role === "system" || msg.role === "developer") {
      const text = textFromContent(msg.content);
      if (text) instructions.push(text);
    } else if (msg.role === "user") {
      items.push({ role: "user", content: textFromContent(msg.content) });
    } else if (msg.role === "assistant") {
      const text = textFromContent(msg.content);
      if (text) {
        items.push({ role: "assistant", content: text });
      }
      if (msg.tool_calls?.length) {
        for (const tc of msg.tool_calls) {
          items.push({
            type: "function_call",
            call_id: tc.id,
            name: tc.function.name,
            arguments: tc.function.arguments,
          });
        }
      }
    } else if (msg.role === "tool") {
      items.push({
        type: "function_call_output",
        call_id: msg.tool_call_id,
        output: textFromContent(msg.content),
      });
    }
  }

  const maxOutput = input.max_completion_tokens ?? input.max_tokens;
  const tools = input.tools?.map((t) => ({
    type: "function",
    name: t.function.name,
    ...(t.function.description !== undefined ? { description: t.function.description } : {}),
    ...(t.function.parameters !== undefined ? { parameters: t.function.parameters } : {}),
    ...(t.function.strict !== undefined && t.function.strict !== null ? { strict: t.function.strict } : {}),
  }));
  const toolChoice = typeof input.tool_choice === "object"
    ? { type: "function", name: input.tool_choice.function.name }
    : input.tool_choice;

  return {
    model: upstreamModel,
    input: items,
    ...(instructions.length ? { instructions: instructions.join("\n\n") } : {}),
    ...(input.stream !== undefined ? { stream: input.stream } : {}),
    ...(maxOutput !== undefined ? { max_output_tokens: maxOutput } : {}),
    ...(input.temperature !== undefined && input.temperature !== null ? { temperature: input.temperature } : {}),
    ...(input.top_p !== undefined && input.top_p !== null ? { top_p: input.top_p } : {}),
    ...(input.parallel_tool_calls !== undefined ? { parallel_tool_calls: input.parallel_tool_calls } : {}),
    ...(tools?.length ? { tools } : {}),
    ...(toolChoice !== undefined ? { tool_choice: toolChoice } : {}),
    ...(input.reasoning_effort ? { reasoning: { effort: input.reasoning_effort } } : {}),
    ...(input.store !== undefined && input.store !== null ? { store: input.store } : {}),
  };
}

function mapUsage(raw: unknown) {
  if (!isRecord(raw)) return undefined;
  const prompt = typeof raw.input_tokens === "number" ? raw.input_tokens : 0;
  const completion = typeof raw.output_tokens === "number" ? raw.output_tokens : 0;
  const total = typeof raw.total_tokens === "number" ? raw.total_tokens : prompt + completion;
  const cached = isRecord(raw.input_tokens_details) && typeof raw.input_tokens_details.cached_tokens === "number"
    ? raw.input_tokens_details.cached_tokens
    : 0;
  return {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: total,
    ...(cached > 0 ? { prompt_tokens_details: { cached_tokens: cached } } : {}),
  };
}

function responsesToCompletion(body: unknown, call: ProviderCall): object {
  checkPayloadError(body);
  if (!isRecord(body) || body.object !== "response" || typeof body.id !== "string" || !Array.isArray(body.output)) {
    throw new UpstreamError();
  }

  let text = "";
  const toolCalls: { id: string; type: "function"; function: { name: string; arguments: string } }[] = [];

  for (const item of body.output) {
    if (!isRecord(item)) continue;
    if (item.type === "message" && Array.isArray(item.content)) {
      for (const part of item.content) {
        if (isRecord(part) && part.type === "output_text" && typeof part.text === "string") {
          text += part.text;
        }
      }
    } else if (item.type === "function_call" && typeof item.name === "string") {
      toolCalls.push({
        id: typeof item.call_id === "string" ? item.call_id : (typeof item.id === "string" ? item.id : crypto.randomUUID()),
        type: "function",
        function: {
          name: item.name,
          arguments: typeof item.arguments === "string" ? item.arguments : "{}",
        },
      });
    }
  }

  const finishReason = toolCalls.length > 0 ? "tool_calls" : "stop";
  const usage = mapUsage(body.usage);

  return {
    id: body.id,
    object: "chat.completion",
    created: typeof body.created_at === "number" ? body.created_at : call.created,
    model: call.input.model,
    choices: [{
      index: 0,
      message: {
        role: "assistant",
        content: text || (toolCalls.length ? null : ""),
        ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
      },
      finish_reason: finishReason,
    }],
    ...(usage ? { usage } : {}),
  };
}

function responsesStream(call: ProviderCall): EventMapper {
  let responseId = `chatcmpl-${crypto.randomUUID()}`;
  let sentRole = false;
  let toolIndex = -1;
  let hasToolCalls = false;
  const itemToolIndex = new Map<string, number>();

  const makeChunk = (delta: object, finishReason: string | null = null, usage?: object) => ({
    id: responseId,
    object: "chat.completion.chunk",
    created: call.created,
    model: call.input.model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
    ...(usage ? { usage } : {}),
  });

  return ({ data, event }) => {
    if (data === "[DONE]") return { chunks: [], done: true };
    if (!data || event === "ping") return;
    const payload: unknown = JSON.parse(data);
    checkPayloadError(payload, event);
    if (!isRecord(payload)) return;

    const type = typeof payload.type === "string" ? payload.type : event;

    if (type === "response.created" && isRecord(payload.response)) {
      if (typeof payload.response.id === "string") responseId = payload.response.id;
      if (!sentRole) {
        sentRole = true;
        return { chunks: [makeChunk({ role: "assistant", content: "" })] };
      }
      return;
    }

    if (type === "response.output_item.added" && isRecord(payload.item)) {
      if (payload.item.type === "function_call" && typeof payload.item.name === "string") {
        hasToolCalls = true;
        toolIndex += 1;
        const itemId = typeof payload.item.id === "string" ? payload.item.id : "";
        if (itemId) itemToolIndex.set(itemId, toolIndex);
        const callId = typeof payload.item.call_id === "string" ? payload.item.call_id : (itemId || crypto.randomUUID());
        const chunks: object[] = [];
        if (!sentRole) {
          sentRole = true;
          chunks.push(makeChunk({ role: "assistant", content: null }));
        }
        chunks.push(makeChunk({
          tool_calls: [{
            index: toolIndex,
            id: callId,
            type: "function",
            function: { name: payload.item.name, arguments: "" },
          }],
        }));
        return { chunks };
      }
      return;
    }

    if (type === "response.output_text.delta" && typeof payload.delta === "string") {
      const chunks: object[] = [];
      if (!sentRole) {
        sentRole = true;
        chunks.push(makeChunk({ role: "assistant", content: "" }));
      }
      chunks.push(makeChunk({ content: payload.delta }));
      return { chunks };
    }

    if (type === "response.function_call_arguments.delta" && typeof payload.delta === "string") {
      const idx = typeof payload.item_id === "string" ? (itemToolIndex.get(payload.item_id) ?? Math.max(0, toolIndex)) : Math.max(0, toolIndex);
      return {
        chunks: [makeChunk({
          tool_calls: [{ index: idx, function: { arguments: payload.delta } }],
        })],
      };
    }

    if (type === "response.completed") {
      const usage = isRecord(payload.response) ? mapUsage(payload.response.usage) : undefined;
      return {
        chunks: [makeChunk({}, hasToolCalls ? "tool_calls" : "stop", usage)],
        done: true,
      };
    }

    if (type === "response.failed" || type === "response.incomplete") {
      throw new UpstreamError();
    }
  };
}

export const agentrouter: ProviderAdapter = {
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
    return chatFallback.completion(body, call);
  },

  stream(call) {
    if (isResponsesModel(call.upstreamModel)) {
      return responsesStream(call);
    }
    return chatFallback.stream(call);
  },
};
