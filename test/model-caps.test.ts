import { describe, expect, it } from "vitest";
import { classifyOffering, classifyTier, defaultFilterSettings } from "../src/model-caps";

const keep = defaultFilterSettings({});

describe("tier classification", () => {
  it("marks :free suffix as free regardless of pricing", () => {
    expect(classifyTier("deepseek/deepseek-chat:free", "openrouter",
      { promptPricePerM: 0, completionPricePerM: 0 })).toBe("free");
    expect(classifyTier("some/model:Free", "openrouter", {})).toBe("free");
  });

  it("marks zero prompt+completion pricing as free", () => {
    expect(classifyTier("m/model", "megaseek", { promptPricePerM: 0, completionPricePerM: 0 })).toBe("free");
  });

  it("treats unknown pricing on a free-tier provider as free", () => {
    expect(classifyTier("m/model", "freepi", {})).toBe("free");
    expect(classifyTier("m/model", "openai", {})).toBe("paid");
  });

  it("marks any nonzero price as paid", () => {
    expect(classifyTier("m/model", "openrouter", { promptPricePerM: 0, completionPricePerM: 1 })).toBe("paid");
  });
});

describe("classifyOffering enrichment", () => {
  it("keeps upstream metadata and classifies tier/kind", () => {
    const out = classifyOffering("openrouter/deepseek/deepseek-chat:free", "openrouter",
      { contextLength: 64000, supportsTools: true }, keep);
    expect(out).toMatchObject({ contextLength: 64000, supportsTools: true, tier: "free", kind: "chat" });
  });

  it("static LiteLLM table fills only unknown fields", () => {
    const out = classifyOffering("openai/gpt-4o", "openai", undefined, keep);
    expect(out).toMatchObject({ contextLength: 128_000, maxCompletionTokens: 16_384, supportsVision: true, supportsTools: true, tier: "paid", kind: "chat" });
  });

  it("never overwrites upstream values with the static table", () => {
    const out = classifyOffering("openai/gpt-4o", "openai", { contextLength: 999 }, keep);
    expect(out?.contextLength).toBe(999);
  });

  it("leaves fully unknown models unknown except tier/kind", () => {
    const out = classifyOffering("openai/totally-new-model", "openai", {}, keep);
    expect(out).toMatchObject({ tier: "paid", kind: "chat" });
    expect(out?.contextLength).toBeUndefined();
    expect(out?.supportsVision).toBeUndefined();
  });

  it("classifies embeddings by name and static mode", () => {
    const keepEmbed = defaultFilterSettings({ KEEP_EMBEDDINGS: "1" });
    expect(classifyOffering("openai/text-embedding-3-small", "openai", undefined, keepEmbed)?.kind).toBe("embedding");
    expect(classifyOffering("openai/some-embed-v2", "openai", undefined, keepEmbed)?.kind).toBe("embedding");
  });

  it("discards embeddings unless keepEmbedding", () => {
    expect(classifyOffering("openai/text-embedding-3-small", "openai", undefined, keep)).toBeNull();
    const keepEmbed = defaultFilterSettings({ KEEP_EMBEDDINGS: "1" });
    expect(classifyOffering("openai/text-embedding-3-small", "openai", undefined, keepEmbed)?.kind).toBe("embedding");
  });

  it("classifies image-generation models as kind=image", () => {
    expect(classifyOffering("openai/dall-e-3", "openai", undefined, keep)?.kind).toBe("image");
  });
  it("discards blocked providers", () => {
    const blocked = defaultFilterSettings({ BLOCK_PROVIDERS: "numes" });
    expect(classifyOffering("numes/model", "numes", undefined, blocked)).toBeNull();
    expect(classifyOffering("openai/model", "openai", undefined, blocked)).not.toBeNull();
  });

  it("discards blocked regex patterns matched on the full id", () => {
    const blocked = defaultFilterSettings({ BLOCK_PATTERNS: "guard|whisper" });
    expect(classifyOffering("openrouter/openai/gpt-4o-guard", "openrouter", undefined, blocked)).toBeNull();
    expect(classifyOffering("openrouter/openai/gpt-4o", "openrouter", undefined, blocked)).not.toBeNull();
  });

  it("discards paid models when onlyFree is set", () => {
    const freeOnly = defaultFilterSettings({ ONLY_FREE: "1" });
    expect(classifyOffering("openai/gpt-4o", "openai", undefined, freeOnly)).toBeNull();
    expect(classifyOffering("openrouter/x:free", "openrouter", undefined, freeOnly)).not.toBeNull();
  });

  it("survives an invalid block pattern without discarding", () => {
    const bad = defaultFilterSettings({ BLOCK_PATTERNS: "(" });
    expect(classifyOffering("openai/gpt-4o", "openai", undefined, bad)).not.toBeNull();
  });
});
