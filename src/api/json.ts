export class BodyLimitError extends Error {}

export async function readText(body: ReadableStream<Uint8Array> | null, limit: number): Promise<string> {
  if (!body) throw new SyntaxError("Missing body");
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
  const parts: string[] = [];
  let bytes = 0;
  let ended = false;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) {
        ended = true;
        break;
      }
      bytes += value.byteLength;
      if (bytes > limit) throw new BodyLimitError();
      parts.push(decoder.decode(value, { stream: true }));
    }
    parts.push(decoder.decode());
    return parts.join("");
  } finally {
    if (!ended) await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export async function readJson(body: ReadableStream<Uint8Array> | null, limit: number): Promise<unknown> {
  return JSON.parse(await readText(body, limit));
}
