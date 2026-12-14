<script lang="ts">
  import * as m from "./paraglide/messages.js";
  import type { PageId } from "./CommandPalette.svelte";
  let { onNavigate }: { onNavigate: (page: PageId) => void } = $props();
</script>
    <section class="setup-checklist" aria-labelledby="setup-checklist-title">
      <h2 id="setup-checklist-title">{m.overview_setup_title()}</h2>
      <p class="hint">{m.overview_setup_sub()}</p>
      <ol class="setup-steps">
        <li>
          <span class="setup-step-num">1</span>
          <div class="setup-step-body">
            <h3>{m.overview_step1_title()}</h3>
            <p>{m.overview_step1_desc()}</p>
          </div>
          <button type="button" class="button primary" onclick={() => onNavigate("accounts")}>
            {m.providers_add_provider()}
          </button>
        </li>
        <li>
          <span class="setup-step-num">2</span>
          <div class="setup-step-body">
            <h3>{m.overview_step2_title()}</h3>
            <p>{m.overview_step2_desc()}</p>
          </div>
          <button type="button" class="button" onclick={() => onNavigate("keys")}>{m.setup_create_key()}</button>
        </li>
        <li>
          <span class="setup-step-num">3</span>
          <div class="setup-step-body">
            <h3>{m.overview_step3_title()}</h3>
            <p>{m.overview_step3_desc()}</p>
          </div>
          <button type="button" class="button" onclick={() => onNavigate("setup")}>{m.sidebar_agent_setup()}</button>
        </li>
      </ol>
    </section>

<style>
  .setup-checklist {
    background: var(--surface);
    border: 1px solid var(--line);
    border-radius: 12px;
    padding: 16px;
  }
  .setup-checklist h2 { font-size: 18px; font-weight: 500; }
  .setup-steps { list-style: none; margin: 12px 0 0; padding: 0; display: grid; gap: 8px; }
  .setup-steps li {
    display: flex; align-items: center; gap: 12px; flex-wrap: wrap;
    padding: 12px; border: 1px solid var(--line); border-radius: 10px;
    background: var(--paper);
  }
  .setup-step-num {
    flex: 0 0 auto;
    inline-size: 28px; block-size: 28px; border-radius: 999px;
    display: grid; place-items: center;
    background: var(--accent-pale); color: var(--accent-pale-ink);
    font-family: var(--font-mono); font-size: 14px; font-weight: 600;
  }
  .setup-step-body { flex: 1 1 200px; min-inline-size: 0; }
  .setup-step-body h3 { font-size: 14px; font-weight: 600; margin: 0; }
  .setup-step-body p { font-size: 13px; color: var(--muted); margin: 2px 0 0; }

</style>
