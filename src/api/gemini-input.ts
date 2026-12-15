// Gemini generateContent request -> internal ChatRequest. Ported from
// Floway's Gemini surface, reduced to the part kinds AnyRouter's chat
// canonical form can carry: text, inline-data images, function calls and
// responses. Unsupported part kinds (fileData, executable code parts) are
// rejected with a 400 rather than silently dropped.

import { z } from "zod";

import { reasoningEffortFromBudget, type ChatRequest } from "./chat-schema";

const part = z.looseObject({
  text: z.string().optional(),
  thought: z.boolean().optional(),
  inlineData: z.looseObject({ mimeType: z.string().min(1), data: z.string() }).optional(),
  inline_data: z.looseObject({ mime_type: z.string().min(1), data: z.string() }).optional(),
  functionCall: z.looseObject({ name: z.string().min(1).max(256), args: z.record(z.string(), z.unknown()).optional() }).optional(),
  functionResponse: z.looseObject({ name: z.string().min(1).max(256), response: z.record(z.string(), z.unknown()) }).optional(),
}).refine((p) => p.text !== undefined || p.inlineData !== undefined || p.inline_data !== undefined ||
  p.functionCall !== undefined || p.functionResponse !== undefined, { message: "Unsupported Gemini part" });

const content = z.looseObject({
  role: z.enum(["user", "model"]).optional(),
  parts: z.array(part).min(1),
});

const generationConfig = z.looseObject({
  temperature: z.number().min(0).max(2).optional(),
  topP: z.number().min(0).max(1).optional(),
  topK: z.int().positive().optional(),
  maxOutputTokens: z.int().positive().optional(),
  stopSequences: z.array(z.string()).max(16).optional(),
  candidateCount: z.int().positive().optional(),
  responseMimeType: z.string().optional(),
  thinkingConfig: z.looseObject({
    thinkingBudget: z.int().optional(),
    thinkingLevel: z.string().min(1).max(64).optional(),
    includeThoughts: z.boolean().optional(),
  }).optional(),
}).optional();

export const geminiSchema = z.looseObject({
  contents: z.array(content).min(1),
  systemInstruction: z.looseObject({ parts: z.array(part).min(1) }).optional(),
  tools: z.array(z.looseObject({
    functionDeclarations: z.array(z.looseObject({
      name: z.string().min(1).max(256),
      description: z.string().optional(),
      parameters: z.record(z.string(), z.unknown()).optional(),
    })).min(1).max(128),
  })).max(16).optional(),
  toolConfig: z.looseObject({
    functionCallingConfig: z.looseObject({
      mode: z.enum(["AUTO", "ANY", "NONE", "VALIDATED"]).optional(),
      allowedFunctionNames: z.array(z.string()).optional(),
    }).optional(),
  }).optional(),
  generationConfig,
});

export type GeminiInput = z.infer<typeof geminiSchema>;
type Part = z.infer<typeof part>;

function newCallId(): string {
  return `call_${crypto.randomUUID().replaceAll("-", "").slice(0, 24)}`;
}

const imagePart = (p: Part) => {
  const inline = p.inlineData ?? (p.inline_data ? { mimeType: p.inline_data.mime_type, data: p.inline_data.data } : undefined);
  return inline ? { type: "image_url" as const, image_url: { url: `data:${inline.mimeType};base64,${inline.data}` } } : undefined;
};

