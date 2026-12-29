<script lang="ts">
  // The banner for a problem the user has to know about (a save that couldn't be read or written). It
  // stays until dismissed or superseded, and shows before the engine is started too.
  import type { SceneSession } from "../session.svelte";

  let { session }: { session: Pick<SceneSession, "notice"> } = $props();
</script>

{#if session.notice}
  <div class="notice" role="alert">
    <span>{session.notice}</span>
    <button type="button" onclick={() => (session.notice = "")}>Dismiss</button>
  </div>
{/if}

<style>
  .notice {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 1rem;
    padding: 0.5rem 0.8rem;
    font-size: 0.85rem;
    color: var(--ae-text-strong);
    background: var(--ae-bg-card);
    border-left: 4px solid var(--ae-signal-instrument-lit);
    border-bottom: 1px solid var(--ae-line-panel);
  }
  button {
    flex: none;
    font: inherit;
    padding: 0.2em 0.8em;
    cursor: pointer;
    color: var(--ae-text-strong);
    background: var(--ae-bg-chip);
    border: 1px solid var(--ae-line-chip);
    border-radius: var(--ae-radius-control);
  }
</style>
