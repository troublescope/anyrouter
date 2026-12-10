import type { TokenSaverSettings } from "./admin/contracts";
import { toolResultInfo, type ChatRequest } from "./api/chat-schema";

export const DEFAULT_TOKEN_SAVER_SETTINGS: TokenSaverSettings = {
  enabled: true, minSize: 2_048, recentCap: 16_384, oldCap: 2_048,
};
const ERROR_CAP = 32_768;
const LINE_CAP = 2_000;
const JSON_MAX = 200 * 1024;
const BASE64_MIN = 256;
const BASE64_LINE = /^[A-Za-z0-9+/_-]+={0,2}$/;

// MIME/PEM-style wraps use a fixed width with a possibly shorter final line.
// Don't mistake a list of short filenames for a base64 blob.
function fitsBase64Wrap(width: number, seen: number, length: number): boolean {
  return width >= 32 && width % 4 === 0 && seen % width === 0 && length <= width;
}

// Return the end of a complete ANSI sequence, or -1 for an opaque control byte.
function ansiEnd(text: string, start: number): number {
  const kind = text.charCodeAt(start + 1);
  let i = start + 2;
  if (kind === 0x5b) { // CSI
    while (text.charCodeAt(i) >= 0x20 && text.charCodeAt(i) <= 0x3f) i++;
    const end = text.charCodeAt(i);
    return end >= 0x40 && end <= 0x7e ? i + 1 : -1;
  }
  if (kind === 0x5d || kind === 0x50 || kind === 0x58 || kind === 0x5e || kind === 0x5f) {
    // OSC / DCS / SOS / PM / APC: terminated by ST (or BEL for OSC).
    for (; i < text.length; i++) {
      const code = text.charCodeAt(i);
      if (kind === 0x5d && code === 7) return i + 1;
      if (code === 27 && text.charCodeAt(i + 1) === 0x5c) return i + 2;
      if (code < 32 || (code >= 0x7f && code <= 0x9f)) return -1;
    }
    return -1;
  }
  i = start + 1;
  while (text.charCodeAt(i) >= 0x20 && text.charCodeAt(i) <= 0x2f) i++;
  const end = text.charCodeAt(i);
  return end >= 0x30 && end <= 0x7e ? i + 1 : -1;
}

// Read source lines once; don't make an ANSI-stripped or CRLF-normalized copy
// of the body. Ordinary lines are slices, and only retained lines are joined.
function cleanLines(text: string): { lines: string[]; diff: boolean } | undefined {
  const lines: string[] = [];
  let start = 0;
  let pieces: string[] | undefined;
  let pending: string | undefined;
  let repeats = 0;
  let blanks = 0;
  let diff = false;
  let maybeBase64 = true;
  let base64Width = 0;
  let encodedChars = 0;
  const flush = () => {
    if (pending === undefined) return;
    lines.push(pending);
    if (repeats > 1) lines.push(`(repeated ${repeats} times)`);
    pending = undefined;
  };
  const lineAt = (end: number) => {
    const suffix = text.slice(start, end);
    if (suffix) pieces?.push(suffix);
    const line = (pieces ? pieces.join("") : suffix).trimEnd();
    pieces = undefined;
    if (line === "") {
      flush();
      blanks++;
      return true;
    }
    if (blanks) {
      lines.push("");
      if (blanks === 2) lines.push("");
      blanks = 0;
    }
    if (maybeBase64 || line.length >= BASE64_MIN) {
      const candidate = line.trimStart();
      const encoded = BASE64_LINE.test(candidate);
      if (encoded && candidate.length >= BASE64_MIN) return false;
      base64Width ||= candidate.length;
      maybeBase64 &&= encoded && fitsBase64Wrap(base64Width, encodedChars, candidate.length);
      if (maybeBase64) encodedChars += candidate.length;
    }
    diff ||= line.startsWith("+") || line.startsWith("-") || line.startsWith("@@") ||
      line.startsWith("diff ") || line.startsWith("Index: ");
    if (line === pending) repeats++;
    else {
      flush();
      pending = line;
      repeats = 1;
    }
    return true;
  };

  // Fixed-width matches search ordinary text natively without allocating Match arrays.
  const controls = /[\x00-\x08\x0a-\x1f\x7f-\x9f]|;base64,/gi;
  while (controls.test(text)) {
    const i = controls.lastIndex - 1;
    const code = text.charCodeAt(i);
    if (code === 10 || (code === 13 && (text.charCodeAt(i + 1) === 10 || i + 1 === text.length))) {
      if (!lineAt(i)) return;
      if (code === 13 && text.charCodeAt(i + 1) === 10) controls.lastIndex++;
      start = controls.lastIndex;
    } else if (code === 13) { // Bare CR: the progress update overwrites this line.
      start = controls.lastIndex;
      pieces = undefined;
    } else if (code === 27) {
      const end = ansiEnd(text, i);
      if (end === -1) return;
      if (start < i) (pieces ??= []).push(text.slice(start, i));
      start = controls.lastIndex = end;
    } else {
      return; // Binary-looking control byte or inline base64 data.
    }
  }
  if ((start < text.length || pieces) && !lineAt(text.length)) return;
  if (maybeBase64 && encodedChars >= BASE64_MIN) return;
  flush();
  return { lines, diff };
}

