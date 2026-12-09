<script lang="ts">
  import { onDestroy, onMount } from "svelte";
  import type { AdminConfig } from "../../src/admin/contracts";
  import { formatLatency, formatNumber } from "./locale";
  import { getProviderHealth, providerLabels } from "./health";
  import * as m from "./paraglide/messages.js";

  interface Props {
    config: AdminConfig;
  }

  let { config }: Props = $props();

  const TOKEN_COLORS = ["var(--c1)", "var(--c2)", "var(--c3)", "var(--c4)", "var(--c5)"];
  const MAX_VISIBLE_TOKENS = 5;

  let sel = $state(-1);
  let nowMs = $state(Date.now());
  let still = $state(false);
  let svgEl = $state<SVGSVGElement | null>(null);

  type Vec = [number, number];
  let pos = $state<Record<string, Vec>>({});
  let drag = $state<{
    k: string;
    i?: number;
    p: { x: number; y: number };
    from: Vec;
    moved: boolean;
  } | null>(null);

  let topology = $derived(config.topology ?? {
    tokens: [],
    providers: config.accounts.map((account) => ({
      provider: account.provider,
      label: account.label || account.provider,
      requestCount: 0,
      cooldownUntilMs: account.cooldownUntilMs && account.cooldownUntilMs > Date.now() ? account.cooldownUntilMs : null,
    })),
    totalRequests: 0,
    successRate: 100,
    combos: config.combos.map((combo) => combo.id),
  });

  let visibleTokens = $derived.by(() => {
    const tokens = [...topology.tokens].sort((a, b) => b.totalRequests - a.totalRequests);
    if (sel >= 0 && sel < tokens.length) {
      const selected = tokens[sel]!;
      const rest = tokens.filter((_, index) => index !== sel);
      return [selected, ...rest.slice(0, MAX_VISIBLE_TOKENS - 1)];
    }
    return tokens.slice(0, MAX_VISIBLE_TOKENS);
  });
  let hiddenTokenCount = $derived(Math.max(0, topology.tokens.length - visibleTokens.length));
  let providers = $derived(topology.providers);
  let providerIndex = $derived(new Map(providers.map((provider, index) => [provider.provider, index])));
  let selectedToken = $derived(sel >= 0 ? visibleTokens[sel] ?? null : null);
  let overallRate = $derived.by(() => {
    if (selectedToken) return selectedToken.successRate;
    if (topology.tokens.length) {
      const total = topology.tokens.reduce((sum, token) => sum + token.totalRequests, 0);
      const success = topology.tokens.reduce((sum, token) => sum + (token.totalRequests * token.successRate) / 100, 0);
      return total ? Math.round((success / total) * 100) : 100;
    }
    return topology.successRate ?? 100;
  });
  let selectedCombo = $derived.by(() => {
    if (!selectedToken) return topology.combos[0] ?? null;
    return Object.entries(selectedToken.comboCounts).sort((a, b) => b[1] - a[1])[0]?.[0] ?? topology.combos[0] ?? null;
  });

  let viewHeight = $derived.by(() => {
    const tokenRows = Math.max(1, visibleTokens.length + (hiddenTokenCount > 0 ? 1 : 0));
    const providerRows = Math.max(1, providers.length);
    const tokenBottom = 32 + (tokenRows - 1) * 34;
    const providerBottom = 14 + (providerRows - 1) * 26;
    return Math.max(134, tokenBottom + 59, providerBottom + 24);
  });
  let centerY = $derived(Math.max(66, viewHeight - 68));

  function tokenY(index: number) {
    return 32 + index * 34;
  }

  function providerY(index: number) {
    return 14 + index * 26;
  }

  function providerRequests(provider: string) {
    if (selectedToken) return selectedToken.providerCounts[provider] ?? 0;
    return providers.find((item) => item.provider === provider)?.requestCount ?? 0;
  }

  function providerColor(provider: string) {
    const linked = visibleTokens.find((token) => (token.providerCounts[provider] ?? 0) > 0 && (!selectedToken || token.keyId === selectedToken.keyId));
    if (linked) return TOKEN_COLORS[visibleTokens.indexOf(linked) % TOKEN_COLORS.length];
    return "var(--dot-idle)";
  }

  function clipLabel(value: string, maxChars: number) {
    const label = value.trim();
    return label.length > maxChars ? `${label.slice(0, Math.max(0, maxChars - 1))}…` : label;
  }

  function cooldownSeconds(provider: { cooldownUntilMs: number | null }) {
    if (!provider.cooldownUntilMs) return 0;
    return Math.max(0, Math.ceil((provider.cooldownUntilMs - nowMs) / 1000));
  }

  type ProviderStatus = "ok" | "warn" | "dead" | "off" | "idle";

  function providerStatus(provider: TopologyProviderShape): ProviderStatus {
    if (cooldownSeconds(provider) > 0) return "dead";
    const account = config.accounts.find((item) => item.provider === provider.provider && item.label === provider.label);
    if (account && !account.enabled) return "off";
    if (account && account.credentialSource === "missing") return "dead";
    const health = account ? getProviderHealth(account, undefined, config.recentLogs) : null;
    if (health && health.health !== "ok") return health.health;
    if (providerRequests(provider.provider) > 0) return "ok";
    return "idle";
  }

  function statusLabel(status: ProviderStatus): string {
    if (status === "dead") return m.topology_legend_cooldown();
    if (status === "warn") return m.topology_legend_degraded();
    if (status === "ok") return m.topology_legend_healthy();
    return m.topology_legend_idle();
  }

  function statusPill(provider: TopologyProviderShape): string {
    const sec = cooldownSeconds(provider);
    if (sec > 0) return m.topology_cooldown({ seconds: sec });
    const req = providerRequests(provider.provider);
    if (req) return m.topology_req({ count: formatNumber(req) });
    return m.topology_idle();
  }

  type TopologyProviderShape = { provider: string; label: string; requestCount: number; cooldownUntilMs: number | null };

  let expanded = $state<string | null>(null);

  function providerAccount(provider: TopologyProviderShape) {
    return config.accounts.find((item) => item.provider === provider.provider && item.label === provider.label)
      ?? config.accounts.find((item) => item.provider === provider.provider);
  }

  function providerLatency(provider: TopologyProviderShape): string | null {
    const account = providerAccount(provider);
    const metric = account ? config.providerMetrics?.[account.id] : undefined;
    if (metric && metric.sampleCount > 0) return formatLatency(metric.avgLatencyMs);
    const log = account
      ? config.recentLogs.find((entry) => entry.accountId !== undefined ? entry.accountId === account.id : entry.provider === provider.provider)
      : config.recentLogs.find((entry) => entry.provider === provider.provider);
    return log ? formatLatency(log.latencyMs) : null;
  }

  function providerLastError(provider: TopologyProviderShape): string | null {
    const account = providerAccount(provider);
    const log = config.recentLogs.find((entry) =>
      (account && entry.accountId !== undefined ? entry.accountId === account.id : entry.provider === provider.provider)
      && entry.httpStatus >= 400);
    if (!log) return null;
    const code = log.errorCode?.trim();
    return code ? `HTTP ${log.httpStatus} ${code}` : `HTTP ${log.httpStatus}`;
  }

  function toggleExpanded(providerName: string) {
    expanded = expanded === providerName ? null : providerName;
  }

  function toggleToken(index: number) {
    sel = sel === index ? -1 : index;
  }

  function at(key: string): Vec {
    return pos[key] ?? [0, 0];
  }

  function svgPoint(event: PointerEvent) {
    if (!svgEl) return null;
    const ctm = svgEl.getScreenCTM();
    if (!ctm) return null;
    return new DOMPoint(event.clientX, event.clientY).matrixTransform(ctm.inverse());
  }

  function onPointerDown(event: PointerEvent) {
    const target = event.target as Element | null;
    const node = target?.closest?.("g[data-k]") as SVGGElement | null;
    if (!node) return;
    const point = svgPoint(event);
    if (!point) return;
    const key = node.dataset.k;
    if (!key) return;
    const index = node.dataset.i === undefined ? undefined : Number(node.dataset.i);
    drag = {
      k: key,
      ...(index !== undefined && Number.isFinite(index) ? { i: index } : {}),
      p: { x: point.x, y: point.y },
      from: [...at(key)] as Vec,
      moved: false,
    };
    svgEl?.setPointerCapture(event.pointerId);
  }

  function onPointerMove(event: PointerEvent) {
    if (!drag) return;
    const point = svgPoint(event);
    if (!point) return;
    const dx = point.x - drag.p.x;
    const dy = point.y - drag.p.y;
    if (!drag.moved && Math.hypot(dx, dy) < 4) return;
    drag.moved = true;
    pos = {
      ...pos,
      [drag.k]: [drag.from[0] + dx, drag.from[1] + dy],
    };
  }

  function onPointerUp() {
    if (!drag) return;
    if (drag.moved) {
      try {
        localStorage.setItem("topo-pos", JSON.stringify(pos));
      } catch {
        // Storage can be unavailable in this browser context.
      }
    } else if (drag.i !== undefined) {
      toggleToken(drag.i);
    }
    drag = null;
  }

  function onPointerCancel() {
    drag = null;
  }

  function onDblClick() {
    pos = {};
    drag = null;
    try {
      localStorage.removeItem("topo-pos");
    } catch {
      // Storage can be unavailable in this browser context.
    }
  }

  let clock: ReturnType<typeof setInterval> | undefined;
  let isNarrow = $state(false);
  let mq: MediaQueryList | undefined;

  function onMediaChange(event: MediaQueryListEvent) {
    isNarrow = event.matches;
  }

  onMount(() => {
    try {
      const saved = JSON.parse(localStorage.getItem("topo-pos") ?? "{}") as Record<string, Vec>;
      if (saved && typeof saved === "object") {
        const clean: Record<string, Vec> = {};
        for (const [key, value] of Object.entries(saved)) {
          if (Array.isArray(value) && value.length === 2 && value.every((n) => typeof n === "number" && Number.isFinite(n))) {
            clean[key] = [value[0]!, value[1]!];
          }
        }
        pos = clean;
      }
    } catch {
      pos = {};
    }
    still = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    mq = window.matchMedia("(max-width: 639px)");
    isNarrow = mq.matches;
    mq.addEventListener("change", onMediaChange);
    clock = setInterval(() => {
      nowMs = Date.now();
    }, 1000);
  });

  onDestroy(() => {
    if (clock) clearInterval(clock);
    mq?.removeEventListener("change", onMediaChange);
  });

  $effect(() => {
    if (sel >= visibleTokens.length) sel = -1;
    if (expanded !== null && !providers.some((provider) => provider.provider === expanded)) expanded = null;
  });
