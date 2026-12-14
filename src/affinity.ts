import type { ChatRequest } from "./api/chat-schema";

// Preserve the existing rendezvous seed for ordinary prefixes. Stop before
// escaping a huge string or walking an entire multipart/tool schema.
export function promptCacheKey(input: ChatRequest): string {
  const system = input.messages.filter(m => m.role === "system" || m.role === "developer");
  const firstTurn = input.messages.find(m => m.role !== "system" && m.role !== "developer") ?? null;
  let budget = 16_384;
  const limit = Symbol();
  try {
    return JSON.stringify({ model: input.model, tools: input.tools ?? null, system, firstTurn }, (key, value) => {
      budget -= key.length + 4 + (typeof value === "string" ? value.length : 0);
      if (budget < 0) throw limit;
      return value;
    });
  } catch (error) {
    if (error !== limit && !(error instanceof RangeError)) throw error;
  }
  // Sample each component separately so a long common system prompt cannot
  // crowd out the first user turn. Later turns must never affect affinity.
  function sample(content: ChatRequest["messages"][number]["content"]) {
    if (typeof content === "string") return [content.length, content.slice(0, 512), content.slice(-512)];
    return content?.slice(0, 4).map(part => part.type === "text" ? part.text.slice(0, 256) : part.image_url.url.slice(-256));
  }
  return JSON.stringify([input.model, input.tools?.slice(0, 16).map(t => t.function.name),
    system.length, sample(system[0]?.content), firstTurn?.role, sample(firstTurn?.content)]);
}
