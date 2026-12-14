export class BodyLimitError extends Error {}

export async function readText(body: ReadableStream<Uint8Array> | null, limit: number): Promise<string> {
  if (!body) throw new SyntaxError("Missing body");
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
  let parts: string[] | undefined;
  let pending: Uint8Array | undefined;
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
      // Keep one chunk pending so a single-chunk upload needs just one
      // non-streaming decode and no second body-sized string from join().
      if (pending) (parts ??= []).push(decoder.decode(pending, { stream: true }));
      pending = value;
    }
    const tail = decoder.decode(pending);
    if (!parts) return tail;
    parts.push(tail);
    return parts.join("");
  } finally {
    if (!ended) await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export async function readJson(body: ReadableStream<Uint8Array> | null, limit: number): Promise<unknown> {
  return JSON.parse(await readText(body, limit));
}
