<script lang="ts">
  import { onDestroy, onMount } from "svelte";
  import type { AdminConfig } from "../../src/admin/contracts";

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
    if (!selectedToken) return topology.combos[0] ?? "auto-free";
    return Object.entries(selectedToken.comboCounts).sort((a, b) => b[1] - a[1])[0]?.[0] ?? topology.combos[0] ?? "auto-free";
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
    clock = setInterval(() => {
      nowMs = Date.now();
    }, 1000);
  });

  onDestroy(() => {
    if (clock) clearInterval(clock);
  });

  $effect(() => {
    if (sel >= visibleTokens.length) sel = -1;
  });
</script>

<section class="topology-card" aria-label="Live routing topology">
  <div class="topology-panel">
    <svg
      bind:this={svgEl}
      class="topology-svg"
      style="overflow:visible;touch-action:none;user-select:none"
      viewBox={`0 0 660 ${viewHeight}`}
      width="100%"
      role="img"
      aria-label="Routing topology"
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
        {@const ix = 288 + hdx}
        {@const ox = 372 + hdx}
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
          <text x="148" y={y + 4} text-anchor="end" fill={color}>{token.totalRequests}</text>
        </g>
      {/each}

      {#if hiddenTokenCount > 0}
        {@const y = tokenY(visibleTokens.length)}
        <g opacity="0.7">
          <rect y={y - 11} width="158" height="22" rx="11" fill="var(--node)" />
          <text x="22" y={y + 4} class="topology-muted">+{hiddenTokenCount} lainnya</text>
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
          <text x="650" y={y + 4} text-anchor="end" class="topology-muted">{cool ? `cd ${cooldownSeconds(provider)}s` : req ? `${req} req` : "idle"}</text>
        </g>
      {/each}

      <g data-k="hub" transform={`translate(${at("hub")[0]} ${at("hub")[1]})`} class="topology-node-g">
        <circle cx="330" cy={centerY} r="34" fill="var(--bg)" stroke="var(--bad-dot)" stroke-width="4" />
        <circle cx="330" cy={centerY} r="34" fill="none" stroke="var(--ok-ring)" stroke-width="4" pathLength="100" stroke-dasharray={`${overallRate} 100`} transform={`rotate(-90 330 ${centerY})`} />
        <circle cx="330" cy={centerY} r="42" fill="none" stroke="var(--c1)" stroke-opacity="0.6" stroke-dasharray="14 18 4 18">
          {#if !still}
            <animateTransform attributeName="transform" type="rotate" from={`0 330 ${centerY}`} to={`360 330 ${centerY}`} dur="8s" repeatCount="indefinite" />
          {/if}
        </circle>
        <text x="330" y={centerY} text-anchor="middle" class="topology-rate">{overallRate}%</text>
        <text x="330" y={centerY + 14} text-anchor="middle" class="topology-muted">sukses</text>
        <text x="330" y={viewHeight - 9} text-anchor="middle" class="topology-muted">{clipLabel(selectedCombo, 24)}</text>
      </g>
    </svg>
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
    font-size: 11px;
    fill: var(--ink);
  }

  .topology-svg .topology-muted {
    fill: var(--mute);
  }

  .topology-svg .topology-rate {
    font-size: 16px;
  }

  .topology-token,
  .topology-node-g {
    cursor: grab;
    touch-action: none;
  }
</style>
