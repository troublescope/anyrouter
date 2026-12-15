import { expect, it } from 'vitest';
import { aliases, calculateCost, selectPrice, tokenCounts } from '../src/cost';
import { parsePrices } from '../src/pricing';

const price = { model_id: 'chat', provider: '', input_per_m: 2, output_per_m: 8,
  cache_read_per_m: null, cache_write_per_m: null, updated_at: 1, is_override: 0 };

it('charges local rates once including reasoning and ignores reported costs', () => {
  const tokens = tokenCounts({ prompt_tokens: 10, completion_tokens: 5, cost: 40, buyer_cost_micro: 0,
    completion_tokens_details: { reasoning_tokens: 3 } }, 1, 1);
  expect(calculateCost(tokens, price)).toBe(60e-6);
  expect(calculateCost(tokens)).toBeNull();
  expect(calculateCost(tokens, { ...price, input_per_m: 0, output_per_m: 0 })).toBe(0);
});

it('separates cache writes from fresh input, falling back to input rates', () => {
  const tokens = tokenCounts({ input_tokens: 4, output_tokens: 5, cache_read_input_tokens: 3, cache_creation_input_tokens: 2 }, 0, 0);
  expect(tokens).toEqual(tokenCounts({ prompt_tokens: 9, completion_tokens: 5,
    prompt_tokens_details: { cached_tokens: 3, cache_creation_input_tokens: 2 } }, 0, 0));
  expect(calculateCost(tokens, price)).toBe(58e-6);
  expect(calculateCost(tokens, { ...price, cache_read_per_m: 0.5, cache_write_per_m: 3 })).toBe(55.5e-6);
});

it('estimates only missing fields from character counts', () => {
  expect(tokenCounts(undefined, 4, 9)).toMatchObject({ inputTokens: 4, completionTokens: 3, estimated: true });
  expect(tokenCounts({ prompt_tokens: 8 }, 4, 9)).toMatchObject({ inputTokens: 8, completionTokens: 3, estimated: true });
});

it('matches aliases in source order and respects provider-specific overrides', () => {
  const names = aliases('OpenAI/CHAT-2026-01-01', 'combo');
  const rows = [{...price, source: 'openrouter'}, {...price, source: 'litellm'},
    {...price, source: 'manual', model_id: 'combo', provider: 'custom'}] as const;
  expect(selectPrice([...rows], names, 'custom', 'chat')?.source).toBe('manual');
  expect(selectPrice([...rows], names, 'other', 'chat')?.source).toBe('litellm');
  expect(selectPrice([...rows], ['unknown'], 'other', 'unknown')).toBeUndefined();
});

it('keeps publisher prices distinct and avoids guessing when a bare name is ambiguous', () => {
  const rows = parsePrices('openrouter', {data: ['one/chat', 'two/chat'].map((id,i) => ({
    id, pricing: {prompt: String((i+1)/1e6), completion:'0.000003'},
  }))}).map(row => ({ ...row, source:'openrouter' as const, updated_at:1, is_override:0 }));
  expect(selectPrice(rows, ['chat'], 'openrouter', 'One/CHAT')?.input_per_m).toBe(1);
  expect(selectPrice(rows, ['chat'], 'openrouter', 'chat')).toBeUndefined();
  expect(selectPrice(rows.slice(1), ['chat'], 'custom', 'chat')?.input_per_m).toBe(2);
});
