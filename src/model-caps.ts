import type { ModelMetadata } from "./admin/contracts";
import { withEffortHints } from './reasoning';

// Static LiteLLM-format capability table — source (2) after upstream metadata.
// Only fields present on a row are applied; absent fields stay unknown.
// Rows are matched by upstream model id after stripping the provider prefix.
// Sources: LiteLLM model_prices_and_context_window.json (converted to the
// fields below). Add rows only for providers whose catalogs omit metadata.
const STATIC_MODELS: Record<string, {
  max_input_tokens?: number;
  max_output_tokens?: number;
  supports_vision?: boolean;
  supports_function_calling?: boolean;
  mode?: "chat" | "completion" | "image" | "embedding";
}> = {
  "gpt-4o": { max_input_tokens: 128_000, max_output_tokens: 16_384, supports_vision: true, supports_function_calling: true, mode: "chat" },
  "gpt-4o-mini": { max_input_tokens: 128_000, max_output_tokens: 16_384, supports_vision: true, supports_function_calling: true, mode: "chat" },
  "gpt-4.1": { max_input_tokens: 1_047_576, max_output_tokens: 32_768, supports_vision: true, supports_function_calling: true, mode: "chat" },
  "gpt-4.1-mini": { max_input_tokens: 1_047_576, max_output_tokens: 32_768, supports_vision: true, supports_function_calling: true, mode: "chat" },
  "gpt-4.1-nano": { max_input_tokens: 1_047_576, max_output_tokens: 32_768, supports_vision: true, supports_function_calling: true, mode: "chat" },
  "o3": { max_input_tokens: 200_000, max_output_tokens: 100_000, supports_vision: true, supports_function_calling: true, mode: "chat" },
  "o3-mini": { max_input_tokens: 200_000, max_output_tokens: 100_000, supports_function_calling: true, mode: "chat" },
  "o4-mini": { max_input_tokens: 200_000, max_output_tokens: 100_000, supports_vision: true, supports_function_calling: true, mode: "chat" },
  "text-embedding-3-small": { max_input_tokens: 8_191, mode: "embedding" },
  "text-embedding-3-large": { max_input_tokens: 8_191, mode: "embedding" },
  "dall-e-3": { mode: "image" },
  "claude-3-5-sonnet-latest": { max_input_tokens: 200_000, max_output_tokens: 8_192, supports_vision: true, supports_function_calling: true, mode: "chat" },
  "claude-3-5-haiku-latest": { max_input_tokens: 200_000, max_output_tokens: 8_192, supports_function_calling: true, mode: "chat" },
  "claude-3-7-sonnet-latest": { max_input_tokens: 200_000, max_output_tokens: 128_000, supports_vision: true, supports_function_calling: true, mode: "chat" },
  "gemini-2.0-flash": { max_input_tokens: 1_048_576, max_output_tokens: 8_192, supports_vision: true, supports_function_calling: true, mode: "chat" },
  "gemini-2.0-flash-lite": { max_input_tokens: 1_048_576, max_output_tokens: 8_192, supports_vision: true, supports_function_calling: true, mode: "chat" },
  "gemini-2.5-flash": { max_input_tokens: 1_048_576, max_output_tokens: 65_536, supports_vision: true, supports_function_calling: true, mode: "chat" },
  "gemini-2.5-flash-lite": { max_input_tokens: 1_048_576, max_output_tokens: 65_536, supports_vision: true, supports_function_calling: true, mode: "chat" },
  "gemini-2.5-pro": { max_input_tokens: 1_048_576, max_output_tokens: 65_536, supports_vision: true, supports_function_calling: true, mode: "chat" },
  "gemini-embedding-001": { max_input_tokens: 2_048, mode: "embedding" },
  "llama-3.3-70b-versatile": { max_input_tokens: 131_072, max_output_tokens: 32_768, supports_function_calling: true, mode: "chat" },
  "llama-3.1-8b-instant": { max_input_tokens: 131_072, max_output_tokens: 8_192, supports_function_calling: true, mode: "chat" },
};

export const PROVIDER_FREE_TIERS: ReadonlySet<string> = new Set(["openrouter", "pirouter", "freepi", "megaseek"]);