</script>

<section class="topology-card" aria-label={m.topology_aria()}>
  {#if isNarrow}
    <div class="topo-mobile">
      <div class="topo-hub">
        <div class="topo-ring" style={`--rate:${overallRate}`}>
          <span class="topo-pct">{formatNumber(overallRate)}%</span>
          <span class="topo-sub">{m.topology_success()}</span>
        </div>
        {#if selectedCombo}<div class="topo-combo" title={selectedCombo}>{selectedCombo}</div>{/if}
      </div>
      <div class="topo-link" aria-hidden="true"></div>
      <ul class="topo-rows">
        {#each providers as provider (provider.provider)}
          {@const st = providerStatus(provider)}
          {@const isOpen = expanded === provider.provider}
          {@const latency = providerLatency(provider)}
          {@const lastError = providerLastError(provider)}
          <li class="topo-row">
            <button
              type="button"
              class="topo-row-btn"
              aria-expanded={isOpen}
              aria-label={`${providerLabels[provider.provider] ?? provider.provider}, ${statusLabel(st)}`}
              onclick={() => toggleExpanded(provider.provider)}
            >
              <span class={`topo-dot dot-${st}`} aria-hidden="true"></span>
              <span class="topo-name" title={provider.provider}>{providerLabels[provider.provider] ?? provider.provider}</span>
              <span class={`topo-pill pill-${st}`}>{statusPill(provider)}</span>
            </button>
            {#if isOpen}
              <div class="topo-detail">
                <p class="topo-detail-name">{provider.provider}{provider.label && provider.label !== provider.provider ? ` · ${provider.label}` : ""}</p>
                {#if latency}<p>{m.topology_latency({ latency })}</p>{/if}
                <p>{lastError ? m.topology_last_error({ error: lastError }) : m.topology_no_error()}</p>
              </div>
            {/if}
          </li>
        {/each}
      </ul>
    </div>
  {:else}
  <div class="topology-panel">
    <svg
      bind:this={svgEl}
      class="topology-svg"
      style="overflow:visible;touch-action:none;user-select:none"
      viewBox={`0 0 660 ${viewHeight}`}
      width="100%"
      role="img"
      aria-label={m.topology_aria_svg()}
      onpointerdown={onPointerDown}
      onpointermove={onPointerMove}
      onpointerup={onPointerUp}
      onpointercancel={onPointerCancel}
      ondblclick={onDblClick}
    >
      {#each visibleTokens as token, i (token.keyId)}
        {@const on = sel < 0 || sel === i}
        {@const color = TOKEN_COLORS[i % TOKEN_COLORS.length]}
        {@const y = tokenY(i)}
        {@const [tdx, tdy] = at(`t:${token.keyName}`)}
        {@const [hdx, hdy] = at("hub")}
        {@const x1 = 158 + tdx}
        {@const y1 = y + tdy}
        {@const ix = 296 + hdx}
        {@const ox = 364 + hdx}
        {@const cy = centerY + hdy}
        {@const mid = (x1 + ix) / 2}
        {@const firstLeg = `M${x1} ${y1}C${mid} ${y1} ${mid} ${cy} ${ix} ${cy}`}
        <path d={firstLeg} fill="none" stroke={color} stroke-opacity={on ? 0.55 : 0.07} stroke-width="1.4" />
        {#each Object.entries(token.providerCounts) as [provider, count] (provider)}
          {@const j = providerIndex.get(provider)}
          {#if j !== undefined}
            {@const [pdx, pdy] = at(`p:${provider}`)}
            {@const x2 = 500 + pdx}
            {@const py = providerY(j) + pdy}
            {@const mm = (ox + x2) / 2}
            {@const secondLeg = `C${mm} ${cy} ${mm} ${py} ${x2} ${py}`}
            <path d={`M${ox} ${cy}${secondLeg}`} fill="none" stroke={color} stroke-opacity={on ? 0.55 : 0.07} stroke-width="1.4" />
            {#if on && !still}
              {#each Array.from({ length: Math.min(3, Math.ceil(count / 3)) }, (_, k) => k) as k (k)}
                <circle r="2.5" fill={color}>
                  <animateMotion path={`${firstLeg}L${ox} ${cy}${secondLeg}`} dur="2.4s" begin={`-${k * 0.8 + i * 0.3}s`} repeatCount="indefinite" />
                </circle>
              {/each}
            {/if}
          {/if}
        {/each}
      {/each}

      {#each visibleTokens as token, i (token.keyId)}
        {@const on = sel < 0 || sel === i}
        {@const color = TOKEN_COLORS[i % TOKEN_COLORS.length]}
        {@const y = tokenY(i)}
        {@const [dx, dy] = at(`t:${token.keyName}`)}
        <g data-k={`t:${token.keyName}`} data-i={i} transform={`translate(${dx} ${dy})`} class="topology-token" opacity={on ? 1 : 0.35}>
          <rect y={y - 11} width="158" height="22" rx="11" fill="var(--node)" />
          <circle cx="12" cy={y} r="3" fill={color} />
          <text x="22" y={y + 4}>{clipLabel(token.keyName, 14)}</text>
          <text x="148" y={y + 4} text-anchor="end" fill={color}>{formatNumber(token.totalRequests)}</text>
        </g>
      {/each}

      {#if hiddenTokenCount > 0}
        {@const y = tokenY(visibleTokens.length)}
        <g opacity="0.7">
          <rect y={y - 11} width="158" height="22" rx="11" fill="var(--node)" />
          <text x="22" y={y + 4} class="topology-muted">{m.topology_more_others({ count: formatNumber(hiddenTokenCount) })}</text>
        </g>
      {/if}

      {#each providers as provider, j (provider.provider)}
        {@const y = providerY(j)}
        {@const cool = cooldownSeconds(provider) > 0}
        {@const req = providerRequests(provider.provider)}
        {@const linked = visibleTokens.some((token) => (token.providerCounts[provider.provider] ?? 0) > 0)}
        {@const [dx, dy] = at(`p:${provider.provider}`)}
        <g data-k={`p:${provider.provider}`} transform={`translate(${dx} ${dy})`} class="topology-node-g">
          <rect x="500" y={y - 10} width="160" height="20" rx="10" fill={cool ? "var(--bad)" : "var(--node)"} />
          <circle cx="512" cy={y} r="3" fill={cool ? "var(--bad-dot)" : providerColor(provider.provider)} />
          <text x="522" y={y + 4} class={!selectedToken && linked || selectedToken && (selectedToken.providerCounts[provider.provider] ?? 0) > 0 ? "" : "topology-muted"}>{clipLabel(provider.provider, 16)}</text>
          <text x="650" y={y + 4} text-anchor="end" class="topology-muted">{cool ? m.topology_cooldown({ seconds: cooldownSeconds(provider) }) : req ? m.topology_req({ count: formatNumber(req) }) : m.topology_idle()}</text>
        </g>
      {/each}

      <g data-k="hub" transform={`translate(${at("hub")[0]} ${at("hub")[1]})`} class="topology-node-g">
        <circle cx="330" cy={centerY} r="34" fill="var(--bg)" stroke="var(--bad-dot)" stroke-width="2" />
        <circle cx="330" cy={centerY} r="34" fill="none" stroke="var(--ok-ring)" stroke-width="2" pathLength="100" stroke-dasharray={`${overallRate} 100`} transform={`rotate(-90 330 ${centerY})`} />
        <text x="330" y={centerY} text-anchor="middle" class="topology-rate">{formatNumber(overallRate)}%</text>
        <text x="330" y={centerY + 14} text-anchor="middle" class="topology-muted">{m.topology_success()}</text>
        {#if selectedCombo}<text x="330" y={viewHeight - 9} text-anchor="middle" class="topology-muted">{clipLabel(selectedCombo, 24)}</text>{/if}
      </g>
    </svg>
  </div>
  {/if}
  <div class="topology-legend" aria-hidden="true">
    <span class="legend-item"><span class="legend-dot dot-ok"></span>{m.topology_legend_healthy()}</span>
    <span class="legend-item"><span class="legend-dot dot-warn"></span>{m.topology_legend_degraded()}</span>
    <span class="legend-item"><span class="legend-dot dot-dead"></span>{m.topology_legend_cooldown()}</span>
    <span class="legend-item"><span class="legend-dot dot-idle"></span>{m.topology_legend_idle()}</span>
  </div>
</section>

<style>
  .topology-card {
    --bg: var(--surface);
    --node: var(--surface-raised);
    --bad: var(--danger-bg);
    --ink: var(--ink);
    --mute: var(--muted);
    --line: var(--line);
    --c1: light-dark(#0f6e56, #5dcaa5);
    --c2: light-dark(#534ab7, #afa9ec);
    --c3: light-dark(#854f0b, #ef9f27);
    --c4: light-dark(#075985, #7dd3fc);
    --c5: light-dark(#9d174d, #f9a8d4);
    --bad-dot: light-dark(#e24b4a, #e24b4a);
    --ok-ring: light-dark(#1d9e75, #1d9e75);
    --dot-idle: light-dark(#5f5e5a, #5f5e5a);

    box-sizing: border-box;
    min-inline-size: 0;
    background: var(--bg);
    border: 1px solid var(--line);
    border-radius: 12px;
    padding: 10px 14px;
    overflow: hidden;
  }

  :global(:root[data-theme="dark"]) .topology-card {
    --bg: #101312;
    --node: #1b201e;
    --bad: #3a1717;
    --ink: #f1efe8;
    --mute: #888780;
    --line: #1b201e;
    --c1: #5dcaa5;
    --c2: #afa9ec;
    --c3: #ef9f27;
    --c4: #7dd3fc;
    --c5: #f9a8d4;
  }

  .topology-panel {
    max-inline-size: 760px;
    margin-inline: auto;
  }

  .topology-svg {
    display: block;
    inline-size: 100%;
    block-size: auto;
    max-inline-size: 760px;
    margin-inline: auto;
  }

  .topology-svg text {
    font-family: ui-monospace, Menlo, Consolas, monospace;
    font-size: 12px;
    fill: var(--ink);
  }

  .topology-svg .topology-muted {
    fill: var(--mute);
  }

  .topology-svg .topology-rate {
    font-size: 18px;
  }

  .topology-token,
  .topology-node-g {
    cursor: grab;
    touch-action: none;
  }

  .topology-legend {
    display: flex;
    flex-wrap: wrap;
    gap: 8px 16px;
    justify-content: center;
    margin-block-start: 12px;
    font-family: var(--font-mono);
    font-size: 12px;
    color: var(--mute);
  }

  .legend-item {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    white-space: nowrap;
  }

  .legend-dot,
  .topo-dot {
    inline-size: 8px;
    block-size: 8px;
    border-radius: 50%;
    flex-shrink: 0;
  }

  .dot-ok { background: var(--ok); }
  .dot-warn { background: var(--warn); }
  .dot-dead { background: var(--danger); }
  .dot-idle,
  .dot-off { background: var(--muted); }

  .topo-mobile {
    display: flex;
    flex-direction: column;
    align-items: stretch;
    gap: 0;
    min-inline-size: 0;
    max-inline-size: 100%;
  }

  .topo-hub {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 8px;
    padding-block-start: 8px;
    min-inline-size: 0;
    max-inline-size: 100%;
  }

  .topo-ring {
    position: relative;
    inline-size: 96px;
    block-size: 96px;
    border-radius: 50%;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 2px;
    background:
      conic-gradient(var(--ok) calc(var(--rate) * 1%), var(--line) 0);
  }

  .topo-ring::before {
    content: "";
    position: absolute;
    inset: 3px;
    border-radius: 50%;
    background: var(--bg);
  }

  .topo-pct,
  .topo-sub {
    position: relative;
    z-index: 1;
    font-family: var(--font-mono);
    font-variant-numeric: tabular-nums;
    color: var(--ink);
    line-height: 1.2;
    text-align: center;
  }

  .topo-pct {
    font-size: 22px;
    font-weight: 700;
  }

  .topo-sub {
    font-size: 12px;
    color: var(--secondary);
  }

  .topo-combo {
    font-family: var(--font-mono);
    font-size: 14px;
    font-weight: 600;
    color: var(--ink);
    max-inline-size: 100%;
    min-inline-size: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .topo-link {
    inline-size: 2px;
    block-size: 20px;
    margin-inline: auto;
    background: var(--secondary);
    opacity: 0.45;
  }

  .topo-rows {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 6px;
    min-inline-size: 0;
  }

  .topo-row {
    min-inline-size: 0;
    background: var(--node);
    border: 1px solid var(--line);
    border-radius: 10px;
    overflow: hidden;
  }

  .topo-row-btn {
    box-sizing: border-box;
    display: flex;
    align-items: center;
    gap: 8px;
    inline-size: 100%;
    min-inline-size: 0;
    min-block-size: 48px;
    padding: 8px 12px;
    background: none;
    border: 0;
    color: inherit;
    text-align: start;
    cursor: pointer;
  }

  .topo-name {
    flex: 1 1 0;
    min-inline-size: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: 14px;
    font-weight: 500;
    color: var(--ink);
  }

  .topo-pill {
    flex: 0 0 auto;
    max-inline-size: 100%;
    white-space: nowrap;
    font-family: var(--font-mono);
    font-size: 12px;
    font-variant-numeric: tabular-nums;
    color: var(--secondary);
    background: var(--bg);
    border: 1px solid var(--line);
    border-radius: 999px;
    padding: 2px 10px;
    line-height: 1.5;
  }

  .pill-ok {
    color: var(--accent-pale-ink);
    background: var(--ok-pale);
  }

  .pill-warn {
    color: var(--warn-pale-ink);
    background: var(--warn-pale);
  }

  .pill-dead,
  .pill-off {
    color: var(--danger-bg-ink);
    background: var(--danger-bg);
  }

  .pill-idle {
    color: var(--secondary);
    background: var(--bg);
  }

  .topo-detail {
    padding: 4px 12px 12px 28px;
    font-size: 12px;
    line-height: 1.5;
    color: var(--secondary);
    overflow-wrap: anywhere;
  }

  .topo-detail p {
    margin: 0;
  }

  .topo-detail-name {
    font-weight: 600;
    color: var(--ink);
    overflow-wrap: anywhere;
  }
</style>
