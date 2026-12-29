// The patch controller: the pointer/drag interaction machinery for patching cables, factored beside the
// SceneSession so a second view root (the workbench) drives the identical glue instead of
// re-implementing the pointer bookkeeping. A thin reactive shell — all decision logic stays in the pure,
// node-tested modules (patching.ts transitions, scene-ops.ts edits, socket-geometry.ts registration and
// projection); this class holds the in-flight drag state + the socket-geometry index and adapts DOM
// pointer events to the pure transitions. Presses reach it only through a stage arbiter
// (stage-gestures.ts), which hands it socket presses (`begin`); the view root binds the
// stage it picks sockets on (`bindStage`) and feeds a pending pick's cursor-follow (`hover`). Bound to a SceneSession, whose scene/catalog/cables it reads and
// whose engine it hot-swaps after each committing edit. Each face slot registers its own geometry through
// the `GeometryRegistrar` methods.

import { untrack } from "svelte";
import type { CableType } from "./catalog";
import type { ConnectVerdict } from "./connections";
import type { GeometryRegistrar } from "./face-geometry";
import type { PointerKind, SocketPick, SocketTarget } from "./patch-targets";
import type { JackHit, PatchState } from "./patching";
import * as patching from "./patching";
import { beginPointerSession, type PointerSession } from "./pointer-session";
import type { Connection } from "./scene";
import * as sceneOps from "./scene-ops";
import type { SceneSession } from "./session.svelte";
import {
  createSocketGeometryIndex,
  type FaceGeometry,
  type GeometrySlot,
  type RegisterOutcome,
  registerGeometry,
  requestGeometry,
  unregisterGeometry,
} from "./socket-geometry";
import { pointerKind } from "./stage-gestures";

/** What a view root binds so the controller can pick sockets and place the free end. */
export interface PatchStage {
  clientToSurface: (clientX: number, clientY: number) => { x: number; y: number };
  /** The socket a client point means on this stage right now (its targets + client frame). */
  pick: (client: { x: number; y: number }, pointerType: PointerKind) => SocketPick;
}

const CONNECT = "connect cable";

/** Construct it while a view root initialises: it holds an effect for that component's lifetime. */
export class PatchController implements GeometryRegistrar {
  #session: SceneSession;

  // Face-local socket geometry, registered per (face instance, side) by each face slot's
  // `faceGeometry` action at its current revision. Camera and placement never touch it.
  geometry = $state.raw(createSocketGeometryIndex());
  // An in-progress patch from a source jack: the logical source end, the moving free end (surface
  // coords), and — when hovering a candidate jack — the verdict so we can colour the cable + commit.
  // `mode` is "drag" while the pointer is held (same-view patching), or "pending" after a *click* — a
  // held cable that survives a wall/room switch, so you can complete a **cross-view** patch by clicking
  // the source jack, turning to the other wall/room, and clicking the destination jack.
  dragCable = $state<PatchState>(null);
  // The stage the arbiter-driven gesture picks on, and the session of the gesture in flight.
  #stage: PatchStage | null = null;
  #gesture: PointerSession | null = null;
  // Counts fresh picks, so a late engine verdict can tell whether its cable is still the user's latest.
  #pick = 0;
  /** The held cable is one that couldn't be connected: the engine was busy, or rejected it. */
  failedPickHeld = $state(false);

  constructor(session: SceneSession) {
    this.#session = session;
    // An accepted edit can remove the device a held cable starts from, and the cable goes with it.
    $effect(() => {
      const source = this.dragCable?.source;
      if (!source) return;
      const key = patching.jackKeyOf(source);
      if (!patching.endpointFromJackKey(session.descriptorOf, key)) untrack(() => this.cancel());
    });
  }

  /** Why the held cable can't connect where it is: it hovers an illegal socket, or its last release was on
   *  one. The refusal stays visible so another destination can be chosen. */
  get refusal(): string | null {
    const held = this.dragCable;
    if (held?.verdict && !held.verdict.ok) return held.verdict.reason;
    return held?.rejection?.reason ?? null;
  }

  // GeometryRegistrar — the face slots' `faceGeometry` action drives these.
  request(slot: GeometrySlot, revision: string): number | null {
    const req = requestGeometry(this.geometry, slot, revision);
    if (req.index !== this.geometry) this.geometry = req.index;
    return req.measure ? req.generation : null;
  }
  register(slot: GeometrySlot, generation: number, geometry: FaceGeometry): RegisterOutcome {
    const res = registerGeometry(this.geometry, slot, generation, geometry);
    this.geometry = res.index;
    return res.outcome;
  }
  unregister(slot: GeometrySlot): void {
    this.geometry = unregisterGeometry(this.geometry, slot);
  }

  // A picked physical socket as the JackHit the pure transitions need: the alias that complements the
  // held source (duplex), its Endpoint, and its projected centre as the anchor.
  #hitOfTarget(target: SocketTarget): JackHit | null {
    const key = patching.aliasFor(target.aliases, this.dragCable?.source ?? null);
    if (!key) return null;
    const endpoint = patching.endpointFromJackKey(this.#session.descriptorOf, key);
    return endpoint ? { key, endpoint, anchor: target.point, aliases: [...target.aliases] } : null;
  }

