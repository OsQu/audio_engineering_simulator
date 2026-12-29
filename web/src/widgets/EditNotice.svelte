<script lang="ts">
  // A dead engine and structural edits that haven't gone through, with what the user can do about them.
  // Mounted by both view roots so a failure looks and behaves the same in the studio and on the bench,
  // outside any menu.
  import { editNotices, type EditNoticeAction } from "../edit-notice";
  import type { PatchController } from "../patch-controller.svelte";
  import type { SceneSession } from "../session.svelte";

  interface Props {
    session: SceneSession;
    patch: PatchController;
  }
  let { session, patch }: Props = $props();

  const notices = $derived(
    editNotices(session.topology.outcome, session.editFailure, session.engine),
  );
  const heldAfterFailure = $derived(
    patch.failedPickHeld && notices.some((n) => n.kind !== "applying"),
  );

  const ACTIONS: Record<EditNoticeAction, { label: string; run: () => void }> = {
    retry: { label: "Retry", run: () => session.retryTopology() },
    recover: { label: "Recover", run: () => void session.restartEngine() },
    "start-again": { label: "Try again", run: () => void session.restartEngine() },
    "dismiss-rejection": { label: "Dismiss", run: () => session.dismissRejection() },
    "dismiss-failure": { label: "Dismiss", run: () => session.dismissFailure() },
  };
</script>

<div class="edit-notices" role="status" data-pointer-blocker>
  {#each notices as notice (notice.kind)}
    <div class="notice {notice.kind}" data-edit-notice={notice.kind}>
      <span>
        {notice.text}
      </span>
      {#each notice.actions as action (action)}
        <button type="button" onclick={ACTIONS[action].run}>{ACTIONS[action].label}</button>
      {/each}
    </div>
  {/each}
  {#if heldAfterFailure}
    <div class="notice held">
      The cable is still held — click a jack to connect it, or Esc to drop it.
    </div>
  {/if}
</div>

<style>
  /* Above the focus windows and the bench's focus overlay: edits are made from inside those too. Presses
     pass through to the stage except on the buttons, so a notice never blocks the jack beneath it. */
  .edit-notices {
    position: fixed;
    left: 50%;
    top: 8.25rem;
    transform: translateX(-50%);
    z-index: 100;
    display: flex;
    flex-direction: column;
    gap: 0.4rem;
    width: max-content;
    max-width: min(40rem, 90vw);
    pointer-events: none;
  }
  .notice {
    display: flex;
    align-items: center;
    gap: 0.6rem;
    padding: 0.4rem 0.75rem;
    font-size: 0.8rem;
    color: var(--ae-text-strong);
    background: var(--ae-bg-panel);
    border: 1px solid var(--ae-signal-speaker-lit);
    border-radius: var(--ae-radius-panel);
    box-shadow: var(--ae-shadow-card);
  }
  .notice > span {
    flex: 1;
    overflow-wrap: anywhere;
  }
  /* An edit normally settles in a few milliseconds; only say so when it doesn't. */
  .notice.applying,
  .notice.restarting {
    border-color: var(--ae-line-panel);
    animation: appear 0.15s 0.4s both;
  }
  @keyframes appear {
    from {
      opacity: 0;
    }
  }
  .notice.held {
    color: var(--ae-text-secondary);
    border-color: var(--ae-line-panel);
  }
  button {
    pointer-events: auto;
    font: inherit;
    font-size: 0.72rem;
    padding: 0.2rem 0.7rem;
    cursor: pointer;
    color: var(--ae-text-strong);
    background: var(--ae-bg-chip);
    border: 1px solid var(--ae-line-chip);
    border-radius: var(--ae-radius-control);
  }
</style>
