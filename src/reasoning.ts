import type { ModelMetadata } from './admin/contracts';

// Only use exact known model IDs. Catalog hints are not a provider allowlist.
export function effortHints(model: string): string[] | undefined {
  const id = model.split('/').at(-1);
  if (id === 'deepseek-v4.1-flash') return ['none', 'low', 'high', 'max'];
  if (id && /^(?:o3(?:-mini)?|o4-mini|gpt-(?:5\.[245](?:-mini)?|5\.3-codex(?:-spark)?|5\.6(?:-luna|-terra|-sol)?|6(?:\.1|\.2|\.3)?(?:-astra|-terra|-sol|-luna)?))$/.test(id)) {
    return ['low', 'medium', 'high'];
  }
  return undefined;
}

export function withEffortHints(id: string, meta: ModelMetadata): ModelMetadata {
  if (meta.supportsReasoning === false || meta.reasoningEfforts || (meta.kind && meta.kind !== 'chat')) return meta;
  const levels = effortHints(id);
  return levels ? { ...meta, supportsReasoning: true, reasoningEfforts: levels, reasoningInferred: true } : meta;
}

export function acceptsEffort(meta: ModelMetadata | undefined, effort: string | null | undefined) {
  if (!effort || effort === 'default') return true;
  if (meta?.supportsReasoning === false) return effort === 'none';
  return !meta?.reasoningEfforts || meta.reasoningInferred || meta.reasoningEfforts.includes(effort);
}
