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

function textFromContent(content: ChatRequest["messages"][number]["content"]): string {
  if (!content) return "";
  if (typeof content === "string") return content;
  return content.map((part) => part.type === "text" ? part.text : "").join("");
}

function toResponsesBody(input: ChatRequest, upstreamModel: string): object {
  const instructions: string[] = [];
  const items: object[] = [];

  for (const msg of input.messages) {
    if (msg.role === "system" || msg.role === "developer") {
      const text = textFromContent(msg.content);
      if (text) instructions.push(text);
    } else if (msg.role === "user") {
      const content = Array.isArray(msg.content) && msg.content.some((part) => part.type === "image_url")
        ? msg.content.map((part) => part.type === "text" ? { type: "input_text", text: part.text }
          : { type: "input_image", image_url: part.image_url.url, detail: part.image_url.detail ?? "auto" })
        : textFromContent(msg.content);
      items.push({ role: "user", content });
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

function publicReasoning(parts: unknown, type: "reasoning_text" | "summary_text"): string {
  if (!Array.isArray(parts)) return "";
  return parts.map((part) => isRecord(part) && part.type === type && typeof part.text === "string" ? part.text : "").join("");
}

function responsesToCompletion(body: unknown, call: ProviderCall): object {
  checkPayloadError(body);
  if (!isRecord(body) || body.object !== "response" || typeof body.id !== "string" || !Array.isArray(body.output)) {
    throw new UpstreamError();
  }

  let text = "";
  let reasoning = "";
  const toolCalls: { id: string; type: "function"; function: { name: string; arguments: string } }[] = [];

  for (const item of body.output) {
    if (!isRecord(item)) continue;
    if (item.type === "message" && Array.isArray(item.content)) {
      for (const part of item.content) {
        if (isRecord(part) && part.type === "output_text" && typeof part.text === "string") {
          text += part.text;
        }
      }
    } else if (item.type === "reasoning") {
      reasoning += publicReasoning(item.content, "reasoning_text") || publicReasoning(item.summary, "summary_text");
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
        ...(reasoning ? { reasoning_content: reasoning } : {}),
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
  let nextTool = 0;
  const toolIndexes = new Map<string, number>();
  const outputIndexes = new Map<number, number>();

  const findToolIndex = (id: unknown, outputIndex: unknown) =>
    (typeof id === "string" ? toolIndexes.get(id) : undefined) ??
    (typeof outputIndex === "number" ? outputIndexes.get(outputIndex) : undefined);

  const makeChunk = (delta: object, finishReason: string | null = null) => ({
    id: responseId,
    object: "chat.completion.chunk",
    created: call.created,
    model: call.input.model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  });

  function emitDelta(delta: Record<string, unknown>) {
    const chunks = [];
    if (!sentRole) {
      sentRole = true;
      chunks.push(makeChunk({ role: "assistant", content: "tool_calls" in delta ? null : "" }));
    }
    chunks.push(makeChunk(delta));
    return { chunks };
  }

  return ({ data, event }) => {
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
        const itemId = typeof payload.item.id === "string" && payload.item.id ? payload.item.id : undefined;
        const callId = typeof payload.item.call_id === "string" && payload.item.call_id ? payload.item.call_id : undefined;
        const existing = findToolIndex(itemId, payload.output_index) ?? findToolIndex(callId, undefined);
        const index = existing ?? nextTool++;
        if (itemId) toolIndexes.set(itemId, index);
        if (callId) toolIndexes.set(callId, index);
        if (typeof payload.output_index === "number") outputIndexes.set(payload.output_index, index);
        if (existing !== undefined) return;
        return emitDelta({
          tool_calls: [{
            index,
            id: callId ?? itemId ?? crypto.randomUUID(),
            type: "function",
            function: { name: payload.item.name, arguments: typeof payload.item.arguments === "string" ? payload.item.arguments : "" },
          }],
        });
      }
      return;
    }

    if (typeof payload.delta === "string") {
      if (type === "response.output_text.delta") return emitDelta({ content: payload.delta });
      if (type === "response.reasoning_text.delta" || type === "response.reasoning_summary_text.delta" || type === "response.reasoning.delta") {
        return emitDelta({ reasoning_content: payload.delta });
      }
      if (type === "response.function_call_arguments.delta") {
        const index = findToolIndex(payload.item_id, payload.output_index);
        if (index === undefined) throw new UpstreamError();
        return emitDelta({ tool_calls: [{ index, function: { arguments: payload.delta } }] });
      }
    }

    if (type === "response.completed" || type === "response.failed" || type === "response.incomplete") {
      const usage = isRecord(payload.response) ? mapUsage(payload.response.usage) : undefined;
      const terminal = type === "response.completed";
      return {
        chunks: terminal ? [makeChunk({}, nextTool ? "tool_calls" : "stop")] : [],
        usage, terminal, done: true,
      };
    }
  };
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