function fitsJsonLimit(text: string): boolean {
  // Budget UTF-8 without allocating a second buffer. Short inputs always fit.
  if (text.length * 3 < JSON_MAX) return true;
  let bytes = text.length;
  for (let i = 0; i < text.length && bytes < JSON_MAX; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) continue;
    bytes += code < 0x800 ? 1 : 2;
    const next = text.charCodeAt(i + 1);
    if (highSurrogateAt(text, i) && next >= 0xdc00 && next <= 0xdfff) i++;
  }
  return bytes < JSON_MAX;
}

function minifyJson(text: string): string | undefined {
  try {
    JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) return; // Malformed JSON-looking tool output is untouched.
    throw error;
  }
  // Preserve number lexemes, duplicate keys, and string escapes. Parsing only
  // validates the bounded input; never stringify the object or dedupe JSON lines.
  const pieces: string[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 34) {
      const quoted = ++i;
      while (i < text.length && text.charCodeAt(i) !== 34) i += text.charCodeAt(i) === 92 ? 2 : 1;
      if (i - quoted >= BASE64_MIN && BASE64_LINE.test(text.slice(quoted, i))) return;
    } else if (code <= 32) {
      if (i > start) pieces.push(text.slice(start, i));
      start = i + 1;
    }
  }
  if (start === 0) return text;
  pieces.push(text.slice(start));
  return pieces.join("");
}

function highSurrogateAt(text: string, index: number): boolean {
  const code = text.charCodeAt(index);
  return code >= 0xd800 && code <= 0xdbff;
}

function capLine(line: string): string {
  if (line.length <= LINE_CAP) return line;
  const marker = (count: number) => ` [anyrouter: ${count} chars omitted]`;
  let end = LINE_CAP - marker(line.length).length;
  if (highSurrogateAt(line, end - 1)) end--;
  return line.slice(0, end) + marker(line.length - end);
}

const omission = (count: number) => `[anyrouter: ${count} lines omitted]`;

function headTail(lines: string[], cap: number, capLines: boolean): string {
  const budget = cap - omission(lines.length).length - 2;
  const headBudget = Math.floor(budget * 0.6);
  const take = (step: 1 | -1, available: number) => {
    const kept: string[] = [];
    let full = 0;
    for (let i = step === 1 ? 0 : lines.length - 1; i >= 0 && i < lines.length; i += step) {
      const line = capLines ? capLine(lines[i]!) : lines[i]!;
      if (line.length > available) {
        // Preserve a prefix/suffix even if a boundary line alone exceeds its budget.
        if (!kept.length) {
          if (step === 1) kept.push(line.slice(0, available - Number(highSurrogateAt(line, available - 1))));
          else {
            const start = line.length - available;
            kept.push(line.slice(start + Number(highSurrogateAt(line, start - 1))));
          }
        }
        break;
      }
      kept.push(line);
      full++;
      available -= line.length + 1;
    }
    return { kept, full };
  };
  const head = take(1, headBudget);
  const tail = take(-1, budget - headBudget);
  return [...head.kept, omission(lines.length - head.full - tail.full), ...tail.kept.reverse()].join("\n");
}

