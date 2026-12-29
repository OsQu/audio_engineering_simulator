// Which object's hover toolbar is open on a stage. A toolbar can be wider than the chassis that reveals it,
// so it stays open briefly after the pointer leaves: a diagonal move toward an overhanging control (usually
// remove, at the far right) can still reach it. The toolbar is not inside the chassis (it lives in the
// stage's interaction layer), so its own enter/focus cancels the close. Nothing here affects stacking.

const GRACE_MS = 300;

export class ToolbarReveal {
  /** The object whose toolbar is open. */
  open = $state<string | null>(null);
  #closing: ReturnType<typeof setTimeout> | undefined;

  /** The pointer or focus entered `id`'s chassis or toolbar. */
  show(id: string): void {
    clearTimeout(this.#closing);
    this.open = id;
  }

  /** The pointer or focus left it: close after the grace period, unless something opens before then. */
  hideSoon(id: string): void {
    clearTimeout(this.#closing);
    this.#closing = setTimeout(() => {
      if (this.open === id) this.open = null;
    }, GRACE_MS);
  }
}
