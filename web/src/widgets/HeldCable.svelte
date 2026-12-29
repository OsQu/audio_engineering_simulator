<script lang="ts" module>
  /** The size of the refusal text beside the pointer, in surface mm. */
  export interface RefusalLabel {
    fontSize: number;
    outline: number;
    offset: number;
  }
</script>

<script lang="ts">
  // The cable in hand: a lead from its source to the pointer, above the panels and masked only by a
  // hidden-face source's own chassis. A source on another view leaves just the floating end, and a source
  // that is mid-flip draws nothing while the pick survives. Beside the pointer, why it can't connect here.
  import type { PatchController } from "../patch-controller.svelte";
  import type { StagePatching } from "../stage-patching.svelte";
  import Cable from "./Cable.svelte";
  import CablePass from "./CablePass.svelte";

  interface Props {
    patch: PatchController;
    patching: StagePatching;
    /** The clip prefix of the stage's foreground cable band, drawn in the same SVG. */
    prefix: string;
    /** Draw a click-held lead lighter than a dragged one. */
    dimPending?: boolean;
    label: RefusalLabel;
  }
  let { patch, patching, prefix, dimPending = false, label }: Props = $props();

  const drag = $derived(patch.dragCable);
  const held = $derived(patching.held);
</script>

{#if drag}
  {#if held?.kind === "lead"}
    {#each held.passes as pass, i (i)}
      <CablePass {pass} {prefix}>
        <Cable
          drag
          d={held.path.d}
          pending={dimPending && drag.mode === "pending"}
          legal={drag.over && drag.legal}
          illegal={drag.over && !drag.legal}
        />
      </CablePass>
    {/each}
  {:else if held?.kind === "floating"}
    <circle
      class="pending-end"
      class:legal={drag.over && drag.legal}
      class:illegal={drag.over && !drag.legal}
      cx={drag.free.x}
      cy={drag.free.y}
      r="12"
    />
  {/if}
  {#if patch.refusal}
    <text
      class="patch-reason-label"
      data-patch-reason
      style:font-size="{label.fontSize}px"
      style:stroke-width="{label.outline}px"
      x={drag.free.x + label.offset}
      y={drag.free.y - label.offset}>{patch.refusal}</text
    >
  {/if}
{/if}

<style>
  .pending-end {
    fill: #d98c3c;
    stroke: #1b1d20;
    stroke-width: 3;
    opacity: 0.9;
  }
  .pending-end.legal {
    fill: #4caf50;
  }
  .pending-end.illegal {
    fill: #d9534f;
  }
  .patch-reason-label {
    fill: #f2b8b5;
    font-weight: 600;
    paint-order: stroke;
    stroke: #1b1d20;
    pointer-events: none;
  }
</style>
