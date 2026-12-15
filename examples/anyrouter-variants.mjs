// OpenCode v2 Model.Info.variants for the OpenAI-compatible Chat runtime.
export function reasoningVariants(model) {
  const capability = model.capabilities?.reasoning
  const controls = [capability, model.reasoning, model.supports_reasoning]
  if (controls.some(value => value === false || value?.supported === false)) return []
  const declared = [model.reasoning?.levels, model.reasoning?.effort, capability?.levels,
    capability?.effort, model.reasoning_efforts, model.reasoning_levels].find(Array.isArray)
  const params = model.supported_parameters ?? model.supportedParameters
  const fallback = Array.isArray(params) && params.includes('reasoning_effort') ? ['low', 'medium', 'high'] : []
  const levels = new Set((declared ?? fallback).filter(level => typeof level === 'string' &&
    /^[a-z][a-z0-9_-]{0,31}$/.test(level) && level !== 'default'))
  if (controls.some(value => value?.toggle === true)) levels.add('none')
  return [...levels].map(id => ({ id, settings: { reasoningEffort: id } }))
}
