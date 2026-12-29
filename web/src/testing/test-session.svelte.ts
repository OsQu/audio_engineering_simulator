// Browser-fixture session: it exercises the production App/WorldView/PatchController composition without
// creating an AudioContext or worklet. Only the transport is fake: structural edits run the production
// `proposeTopology`, and this class answers them as the worklet would. The real-worklet boundary is
// covered by separate browser specs, not this fixture.

import type { ControlMessage } from "../engine";
import { SceneSession } from "../session.svelte";
import type { TopologyRequestMetadata } from "../topology-protocol";
import type { BrowserFixture } from "./browser-fixtures";

/** How the fake engine answers a structural edit. `busy` leaves it in flight until {@link
 *  TestSceneSession.finishPending}, so the next edit finds the engine occupied. */
export type FixtureEngineMode = "accept" | "reject" | "busy";

export const FIXTURE_REJECTION = "fixture engine refused the patch";

export class TestSceneSession extends SceneSession {
  engineMode: FixtureEngineMode = "accept";
  #pending: TopologyRequestMetadata | null = null;

  constructor(fixture: BrowserFixture) {
    super(fixture.scene);
    this.catalog = fixture.catalog;
    this.cables = fixture.cables;
    this.send = (msg) => this.#answer(msg);
    this.ready = true;
    this.status = `browser fixture: ${fixture.id}`;
  }

  /** A rebuilt fake engine: it answers at once, under the current {@link engineMode}. */
  protected override async bringUpEngine(): Promise<void> {
    this.engineReady((msg) => this.#answer(msg));
  }

  /** Accept the edit a `busy` engine left in flight. */
  finishPending(): void {
    const pending = this.#pending;
    this.#pending = null;
    if (pending) this.receiveTopology("accepted", pending, {});
  }

  #answer(msg: ControlMessage): void {
    if (msg.type !== "loadPatch" || !msg.transaction) return;
    structuredClone(msg.patch); // throws on a leaked $state proxy, as postMessage would
    const { transaction } = msg;
    if (this.engineMode === "busy") {
      this.#pending = transaction;
      return;
    }
    const kind = this.engineMode === "accept" ? "accepted" : "rejected";
    // A reply never lands inside the call that submitted the edit.
    queueMicrotask(() => this.receiveTopology(kind, transaction, { message: FIXTURE_REJECTION }));
  }
}
