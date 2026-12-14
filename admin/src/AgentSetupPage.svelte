<script lang="ts">
  import { Copy, Download, KeyRound, Play } from "lucide-svelte";
  import {
    ANYROUTER_WEBFETCH_SKILL_DESCRIPTION,
    ANYROUTER_WEBFETCH_SKILL_NAME,
    renderWebFetchSkill,
  } from "../../src/skills/webfetch";
  import type { AdminConfig, CreatedRouterKey } from "../../src/admin/contracts";
  import { ApiError, createKey, testAgent, type SetupEndpoint } from "./api";
  import { copyText } from "./clipboard";
  import CopyChip from "./CopyChip.svelte";
  import Modal from "./Modal.svelte";
  import PageBar, { type HeaderProps } from "./PageBar.svelte";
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
  let audience = $state<"human" | "agent">("human");

  // Model picker: enabled combos + discovered models
  let availableModels = $derived([...new Set([
    ...config.combos.filter((c) => c.enabled && c.routes.length).map((c) => c.id),
    ...config.discoveredModels,
  ])]);
  let selectedModel = $state<string>();
  let effectiveModel = $derived(selectedModel === undefined ? availableModels[0] ?? "" : availableModels.includes(selectedModel) ? selectedModel : "");
  let endpoint = $derived<SetupEndpoint>(activeTool === "codex" ? "/v1/responses" : activeTool === "claude" ? "/v1/messages" : "/v1/chat/completions");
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

  let pending: AbortController | undefined;
  $effect(() => {
    // A result only describes the selection and key used to make that request.
    void [activeTool, effectiveModel, testKey];
    testResult = null;
    return () => pending?.abort();
  });

  async function runConnectionTest() {
    if (testBusy || !effectiveModel) return;
    const key = testKey.trim();
    if (!key) {
      testResult = { ok: false, status: 400, latencyMs: 0, detail: m.setup_test_no_key() };
      return;
    }
    testBusy = true;
    testResult = null;
    const started = Date.now();
    const controller = pending = new AbortController();
    try {
      const { status, reply } = await testAgent(endpoint, effectiveModel, key, AbortSignal.any([controller.signal, AbortSignal.timeout(45000)]));
      if (!controller.signal.aborted) testResult = { ok: true, status, latencyMs: Date.now() - started, detail: m.setup_test_reply({ reply }) };
    } catch (err) {
      if (controller.signal.aborted) return;
      testResult = {
        ok: false,
        status: err instanceof ApiError ? err.status : 0,
        latencyMs: Date.now() - started,
        detail: err instanceof ApiError ? err.message : m.setup_test_network_error(),
      };
    } finally {
      testBusy = false;
    }
  }

  interface ToolGuide {
    id: ToolId;
    name: string;
    windowsPath: string;
    unixPath: string;
    snippet: string;
    steps: string[];
  }

  let guides = $derived<Record<ToolId, ToolGuide>>({
    opencode: {
      id: "opencode",
      name: "OpenCode",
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
        m.guide_env(), m.guide_save({ file: "opencode.json" }), m.guide_start({ tool: "OpenCode" }),
      ],
    },
    cline: {
      id: "cline",
      name: "Cline",
      windowsPath: "VS Code → Cline Settings (⚙) → API Provider: OpenAI Compatible",
      unixPath: "VS Code → Cline Settings (⚙) → API Provider: OpenAI Compatible",
      snippet: [
        `API Provider: OpenAI Compatible`,
        `Base URL:     ${baseUrl}`,
        `API Key:      <YOUR_ANYROUTER_API_KEY>`,
        `Model ID:     ${effectiveModel}`,
      ].join("\n"),
      steps: [
        m.guide_vscode({ tool: "Cline" }), m.guide_fields(),
      ],
    },
    roocode: {
      id: "roocode",
      name: "Roo Code",
      windowsPath: "VS Code → Roo Code Settings (⚙) → API Provider: OpenAI Compatible",
      unixPath: "VS Code → Roo Code Settings (⚙) → API Provider: OpenAI Compatible",
      snippet: [
        `API Provider: OpenAI Compatible`,
        `Base URL:     ${baseUrl}`,
        `API Key:      <YOUR_ANYROUTER_API_KEY>`,
        `Model:        ${effectiveModel}`,
      ].join("\n"),
      steps: [
        m.guide_vscode({ tool: "Roo Code" }), m.guide_fields(),
      ],
    },
    continue: {
      id: "continue",
      name: "Continue",
      windowsPath: "%USERPROFILE%\\.continue\\config.yaml",
      unixPath: "~/.continue/config.yaml",
      snippet: [
        `name: AnyRouter`,
        `version: 0.0.1`,
        `schema: v1`,
        ``,
        `models:`,
        `  - name: ${JSON.stringify(effectiveModel)}`,
        `    provider: openai`,
        `    model: ${JSON.stringify(effectiveModel)}`,
        `    apiBase: ${baseUrl}`,
        `    apiKey: <YOUR_ANYROUTER_API_KEY>`,
        `    roles:`,
        `      - chat`,
        `      - edit`,
        `      - apply`,
        `      - summarize`,
      ].join("\n"),
      steps: [
        m.guide_replace(), m.guide_save({ file: "config.yaml" }), m.guide_start({ tool: "Continue" }),
      ],
    },
    aider: {
      id: "aider",
      name: "Aider",
      windowsPath: "%USERPROFILE%\\.aider.conf.yml (or ./.aider.conf.yml)",
      unixPath: "~/.aider.conf.yml (or ./.aider.conf.yml)",
      snippet: [
        `model: ${JSON.stringify(`openai/${effectiveModel}`)}`,
        `openai-api-base: ${baseUrl}`,
      ].join("\n"),
      steps: [
        m.guide_openai_key(), m.guide_save({ file: ".aider.conf.yml" }), m.guide_start({ tool: "Aider" }),
      ],
    },
    codex: {
      id: "codex",
      name: "Codex CLI",
      windowsPath: "%USERPROFILE%\\.codex\\config.toml",
      unixPath: "~/.codex/config.toml",
      snippet: `model = ${JSON.stringify(effectiveModel)}
model_provider = "anyrouter"

[model_providers.anyrouter]
name = "AnyRouter"
base_url = "${baseUrl}"
env_key = "ANYROUTER_API_KEY"
wire_api = "responses"`,
      steps: [m.guide_env(), m.guide_save({ file: "config.toml" }), m.guide_start({ tool: "Codex CLI" })],
    },
    claude: {
      id: "claude",
      name: "Claude Code",
      windowsPath: "%USERPROFILE%\\.claude\\settings.json",
      unixPath: "~/.claude/settings.json",
      snippet: JSON.stringify({ env: { ANTHROPIC_BASE_URL: window.location.origin, ANTHROPIC_MODEL: effectiveModel } }, null, 2),
      steps: [m.guide_anthropic_key(), m.guide_save({ file: "settings.json" }), m.guide_start({ tool: "Claude Code" })],
    },
  });

  let current = $derived(guides[activeTool]);

  let instructions = $derived([
    m.setup_agent_intro({ tool: current.name }),
    m.setup_agent_secret(),
    `${m.setup_model_label()}: ${JSON.stringify(effectiveModel)}`,
    `POST ${location.origin}${endpoint}`,
    `${m.setup_os_unix()}: ${current.unixPath}`,
    ...(current.windowsPath === current.unixPath ? [] : [`${m.setup_os_windows()}: ${current.windowsPath}`]),
    "", current.snippet, "", ...current.steps.map((step, index) => `${index + 1}. ${step}`),
    m.setup_agent_verify(),
  ].join("\n"));
  let output = $derived(audience === "agent" ? instructions : current.snippet);

  async function copySnippet() {
    if (await copyText(output)) {
      onNotify(m.setup_copy_config_notice({ name: current.name }));
    } else onNotify(m.copy_failed());
  }

  const skillPath = "/skills/anyrouter-webfetch/SKILL.md";
  const skillUrl = `${window.location.origin}${skillPath}`;
  const skillContent = renderWebFetchSkill(window.location.origin);

  let shellTab = $state<"bash" | "powershell">("bash");
  let copiedSkill = $state<"" | "install" | "prompt">("");

  const installCommands = {
    bash: `mkdir -p .agents/skills/anyrouter-webfetch && curl -fsSL "${skillUrl}" -o .agents/skills/anyrouter-webfetch/SKILL.md`,
    powershell: `New-Item -ItemType Directory -Force -Path .agents/skills/anyrouter-webfetch | Out-Null; Invoke-WebRequest -Uri "${skillUrl}" -OutFile .agents/skills/anyrouter-webfetch/SKILL.md`,
  };

  const agentPrompt = `Read ${skillUrl} and install it as a skill.`;

  async function copySkillText(text: string, label: string) {
    if (await copyText(text)) {
      copiedSkill = text === agentPrompt ? "prompt" : "install";
      onNotify(m.skills_copied_notice({ label }));
      setTimeout(() => { copiedSkill = ""; }, 2000);
    } else onNotify(m.copy_failed());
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

<PageBar
  title={m.setup_title()}
  description={m.setup_description({ baseUrl: activeTool === "claude" ? location.origin : baseUrl })}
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
</PageBar>

<section class="workspace-section">

  <div class="setup-controls">
    <div class="field" style="flex: 1; min-inline-size: min(100%, 160px)">
      <label for="setup-tool">{m.setup_tools_aria()}</label>
      <select id="setup-tool" value={activeTool} onchange={event => activeTool = event.currentTarget.value as ToolId}>
        {#each Object.values(guides) as tool (tool.id)}
          <option value={tool.id}>{tool.name}</option>
        {/each}
      </select>
    </div>
    <div class="field" style="min-inline-size: min(100%, 240px); flex: 1;">
      <label for="setup-model">{m.setup_model_label()}</label>
      <select id="setup-model" disabled={!availableModels.length} value={effectiveModel} onchange={event => selectedModel = event.currentTarget.value}>
        {#if !effectiveModel}<option value="">{availableModels.length ? m.setup_model_label() : m.setup_no_models()}</option>{/if}
        {#each availableModels as modelId (modelId)}
          <option value={modelId}>{modelId}</option>
        {/each}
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
        <button type="button" class="button" disabled={testBusy || !effectiveModel} onclick={() => void runConnectionTest()}>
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

  {#if effectiveModel}
  <article class="skill-card" style="margin-block-start: 16px;">
    <div class="skill-card-head">
      <div class="preset-pills">
        <button type="button" class="preset-btn" class:active={audience === "human"} aria-pressed={audience === "human"} onclick={() => audience = "human"}>{m.setup_manual()}</button>
        <button type="button" class="preset-btn" class:active={audience === "agent"} aria-pressed={audience === "agent"} onclick={() => audience = "agent"}>{m.setup_agent()}</button>
      </div>
        <button type="button" class="button" onclick={copySnippet}>
          <Copy size={16} strokeWidth={1.5} aria-hidden="true" />
          <span>{audience === "agent" ? m.setup_copy_prompt() : m.setup_copy_config()}</span>
        </button>
    </div>

    {#if audience === "human"}
    <CopyChip label={current.name} text={endpoint} />
    <div class="setup-paths">
      {#if current.windowsPath === current.unixPath}
        <code class="mono">{current.unixPath}</code>
      {:else}
      <div>
        <span class="muted">{m.setup_os_unix()}</span>
        <code class="mono">{current.unixPath}</code>
      </div>
      <div>
        <span class="muted">{m.setup_os_windows()}</span>
        <code class="mono">{current.windowsPath}</code>
      </div>
      {/if}
    </div>

    <div>
      <div class="skill-preview-label" style="margin-block-end: 6px;">{m.setup_steps_label()}</div>
      <ol class="setup-steps">
        {#each current.steps as step, idx (idx)}
          <li>{step}</li>
        {/each}
      </ol>
    </div>
    {:else}
      <p class="skill-desc">{m.setup_prompt_hint()}</p>
    {/if}
    <pre class="skill-code"><code>{output}</code></pre>
  </article>
  {:else}
    <p class="muted" role="status">{availableModels.length ? m.setup_choose_again() : m.setup_enable_model()}</p>
  {/if}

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
        <button type="button" class="button" onclick={() => copySkillText(agentPrompt, m.skills_label_prompt())}>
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
            onclick={() => { shellTab = "bash"; copiedSkill = ""; }}
          >
            Bash
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={shellTab === "powershell"}
            class={`preset-btn${shellTab === "powershell" ? " active" : ""}`}
            onclick={() => { shellTab = "powershell"; copiedSkill = ""; }}
          >
            PowerShell
          </button>
        </div>
        <button type="button" class="button primary" onclick={() => copySkillText(installCommands[shellTab], m.skills_label_install())}>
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
