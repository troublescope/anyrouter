<script lang="ts">
  import { Copy, Download, Terminal } from "lucide-svelte";
  import {
    ANYROUTER_WEBFETCH_SKILL_DESCRIPTION,
    ANYROUTER_WEBFETCH_SKILL_NAME,
    renderWebFetchSkill,
  } from "../../src/skills/webfetch";
  import PageHeader, { type HeaderProps } from "./PageHeader.svelte";

  interface Props {
    header: HeaderProps;
    onNotify: (message: string) => void;
  }

  let { header, onNotify }: Props = $props();

  let shellTab = $state<"bash" | "powershell">("bash");
  let copiedKey = $state<"" | "link" | "install" | "prompt">("");

  const skillPath = "/skills/anyrouter-webfetch/SKILL.md";
  const skillUrl = `${window.location.origin}${skillPath}`;
  const skillContent = renderWebFetchSkill(window.location.origin);

  const installCommands = {
    bash: `mkdir -p .agents/skills/anyrouter-webfetch && curl -fsSL "${skillUrl}" -o .agents/skills/anyrouter-webfetch/SKILL.md`,
    powershell: `New-Item -ItemType Directory -Force -Path .agents/skills/anyrouter-webfetch | Out-Null; Invoke-WebRequest -Uri "${skillUrl}" -OutFile .agents/skills/anyrouter-webfetch/SKILL.md`,
  };

  const agentPrompt = `Read ${skillUrl} and install it as a skill.`;

  function copyText(text: string, key: "link" | "install" | "prompt", label: string) {
    void navigator.clipboard?.writeText(text).then(() => {
      copiedKey = key;
      onNotify(`${label} copied to clipboard.`);
      setTimeout(() => {
        if (copiedKey === key) copiedKey = "";
      }, 2000);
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
    onNotify("Downloaded SKILL.md.");
  }
</script>

<PageHeader
  title="Skills"
  description="Share or install AnyRouter agent skills from this gateway"
  {...header}
/>

<section class="workspace-section">

  <article class="skill-card">
    <div class="skill-card-head">
      <div>
        <div style="display: flex; align-items: center; gap: 10px; flex-wrap: wrap;">
          <h3><code class="mono">{ANYROUTER_WEBFETCH_SKILL_NAME}</code></h3>
          <span class="badge active">Public SKILL.md</span>
        </div>
        <p class="skill-desc">{ANYROUTER_WEBFETCH_SKILL_DESCRIPTION}</p>
      </div>

      <div class="skill-actions">
        <button type="button" class="button" onclick={() => copyText(skillUrl, "link", "Skill link")}>
          <Copy size={16} strokeWidth={1.5} aria-hidden="true" />
          <span>{copiedKey === "link" ? "Copied" : "Copy link"}</span>
        </button>
        <button type="button" class="button" onclick={() => copyText(agentPrompt, "prompt", "Agent prompt")}>
          <Terminal size={16} strokeWidth={1.5} aria-hidden="true" />
          <span>{copiedKey === "prompt" ? "Copied" : "Copy agent prompt"}</span>
        </button>
        <button type="button" class="button primary" onclick={downloadSkill}>
          <Download size={16} strokeWidth={1.5} aria-hidden="true" />
          <span>Download</span>
        </button>
      </div>
    </div>

    <div class="skill-install-box">
      <div class="skill-install-head">
        <div class="preset-pills" role="tablist" aria-label="Install command shell">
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

        <button
          type="button"
          class="button"
          onclick={() => copyText(installCommands[shellTab], "install", "Install command")}
        >
          <Copy size={16} strokeWidth={1.5} aria-hidden="true" />
          <span>{copiedKey === "install" ? "Copied" : "Copy install command"}</span>
        </button>
      </div>

      <pre class="skill-code"><code>{installCommands[shellTab]}</code></pre>
    </div>

    <div class="skill-preview-wrap">
      <div class="skill-preview-label">Preview (<code class="mono">{skillPath}</code>)</div>
      <pre class="skill-preview"><code>{skillContent}</code></pre>
    </div>
  </article>
</section>