export function geminiToChat(input: GeminiInput, model: string): ChatRequest {
  if (input.generationConfig?.candidateCount !== undefined && input.generationConfig.candidateCount !== 1) {
    throw new Error("candidateCount other than 1 is not supported");
  }
  const messages: ChatRequest["messages"] = [];
  const systemTexts = (input.systemInstruction?.parts ?? []).flatMap((p) => p.text !== undefined ? [p.text] : []);
  if (systemTexts.length) messages.push({ role: "system", content: systemTexts.join("") });

  // Gemini function responses name the function, not the call; keep the ids
  // we minted for assistant functionCall parts so tool messages line up.
  const pendingCalls: { name: string; id: string }[] = [];

  for (const turn of input.contents) {
    const role = turn.role ?? "user";
    if (role === "model") {
      const texts: string[] = [];
      const tool_calls: { id: string; type: "function"; function: { name: string; arguments: string } }[] = [];
      for (const p of turn.parts) {
        if (p.functionCall) {
          const id = newCallId();
          pendingCalls.push({ name: p.functionCall.name, id });
          tool_calls.push({
            id, type: "function",
            function: { name: p.functionCall.name, arguments: JSON.stringify(p.functionCall.args ?? {}) },
          });
        } else if (p.text !== undefined) {
          texts.push(p.text);
        }
        // Thought parts are not echoed back as reasoning; their text rides
        // along as ordinary assistant content (harmless for translation).
      }
      messages.push({
        role: "assistant",
        content: texts.length ? texts.join("") : null,
        ...(tool_calls.length ? { tool_calls } : {}),
      });
      continue;
    }
    const userParts: ({ type: "text"; text: string } | { type: "image_url"; image_url: { url: string } })[] = [];
    for (const p of turn.parts) {
      if (p.functionResponse) {
        const matchIndex = pendingCalls.findIndex((c) => c.name === p.functionResponse!.name);
        const id = matchIndex >= 0 ? pendingCalls.splice(matchIndex, 1)[0]!.id : newCallId();
        messages.push({
          role: "tool",
          tool_call_id: id,
          content: JSON.stringify(p.functionResponse.response),
        });
      } else if (p.text !== undefined) {
        userParts.push({ type: "text", text: p.text });
      } else {
        const image = imagePart(p);
        if (image) userParts.push(image);
      }
    }
    if (userParts.length) messages.push({ role: "user", content: userParts });
  }

  const declarations = (input.tools ?? []).flatMap((t) => t.functionDeclarations);
  const calling = input.toolConfig?.functionCallingConfig;
  const allowed = calling?.allowedFunctionNames ?? [];
  const gen = input.generationConfig;
  return {
    model,
    messages,
    max_tokens: gen?.maxOutputTokens,
    temperature: gen?.temperature,
    top_p: gen?.topP,
    stop: gen?.stopSequences?.length ? gen.stopSequences.slice(0, 4) : undefined,
    response_format: gen?.responseMimeType === "application/json" ? { type: "json_object" } : undefined,
    // thinkingBudget -1 means a dynamic budget; keep the provider default then.
    reasoning_effort: gen?.thinkingConfig?.thinkingLevel?.toLowerCase() ?? (gen?.thinkingConfig?.thinkingBudget !== undefined && gen.thinkingConfig.thinkingBudget >= 0
      ? reasoningEffortFromBudget(gen.thinkingConfig.thinkingBudget) : undefined),
    tools: declarations.length ? declarations.map((d) => ({
      type: "function" as const,
      function: { name: d.name, description: d.description, parameters: d.parameters },
    })) : undefined,
    tool_choice: calling?.mode === "NONE" ? "none"
      : calling?.mode === "ANY" ? (allowed.length === 1 ? { type: "function" as const, function: { name: allowed[0]! } } : "required")
      : undefined,
  };
}

/** Local chars/4 estimate for the countTokens action (no provider call). */
export function estimateGeminiTokens(input: GeminiInput): number {
  let chars = 0;
  const countParts = (parts: Part[]) => {
    for (const p of parts) {
      chars += p.text?.length ?? 0;
      chars += p.inlineData?.data.length ?? p.inline_data?.data.length ?? 0;
      if (p.functionCall) chars += p.functionCall.name.length + JSON.stringify(p.functionCall.args ?? {}).length;
      if (p.functionResponse) chars += p.functionResponse.name.length + JSON.stringify(p.functionResponse.response).length;
    }
  };
  countParts(input.systemInstruction?.parts ?? []);
  for (const turn of input.contents) countParts(turn.parts);
  return Math.max(1, Math.ceil(chars / 4));
}