  #hitAt(e: PointerEvent): JackHit | null {
    const pick = this.#stage?.pick({ x: e.clientX, y: e.clientY }, pointerKind(e));
    return pick && pick.kind !== "none" ? this.#hitOfTarget(pick.target) : null;
  }

  #patchDeps(): { connections: Connection[]; cables: CableType[] } {
    return { connections: this.#session.scene.patch.connections, cables: this.#session.cables };
  }

  /** Bind the stage the arbiter-driven gestures pick on (the view root's targets + client frame). */
  bindStage(stage: PatchStage): void {
    this.#stage = stage;
  }

  /** A press the stage arbiter assigned to a socket. A fresh press starts a drag from it; a
   *  press while a pick is pending resolves on release. Either way the gesture runs on the shared pointer
   *  session: release re-picks its own target, a cancel never commits. */
  begin(e: PointerEvent, pick: { target: SocketTarget }, root: HTMLElement): void {
    if (this.dragCable?.mode !== "pending") {
      const hit = this.#hitOfTarget(pick.target);
      const next = patching.pointerDown(null, hit).state;
      if (!next) return;
      this.dragCable = next;
      this.#pick++;
      this.failedPickHeld = false;
    }
    this.#gesture = beginPointerSession(root, e, {
      move: (ev) => this.#track(ev),
      release: (ev, moved) => {
        this.#gesture = null;
        const held = this.dragCable;
        const hit = this.#hitAt(ev);
        const res = patching.pointerUp(held, hit, !moved, this.#patchDeps());
        this.#setHeld(res.state);
        if (res.commit && held && hit) this.#connect(res.commit, held, hit.key);
      },
      cancel: () => {
        this.#gesture = null;
        this.dragCable = patching.pointerCancel(this.dragCable);
      },
    });
    // No session (not a primary press, or one already running): never leave a drag without a release.
    if (!this.#gesture) this.dragCable = patching.pointerCancel(this.dragCable);
  }

  /** Window pointermove: a pending pick's free end follows the cursor (buttonless hover). An owned
   *  gesture is driven by its session instead. */
  hover(e: PointerEvent): void {
    if (this.#gesture || !this.dragCable || !this.#stage) return;
    this.#track(e);
  }

  #track(e: PointerEvent): void {
    if (!this.dragCable || !this.#stage) return;
    const cursor = this.#stage.clientToSurface(e.clientX, e.clientY);
    this.dragCable = patching.pointerMove(
      this.dragCable,
      this.#hitAt(e),
      cursor,
      this.#patchDeps(),
    );
  }

  #setHeld(state: PatchState): void {
    this.dragCable = state;
    if (!state) this.failedPickHeld = false;
  }

  // Cancel an in-progress patch (drag or pending) — Esc, or the cross-view banner's Cancel button.
  cancel(): void {
    this.#gesture?.cancel();
    this.#setHeld(patching.cancel());
  }

  // The Rust compiler decides whether a cable is schedulable; its edit is applied only after acceptance.
  // A cable that can't be submitted, or that the engine rejects, goes back into the user's hand with the
  // reason, unless they have picked up another one since.
  #connect(v: ConnectVerdict, held: NonNullable<PatchState>, target: string): void {
    if (!v.ok) return;
    const pick = this.#pick;
    const holdAgain = (reason: string): void => {
      if (this.#pick !== pick || this.dragCable) return;
      this.dragCable = patching.hold(held, { key: target, reason });
      this.failedPickHeld = true;
    };
    const submitted = this.#session.proposeTopology(
      CONNECT,
      (scene) => {
        sceneOps.commitCable(scene, this.#session.descriptorOf, this.#session.cables, v);
        sceneOps.enumerateComputerUsb(scene, this.#session.descriptorOf, v.connection);
      },
      (result) => {
        if (result.kind === "rejected") return holdAgain(result.message);
        if (this.#pick !== pick) return;
        // A retry can connect the cable while it is held again, or after another attempt was refused.
        this.#setHeld(null);
        if (this.#session.editFailure?.label === CONNECT) this.#session.dismissFailure();
      },
    );
    if (!submitted) holdAgain(this.#session.editFailure?.reason ?? "the engine is busy");
  }

  // Remove a connection, then hot-swap. Unplugging a USB link from a computer re-enumerates it back to
  // its built-in 2×2. The view wraps this to also clear its cable-inspector selection.
  disconnect(c: Connection): void {
    const key = sceneOps.connKey(c);
    this.#session.proposeTopology("disconnect cable", (scene) => {
      const connection = scene.patch.connections.find((x) => sceneOps.connKey(x) === key);
      if (!connection) return;
      sceneOps.disconnect(scene, connection);
      sceneOps.enumerateComputerUsb(scene, this.#session.descriptorOf, connection);
    });
  }

  // Set (or clear, `""` ⇒ ideal wire) the cable type on a connection, then hot-swap — the cable's R·C is
  // baked into the edge at compile, so changing it rebuilds the engine.
  setCableType(c: Connection, typeId: string): void {
    const key = sceneOps.connKey(c);
    this.#session.proposeTopology("change cable type", (scene) => {
      const connection = scene.patch.connections.find((x) => sceneOps.connKey(x) === key);
      if (connection) sceneOps.setCableType(scene, this.#session.cables, connection, typeId);
    });
  }
}
