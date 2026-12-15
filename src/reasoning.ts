import type { ModelMetadata } from './admin/contracts';

// Only use exact known model IDs. Catalog hints are not a provider allowlist.
export function effortHints(model: string, provider?: string): string[] | undefined {
  const id = model.split('/').at(-1);
  if (id === 'deepseek-v4.1-flash') return ['none', 'low', 'high', 'max'];
  if (provider === 'jarvis' && /^(?:gpt-6\.1-sol|gpt-6\.3-astra)$/.test(id ?? '')) return ['low', 'medium', 'high'];
  if (id && /^(?:o3(?:-mini)?|o4-mini|gpt-(?:5\.[245](?:-mini)?|5\.3-codex(?:-spark)?|5\.6(?:-luna|-terra|-sol)?|6(?:\.1|\.2|\.3)?(?:-astra|-terra|-sol|-luna)?))$/.test(id)) {
    return ['low', 'medium', 'high'];
  }
  return undefined;
}

export function withEffortHints(id: string, meta: ModelMetadata, provider?: string): ModelMetadata {
  // Keep all user-selectable levels for Jarvis models even if its catalog
  // reports only the effective/default level. Requests still pass through as
  // selected; catalog metadata is not a provider-side enforcement mechanism.
  const levels = effortHints(id, provider);
  if (provider === 'jarvis' && levels && /^(?:gpt-6\.1-sol|gpt-6\.3-astra)$/.test(id.split('/').at(-1) ?? '')) {
    return { ...meta, supportsReasoning: true, reasoningEfforts: levels, reasoningInferred: true };
  }
  if (meta.supportsReasoning === false || meta.reasoningEfforts || (meta.kind && meta.kind !== 'chat')) return meta;
  return levels ? { ...meta, supportsReasoning: true, reasoningEfforts: levels, reasoningInferred: true } : meta;
}

export function acceptsEffort(meta: ModelMetadata | undefined, effort: string | null | undefined) {
  if (!effort || effort === 'default') return true;
  if (meta?.supportsReasoning === false) return effort === 'none';
  return !meta?.reasoningEfforts || meta.reasoningInferred || meta.reasoningEfforts.includes(effort);
}
