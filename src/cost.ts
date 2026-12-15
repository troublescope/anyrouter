import type { ModelPrice, PriceInput } from './admin/contracts';
import { isRecord, type UpstreamUsage } from './providers/types';

export interface TokenCounts {
  inputTokens: number;
  completionTokens: number;
  cachedTokens: number;
  cacheWriteTokens: number;
  estimated: boolean;
}

export function calculateCost(tokens: TokenCounts, price?: PriceInput): number | null {
  if (!price) return null;
  const fresh = Math.max(0, tokens.inputTokens - tokens.cachedTokens);
  const cost = (fresh * price.input_per_m
    + tokens.cachedTokens * (price.cache_read_per_m ?? price.input_per_m)
    + tokens.cacheWriteTokens * (price.cache_write_per_m ?? price.input_per_m)
    + tokens.completionTokens * price.output_per_m) / 1_000_000;
  return Number.isFinite(cost) ? cost : null;
}

const count = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

export function tokenCounts(usage: UpstreamUsage | undefined, promptEstimate: number, outputChars: number): TokenCounts {
  const cachedTokens = count(usage?.prompt_tokens_details?.cached_tokens ?? usage?.input_tokens_details?.cached_tokens ?? usage?.cache_read_input_tokens) ?? 0;
  const cacheWriteTokens = count(usage?.prompt_tokens_details?.cache_creation_input_tokens ?? usage?.cache_creation_input_tokens) ?? 0;
  const prompt = count(usage?.prompt_tokens);
  const input = count(usage?.input_tokens);
  // The Anthropic adapter emits an OpenAI prompt total including both cache
  // classes. Raw Anthropic input_tokens counts only uncached input.
  const inputTokens = prompt !== undefined
    ? Math.max(0, prompt - (usage?.prompt_tokens_details?.cache_creation_input_tokens != null ? cacheWriteTokens : 0))
    : input !== undefined ? input + (usage?.cache_read_input_tokens != null ? cachedTokens : 0) : undefined;
  const output = count(usage?.completion_tokens ?? usage?.output_tokens);
  // OpenAI/Responses totals already include the reasoning breakdown.
  const reasoning = count(usage?.completion_tokens_details?.reasoning_tokens) ?? 0;
  return {
    inputTokens: inputTokens ?? Math.max(cachedTokens, promptEstimate),
    completionTokens: Math.max(reasoning, output ?? Math.ceil(outputChars / 4)),
    cachedTokens, cacheWriteTokens, estimated: inputTokens === undefined || output === undefined,
  };
}

// Count generated text without retaining messages or accumulating the stream.
export function outputLength(value: unknown, depth = 0): number {
  if (depth > 12) return 0;
  if (typeof value === 'string') return value.length;
  if (Array.isArray(value)) return value.reduce((n, part) => n + outputLength(part, depth + 1), 0);
  if (!isRecord(value)) return 0;
  let chars = 0;
  for (const key of ['choices','message','delta','content','text','reasoning_content','reasoning','thinking',
    'refusal','tool_calls','function','arguments','partial_json','content_block']) {
    if (key in value) chars += outputLength(value[key], depth + 1);
  }
  if (value.type === 'tool_use' && isRecord(value.input)) {
    try { chars += JSON.stringify(value.input).length; } catch { /* Ignore deeply nested tool data. */ }
  }
  return chars;
}

export function modelId(model: string) {
  return model.trim().toLowerCase().split('/').at(-1)!;
}

export function aliases(upstream: string, requested: string) {
  const names = [modelId(upstream), modelId(requested)];
  for (const name of [...names]) {
    const base = name.replace(/-(?:latest|\d{4}-?\d{2}-?\d{2})$/, '');
    names.push(base, base.replace(/\b(\d+)-(\d+)\b/, '$1.$2'), base.replace(/\b(\d+)\.(\d+)\b/, '$1-$2'));
  }
  return [...new Set(names.filter(Boolean))];
}

export function selectPrice(rows: ModelPrice[], names: string[], provider: string, upstream: string) {
  const prefix = upstream.trim().toLowerCase().split('/').slice(0,-1).join('/');
  const providers = [provider.toLowerCase(), prefix, ''];
  const candidates = rows.filter(p => names.includes(p.model_id));
  for (const source of ['manual','litellm','openrouter'] as const) {
    for (const name of names) {
      const matches = candidates.filter(p => p.model_id === name && (p.is_override ? 'manual' : p.source) === source);
      if (!matches.length) continue;
      for (const id of providers) {
        const exact = matches.find(p => p.provider === id);
        if (exact) return exact;
      }
      // OpenRouter prefixes identify publishers. A bare name is safe only
      // when it refers to one publisher. Never borrow a scoped manual rate.
      if (source === 'openrouter' && matches.length === 1 && !prefix) return matches[0];
    }
  }
}