export function compressToolText(original: string, settings: TokenSaverSettings, { recent, isError }: { recent: boolean; isError?: boolean }): string {
  if (!settings.enabled || original.length < settings.minSize) return original;
  let cleaned: ReturnType<typeof cleanLines>;
  if (!isError && original.length < JSON_MAX && /^[ \t\r\n]*[{\[]/.test(original) && fitsJsonLimit(original)) {
    if (/;base64,/i.test(original)) return original;
    const json = minifyJson(original);
    if (json === undefined) return original;
    cleaned = { lines: [json], diff: false };
  } else cleaned = cleanLines(original);
  if (!cleaned) return original;

  const { lines, diff } = cleaned;
  const capLines = !diff && !isError;
  // Measure before clipping individual lines so omitted lines are never copied.
  let size = Math.max(0, lines.length - 1);
  for (const line of lines) size += capLines ? Math.min(line.length, LINE_CAP) : line.length;
  const cap = isError ? ERROR_CAP : recent ? settings.recentCap : settings.oldCap;
  if (!diff && size > cap) {
    const shortened = headTail(lines, cap, capLines);
    return shortened.length < original.length ? shortened : original;
  }
  if (size >= original.length) return original;
  if (capLines) for (let i = 0; i < lines.length; i++) lines[i] = capLine(lines[i]!);
  return lines.join("\n");
}

// A multipart result can contain an opaque text block next to ordinary text.
// Guard the individual boundaries before treating the parts as one document.
function opaquePart(text: string): boolean {
  if (text.length < BASE64_MIN) return false;
  let chars = 0;
  let width = 0;
  for (let start = 0; start < text.length;) {
    const newline = text.indexOf("\n", start);
    const end = newline === -1 ? text.length : newline;
    const line = text.slice(start, end).trim();
    if (line) {
      if (!BASE64_LINE.test(line)) return false;
      if (line.length >= BASE64_MIN) return true;
      width ||= line.length;
      if (!fitsBase64Wrap(width, chars, line.length)) return false;
      chars += line.length;
    }
    start = end + 1;
  }
  return chars >= BASE64_MIN;
}

export function applyTokenSaver(input: ChatRequest, settings: TokenSaverSettings) {
  if (!settings.enabled) return { savedChars: 0, savedTokens: 0, failures: 0 };
  let savedChars = 0;
  let failures = 0;
  let turns = 0;
  let inTurn = false;
  for (let i = input.messages.length - 1; i >= 0; i--) {
    const message = input.messages[i]!;
    if (message.role !== "tool") {
      if (message.role === "assistant" || message.role === "user") inTurn = false;
      continue;
    }
    if (!inTurn) turns++;
    inTurn = true;
    try {
      const info = message[toolResultInfo];
      if (info?.skip) continue;
      const content = message.content;
      const prefix = info?.prefix ?? "";
      const parts = typeof content === "string" ? info?.parts : content;
      const size = typeof content === "string" ? content.length - prefix.length
        : content.reduce((sum, part) => sum + part.text.length, 0);
      if (size < settings.minSize) continue;
      // Do not move an explicit prompt-cache boundary or join an encoded payload to its neighbors.
      if (parts && parts.length > 1 && parts.some((part, index) =>
        (index < parts.length - 1 && part.cache_control !== undefined) || opaquePart(part.text))) continue;
      const original = typeof content === "string" ? content.slice(prefix.length) : content.map(({ text }) => text).join("");
      const next = compressToolText(original, settings, { recent: turns <= 2, isError: info?.isError });
      if (next === original) continue;
      const shortened = typeof content === "string" ? prefix + next : [{ ...content.at(-1)!, text: next }];
      info?.updateNative?.(next);
      message.content = shortened;
      delete message[toolResultInfo];
      savedChars += original.length - next.length;
    } catch {
      // Never log the exception: it could quote private tool output.
      failures++;
    }
  }
  return { savedChars, savedTokens: Math.floor(savedChars / 4), failures };
}

const settingsCache = new WeakMap<D1Database, { expiresAt: number; value: TokenSaverSettings }>();
const SETTINGS_TTL_MS = 30_000;

export async function readTokenSaverSettings(db: D1Database, fresh = false): Promise<TokenSaverSettings> {
  const cached = settingsCache.get(db);
  if (!fresh && cached && cached.expiresAt > Date.now()) return cached.value;
  const row = await db.prepare("SELECT enabled, min_size, recent_cap, old_cap FROM token_saver_settings WHERE id = 1")
    .first<{ enabled: number; min_size: number; recent_cap: number; old_cap: number }>();
  const value = row ? { enabled: row.enabled === 1, minSize: row.min_size, recentCap: row.recent_cap, oldCap: row.old_cap }
    : DEFAULT_TOKEN_SAVER_SETTINGS;
  const current = settingsCache.get(db);
  // A concurrent admin save must not be overwritten by an older read.
  if (current !== cached && current) return current.value;
  settingsCache.set(db, { expiresAt: Date.now() + SETTINGS_TTL_MS, value });
  return value;
}

export async function writeTokenSaverSettings(db: D1Database, value: TokenSaverSettings): Promise<void> {
  await db.prepare(`INSERT INTO token_saver_settings (id, enabled, min_size, recent_cap, old_cap) VALUES (1, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET enabled = excluded.enabled, min_size = excluded.min_size,
      recent_cap = excluded.recent_cap, old_cap = excluded.old_cap`)
    .bind(Number(value.enabled), value.minSize, value.recentCap, value.oldCap).run();
  settingsCache.set(db, { expiresAt: Date.now() + SETTINGS_TTL_MS, value });
}
