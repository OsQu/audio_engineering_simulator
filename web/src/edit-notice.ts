// What to tell the user about structural edits that haven't gone through, as plain data. The shared
// EditNotice component renders these in both views; the wording and the offered actions live here.

import type { TopologyOutcome } from "./topology-transaction";

/** An edit that was never submitted (or, for an ejection, had no legal result), and why. */
export interface EditFailure {
  readonly label: string;
  readonly reason: string;
}

export type EditNoticeAction = "retry" | "recover" | "dismiss-rejection" | "dismiss-failure";

export interface EditNotice {
  readonly kind: "applying" | "failed" | "rejected" | "unknown";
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

/** The notices to show, the engine's own state first. An unsubmitted edit offers no retry: the edit it
 *  waited for may have changed what it was judged against, so the user repeats it against the new scene. */
export function editNotices(outcome: TopologyOutcome, failure: EditFailure | null): EditNotice[] {
  const engine = outcomeNotice(outcome);
  const notices = engine ? [engine] : [];
  if (failure) {
    const text = `Couldn't ${failure.label}: ${failure.reason}`;
    notices.push({ kind: "failed", text, actions: ["dismiss-failure"] });
  }
  return notices;
}
