/**
 * Editable model rankings for Auto combo presets ("Terpintar" and "Coding").
 *
 * Order matters: earlier entries rank higher. Matching checks whether a
 * candidate's upstream model ID contains the pattern (case-insensitive).
 * Only models active on Healthy providers are eligible.
 */

export const SMART_RANKING: string[] = [
  "claude-opus-4",
  "claude-4-opus",
  "gpt-6.2-sol",
  "gpt-5",
  "o3",
  "claude-sonnet-4",
  "claude-4-sonnet",
  "claude-3.7-sonnet",
  "gemini-2.5-pro",
  "deepseek-r1",
  "qwen3-235b",
  "gpt-4o",
  "deepseek-v3",
  "llama-3.3-70b",
];

export const CODING_RANKING: string[] = [
  "claude-sonnet-4",
  "claude-4-sonnet",
  "claude-3.7-sonnet",
  "gpt-6.2-sol",
  "codex",
  "gpt-5",
  "qwen3-coder",
  "qwen-2.5-coder",
  "deepseek-v3",
  "deepseek-coder",
  "claude-opus-4",
  "gpt-4o",
  "gemini-2.5-pro",
  "devstral",
];
