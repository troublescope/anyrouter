<script lang="ts">
  import * as m from "./paraglide/messages.js";

  interface Props {
    id: string;
    value: string;
    options: string[];
    placeholder?: string;
    onChange: (value: string) => void;
  }

  let { id, value, options, placeholder = m.model_combobox_placeholder(), onChange }: Props = $props();

  let open = $state(false);
  let activeIndex = $state(0);

  let filtered = $derived.by(() => {
    const q = value.trim().toLowerCase();
    const list = q ? options.filter((opt) => opt.toLowerCase().includes(q)) : options;
    return list.slice(0, 60);
  });

  function pick(next: string) {
    onChange(next);
    open = false;
  }

  function onKeyDown(event: KeyboardEvent) {
    if (!open && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
      open = true;
      activeIndex = 0;
      return;
    }
    if (!open) return;
    if (event.key === "Escape") {
      event.preventDefault();
      open = false;
    } else if (event.key === "ArrowDown") {
      event.preventDefault();
      activeIndex = filtered.length ? (activeIndex + 1) % filtered.length : 0;
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      activeIndex = filtered.length ? (activeIndex - 1 + filtered.length) % filtered.length : 0;
    } else if (event.key === "Enter" && filtered[activeIndex]) {
      event.preventDefault();
      pick(filtered[activeIndex]!);
    }
  }
</script>

<div class="combobox">
  <input
    {id}
    type="text"
    role="combobox"
    aria-expanded={open}
    aria-controls={`${id}-listbox`}
    aria-autocomplete="list"
    autocomplete="off"
    {value}
    {placeholder}
    required
    onfocus={() => { open = true; activeIndex = 0; }}
    onblur={() => { setTimeout(() => { open = false; }, 140); }}
    oninput={(e) => {
      onChange((e.currentTarget as HTMLInputElement).value);
      open = true;
      activeIndex = 0;
    }}
    onkeydown={onKeyDown}
  />
  {#if open && filtered.length > 0}
    <ul id={`${id}-listbox`} class="combobox-list" role="listbox">
      {#each filtered as opt, idx (opt)}
        <li>
          <button
            type="button"
            role="option"
            aria-selected={idx === activeIndex}
            class={`combobox-option${idx === activeIndex ? " active" : ""}`}
            onmousedown={(e) => {
              e.preventDefault();
              pick(opt);
            }}
          >
            <code class="mono">{opt}</code>
          </button>
        </li>
      {/each}
    </ul>
  {/if}
</div>
