<script lang="ts">
  import { ArrowRight, Copy, KeyRound, Play } from "lucide-svelte";
  import type { AdminConfig, CreatedRouterKey } from "../../src/admin/contracts";
  import { createKey } from "./api";
  import { copyText } from "./clipboard";
  import Modal from "./Modal.svelte";
  import PageHeader, { type HeaderProps } from "./PageHeader.svelte";

  interface Props {
    config: AdminConfig;
    header: HeaderProps;
    onReload: (notice?: string) => Promise<void>;
    onNavigateSkills: () => void;
    onNotify: (message: string) => void;
  }

  let { config, header, onReload, onNavigateSkills, onNotify }: Props = $props();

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
      keyError = "Key label is required.";
      return;
    }
    keyBusy = true;
    keyError = "";
    try {
      const created = await createKey({ label: trimmed });
      issuedKey = created;
      testKey = created.secret;
      copiedSecret = false;
      await onReload("Router key created.");
    } catch (err) {
      keyError = err instanceof Error ? err.message : "Failed to create router key.";
    } finally {
      keyBusy = false;
    }
  }

  async function runConnectionTest() {
    if (testBusy) return;
    const key = testKey.trim();
    if (!key) {
      testResult = { ok: false, status: 400, latencyMs: 0, detail: "Paste a router key or create one first." };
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
        testResult = { ok: true, status: res.status, latencyMs, detail: `Reply: "${reply}"` };
      }
    } catch (err) {
      testResult = {
        ok: false,
        status: 0,
        latencyMs: Date.now() - started,
        detail: err instanceof Error ? err.message : "Network error",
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
      onNotify(`${current.name} configuration copied.`);
      setTimeout(() => { copiedSnippet = false; }, 2000);
    }).catch(() => {});
  }
</script>

<PageHeader
  title="Agent setup"
  description={`Configure coding tools to route through ${baseUrl}`}
  {...header}
>
  {#snippet actions()}
    <button type="button" class="button quiet" onclick={onNavigateSkills}>
      <span>WebFetch skill</span>
      <ArrowRight size={16} strokeWidth={1.5} aria-hidden="true" />
    </button>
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
      <KeyRound size={16} strokeWidth={1.5} aria-hidden="true" /> Create router key
    </button>
  {/snippet}
</PageHeader>

<section class="workspace-section">

  <div class="setup-controls">
    <div class="field" style="min-inline-size: min(100%, 240px); flex: 1;">
      <label for="setup-model">Model or combo</label>
      <select id="setup-model" bind:value={selectedModel}>
        {#if availableModels.length === 0}
          <option value="">No enabled models (using gpt-4o placeholder)</option>
        {:else}
          {#each availableModels as modelId (modelId)}
            <option value={modelId}>{modelId}</option>
          {/each}
        {/if}
      </select>
    </div>

    <div class="field" style="min-inline-size: min(100%, 260px); flex: 1.2;">
      <label for="setup-test-key">Router key for connection test (not saved)</label>
      <div class="copy-row">
        <input
          id="setup-test-key"
          type="password"
          bind:value={testKey}
          placeholder="sk-ar-... (or click Create router key)"
          autocomplete="off"
        />
        <button type="button" class="button" disabled={testBusy} onclick={() => void runConnectionTest()}>
          <Play size={16} strokeWidth={1.5} aria-hidden="true" />
          <span>{testBusy ? "Testing…" : "Test connection"}</span>
        </button>
      </div>
    </div>
  </div>

  {#if testResult}
    <p class={testResult.ok ? "notice visible-notice" : "form-error"} role="status">
      {testResult.ok ? "Connected" : "Failed"} · HTTP {testResult.status} · {testResult.latencyMs}ms · {testResult.detail}
    </p>
  {/if}

  <div class="preset-pills" role="tablist" aria-label="Coding tools" style="margin-block-end: 16px;">
    {#each Object.values(guides) as tool (tool.id)}
      <button
        type="button"
        role="tab"
        aria-selected={activeTool === tool.id}
        class={`preset-btn${activeTool === tool.id ? " active" : ""}`}
        onclick={() => { activeTool = tool.id; copiedSnippet = false; }}
      >
        {tool.name}{tool.supported ? "" : " (Not supported yet)"}
      </button>
    {/each}
  </div>

  <article class="skill-card">
    <div class="skill-card-head">
      <div>
        <div style="display: flex; align-items: center; gap: 10px; flex-wrap: wrap;">
          <h3>{current.name}</h3>
          <span class={`badge ${current.supported ? "active" : "warn"}`}>
            {current.supported ? "Supported" : "Not supported yet"}
          </span>
        </div>
        {#if current.unsupportedReason}
          <p class="skill-desc" style="color: var(--danger-text);">{current.unsupportedReason}</p>
        {/if}
      </div>

      {#if current.supported}
        <button type="button" class="button" onclick={copySnippet}>
          <Copy size={16} strokeWidth={1.5} aria-hidden="true" />
          <span>{copiedSnippet ? "Copied" : "Copy"}</span>
        </button>
      {/if}
    </div>

    <div class="setup-paths">
      <div>
        <span class="muted">macOS / Linux:</span>
        <code class="mono">{current.unixPath}</code>
      </div>
      <div>
        <span class="muted">Windows:</span>
        <code class="mono">{current.windowsPath}</code>
      </div>
    </div>

    <pre class="skill-code"><code>{current.snippet}</code></pre>

    <div>
      <div class="skill-preview-label" style="margin-block-end: 6px;">Steps</div>
      <ol class="setup-steps">
        {#each current.steps as step, idx (idx)}
          <li>{step}</li>
        {/each}
      </ol>
    </div>
  </article>
</section>

{#if keyModalOpen}
  <Modal
    title={issuedKey ? "Save your router key" : "Create router key"}
    description={issuedKey
      ? "Copy this key now. You won't be able to see it again."
      : "Issue a Bearer key for your coding tool."}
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
            aria-label="Router API key"
            onfocus={(e) => e.currentTarget.select()}
          />
          <button
            type="button"
            class="button primary"
            onclick={() => { if (issuedKey) void copyIssuedSecret(issuedKey.secret); }}
          >
            <Copy size={16} strokeWidth={1.5} aria-hidden="true" /> {copiedSecret ? "Copied" : "Copy"}
          </button>
        </div>
        <p class="muted">Store this key in <code>ANYROUTER_API_KEY</code>. It has also been filled into the connection test field above for this session.</p>
        <div class="form-actions">
          <button type="button" class="button" onclick={() => { keyModalOpen = false; issuedKey = null; }}>Done</button>
        </div>
      </div>
    {:else}
      <form class="editor" onsubmit={handleCreateKey}>
        <div class="field">
          <label for="setup-key-label">Key label</label>
          <input id="setup-key-label" type="text" bind:value={keyLabel} placeholder="e.g. OpenCode Laptop" required />
        </div>
        <div class="form-actions">
          <button type="button" class="button quiet" disabled={keyBusy} onclick={() => { keyModalOpen = false; }}>Cancel</button>
          <button type="submit" class="button primary" disabled={keyBusy}>{keyBusy ? "Creating…" : "Create key"}</button>
        </div>
      </form>
    {/if}
  </Modal>
{/if}
