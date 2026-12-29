<script lang="ts" module>
  /** The invisible stroke a cable is clicked on, in surface mm. The stages differ: the bench is seen much
   *  closer up, so it needs less slack. */
  export interface CableHit {
    width: number;
    cap: "butt" | "round";
  }
</script>

<script lang="ts">
  // One paint band of a stage's settled cables. cable-resolution.ts resolves each connection once — its
  // path and its mask passes — and a stage draws them in two bands. The `main` one sits in the cable band
  // (rear objects below, front objects above), clipped away from hidden-face owners; the `foreground` one
  // redraws a lead into a visible front socket inside its owner, minus everything ordered above it. The hit
  // path lives inside the main pass's clips, so a segment that isn't painted can't be selected.
  import type {
    CableResolutionInput,
    CablePass as CablePassData,
    ResolvedConnection,
  } from "../cable-resolution";
  import type { PatchController } from "../patch-controller.svelte";
  import { connectionKind } from "../scene-ops";
  import type { SceneSession } from "../session.svelte";
  import type { StagePatching } from "../stage-patching.svelte";
  import Cable from "./Cable.svelte";
  import CablePass from "./CablePass.svelte";
  import SilhouetteClips from "./SilhouetteClips.svelte";

  interface Props {
    session: SceneSession;
    patch: PatchController;
    patching: StagePatching;
    /** The cables to draw: full leads, and the stubs of those whose other end is on another view. */
    cables: readonly Exclude<ResolvedConnection, { kind: "none" }>[];
    /** Every chassis a pass may be clipped by. */
    silhouettes: CableResolutionInput["silhouettes"];
    band: Exclude<CablePassData["kind"], "held">;
    /** Prefixes this band's clip ids, which must be unique in the document. */
    prefix: string;
    hit: CableHit;
  }
  let { session, patch, patching, cables, silhouettes, band, prefix, hit }: Props = $props();
</script>

<SilhouetteClips {prefix} {silhouettes} />
{#each cables as r (r.key)}
  {#each r.passes.filter((p) => p.kind === band) as pass, i (i)}
    <CablePass {pass} {prefix}>
      {#if r.kind === "full"}
        <Cable
          d={r.path.d}
          kind={connectionKind(session.descriptorOf, r.connection)}
          selected={r.key === patching.selectedCable}
        />
      {:else}
        <path class="cable portal" class:selected={r.key === patching.selectedCable} d={r.path.d} />
      {/if}
      {#if band === "main"}
        <!-- Off while a cable is held, so a release lands on the socket beneath. -->
        <path
          class="cable-hit"
          d={r.path.d}
          role="button"
          tabindex="-1"
          aria-label={`select cable ${r.key}`}
          data-cable={r.key}
          style:pointer-events={patch.dragCable ? "none" : "stroke"}
          style:stroke-width="{hit.width}px"
          style:stroke-linecap={hit.cap}
          onkeydown={(e: KeyboardEvent) => {
            if (e.key === "Enter" || e.key === " ") patching.selectedCable = r.key;
          }}
        ></path>
      {/if}
    </CablePass>
  {/each}
{/each}

<style>
  /* The stub of a cable whose other end is on another wall or in another room. */
  .cable.portal {
    fill: none;
    stroke: #d98c3c;
    stroke-width: 6;
    stroke-linecap: round;
    stroke-dasharray: 4 10;
    opacity: 0.9;
    pointer-events: none;
  }
  .cable.portal.selected {
    stroke: #f4a94a;
    stroke-width: 9;
    opacity: 1;
  }
  /* A wide invisible target over the thin cable. `tabindex=-1` keeps it out of the tab order, so
     suppressing the click-focus outline (a huge rectangle around the cable's bounding box) costs no
     keyboard accessibility. */
  .cable-hit {
    fill: none;
    stroke: transparent;
    cursor: pointer;
    outline: none;
  }
</style>
