<script lang="ts">
  import { onDestroy, onMount, tick } from "svelte";
  import type { AdminConfig, UsageLogEntry } from "../../src/admin/contracts";
  import type { AccountTestResult } from "./api";
  import { formatLatency, getProviderHealth, type ProviderHealth } from "./health";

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

  let edges = $state<EdgePath[]>([]);
  let svgWidth = $state(0);
  let svgHeight = $state(0);

  let activeLog = $derived(selectedLog ?? config.recentLogs[0] ?? null);

  let accountMap = $derived(new Map(config.accounts.map((a) => [a.id, a])));
  let healthMap = $derived(
    new Map(
      config.accounts.map((a) => [a.id, getProviderHealth(a, testResults[a.id], config.recentLogs)]),
    ),
  );

  // Single traced path derived strictly from activeLog so header, highlighted node, and bright line always match.
  let tracedCombo = $derived(
    activeLog ? config.combos.find((c) => c.id === activeLog.requestedModel) ?? null : null,
  );
  let tracedRouteMatch = $derived.by(() => {
    if (!activeLog) return { accountId: null as string | null, isFallback: false };
    if (tracedCombo) {
      const exactIdx = tracedCombo.routes.findIndex((r) => activeLog.accountId
        ? r.accountId === activeLog.accountId
        : accountMap.get(r.accountId)?.provider === activeLog.provider && r.upstreamModel === activeLog.upstreamModel,
      );
      const idx = exactIdx >= 0
        ? exactIdx
        : tracedCombo.routes.findIndex((r) => accountMap.get(r.accountId)?.provider === activeLog.provider);
      if (idx >= 0) {
        return { accountId: tracedCombo.routes[idx]!.accountId, isFallback: idx > 0 };
      }
      return { accountId: null, isFallback: false };
    }
    const directAcc = activeLog.accountId ? accountMap.get(activeLog.accountId) : config.accounts.find((a) => a.provider === activeLog.provider);
    return { accountId: directAcc?.id ?? null, isFallback: false };
  });
  let tracedAccountId = $derived(tracedRouteMatch.accountId);
  let tracedEdgeState = $derived<EdgePath["state"]>(
    !activeLog
      ? "idle"
      : activeLog.httpStatus >= 400
        ? "dead"
        : tracedRouteMatch.isFallback
          ? "fallback"
          : "active",
  );

  let visibleCombos = $derived.by(() => {
    const base = config.combos.slice(0, 4);
    if (tracedCombo && !base.some((c) => c.id === tracedCombo.id)) {
      return [...base.slice(0, 3), tracedCombo];
    }
    return base;
  });
  let visibleAccounts = $derived.by(() => {
    const base = config.accounts.slice(0, 6);
    if (tracedAccountId && !base.some((a) => a.id === tracedAccountId)) {
      const target = accountMap.get(tracedAccountId);
      if (target) return [...base.slice(0, 5), target];
    }
    return base;
  });
  let activeKeysCount = $derived(
    config.keys.filter(
      (k) => k.revokedAt === null && (k.expiresAt === null || k.expiresAt * 1000 > Date.now()),
    ).length,
  );

  function bezier(x1: number, y1: number, x2: number, y2: number) {
    const dx = (x2 - x1) * 0.5;
    return `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
  }

  function computeEdges() {
    if (!stageEl || !clientEl) return;
    const stageRect = stageEl.getBoundingClientRect();
    const scrollLeft = stageEl.scrollLeft;
    const scrollTop = stageEl.scrollTop;
    svgWidth = stageEl.clientWidth;
    svgHeight = stageEl.clientHeight;

    const rel = (el: HTMLElement) => {
      const r = el.getBoundingClientRect();
      return {
        left: r.left - stageRect.left + scrollLeft,
        right: r.right - stageRect.left + scrollLeft,
        cy: r.top - stageRect.top + scrollTop + r.height / 2,
      };
    };

    const cPos = rel(clientEl);
    const next: EdgePath[] = [];
    const animateFlow = Boolean(livePulse);

    if (visibleCombos.length > 0) {
      for (const combo of visibleCombos) {
        const comboEl = comboEls[combo.id];
        if (!comboEl) continue;
        const mPos = rel(comboEl);
        const isTracedCombo = tracedCombo?.id === combo.id;

        next.push({
          key: `client-${combo.id}`,
          d: bezier(cPos.right, cPos.cy, mPos.left, mPos.cy),
          state: isTracedCombo ? tracedEdgeState : "idle",
          animate: isTracedCombo && animateFlow && tracedEdgeState !== "dead",
        });

        combo.routes.forEach((route, idx) => {
          const provEl = providerEls[route.accountId];
          if (!provEl) return;
          const pPos = rel(provEl);
          const isTracedEdge = isTracedCombo && tracedAccountId === route.accountId;

          next.push({
            key: `${combo.id}-${route.accountId}-${idx}`,
            d: bezier(mPos.right, mPos.cy, pPos.left, pPos.cy),
            state: isTracedEdge ? tracedEdgeState : "idle",
            animate: isTracedEdge && animateFlow && tracedEdgeState !== "dead",
          });
        });
      }

      // Direct route (not via a combo): draw straight from Client to that provider
      if (activeLog && !tracedCombo && tracedAccountId) {
        const provEl = providerEls[tracedAccountId];
        if (provEl) {
          const pPos = rel(provEl);
          next.push({
            key: `direct-trace-${tracedAccountId}`,
            d: bezier(cPos.right, cPos.cy, pPos.left, pPos.cy),
            state: tracedEdgeState,
            animate: animateFlow && tracedEdgeState !== "dead",
          });
        }
      }
    } else if (directHubEl) {
      if (visibleAccounts.length > 0) {
        for (const account of visibleAccounts) {
          const provEl = providerEls[account.id];
          if (!provEl) continue;
          const pPos = rel(provEl);
          const isTracedDirect = Boolean(activeLog && !tracedCombo && tracedAccountId === account.id);
          next.push({
            key: `direct-${account.id}`,
            d: bezier(cPos.right, cPos.cy, pPos.left, pPos.cy),
            state: isTracedDirect ? tracedEdgeState : "idle",
            animate: isTracedDirect && animateFlow && tracedEdgeState !== "dead",
          });
        }
      } else if (noProviderEl) {
        const pPos = rel(noProviderEl);
        next.push({
          key: "direct-empty",
          d: bezier(cPos.right, cPos.cy, pPos.left, pPos.cy),
          state: "idle",
          animate: false,
        });
      }
    }

    edges = next;
  }

  $effect(() => {
    config;
    activeLog;
    tracedCombo;
    tracedAccountId;
    livePulse;
    tick().then(() => requestAnimationFrame(() => computeEdges()));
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
          {activeLog.requestedModel} → {activeLog.provider ?? "—"} ({formatLatency(activeLog.latencyMs)})
        </span>
      {/if}
    </div>
    <div class="topology-legend">
      <span><span class="status-dot ok"></span> Healthy</span>
      <span><span class="status-dot warn"></span> Slow / Fallback</span>
      <span><span class="status-dot dead"></span> Cooldown / Dead</span>
    </div>
  </div>

  <div class="topology-stage" bind:this={stageEl} onscroll={computeEdges}>
    <svg class="topology-svg" width={svgWidth} height={svgHeight} aria-hidden="true">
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
      <div class={`topo-node${activeLog ? " active" : ""}`} bind:this={clientEl}>
        <div class="topo-node-head">
          <span class="topo-node-title">Anyrouter Gateway</span>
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
          {@const isTraced = tracedCombo?.id === combo.id}
          {@const isFallback = isTraced && tracedEdgeState === "fallback"}
          <div
            bind:this={comboEls[combo.id]}
            class={`topo-node${isTraced ? (isFallback ? " fallback" : " active") : ""}`}
          >
            <div class="topo-node-head">
              <span class="topo-node-title mono">{combo.id}</span>
              <span class={`status-dot ${combo.enabled ? (isFallback ? "warn" : "ok") : ""}`}></span>
            </div>
            <div class="topo-route-pills">
              {#each combo.routes as route, idx (`${route.accountId}-${idx}`)}
                {@const acc = accountMap.get(route.accountId)}
                {@const h = healthMap.get(route.accountId)?.health ?? "off"}
                {@const isActiveHop = isTraced && tracedAccountId === route.accountId}
                <span class={`topo-hop${h === "dead" ? " dead" : isActiveHop ? " active" : ""}`}>
                  {idx + 1}. {acc?.label ?? "Unknown"}
                </span>
              {/each}
            </div>
          </div>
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
          {@const isTraced = tracedAccountId === account.id}
          <div
            bind:this={providerEls[account.id]}
            class={`topo-node${info.health === "dead" ? " dead" : isTraced ? (tracedEdgeState === "fallback" ? " fallback" : " active") : ""}`}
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
        Select a log row below to trace a request
      {/if}
    </span>
    <span class="mono">
      {config.recentLogs.length ? `Derived from ${config.recentLogs.length} recent logs` : "Awaiting traffic"}
    </span>
  </div>
</section>
