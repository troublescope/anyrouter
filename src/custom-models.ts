import type { CustomProviderModel, CustomProviderSettings, CustomProviderType } from "./admin/contracts";

export function customPrefix(type: CustomProviderType) {
  return type === "openai-compatible" ? "oa" : "cl";
}

export function accountPrefix(provider: string, config?: CustomProviderSettings) {
  return config?.prefix || (provider === "openai-compatible" ? "oa" : provider === "anthropic-compatible" ? "cl" : provider);
}

// Resolve against the whole prefix's saved catalog so two different vendor
// IDs cannot silently become fallback targets for the same shortened name.
export function customNames(models: CustomProviderModel[]) {
  const names = new Map<string, string>();
  const owners = new Map<string, string>();
  const conflicts = new Set<string>();
  for (const { id, alias } of models) {
    const name = alias ?? id;
    const short = alias ?? (id.slice(id.lastIndexOf("/") + 1).replace(/^openrouter:/i, "") || id);
    if (owners.has(short) && owners.get(short) !== name) conflicts.add(short);
    owners.set(short, name);
    names.set(name, short);
  }
  for (const [name, short] of names) if (conflicts.has(short)) names.set(name, name);
  return names;
}

export function namesByPrefix(accounts: { provider: string; custom?: CustomProviderSettings; enabled: boolean }[]) {
  const groups = new Map<string, CustomProviderModel[]>();
  for (const { provider, custom, enabled } of accounts) {
    if (!enabled || !custom) continue;
    const prefix = accountPrefix(provider, custom);
    const group = groups.get(prefix) ?? [];
    group.push(...custom.models);
    groups.set(prefix, group);
  }
  return new Map([...groups].map(([prefix, models]) => [prefix, customNames(models)]));
}

export function parseEndpoint(raw: string, type: CustomProviderType) {
  const url = new URL(raw);
  let path = url.pathname.replace(/\/+$/, "");
  const anthropic = type === "anthropic-compatible";
  const responses = path.endsWith("/responses");
  const chat = path.endsWith("/chat/completions");
  if (anthropic ? responses || chat : path.endsWith("/v1/messages")) return null;
  if (anthropic) path = path.replace(/\/v1(?:\/messages|\/models)?$/, "");
  else path = path.replace(/\/(?:chat\/completions|responses|models)$/, "") || "/v1";
  return { base: url.origin + path, api: responses ? "responses" as const : chat ? "chat_completions" as const : undefined };
}
