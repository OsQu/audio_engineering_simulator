// The flip lifecycle of one stage, shared by the studio and the bench. A flip writes the durable facing at
// once, so the chassis animates toward it; the resolved face stays on its settled side, non-patchable, with
// every physical lead touching it suppressed, until that generation's CSS transition reports back through
// `awaitFlip`. No timer decides completion. The transitions themselves are pure (presentation-state.ts);
// this holds the reactive state and binds it to the DOM.

import { tick, untrack } from "svelte";
import { awaitFlip } from "./face-lifecycle";
import {
  beginFlip,
  cancelFlip,
  createPresentationState,
  finishFlip,
  unmountPresentation,
} from "./presentation-state";
import type { DeviceFacing } from "./scene-store";

export interface FlipStage {
  /** The stage's surface, which scopes the search for the flip's transitions; null before it mounts. */
  root: () => ParentNode | null | undefined;
  /** The ids of the objects the stage presents right now. */
  presented: () => readonly string[];
}

/** Construct it while a stage initialises: it holds an effect for that component's lifetime. */
export class FlipController {
  #stage: FlipStage;
  /** Generation-guarded flip state, an input of the face and cable resolvers. */
  presentation = $state.raw(createPresentationState());

  constructor(stage: FlipStage) {
    this.#stage = stage;
    // An owner that is no longer presented (another wall, top view, removed) unmounts: its in-flight
    // generation is invalidated, so a late event from the torn-down DOM can't settle anything.
    $effect(() => {
      const presented = new Set(this.#stage.presented());
      const flips = untrack(() => this.presentation.flips);
      for (const owner of Object.keys(flips)) {
        if (!presented.has(owner))
          this.presentation = unmountPresentation(this.presentation, owner);
      }
    });
  }

  /** Present `owner` (a device or a rack) turning to `to`. Call right after writing its durable facing. */
  async start(owner: string, to: DeviceFacing): Promise<void> {
    const started = beginFlip(this.presentation, owner, to);
    this.presentation = started.state;
    await tick(); // the flipper now carries the new facing, so its transition has started
    awaitFlip(
      this.#stage.root() ?? document,
      owner,
      started.generation,
      (generation) => {
        this.presentation = finishFlip(this.presentation, owner, generation);
      },
      (generation) => {
        this.presentation = cancelFlip(this.presentation, owner, generation);
      },
    );
  }
}
