// Run one HTTP/1.1 request over an already-established duplex byte stream
// and bridge the parsed response to a web Response. Adapted (and reduced)
// from Floway's @floway-dev/http fetchOnStream/parser: this layer is
// one-shot per duplex — it always sends `Connection: close`, strips caller
// framing headers, and validates the request head so a CR/LF in a header
// value cannot smuggle a forged request onto the wire.

import { concatBytes, copyBytes, utf8Bytes, type DuplexStream } from "./duplex";

export interface StreamHttpRequest {
  method: string;
  /** Path + query, e.g. `/v1/chat/completions?stream=true`. */
  path: string;
  headers: readonly (readonly [string, string])[];
  body?: Uint8Array;
}

export class HttpProtocolError extends Error {}

const MAX_HEAD_BYTES = 64 * 1024;
const BODY_WRITE_CHUNK_SIZE = 16384;
const TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

function findHeadEnd(buffer: Uint8Array): { index: number; length: number } | undefined {
  for (let i = 0; i + 1 < buffer.length; i++) {
    if (buffer[i] === 13 && buffer[i + 1] === 10) {
      if (buffer[i + 2] === 13 && buffer[i + 3] === 10) return { index: i, length: 4 };
    } else if (buffer[i] === 10 && buffer[i + 1] === 10) {
      return { index: i, length: 2 };
    }
  }
  return undefined;
}

interface ParsedHead {
  status: number;
  statusText: string;
  headers: Headers;
  leftover: Uint8Array;
}

function parseHead(bytes: Uint8Array, leftover: Uint8Array): ParsedHead {
  const text = new TextDecoder("iso-8859-1").decode(bytes);
  const lines = text.split(/\r\n|\n/);
  const statusLine = lines[0] ?? "";
  const match = /^HTTP\/1\.[01] (\d{3})(?: (.*))?$/.exec(statusLine);
  if (!match) throw new HttpProtocolError(`malformed status line: ${JSON.stringify(statusLine)}`);
  const headers = new Headers();
  for (const line of lines.slice(1)) {
    if (!line) continue;
    const colon = line.indexOf(":");
    if (colon <= 0) throw new HttpProtocolError(`malformed header line: ${JSON.stringify(line)}`);
    headers.append(line.slice(0, colon).trim(), line.slice(colon + 1).trim());
  }
  return { status: Number(match[1]), statusText: match[2] ?? "", headers, leftover };
}

async function readHead(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<ParsedHead> {
  let buffer: Uint8Array = new Uint8Array(0);
  for (;;) {
    const end = findHeadEnd(buffer);
    if (end) {
      return parseHead(buffer.subarray(0, end.index), buffer.subarray(end.index + end.length).slice());
    }
    if (buffer.byteLength > MAX_HEAD_BYTES) throw new HttpProtocolError("response head exceeds 64 KiB");
    const { value, done } = await reader.read();
    if (done) throw new HttpProtocolError("stream ended before response head");
    buffer = concatBytes(buffer, value);
  }
}

/**
 * Pump the response body with its wire framing decoded (chunked or
 * content-length; otherwise read-to-EOF) into a TransformStream. The pump
 * stops when the downstream is cancelled, and returns the reader lock.
 */
function pumpBody(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  writer: WritableStreamDefaultWriter<Uint8Array>,
  framing: { kind: "length"; remaining: number } | { kind: "chunked" } | { kind: "eof" },
  leftover: Uint8Array,
): void {
  void (async () => {
    let buffer = leftover;
    let buffered = buffer.byteLength;
    const take = (n: number): Uint8Array => {
      const out = buffer.subarray(0, n);
      buffer = buffer.subarray(n);
      buffered -= n;
      return out;
    };
    const fill = async (): Promise<boolean> => {
      const { value, done } = await reader.read();
      if (done) return false;
      buffer = buffer.byteLength ? concatBytes(buffer, value) : value;
      buffered = buffer.byteLength;
      return true;
    };
    try {
      if (framing.kind === "length") {
        let remaining = framing.remaining;
        while (remaining > 0) {
          if (!buffered && !(await fill())) break;
          const n = Math.min(remaining, buffered);
          await writer.write(copyBytes(take(n)));
          remaining -= n;
        }
      } else if (framing.kind === "chunked") {
        let state: "size" | "data" | "trailer" = "size";
        let chunkRemaining = 0;
        for (;;) {
          if (state === "size") {
            let nl = buffer.indexOf(10);
            while (nl < 0) {
              if (!(await fill())) { await writer.close(); return; }
              nl = buffer.indexOf(10);
            }
            const line = new TextDecoder("iso-8859-1").decode(take(nl + 1)).trim();
            const size = Number.parseInt(line.split(";", 1)[0] ?? "", 16);
            if (!Number.isSafeInteger(size) || size < 0) throw new HttpProtocolError(`bad chunk size: ${JSON.stringify(line)}`);
            if (size === 0) state = "trailer";
            else { chunkRemaining = size; state = "data"; }
          } else if (state === "data") {
            while (chunkRemaining > 0) {
              if (!buffered && !(await fill())) throw new HttpProtocolError("stream ended inside chunk");
              const n = Math.min(chunkRemaining, buffered);
              await writer.write(copyBytes(take(n)));
              chunkRemaining -= n;
            }
            // Trailing CRLF after the chunk data.
            while (buffered < 2) { if (!(await fill())) break; }
            if (buffered >= 2 && buffer[0] === 13 && buffer[1] === 10) take(2);
            else if (buffered >= 1 && buffer[0] === 10) take(1);
            state = "size";
          } else {
            // Trailer lines until an empty line ends the message.
            let nl = buffer.indexOf(10);
            while (nl < 0) {
              if (!(await fill())) { await writer.close(); return; }
              nl = buffer.indexOf(10);
            }
            const lineLength = take(nl + 1).byteLength;
            const isEmpty = lineLength === 1 || (lineLength === 2);
            if (isEmpty) break;
          }
        }
      } else {
        if (buffered) await writer.write(copyBytes(take(buffered)));
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          await writer.write(copyBytes(value));
        }
      }
      await writer.close();
    } catch (error) {
      await writer.abort(error).catch(() => {});
      await reader.cancel(error).catch(() => {});
    } finally {
      try { reader.releaseLock(); } catch { /* already released */ }
    }
  })();
}

