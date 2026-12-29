// What to tell the user about a dead engine and structural edits that haven't gone through, as plain
// data. The shared EditNotice component renders these in both views; the wording and the offered actions
// live here.

import type { TopologyOutcome } from "./topology-transaction";

/** An edit that was never submitted (or, for an ejection, had no legal result), and why. */
export interface EditFailure {
  readonly label: string;
  readonly reason: string;
}

/** The engine's lifecycle. `failed` holds nothing in the browser any more; it is rebuilt on request. */
export type EngineState =
  | { readonly kind: "off" | "starting" | "restarting" | "running" }
  | { readonly kind: "failed"; readonly phase: "start" | "crash"; readonly reason: string };

export type EditNoticeAction =
  | "retry"
  | "recover"
  | "start-again"
  | "dismiss-rejection"
  | "dismiss-failure";

export interface EditNotice {
  readonly kind: "applying" | "failed" | "rejected" | "unknown" | "restarting" | "engine";
  readonly text: string;
  readonly actions: readonly EditNoticeAction[];
}

/** Why the channel can't take another edit right now. */
export function busyReason(outcome: TopologyOutcome): string {
  if (outcome.kind === "submitting")
    return `the engine was still applying “${outcome.request.label}”`;
  if (outcome.kind === "unknown")
    return `the engine never confirmed “${outcome.request.label}” — recover first`;
  return "the engine is busy";
}

function outcomeNotice(outcome: TopologyOutcome): EditNotice | null {
  switch (outcome.kind) {
    case "submitting":
      return { kind: "applying", text: `Applying “${outcome.request.label}”…`, actions: [] };
    case "rejected":
      return {
        kind: "rejected",
        text: `The engine rejected “${outcome.request.label}”: ${outcome.message}`,
        actions: ["retry", "dismiss-rejection"],
      };
    case "unknown":
      return {
        kind: "unknown",
        text: `The engine didn't confirm “${outcome.request.label}”. Recover before making another change.`,
        actions: ["recover"],
      };
    default:
      return null;
  }
}

/** The state of an engine that isn't there to answer; it stands in for the edit's own notice. */
function engineNotice(engine: EngineState, outcome: TopologyOutcome): EditNotice | null {
  if (engine.kind === "restarting")
    return { kind: "restarting", text: "Restarting the audio engine…", actions: [] };
  if (engine.kind !== "failed") return null;
  const reason = engine.reason.replace(/\.$/, "");
  const pending =
    outcome.kind === "unknown"
      ? ` It hadn't confirmed “${outcome.request.label}”, which will be tried again.`
      : "";
  return engine.phase === "crash"
    ? {
        kind: "engine",
        text: `The audio engine crashed: ${reason}.${pending}`,
        actions: ["recover"],
      }
    : {
        kind: "engine",
        text: `The audio engine couldn't start: ${reason}.${pending}`,
        actions: ["start-again"],
      };
}

/** The notices to show, the engine's own state first. An unsubmitted edit offers no retry: the edit it
 *  waited for may have changed what it was judged against, so the user repeats it against the new scene. */
export function editNotices(
  outcome: TopologyOutcome,
  failure: EditFailure | null,
  engine: EngineState,
): EditNotice[] {
  const first = engineNotice(engine, outcome) ?? outcomeNotice(outcome);
  const notices = first ? [first] : [];
  if (failure) {
    const text = `Couldn't ${failure.label}: ${failure.reason}`;
    notices.push({ kind: "failed", text, actions: ["dismiss-failure"] });
  }
  return notices;
}