/** Classify tier: explicit ":free" suffix or both prices 0 wins; else a
 * per-provider free-tier flag; else "paid". Unknown pricing is not "free". */
export function classifyTier(id: string, provider: string, meta: ModelMetadata): "free" | "paid" {
  if (id.toLowerCase().endsWith(":free")) return "free";
  if (meta.promptPricePerM === 0 && meta.completionPricePerM === 0) return "free";
  if (meta.promptPricePerM === undefined && meta.completionPricePerM === undefined && PROVIDER_FREE_TIERS.has(provider)) return "free";
  return "paid";
}

function classifyKind(id: string, meta: ModelMetadata, staticRow?: (typeof STATIC_MODELS)[string]): "chat" | "image" | "embedding" {
  if (meta.kind) return meta.kind;
  if (staticRow?.mode === "embedding" || /embedding|embed\b|moderation|whisper|tts/i.test(id)) return "embedding";
  if (staticRow?.mode === "image" || /dall-e|flux|sdxl|stable-diff|image-gen|-image$|imagen|(?:^|\/)gpt-image-/i.test(id)) return "image";
  return "chat";
}

/** Keep/discard rules, applied before the catalog entry is cached. */
export interface CatalogFilterSettings {
  /** Provider names whose models are dropped entirely. */
  blockProviders: ReadonlySet<string>;
  /** Regex source strings; a match on the full "provider/model" id discards. */
  blockPatterns: string[];
  /** Keep embedding-kind models (default: discard). */
  keepEmbedding: boolean;
  /** Keep only free-tier models. */
  onlyFree: boolean;
}

export function defaultFilterSettings(env: { BLOCK_PROVIDERS?: string; BLOCK_PATTERNS?: string; KEEP_EMBEDDINGS?: string; ONLY_FREE?: string }): CatalogFilterSettings {
  return {
    blockProviders: new Set((env.BLOCK_PROVIDERS ?? "").split(",").map((s) => s.trim()).filter(Boolean)),
    blockPatterns: (env.BLOCK_PATTERNS ?? "").split(",").map((s) => s.trim()).filter(Boolean),
    keepEmbedding: env.KEEP_EMBEDDINGS === "1",
    onlyFree: env.ONLY_FREE === "1",
  };
}

/** Returns null when the offering must be discarded, else the enriched metadata. */
export function classifyOffering(
  fullId: string, provider: string, meta: ModelMetadata | undefined, settings: CatalogFilterSettings,
  actualId?: string,
): ModelMetadata | null {
  const [providerPrefix = "", ...rest] = fullId.split("/");
  const upstreamId = actualId ?? (rest.join("/") || fullId);
  if (settings.blockProviders.has(providerPrefix) || settings.blockProviders.has(provider)) return null;
  for (const pattern of settings.blockPatterns) {
    try {
      if (new RegExp(pattern).test(fullId)) return null;
    } catch { /* an invalid admin-supplied regex discards nothing */ }
  }
  const staticRow = STATIC_MODELS[upstreamId];
  const enriched: ModelMetadata = { ...meta };
  if (enriched.contextLength === undefined && staticRow?.max_input_tokens) enriched.contextLength = staticRow.max_input_tokens;
  if (enriched.maxCompletionTokens === undefined && staticRow?.max_output_tokens) enriched.maxCompletionTokens = staticRow.max_output_tokens;
  if (enriched.supportsVision === undefined && staticRow?.supports_vision !== undefined) enriched.supportsVision = staticRow.supports_vision;
  if (enriched.supportsTools === undefined && staticRow?.supports_function_calling !== undefined) enriched.supportsTools = staticRow.supports_function_calling;
  if (enriched.supportsImageGen === undefined) {
    enriched.supportsImageGen = /dall-e-3|gpt-image-1/.test(upstreamId) || undefined;
  }
  enriched.kind = classifyKind(upstreamId, enriched, staticRow);
  if (enriched.kind === "embedding" && !settings.keepEmbedding) return null;
  enriched.tier = classifyTier(upstreamId, provider, enriched);
  if (settings.onlyFree && enriched.tier !== "free") return null;
  if (provider === 'antigravity') return { ...enriched, reasoningEfforts: [] };
  return withEffortHints(upstreamId, enriched, provider);
}
