<script lang="ts">
  import { Copy, Download, KeyRound, Play } from "lucide-svelte";
  import {
    ANYROUTER_WEBFETCH_SKILL_DESCRIPTION,
    ANYROUTER_WEBFETCH_SKILL_NAME,
    renderWebFetchSkill,
  } from "../../src/skills/webfetch";
  import type { AdminConfig, CreatedRouterKey } from "../../src/admin/contracts";
  import { createKey } from "./api";
  import { copyText } from "./clipboard";
  import Modal from "./Modal.svelte";
  import PageHeader, { type HeaderProps } from "./PageHeader.svelte";
  import * as m from "./paraglide/messages.js";

  interface Props {
    config: AdminConfig;
    header: HeaderProps;
    onReload: (notice?: string) => Promise<void>;
    onNotify: (message: string) => void;
  }

  let { config, header, onReload, onNotify }: Props = $props();

  type ToolId = "opencode" | "cline" | "roocode" | "continue" | "aider" | "codex" | "claude";

  let activeTool = $state<ToolId>("opencode");
  let copiedSnippet = $state(false);

  // Model picker: enabled combos + discovered models
  let availableModels = $derived([
    ...config.combos.filter((c) => c.enabled).map((c) => c.id),
    ...config.discoveredModels,
  ]);
  let selectedModel = $state("");

  $effect(() => {
    if (!selectedModel && availableModels[0]) {
      selectedModel = availableModels[0];
    }
  });

  let effectiveModel = $derived(selectedModel || "gpt-4o");
  const baseUrl = `${window.location.origin}/v1`;

  // Create router key modal (shown once)
  let keyModalOpen = $state(false);
  let keyLabel = $state("");
  let keyBusy = $state(false);
  let keyError = $state("");
  let issuedKey = $state<CreatedRouterKey | null>(null);
  let copiedSecret = $state(false);
  let issuedInputEl: HTMLInputElement | undefined = $state();

  async function copyIssuedSecret(secret: string) {
    if (await copyText(secret, issuedInputEl)) copiedSecret = true;
  }

  // Test connection (uses user-provided or just-created key in memory only; never persisted)
  let testKey = $state("");
  let testBusy = $state(false);
  let testResult = $state<{ ok: boolean; status: number; latencyMs: number; detail: string } | null>(null);

  async function handleCreateKey(event: SubmitEvent) {
    event.preventDefault();
    if (keyBusy) return;
    const trimmed = keyLabel.trim();
    if (!trimmed) {
      keyError = m.setup_key_label_required();
      return;
    }
    keyBusy = true;
    keyError = "";
    try {
      const created = await createKey({ label: trimmed });
      issuedKey = created;
      testKey = created.secret;
      copiedSecret = false;
      await onReload(m.setup_key_created_notice());
    } catch (err) {
      keyError = err instanceof Error ? err.message : m.setup_key_create_failed();
    } finally {
      keyBusy = false;
    }
  }

  async function runConnectionTest() {
    if (testBusy) return;
    const key = testKey.trim();
    if (!key) {
      testResult = { ok: false, status: 400, latencyMs: 0, detail: m.setup_test_no_key() };
      return;
    }
    testBusy = true;
    testResult = null;
    const started = Date.now();
    try {
      const res = await fetch(`${baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${key}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: effectiveModel,
          messages: [{ role: "user", content: "Reply with ok." }],
          max_tokens: 16,
          stream: false,
        }),
      });
      const latencyMs = Date.now() - started;
      const payload = await res.json().catch(() => null) as {
        choices?: { message?: { content?: string } }[];
        error?: { message?: string };
      } | null;
      if (!res.ok) {
        testResult = {
          ok: false,
          status: res.status,
          latencyMs,
          detail: payload?.error?.message ?? `HTTP ${res.status}`,
        };
      } else {
        const reply = payload?.choices?.[0]?.message?.content?.trim() || "OK";
        testResult = { ok: true, status: res.status, latencyMs, detail: m.setup_test_reply({ reply }) };
      }
    } catch (err) {
      testResult = {
        ok: false,
        status: 0,
        latencyMs: Date.now() - started,
        detail: err instanceof Error ? err.message : m.setup_test_network_error(),
      };
    } finally {
      testBusy = false;
    }
  }

  interface ToolGuide {
    id: ToolId;
    name: string;
    supported: boolean;
    unsupportedReason?: string;
    windowsPath: string;
    unixPath: string;
    snippet: string;
    steps: string[];
  }

  let guides = $derived<Record<ToolId, ToolGuide>>({
    opencode: {
      id: "opencode",
      name: "OpenCode",
      supported: true,
      windowsPath: "%USERPROFILE%\\.config\\opencode\\opencode.json (or ./opencode.json)",
      unixPath: "~/.config/opencode/opencode.json (or ./opencode.json)",
      snippet: JSON.stringify(
        {
          $schema: "https://opencode.ai/config.json",
          provider: {
            anyrouter: {
              npm: "@ai-sdk/openai-compatible",
              name: "AnyRouter",
              options: {
                baseURL: baseUrl,
                apiKey: "{env:ANYROUTER_API_KEY}",
              },
              models: {
                [effectiveModel]: {
                  name: effectiveModel,
                },
              },
            },
          },
          model: `anyrouter/${effectiveModel}`,
        },
        null,
        2,
      ),
      steps: [
        "Set the ANYROUTER_API_KEY environment variable in your shell.",
        "Save the JSON snippet to your global or project-local opencode.json file.",
        "Run opencode and select the model from /models if needed.",
      ],
    },
    cline: {
      id: "cline",
      name: "Cline",
      supported: true,
      windowsPath: "VS Code → Cline Settings (⚙) → API Provider: OpenAI Compatible",
      unixPath: "VS Code → Cline Settings (⚙) → API Provider: OpenAI Compatible",
      snippet: [
        `API Provider: OpenAI Compatible`,
        `Base URL:     ${baseUrl}`,
        `API Key:      <YOUR_ANYROUTER_API_KEY>`,
        `Model ID:     ${effectiveModel}`,
      ].join("\n"),
      steps: [
        "Open the Cline panel in VS Code and click the Settings (gear) icon.",
        "Select 'OpenAI Compatible' as the API Provider.",
        "Paste the Base URL, your router API key, and the Model ID above.",
      ],
    },
    roocode: {
      id: "roocode",
      name: "Roo Code",
      supported: true,
      windowsPath: "VS Code → Roo Code Settings (⚙) → API Provider: OpenAI Compatible",
      unixPath: "VS Code → Roo Code Settings (⚙) → API Provider: OpenAI Compatible",
      snippet: [
        `API Provider: OpenAI Compatible`,
        `Base URL:     ${baseUrl}`,
        `API Key:      <YOUR_ANYROUTER_API_KEY>`,
        `Model:        ${effectiveModel}`,
      ].join("\n"),
      steps: [
        "Open the Roo Code panel in VS Code and click the Settings (gear) icon.",
        "Select 'OpenAI Compatible' as the API Provider.",
        "Paste the Base URL, your router API key, and the Model ID above.",
      ],
    },
    continue: {
      id: "continue",
      name: "Continue",
      supported: true,
      windowsPath: "%USERPROFILE%\\.continue\\config.yaml",
      unixPath: "~/.continue/config.yaml",
      snippet: [
        `name: AnyRouter`,
        `version: 0.0.1`,
        `schema: v1`,
        ``,
        `models:`,
        `  - name: ${effectiveModel}`,
        `    provider: openai`,
        `    model: ${effectiveModel}`,
        `    apiBase: ${baseUrl}`,
        `    apiKey: <YOUR_ANYROUTER_API_KEY>`,
        `    roles:`,
        `      - chat`,
        `      - edit`,
        `      - apply`,
        `      - summarize`,
      ].join("\n"),
      steps: [
        "Open ~/.continue/config.yaml (or %USERPROFILE%\\.continue\\config.yaml on Windows).",
        "Paste the YAML block above and replace <YOUR_ANYROUTER_API_KEY> with your router key.",
        "Reload Continue in your IDE and select the model.",
      ],
    },
    aider: {
      id: "aider",
      name: "Aider",
      supported: true,
      windowsPath: "%USERPROFILE%\\.aider.conf.yml (or ./.aider.conf.yml)",
      unixPath: "~/.aider.conf.yml (or ./.aider.conf.yml)",
      snippet: [
        `model: openai/${effectiveModel}`,
        `openai-api-base: ${baseUrl}`,
        `# Set OPENAI_API_KEY="$ANYROUTER_API_KEY" in your shell (recommended), or uncomment:`,
        `# openai-api-key: <YOUR_ANYROUTER_API_KEY>`,
      ].join("\n"),
      steps: [
        "Export OPENAI_API_KEY=\"$ANYROUTER_API_KEY\" in your terminal (or set openai-api-key in .aider.conf.yml).",
        "Save the YAML snippet to ~/.aider.conf.yml or your repository root.",
        "Run aider in your project directory.",
      ],
    },
    codex: {
      id: "codex",
      name: "Codex CLI",
      supported: false,
      unsupportedReason:
        "Modern Codex CLI requires the OpenAI Responses API (wire_api = \"responses\" / POST /v1/responses) and rejects wire_api = \"chat\". AnyRouter currently exposes /v1/chat/completions only.",
      windowsPath: "%USERPROFILE%\\.codex\\config.toml",
      unixPath: "~/.codex/config.toml",
      snippet: `# Not supported yet: Codex CLI requires POST /v1/responses (wire_api = "responses").`,
      steps: [
        "Codex CLI is not supported yet because AnyRouter does not expose /v1/responses.",
      ],
    },
    claude: {
      id: "claude",
      name: "Claude Code",
      supported: false,
      unsupportedReason:
        "Claude Code expects the Anthropic Messages API (POST /v1/messages via ANTHROPIC_BASE_URL). AnyRouter currently exposes OpenAI-compatible /v1/chat/completions only.",
      windowsPath: "%USERPROFILE%\\.claude\\settings.json",
      unixPath: "~/.claude/settings.json",
      snippet: `// Not supported yet: Claude Code requires POST /v1/messages (Anthropic Messages API).`,
      steps: [
        "Claude Code is not supported yet because AnyRouter does not expose /v1/messages.",
      ],
    },
  });

  let current = $derived(guides[activeTool]);

  function copySnippet() {
    void navigator.clipboard?.writeText(current.snippet).then(() => {
      copiedSnippet = true;
      onNotify(m.setup_copy_config_notice({ name: current.name }));
      setTimeout(() => { copiedSnippet = false; }, 2000);
    }).catch(() => {});
  }

  const skillPath = "/skills/anyrouter-webfetch/SKILL.md";
  const skillUrl = `${window.location.origin}${skillPath}`;
  const skillContent = renderWebFetchSkill(window.location.origin);

  let shellTab = $state<"bash" | "powershell">("bash");
  let copiedSkill = $state<"" | "link" | "install" | "prompt">("");

  const installCommands = {
    bash: `mkdir -p .agents/skills/anyrouter-webfetch && curl -fsSL "${skillUrl}" -o .agents/skills/anyrouter-webfetch/SKILL.md`,
    powershell: `New-Item -ItemType Directory -Force -Path .agents/skills/anyrouter-webfetch | Out-Null; Invoke-WebRequest -Uri "${skillUrl}" -OutFile .agents/skills/anyrouter-webfetch/SKILL.md`,
  };

  const agentPrompt = `Read ${skillUrl} and install it as a skill.`;

  function copySkillText(text: string, label: string) {
    void navigator.clipboard?.writeText(text).then(() => {
      copiedSkill = text === agentPrompt ? "prompt" : "install";
      onNotify(m.skills_copied_notice({ label }));
      setTimeout(() => { copiedSkill = ""; }, 2000);
    }).catch(() => {});
  }

  function downloadSkill() {
    const blob = new Blob([skillContent], { type: "text/markdown;charset=utf-8" });
    const objectUrl = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = objectUrl;
    link.download = "SKILL.md";
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(objectUrl);
    onNotify(m.skills_downloaded_notice());
  }
