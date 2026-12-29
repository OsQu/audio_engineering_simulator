import { describe, expect, it } from "vitest";
import { busyReason, editNotices } from "../src/edit-notice";
import { hold, type PatchState } from "../src/patching";
import {
  deadlineElapsed,
  dismissRejection,
  initialTopologyState,
  receive,
  submit,
} from "../src/topology-transaction";

const proposal = { label: "add mic", delta: { kind: "test", payload: null } };
const submitting = submit(initialTopologyState(), proposal, 1_000).state;
const rejected = receive(
  submitting,
  { kind: "rejected", generation: 0, id: 1, message: "bad port" },
  1_001,
);
const unknown = deadlineElapsed(submitting, 6_000); // 1 000 + the 5 000 ms deadline
const running = { kind: "running" } as const;
const failure = { label: "connect cable", reason: "busy" };

describe("editNotices", () => {
  it("is empty when nothing went wrong", () => {
    expect(editNotices(initialTopologyState().outcome, null, running)).toEqual([]);
  });

  it("offers the action that fits each outcome", () => {
    const summary = (state: typeof submitting) =>
      editNotices(state.outcome, null, running).map((n) => [n.kind, n.actions]);
    expect(summary(submitting)).toEqual([["applying", []]]);
    expect(summary(rejected)).toEqual([["rejected", ["retry", "dismiss-rejection"]]]);
    expect(summary(unknown)).toEqual([["unknown", ["recover"]]]);
  });

  it("shows an unsubmitted edit beside the engine's state, without a retry", () => {
    const notices = editNotices(unknown.outcome, failure, running);
    expect(notices.map((n) => n.kind)).toEqual(["unknown", "failed"]);
    expect(notices[1].text).toContain("connect cable");
    expect(notices[1].actions).toEqual(["dismiss-failure"]);
  });

  it("reports a dead engine in place of the edit it left unanswered, naming both", () => {
    const pending = receive(
      submitting,
      { kind: "processor-failure", generation: 0, id: 1 },
      1_001,
    ).outcome;
    const engine = { kind: "failed", phase: "crash", reason: "unreachable" } as const;
    const [notice, ...rest] = editNotices(pending, null, engine);
    expect(rest).toEqual([]);
    expect(notice.actions).toEqual(["recover"]);
    expect(notice.text).toMatch(/crashed: unreachable\..*“add mic”/);
  });

  it("offers another try when the engine couldn't start, and nothing while it restarts", () => {
    const { outcome } = initialTopologyState();
    const failed = { kind: "failed", phase: "start", reason: "No module." } as const;
    expect(editNotices(outcome, null, failed)).toEqual([
      {
        kind: "engine",
        text: "The audio engine couldn't start: No module.",
        actions: ["start-again"],
      },
    ]);
    expect(editNotices(unknown.outcome, null, { kind: "restarting" })).toEqual([
      { kind: "restarting", text: "Restarting the audio engine…", actions: [] },
    ]);
  });

  it("names the edit the engine is busy with", () => {
    expect(busyReason(submitting.outcome)).toContain("still applying “add mic”");
    expect(busyReason(unknown.outcome)).toContain("recover first");
  });
});

describe("dismissRejection", () => {
  it("frees the channel after a rejection only", () => {
    expect(dismissRejection(rejected).outcome).toEqual({ kind: "idle" });
    expect(dismissRejection(submitting)).toBe(submitting);
    expect(dismissRejection(unknown)).toBe(unknown);
  });
});

describe("hold", () => {
  it("turns a finished drag back into a pending pick with its source and reason", () => {
    const drag: NonNullable<PatchState> = {
      source: {
        device: "a",
        port: 0,
        direction: "output",
        domain: "analog",
        connector: "xlr",
        channels: 1,
      },
      free: { x: 3, y: 4 },
      over: true,
      legal: true,
      verdict: null,
      mode: "drag",
      rejection: null,
    };
    const rejection = { key: "b:input:0", reason: "busy" };
    expect(hold(drag, rejection)).toEqual({
      ...drag,
      over: false,
      legal: false,
      mode: "pending",
      rejection,
    });
  });
});
