import type { ModelMetadata } from './admin/contracts';

// Only use exact known model IDs. Catalog hints are not a provider allowlist.
export function effortHints(model: string, provider?: string): string[] | undefined {
  const id = model.split('/').at(-1);
  // Jarvis gpt-6.1-sol reports effective effort=high for both low and high
  // requests, so do not advertise levels that the upstream currently ignores.
  if (provider === 'jarvis' && id === 'gpt-6.1-sol') return ['high'];
  if (id === 'deepseek-v4.1-flash') return ['none', 'low', 'high', 'max'];
  if (provider === 'jarvis' && /^gpt-6\.3-astra$/.test(id ?? '')) return ['high'];
  if (id && /^(?:o3(?:-mini)?|o4-mini|gpt-(?:5\.[245](?:-mini)?|5\.3-codex(?:-spark)?|5\.6(?:-luna|-terra|-sol)?|6(?:\.1|\.2|\.3)?(?:-astra|-terra|-sol|-luna)?))$/.test(id)) {
    return ['low', 'medium', 'high'];
  }
  return undefined;
}

export function withEffortHints(id: string, meta: ModelMetadata, provider?: string): ModelMetadata {
  if (provider === 'jarvis' && id.split('/').at(-1) === 'gpt-6.1-sol' && !meta.reasoningEfforts) {
    return { ...meta, supportsReasoning: true, reasoningEfforts: ['high'], reasoningInferred: true, strictReasoningEfforts: true };
  }
  if (meta.supportsReasoning === false || meta.reasoningEfforts || (meta.kind && meta.kind !== 'chat')) return meta;
  const levels = effortHints(id, provider);
  return levels ? { ...meta, supportsReasoning: true, reasoningEfforts: levels, reasoningInferred: true } : meta;
}

export function acceptsEffort(meta: ModelMetadata | undefined, effort: string | null | undefined) {
  if (!effort || effort === 'default') return true;
  if (meta?.supportsReasoning === false) return effort === 'none';
  return !meta?.reasoningEfforts || (!meta.strictReasoningEfforts && meta.reasoningInferred) || meta.reasoningEfforts.includes(effort);
}
