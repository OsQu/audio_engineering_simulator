<script lang="ts">
  // One device sat down at: its dedicated software surface (a console, a routing matrix) at that surface's
  // own UI scale, or its physical faceplate magnified. Drawn inside a studio focus window and inside the
  // bench's focus overlay; the host owns the frame around it (title, close, stacking).
  import type { DeviceDescriptor } from "../catalog";
  import { focusUi } from "../device-ui";
  import { faceplateProps } from "../faceplate-props";
  import { hasFocusSurface } from "../focus";
  import { eventsInputDriven } from "../scene-ops";
  import type { SceneSession } from "../session.svelte";
  import { footprint } from "../spatial";
  import { faceInstanceId } from "../view-resolution";

  interface Props {
    session: SceneSession;
    /** The device instance, and its instance descriptor. */
    device: string;
    desc: DeviceDescriptor;
    /** The focus window this copy is drawn in: part of its face identity. */
    windowId: string;
  }
  let { session, device, desc, windowId }: Props = $props();

  /** The on-screen width a magnified physical faceplate is zoomed to (the host scrolls if it doesn't fit). */
  const FACE_WIDTH_PX = 720;

  const Surface = $derived(focusUi(desc.typeId));
  const size = $derived(footprint(desc.formFactor));
  const zoom = $derived(FACE_WIDTH_PX / size.width);
</script>

{#snippet face()}
  <Surface
    {...faceplateProps(session, device, desc)}
    heldNotes={session.heldNotes}
    notesDriven={eventsInputDriven(session.scene, desc, device)}
    onNote={(on, note) => session.playNote(device, on, note)}
    daw={session.dawUi(device)}
  />
{/snippet}

<!-- A focus copy is its own non-patchable face instance: its jacks share the stage's keys but can never
     start or land a cable. -->
<div
  class="focus-body"
  data-face-instance={faceInstanceId({ kind: "focus", windowId }, device)}
  data-face-state="presented"
  data-interaction="disabled"
>
  {#if hasFocusSurface(desc.typeId)}
    {@render face()}
  {:else}
    <!-- Laid out at the real mm footprint and scaled up, so the mm-sized controls read large. The sizer
         carries the scaled extent, so the host lays out around it. -->
    <div
      class="focus-zoom-sizer"
      style:width="{size.width * zoom}px"
      style:height="{size.height * zoom}px"
    >
      <div
        class="focus-zoom"
        style:width="{size.width}px"
        style:height="{size.height}px"
        style:transform="scale({zoom})"
      >
        {@render face()}
      </div>
    </div>
  {/if}
</div>

<style>
  .focus-body {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 1.2rem;
  }
  /* The in-world panel is sized small for the world; the focus surface has room, so let it grow. */
  .focus-body :global(.panel) {
    width: 100%;
    min-height: 220px;
  }
  .focus-zoom-sizer {
    position: relative;
    flex: none;
  }
  .focus-zoom {
    transform-origin: top left;
  }
  /* A magnified panel fills its mm footprint. Both classes, so this outranks the min-height above and
     FloatingWindow's equal rule whatever order the stylesheets load in. */
  .focus-body .focus-zoom :global(.panel) {
    width: 100%;
    height: 100%;
    min-height: 0;
  }
</style>