</script>

<PageHeader
  title={m.setup_title()}
  description={m.setup_description({ baseUrl })}
  {...header}
>
  {#snippet actions()}
    <button
      type="button"
      class="button primary"
      onclick={() => {
        keyLabel = "";
        keyError = "";
        issuedKey = null;
        keyModalOpen = true;
      }}
    >
      <KeyRound size={16} strokeWidth={1.5} aria-hidden="true" /> {m.setup_create_key()}
    </button>
  {/snippet}
</PageHeader>

<section class="workspace-section">

  <div class="setup-controls">
    <div class="field" style="min-inline-size: min(100%, 240px); flex: 1;">
      <label for="setup-model">{m.setup_model_label()}</label>
      <select id="setup-model" bind:value={selectedModel}>
        {#if availableModels.length === 0}
          <option value="">{m.setup_no_models()}</option>
        {:else}
          {#each availableModels as modelId (modelId)}
            <option value={modelId}>{modelId}</option>
          {/each}
        {/if}
      </select>
    </div>

    <div class="field" style="min-inline-size: min(100%, 260px); flex: 1.2;">
      <label for="setup-test-key">{m.setup_test_key_label()}</label>
      <div class="copy-row">
        <input
          id="setup-test-key"
          type="password"
          bind:value={testKey}
          placeholder={m.setup_test_key_placeholder()}
          autocomplete="off"
        />
        <button type="button" class="button" disabled={testBusy} onclick={() => void runConnectionTest()}>
          <Play size={16} strokeWidth={1.5} aria-hidden="true" />
          <span>{testBusy ? m.setup_testing() : m.setup_test_connection()}</span>
        </button>
      </div>
    </div>
  </div>

  {#if testResult}
    <p class={testResult.ok ? "notice visible-notice" : "form-error"} role="status">
      {m.setup_result_line({ status: testResult.ok ? m.setup_result_connected() : m.setup_result_failed(), code: testResult.status, latency: testResult.latencyMs, detail: testResult.detail })}
    </p>
  {/if}

  <div class="preset-pills" role="tablist" aria-label={m.setup_tools_aria()} style="margin-block-end: 16px;">
    {#each Object.values(guides) as tool (tool.id)}
      <button
        type="button"
        role="tab"
        aria-selected={activeTool === tool.id}
        class={`preset-btn${activeTool === tool.id ? " active" : ""}`}
        onclick={() => { activeTool = tool.id; copiedSnippet = false; }}
      >
        {tool.name}{tool.supported ? "" : m.setup_not_supported_yet_suffix()}
      </button>
    {/each}
  </div>

  <article class="skill-card" style="margin-block-start: 16px;">
    <div class="skill-card-head">
      <div>
        <div style="display: flex; align-items: center; gap: 10px; flex-wrap: wrap;">
          <h3>{current.name}</h3>
          <span class={`badge ${current.supported ? "active" : "warn"}`}>
            {current.supported ? m.setup_supported() : m.setup_not_supported()}
          </span>
        </div>
        {#if current.unsupportedReason}
          <p class="skill-desc" style="color: var(--danger-text);">{current.unsupportedReason}</p>
        {/if}
      </div>

      {#if current.supported}
        <button type="button" class="button" onclick={copySnippet}>
          <Copy size={16} strokeWidth={1.5} aria-hidden="true" />
          <span>{copiedSnippet ? m.common_copied() : m.common_copy()}</span>
        </button>
      {/if}
    </div>

    <div class="setup-paths">
      <div>
        <span class="muted">{m.setup_os_unix()}</span>
        <code class="mono">{current.unixPath}</code>
      </div>
      <div>
        <span class="muted">{m.setup_os_windows()}</span>
        <code class="mono">{current.windowsPath}</code>
      </div>
    </div>

    <pre class="skill-code"><code>{current.snippet}</code></pre>

    <div>
      <div class="skill-preview-label" style="margin-block-end: 6px;">{m.setup_steps_label()}</div>
      <ol class="setup-steps">
        {#each current.steps as step, idx (idx)}
          <li>{step}</li>
        {/each}
      </ol>
    </div>
  </article>

  <article class="skill-card" style="margin-block-start: 16px;" aria-labelledby="skills-card-title">
    <div class="skill-card-head">
      <div>
        <div style="display: flex; align-items: center; gap: 10px; flex-wrap: wrap;">
          <h3 id="skills-card-title">{m.skills_title()}</h3>
          <span class="badge active">{m.skills_public_badge()}</span>
        </div>
        <p class="skill-desc">{m.skills_description()}</p>
      </div>
      <div style="display: flex; gap: 8px; flex-wrap: wrap;">
        <button type="button" class="button" onclick={() => copySkillText("prompt", m.skills_label_prompt())}>
          <Copy size={16} strokeWidth={1.5} aria-hidden="true" />
          <span>{copiedSkill === "prompt" ? m.common_copied() : m.skills_copy_agent_prompt()}</span>
        </button>
        <button type="button" class="button" onclick={downloadSkill}>
          <Download size={16} strokeWidth={1.5} aria-hidden="true" />
          <span>{m.skills_download()}</span>
        </button>
      </div>
    </div>

    <div class="skill-install-box">
      <div class="skill-install-head">
        <div class="preset-pills" role="tablist" aria-label={m.skills_shell_aria()}>
          <button
            type="button"
            role="tab"
            aria-selected={shellTab === "bash"}
            class={`preset-btn${shellTab === "bash" ? " active" : ""}`}
            onclick={() => { shellTab = "bash"; }}
          >
            Bash
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={shellTab === "powershell"}
            class={`preset-btn${shellTab === "powershell" ? " active" : ""}`}
            onclick={() => { shellTab = "powershell"; }}
          >
            PowerShell
          </button>
        </div>
        <button type="button" class="button primary" onclick={() => copySkillText("install", m.skills_label_install())}>
          <Copy size={16} strokeWidth={1.5} aria-hidden="true" />
          <span>{copiedSkill === "install" ? m.common_copied() : m.skills_copy_install()}</span>
        </button>
      </div>
      <pre class="skill-code"><code>{installCommands[shellTab]}</code></pre>
    </div>

    <details class="skill-preview-wrap">
      <summary class="skill-preview-label">{m.skills_preview_label()} (<code class="mono">{skillPath}</code>)</summary>
      <pre class="skill-preview"><code>{skillContent}</code></pre>
    </details>
  </article>
</section>

{#if keyModalOpen}
  <Modal
    title={issuedKey ? m.setup_issue_title() : m.setup_create_title()}
    description={issuedKey
      ? m.setup_issue_description()
      : m.setup_create_description()}
    busy={keyBusy}
    persistent={Boolean(issuedKey)}
    error={keyError}
    onClose={() => { if (!issuedKey) keyModalOpen = false; }}
  >
    {#if issuedKey}
      <div class="editor">
        <div class="copy-row">
          <input
            bind:this={issuedInputEl}
            type="text"
            readonly
            class="key-value"
            value={issuedKey.secret}
            aria-label={m.setup_issue_aria()}
            onfocus={(e) => e.currentTarget.select()}
          />
          <button
            type="button"
            class="button primary"
            onclick={() => { if (issuedKey) void copyIssuedSecret(issuedKey.secret); }}
          >
            <Copy size={16} strokeWidth={1.5} aria-hidden="true" /> {copiedSecret ? m.common_copied() : m.common_copy()}
          </button>
        </div>
        <p class="muted">{m.setup_store_hint()}</p>
        <div class="form-actions">
          <button type="button" class="button" onclick={() => { keyModalOpen = false; issuedKey = null; }}>{m.keys_done()}</button>
        </div>
      </div>
    {:else}
      <form class="editor" onsubmit={handleCreateKey}>
        <div class="field">
          <label for="setup-key-label">{m.setup_key_label_field()}</label>
          <input id="setup-key-label" type="text" bind:value={keyLabel} placeholder={m.setup_key_label_placeholder()} required />
        </div>
        <div class="form-actions">
          <button type="button" class="button quiet" disabled={keyBusy} onclick={() => { keyModalOpen = false; }}>{m.common_cancel()}</button>
          <button type="submit" class="button primary" disabled={keyBusy}>{keyBusy ? m.keys_creating() : m.keys_create()}</button>
        </div>
      </form>
    {/if}
  </Modal>
{/if}
