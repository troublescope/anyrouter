<script lang="ts">
  import { onDestroy, onMount, tick } from "svelte";
  import type { AdminConfig, UsageLogEntry } from "../../src/admin/contracts";
  import type { AccountTestResult } from "./api";
  import { getProviderHealth, type ProviderHealth } from "./health";

  interface Props {
    config: AdminConfig;
    testResults: Record<string, AccountTestResult>;
    selectedLog: UsageLogEntry | null;
    livePulse: boolean;
  }

  interface EdgePath {
    key: string;
    d: string;
    state: "idle" | "active" | "fallback" | "dead";
    animate: boolean;
  }

  let { config, testResults, selectedLog, livePulse }: Props = $props();

  let stageEl: HTMLDivElement | undefined = $state();
  let clientEl: HTMLDivElement | undefined = $state();
  let directHubEl: HTMLDivElement | undefined = $state();
  let noProviderEl: HTMLDivElement | undefined = $state();
  let comboEls: Record<string, HTMLElement | null> = {};
  let providerEls: Record<string, HTMLElement | null> = {};

  let selectedComboId = $state<string | null>(null);
  let edges = $state<EdgePath[]>([]);

  let activeLog = $derived(selectedLog ?? config.recentLogs[0] ?? null);
  let activeComboId = $derived(
    selectedComboId ??
      (activeLog && config.combos.some((c) => c.id === activeLog.requestedModel)
        ? activeLog.requestedModel
        : config.combos[0]?.id ?? null),
  );

  let accountMap = $derived(new Map(config.accounts.map((a) => [a.id, a])));
  let healthMap = $derived(
    new Map(
      config.accounts.map((a) => [a.id, getProviderHealth(a, testResults[a.id], config.recentLogs)]),
    ),
  );
  let visibleCombos = $derived(config.combos.slice(0, 4));
  let visibleAccounts = $derived(config.accounts.slice(0, 6));
  let activeKeysCount = $derived(
    config.keys.filter(
      (k) => k.revokedAt === null && (k.expiresAt === null || k.expiresAt * 1000 > Date.now()),
    ).length,
  );

  function computeEdges() {
    if (!stageEl || !clientEl) return;
    const stageRect = stageEl.getBoundingClientRect();
    const scrollLeft = stageEl.scrollLeft;

    const rel = (el: HTMLElement) => {
      const r = el.getBoundingClientRect();
      return {
        left: r.left - stageRect.left + scrollLeft,
        right: r.right - stageRect.left + scrollLeft,
        cy: r.top - stageRect.top + r.height / 2,
      };
    };

    const cPos = rel(clientEl);
    const next: EdgePath[] = [];
    const animateFlow = Boolean(livePulse || selectedLog);

    if (visibleCombos.length > 0) {
      for (const combo of visibleCombos) {
        const comboEl = comboEls[combo.id];
        if (!comboEl) continue;
        const mPos = rel(comboEl);
        const isComboActive = combo.id === activeComboId || activeLog?.requestedModel === combo.id;
        const dx = (mPos.left - cPos.right) * 0.5;
        const dClient = `M ${cPos.right} ${cPos.cy} C ${cPos.right + dx} ${cPos.cy}, ${mPos.left - dx} ${mPos.cy}, ${mPos.left} ${mPos.cy}`;

        const firstRoute = combo.routes[0];
        const firstDead = firstRoute ? healthMap.get(firstRoute.accountId)?.health === "dead" : false;

        next.push({
          key: `client-${combo.id}`,
          d: dClient,
          state: isComboActive ? (firstDead ? "fallback" : "active") : "idle",
          animate: isComboActive && animateFlow,
        });

        combo.routes.forEach((route, idx) => {
          const provEl = providerEls[route.accountId];
          if (!provEl) return;
          const pPos = rel(provEl);
          const rdx = (pPos.left - mPos.right) * 0.5;
          const dRoute = `M ${mPos.right} ${mPos.cy} C ${mPos.right + rdx} ${mPos.cy}, ${pPos.left - rdx} ${pPos.cy}, ${pPos.left} ${pPos.cy}`;

          const h = healthMap.get(route.accountId)?.health ?? "off";
          const account = accountMap.get(route.accountId);
          const matchesActiveProvider =
            isComboActive &&
            activeLog &&
            account?.provider === activeLog.provider &&
            route.upstreamModel === activeLog.upstreamModel;

          let state: EdgePath["state"] = "idle";
          if (h === "dead") {
            state = "dead";
          } else if (matchesActiveProvider) {
            state = idx > 0 || firstDead ? "fallback" : "active";
          } else if (isComboActive && firstDead && idx === 1 && h !== "off") {
            state = "fallback";
          } else if (isComboActive && idx === 0 && h !== "off") {
            state = "active";
          }

          next.push({
            key: `${combo.id}-${route.accountId}-${idx}`,
            d: dRoute,
            state,
            animate: (state === "active" || state === "fallback") && animateFlow,
          });
        });
      }
    } else if (directHubEl) {
      const mPos = rel(directHubEl);
      const dx = (mPos.left - cPos.right) * 0.5;
      next.push({
        key: "client-direct-hub",
        d: `M ${cPos.right} ${cPos.cy} C ${cPos.right + dx} ${cPos.cy}, ${mPos.left - dx} ${mPos.cy}, ${mPos.left} ${mPos.cy}`,
        state: activeLog ? "active" : "idle",
        animate: Boolean(activeLog && animateFlow),
      });

      if (visibleAccounts.length > 0) {
        for (const account of visibleAccounts) {
          const provEl = providerEls[account.id];
          if (!provEl) continue;
          const pPos = rel(provEl);
          const rdx = (pPos.left - mPos.right) * 0.5;
          const d = `M ${mPos.right} ${mPos.cy} C ${mPos.right + rdx} ${mPos.cy}, ${pPos.left - rdx} ${pPos.cy}, ${pPos.left} ${pPos.cy}`;
          const isMatch = activeLog?.provider === account.provider;
          const h = healthMap.get(account.id)?.health ?? "off";
          next.push({
            key: `direct-${account.id}`,
            d,
            state: h === "dead" ? "dead" : isMatch ? "active" : "idle",
            animate: isMatch && animateFlow && h !== "dead",
          });
        }
      } else if (noProviderEl) {
        const pPos = rel(noProviderEl);
        const rdx = (pPos.left - mPos.right) * 0.5;
        next.push({
          key: "direct-empty",
          d: `M ${mPos.right} ${mPos.cy} C ${mPos.right + rdx} ${mPos.cy}, ${pPos.left - rdx} ${pPos.cy}, ${pPos.left} ${pPos.cy}`,
          state: "idle",
          animate: false,
        });
      }
    }

    edges = next;
  }

  $effect(() => {
    // Recompute whenever config, selection, or pulse changes
    config;
    activeComboId;
    activeLog;
    livePulse;
    tick().then(() => computeEdges());
  });

  let observer: ResizeObserver | undefined;
  onMount(() => {
    if (stageEl) {
      observer = new ResizeObserver(() => computeEdges());
      observer.observe(stageEl);
    }
    window.addEventListener("resize", computeEdges);
    computeEdges();
  });

  onDestroy(() => {
    observer?.disconnect();
    window.removeEventListener("resize", computeEdges);
  });
