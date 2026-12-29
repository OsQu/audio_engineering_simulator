<script lang="ts">
  // The hover toolbar of one object: a slim bar just above its top edge, holding that object's chrome
  // controls (the studio's open/flip/space/remove; the bench's open/rotate/remove). Both stages draw it in
  // their interaction layer, never inside the chassis, so revealing it can't raise or trap a chassis. The
  // stage positions the anchor (a zero-height box spanning the chassis' top edge) and calls the same
  // `reveal` from the chassis' own pointer and focus events; everything else about the bar is here.
  import type { Snippet } from "svelte";
  import type { ToolbarReveal } from "../toolbar-reveal.svelte";

  interface Props {
    /** The object the controls act on. */
    id: string;
    /** What to call it in the toolbar's accessible name. */
    name: string;
    reveal: ToolbarReveal;
    /** Inline position of the anchor, in the stage's surface coordinates. */
    anchor: string;
    children: Snippet;
  }
  let { id, name, reveal, anchor, children }: Props = $props();
</script>

<div
  class="object-chrome"
  data-chrome-for={id}
  role="toolbar"
  tabindex="-1"
  aria-label="{name} controls"
  class:open={reveal.open === id}
  style={anchor}
  onpointerenter={() => reveal.show(id)}
  onpointerleave={() => reveal.hideSoon(id)}
  onfocusin={() => reveal.show(id)}
  onfocusout={() => reveal.hideSoon(id)}
>
  <div class="device-chrome" data-pointer-blocker>{@render children()}</div>
</div>

<style>
  .object-chrome {
    position: absolute;
    height: 0;
  }
  .device-chrome {
    position: absolute;
    bottom: 100%; /* sit flush above the device's top edge (no gap ⇒ no hover flicker crossing onto it) */
    left: 0;
    right: 0;
    z-index: 4;
    display: flex;
    align-items: center;
    gap: 4px;
    padding: 3px 4px;
    background: var(--ae-bg-panel);
    border: 1px solid var(--ae-line-panel);
    border-radius: var(--ae-radius-control) var(--ae-radius-control) 0 0;
    box-shadow: 0 -4px 12px rgba(0, 0, 0, 0.4);
    /* It slides *down* into place, so mid-reveal it never overlaps the chassis top it sits on — a press
       there must reach the chassis (drag), not a half-revealed toolbar. */
    opacity: 0;
    transform: translateY(-6px);
    pointer-events: none;
    transition:
      opacity 0.12s ease,
      transform 0.12s ease;
  }
  /* Revealed while its object is open (hovered/focused, plus the grace period). The revealed bar is a solid
     hit target: a gap between its controls must not fall through to the chassis beneath (e.g. a rack
     frame), which would hand the open toolbar to that object. A closed bar takes no hits. */
  .object-chrome.open .device-chrome,
  .object-chrome:focus-within .device-chrome {
    opacity: 1;
    transform: none;
    pointer-events: auto;
  }
</style>
