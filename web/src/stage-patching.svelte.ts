// The patch side of a stage, shared by the studio and the bench: which socket a press means, who owns a
// socket or cable press, the lead in hand, and the selected cable. A stage supplies its coordinate seam and
// its cable-resolution input; the pick, the held lead and the drawn cables all come from that one input, so
// a socket that isn't drawn as patchable can't be patched either. The patch itself (what is held, whether a
// target is legal, committing) stays with the PatchController.

import {
  type CableResolutionInput,
  type ResolvedHeldCable,
  resolveHeldCable,
} from "./cable-resolution";
import type { PatchController } from "./patch-controller.svelte";
import {
  type PointerKind,
  pickSocketTarget,
  resolveSocketTargets,
  type SocketPick,
} from "./patch-targets";
import { beginPointerSession } from "./pointer-session";
import type { Connection } from "./scene";
import { connKey } from "./scene-ops";
import type { SceneSession } from "./session.svelte";
import { pointerKind, type StageGestureParams } from "./stage-gestures";
import type { WorldApi } from "./world-api";

export interface PatchableStage {
  /** The stage's coordinate seam; undefined before it mounts. */
  api: () => WorldApi | undefined;
  /** The input the stage's cables are resolved from; null before it can be built. */
  cableInput: () => CableResolutionInput | null;
}

export class StagePatching {
  #session: SceneSession;
  #patch: PatchController;
  #stage: PatchableStage;

  /** The key of the cable whose inspector is open. */
  selectedCable = $state<string | null>(null);
  /** The selected connection; null too once it has been disconnected. */
  readonly selectedConnection = $derived.by(
    (): Connection | null =>
      this.#session.scene.patch.connections.find((c) => connKey(c) === this.selectedCable) ?? null,
  );

  /** The held lead, re-resolved from its logical source (never a cached anchor), so it follows device
   *  previews, view switches and settled flips. */
  readonly held = $derived.by((): ResolvedHeldCable | null => {
    const drag = this.#patch.dragCable;
    const input = this.#stage.cableInput();
    if (!drag || !input) return null;
    const { source, free } = drag;
    return resolveHeldCable(input, { source, direction: source.direction, pointer: free });
  });

  // The patchable sockets: presented, current and exposed. Hidden, mid-flip, occluded and off-view ones
  // never appear. One picker serves press, move and release.
  readonly #targets = $derived.by(() => {
    const input = this.#stage.cableInput();
    return input ? resolveSocketTargets(input) : [];
  });

  constructor(session: SceneSession, patch: PatchController, stage: PatchableStage) {
    this.#session = session;
    this.#patch = patch;
    this.#stage = stage;
    patch.bindStage({
      clientToSurface: (x, y) => stage.api()?.clientToSurface(x, y) ?? { x: 0, y: 0 },
      pick: (client, pointerType) => this.#pick(client, pointerType),
    });
  }

  #pick(client: { x: number; y: number }, pointerType: PointerKind): SocketPick {
    const frame = this.#stage.api()?.pickFrame();
    const input = this.#stage.cableInput();
    if (!frame || !input) return { kind: "none", reason: "outside" };
    return pickSocketTarget(this.#targets, client, {
      ...frame,
      silhouettes: input.silhouettes,
      pointerType,
    });
  }

  /** The stage arbiter's patch-side owners: a socket press patches; a cable press selects the cable on a
   *  release without movement (a drag off a cable does nothing). */
  readonly gestures = {
    pick: (e) => this.#pick({ x: e.clientX, y: e.clientY }, pointerKind(e)),
    socket: (e, pick, root) => this.#patch.begin(e, pick, root),
    cable: (e, key, root) => {
      beginPointerSession(root, e, {
        release: (_ev, moved) => {
          if (!moved) this.selectedCable = key;
        },
        cancel: () => {},
      });
    },
  } satisfies Pick<StageGestureParams, "pick" | "socket" | "cable">;
}
