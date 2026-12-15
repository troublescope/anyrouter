<script lang="ts">
  import { onMount, type Snippet } from 'svelte';
  let {anchor, close, children, label, fraction = .5}: {
    anchor:Element; close:()=>void; children:Snippet; label?:string; fraction?:number;
  } = $props();
  let panel:HTMLDivElement;
  function place() {
    const box = anchor.getBoundingClientRect();
    const below = innerHeight-box.bottom-16, above = box.top-16;
    panel.style.maxHeight = `${Math.max(0,above,below)}px`;
    const {width,height} = panel.getBoundingClientRect();
    panel.style.left = `${Math.max(8,Math.min(innerWidth-width-8,box.left+box.width*fraction-width/2))}px`;
    panel.style.top = `${Math.max(8,Math.min(innerHeight-height-8,below>=height || below>=above ? box.bottom+8 : box.top-height-8))}px`;
  }
  $effect(place);
  onMount(()=>{
    panel.showPopover?.();
    place();
    if (label) panel.querySelector('button')?.focus({preventScroll:true});
    const observer = new ResizeObserver(place);
    observer.observe(panel);
    observer.observe(anchor);
    window.addEventListener('scroll',place,true);
    return ()=>{ observer.disconnect(); window.removeEventListener('scroll',place,true); };
  });
</script>
<svelte:window onresize={place} onpointerdown={e=>{
  if (!e.composedPath().includes(panel) && !e.composedPath().includes(anchor)) close();
}} onkeydown={e=>{if(e.key==='Escape'){close(); if(label && anchor instanceof HTMLElement) anchor.focus({preventScroll:true});}}}/>
<div class="popover" popover="manual" role={label?'dialog':'tooltip'} aria-label={label} bind:this={panel}>
  {@render children()}
</div>
<style>
  .popover { position:fixed; inset:auto; margin:0; z-index:100; width:max-content; max-width:90vw; box-sizing:border-box;
    overflow:auto; overflow-wrap:anywhere; border:1px solid var(--control-border); border-radius:10px;
    background:var(--surface-raised); color:var(--ink); padding:10px 12px; box-shadow:0 6px 24px #0002;
    font:13px/1.45 var(--font-ui); }
</style>