function decompress(body: ReadableStream<Uint8Array>, encoding: string): ReadableStream<Uint8Array> | undefined {
  const format = encoding.trim().toLowerCase();
  if (format !== "gzip" && format !== "deflate" && format !== "deflate-raw") return undefined;
  const ctor = (globalThis as { DecompressionStream?: typeof DecompressionStream }).DecompressionStream;
  if (!ctor) return undefined;
  try {
    return body.pipeThrough(new ctor(format));
  } catch {
    return undefined;
  }
}

export async function fetchOnStream(
  stream: DuplexStream,
  request: StreamHttpRequest,
  prefix?: Uint8Array,
): Promise<Response> {
  if (request.method.toUpperCase() === "HEAD") throw new HttpProtocolError("HEAD is not supported by this layer");
  if (!TOKEN.test(request.method)) throw new HttpProtocolError(`invalid method token: ${JSON.stringify(request.method)}`);
  if (!request.path || /[\x00-\x20\x7f]/.test(request.path)) throw new HttpProtocolError("invalid request path");

  const headers: [string, string][] = [];
  for (const [name, value] of request.headers) {
    if (!TOKEN.test(name)) throw new HttpProtocolError(`invalid header name: ${JSON.stringify(name)}`);
    if (/[\x00-\x1f\x7f]/.test(value)) throw new HttpProtocolError(`invalid header value for ${JSON.stringify(name)}`);
    const lower = name.toLowerCase();
    if (lower === "content-length" || lower === "transfer-encoding" || lower === "connection") continue;
    headers.push([name, value]);
  }
  headers.push(["Connection", "close"]);
  if (request.body !== undefined) headers.push(["Content-Length", String(request.body.byteLength)]);

  let head = `${request.method} ${request.path} HTTP/1.1\r\n`;
  for (const [name, value] of headers) head += `${name}: ${value}\r\n`;
  head += "\r\n";
  const headBytes = utf8Bytes(head);

  const writer = stream.writable.getWriter();
  try {
    await writer.write(prefix?.byteLength ? concatBytes(prefix, headBytes) : headBytes);
    const body = request.body;
    if (body) {
      for (let offset = 0; offset < body.byteLength; offset += BODY_WRITE_CHUNK_SIZE) {
        await writer.write(body.subarray(offset, Math.min(offset + BODY_WRITE_CHUNK_SIZE, body.byteLength)));
      }
    }
  } finally {
    writer.releaseLock();
  }

  const reader = stream.readable.getReader();
  const { status, statusText, headers: responseHeaders, leftover } = await readHead(reader).catch(async (error) => {
    await reader.cancel(error).catch(() => {});
    throw error;
  });

  const noBody = (status >= 100 && status < 200) || status === 204 || status === 304;
  let body: ReadableStream<Uint8Array> | null = null;
  if (!noBody) {
    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
    const transferEncoding = responseHeaders.get("transfer-encoding")?.toLowerCase() ?? "";
    const lengthHeader = responseHeaders.get("content-length");
    const contentLength = lengthHeader === null ? undefined : Number(lengthHeader);
    const framing = transferEncoding.includes("chunked")
      ? { kind: "chunked" } as const
      : contentLength !== undefined && Number.isSafeInteger(contentLength) && contentLength >= 0
        ? { kind: "length", remaining: contentLength } as const
        : { kind: "eof" } as const;
    pumpBody(reader, writable.getWriter(), framing, leftover);
    body = readable;
    const encoding = responseHeaders.get("content-encoding");
    if (encoding) {
      const decoded = decompress(body, encoding);
      if (decoded) {
        body = decoded;
        responseHeaders.delete("content-encoding");
        responseHeaders.delete("content-length");
      }
    }
  } else {
    await reader.cancel().catch(() => {});
  }

  try {
    return new Response(body, { status, statusText, headers: responseHeaders });
  } catch {
    return new Response(body, { status, headers: responseHeaders });
  }
}