</script>

<section class="topology-card" aria-label="Live routing topology">
  <div class="topology-header">
    <div class="topology-title">
      <h2>Routing topology</h2>
      {#if activeLog}
        <span class="topo-trace-meta">
          {activeLog.requestedModel} → {activeLog.provider ?? "—"} ({activeLog.latencyMs}ms)
        </span>
      {/if}
    </div>
    <div class="topology-legend">
      <span><span class="status-dot ok"></span> Healthy</span>
      <span><span class="status-dot warn"></span> Slow / Fallback</span>
      <span><span class="status-dot dead"></span> Cooldown / Dead</span>
    </div>
  </div>

  <div class="topology-stage" bind:this={stageEl}>
    <svg class="topology-svg" aria-hidden="true">
      {#each edges as edge (edge.key)}
        <g>
          <path d={edge.d} class={`topo-edge ${edge.state}`} />
          {#if edge.animate}
            <path d={edge.d} class={`topo-flow${edge.state === "fallback" ? " fallback" : ""}`} />
          {/if}
        </g>
      {/each}
    </svg>

    <div class="topo-col">
      <div class="topo-col-label">Client</div>
      <div class="topo-node active" bind:this={clientEl}>
        <div class="topo-node-head">
          <span class="topo-node-title mono">/v1/chat/completions</span>
          <span class="status-dot accent"></span>
        </div>
        <div class="topo-node-meta">
          <span>{activeKeysCount} active keys</span>
          <span>{config.usageSummary.totalRequests} req</span>
        </div>
      </div>
    </div>

    <div class="topo-col">
      <div class="topo-col-label">Combos ({config.combos.length})</div>
      {#if visibleCombos.length > 0}
        {#each visibleCombos as combo (combo.id)}
          {@const isSelected = combo.id === activeComboId}
          {@const firstDead = combo.routes[0] && healthMap.get(combo.routes[0].accountId)?.health === "dead"}
          <button
            type="button"
            bind:this={comboEls[combo.id]}
            class={`topo-node clickable${isSelected ? " active" : ""}${firstDead ? " fallback" : ""}`}
            onclick={() => { selectedComboId = combo.id; }}
          >
            <div class="topo-node-head">
              <span class="topo-node-title mono">{combo.id}</span>
              <span class={`status-dot ${combo.enabled ? (firstDead ? "warn" : "ok") : ""}`}></span>
            </div>
            <div class="topo-route-pills">
              {#each combo.routes as route, idx (`${route.accountId}-${idx}`)}
                {@const acc = accountMap.get(route.accountId)}
                {@const h = healthMap.get(route.accountId)?.health ?? "off"}
                <span class={`topo-hop${h === "dead" ? " dead" : idx === 0 && h === "ok" ? " active" : ""}`}>
                  {idx + 1}. {acc?.label ?? "Unknown"}
                </span>
              {/each}
            </div>
          </button>
        {/each}
      {:else}
        <div class="topo-node" bind:this={directHubEl}>
          <div class="topo-node-title">Direct prefix routing</div>
          <div class="topo-node-meta">
            <span>&lt;provider&gt;/&lt;model&gt;</span>
            <span>{config.discoveredModels.length} models</span>
          </div>
        </div>
      {/if}
    </div>

    <div class="topo-col">
      <div class="topo-col-label">Providers ({config.accounts.length})</div>
      {#if visibleAccounts.length > 0}
        {#each visibleAccounts as account (account.id)}
          {@const info = healthMap.get(account.id) ?? { health: "off" as ProviderHealth, label: "Disabled" }}
          {@const isServing = activeLog?.provider === account.provider}
          <div
            bind:this={providerEls[account.id]}
            class={`topo-node${info.health === "dead" ? " dead" : isServing ? " active" : ""}`}
          >
            <div class="topo-node-head">
              <span class="topo-node-title">{account.label}</span>
              <span class={`status-dot ${info.health === "off" ? "" : info.health}`}></span>
            </div>
            <div class="topo-node-meta">
              <span>{account.provider}</span>
              <span>{info.label}</span>
            </div>
          </div>
        {/each}
      {:else}
        <div class="topo-node" bind:this={noProviderEl}>
          <div class="topo-node-title">No providers</div>
          <div class="topo-node-meta">Add an account to route</div>
        </div>
      {/if}
    </div>
  </div>

  <div class="topology-footnote">
    <span>
      {#if selectedLog}
        Inspecting request {selectedLog.requestId.slice(0, 8)} ({selectedLog.requestedModel} → {selectedLog.upstreamModel ?? "—"})
      {:else}
        Click a combo or log row to trace its route
      {/if}
    </span>
    <span class="mono">
      {config.recentLogs.length ? `Derived from ${config.recentLogs.length} recent logs` : "Awaiting traffic"}
    </span>
  </div>
</section>
