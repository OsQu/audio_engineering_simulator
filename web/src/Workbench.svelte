<script lang="ts">
  import { untrack } from "svelte";
  // The device workbench — the second view root: a focused single-device development view at
  // /devices/<typeId>. It constructs its own SceneSession (the shared engine consumer surface), boots it
  // **suspended** on a known-good bootstrap so the catalog arrives before any gesture, then resolves the
  // requested typeId against that catalog — hot-swapping to the bench scene (the device-under-test plus a
  // fixed supporting cast: synth source + DA + speaker, unwired) or falling back to the catalog index.
  // Audio resumes on the first interaction; the user patches source→DUT→monitor by hand.
  import { faceInstanceId } from "./view-resolution";
  import { focusUi } from "./device-ui";
  import { hasFocusSurface, isFocusable } from "./focus";
  import { wireKeyboardInput } from "./keyboard-input.svelte";
  import { PatchController } from "./patch-controller.svelte";
  import { resolveEffectivePlacement, type PlacementPreview } from "./effective-placement";
  import { addBenchDevice, eventsInputDriven, newDeviceId, removeDevice } from "./scene-ops";
  import { SceneSession } from "./session.svelte";
  import { footprint } from "./spatial";
  import { decodeScene, encodeScene } from "./url-scene";
  import BenchStage from "./BenchStage.svelte";
  import DebugPanel from "./DebugPanel.svelte";
  import EditNotice from "./widgets/EditNotice.svelte";
  import Keybed from "./widgets/Keybed.svelte";
  import Notice from "./widgets/Notice.svelte";
  import type { WorldApi } from "./world-api";
  import { BENCH_DEVICE, benchScene, bootstrapScene } from "./workbench-scene";

  interface Props {
    /** The requested device type id from the URL, or "" for the bare /devices index. */
    typeId: string;
    /** Route to a new path (History API push), shared from the router. */
    navigate: (path: string) => void;
  }

  let { typeId, navigate }: Props = $props();

  // The URL's temp scene, read **once** at init (before any write can overwrite it) — the rebuild→reload
  // restore. `null` when absent, unreadable, or refused by the engine (→ regenerate the default bench).
  const urlParam = new URLSearchParams(location.search).get("s");
  let urlScene = decodeScene(urlParam);
  // This view root's own session, booted on the bootstrap scene so the worklet builds + posts the catalog
  // even for an unknown typeId.
  const session = new SceneSession(bootstrapScene(), {
    notice:
      urlParam && !urlScene
        ? "The bench in this URL can't be read, so this is a fresh one."
        : undefined,
  });
  // Boot once, on mount (suspended). Untracked: start() reads the state it goes on to change, so a failed
  // start would otherwise run this again, forever. A retry is the user's to ask for.
  $effect(() => {
    untrack(() => void session.start(() => {}));
  });
  // Unmount (a switch back to the scene view) releases the engine, storage worker and MIDI binding.
  $effect(() => () => session.dispose());

  // Autoplay: the context is suspended until the first user interaction (a click/keypress anywhere).
  let resumed = false;
  function resumeOnce(): void {
    if (resumed) return;
    resumed = true;
    void session.resume();
  }

  // The requested device's descriptor once the catalog is in — null for the bare index or an unknown id.
  const requested = $derived(
    typeId ? (session.catalog.find((d) => d.typeId === typeId) ?? null) : null,
  );

  // The type whose bench is live (its load was accepted), and the type whose load was last submitted by
  // itself. Neither is the loaded DUT's typeId: the bootstrap's `synth_voice` can be the requested device.
  let loadedFor = $state<string | null>(null);
  let attemptedFor = $state<string | null>(null);
  const LOAD_BENCH = "load workbench scene";
  // Between edits: an engine to take one, nothing in flight, and nothing waiting to be recovered.
  const channelFree = $derived.by(() => {
    const { kind } = session.topology.outcome;
    return session.send !== null && kind !== "submitting" && kind !== "unknown";
  });
  // The requested device's load was tried and didn't take, so the bench still shows another one.
  const benchMismatch = $derived(
    channelFree &&
      requested !== null &&
      loadedFor !== requested.typeId &&
      attemptedFor === requested.typeId,
  );

  // Make the requested device's bench the live scene. Prefer the URL-persisted scene when it's for *this*
  // device (reload restore); else the freshly-generated default bench (device under test). If the engine
  // refuses the URL's scene, forget it and let the effect below load the fresh one.
  function loadBench(): void {
    if (!requested) return;
    const { typeId } = requested;
    const urlDut = urlScene?.patch.devices.find((d) => d.id === BENCH_DEVICE)?.typeId;
    const restored = urlDut === typeId ? urlScene : null;
    const scene = restored ?? benchScene(requested, session.catalog);
    if (!scene) return;
    const submitted = session.replaceTopology(LOAD_BENCH, scene, (result) => {
      if (result.kind === "accepted") loadedFor = typeId;
      else if (restored) {
        session.notice = `The bench in this URL can't be used, so this is a fresh one: ${result.message}.`;
        urlScene = null;
        attemptedFor = null;
      }
    });
    if (submitted) attemptedFor = typeId;
  }

  // Load the bench by itself once per requested device: off the bootstrap when the engine is up, and again
  // when the route changes. While the engine is busy with another edit the load waits: this effect tracks the
  // outcome, so it runs again once the channel is free. A rejected load isn't repeated here (it would loop);
  // the user loads it from the notice or the mismatch bar.
  $effect(() => {
    if (!session.ready || !requested || !channelFree) return;
    if (loadedFor === requested.typeId) {
      // Back on the bench that stayed: another device's rejected load must not be retried over it.
      const { outcome } = session.topology;
      if (outcome.kind === "rejected" && outcome.request.label === LOAD_BENCH)
        untrack(() => session.dismissRejection());
      attemptedFor = null;
    } else if (attemptedFor !== requested.typeId) {
      untrack(loadBench);
    }
  });

  // Persist the live bench scene to the URL query (debounced `replaceState` — no history spam), path kept
  // at /devices/<typeId>. Only once the device's bench scene is loaded (never the bootstrap, nor the previous
  // device's bench while this one's load is pending or was rejected). Reading the
  // scene through `encodeScene` registers the reactive dep, so this re-runs on any patch / param / tap edit.
  $effect(() => {
    if (!requested || loadedFor !== requested.typeId) return;
    const query = encodeScene(session.scene);
    const typeId = requested.typeId;
    const t = setTimeout(() => {
      history.replaceState(history.state, "", `/devices/${typeId}?s=${query}`);
    }, 300);
    return () => clearTimeout(t);
  });

  // --- Patching -------------------------------------------------------------------------------------
  // The shared patch controller (identical machinery to the scene view) + the bench stage's coordinate
  // seam, bound back from BenchStage.
  const patch = new PatchController(session);
  let benchApi = $state<WorldApi | undefined>();

  // The bench stage reports pointer candidates, but this root owns the transient placement just as App
  // owns the studio preview. Resolving offsets here keeps the renderer free of scene writes and makes a
  // cancelled gesture indistinguishable from never having previewed at all.
  let placementPreview = $state<PlacementPreview | null>(null);
  let benchDrag = $state<{ id: string } | null>(null);
  const benchOffset = (id: string): { x: number; y: number } => {
    const effective = resolveEffectivePlacement(
      session.scene,
      session.catalog,
      id,
      placementPreview ?? undefined,
    );
    return effective.kind === "workbench" ? { x: effective.x, y: effective.y } : { x: 0, y: 0 };
  };
  const clearPlacementPreview = (): void => {
    placementPreview = null;
    benchDrag = null;
  };
  const previewPlacement = (id: string, x: number, y: number): void => {
    benchDrag = { id };
    placementPreview = { kind: "workbench", deviceId: id, x, y };
  };
  const commitPlacementPreview = (id: string, x: number, y: number): void => {
    const bench = (session.scene.ui.bench ??= {});
    bench[id] = { ...bench[id], x, y }; // retain the durable facing
    clearPlacementPreview();
  };

  // Patching feels **identical to the scene view** — the same PatchController flow, so both click-to-pick
  // (click a source jack, then a destination jack) and drag work. Presses are arbitrated by BenchStage's
  // stage arbiter; the window only resumes audio on the first press (capture phase, so the
  // arbiter consuming the press can't swallow it) and feeds a pending pick's cursor-follow. The monitored
  // tap is chosen from the "Listen" selector in the header, not by a jack click.

  function onKeyDown(e: KeyboardEvent): void {
    resumeOnce();
    // Esc closes the focus overlay first, else abandons an in-progress pick/drag.
    if (e.key !== "Escape") return;
    if (focusedDevice !== null) focusedDevice = null;
    else patch.cancel();
  }

  // The analog outputs across all bench devices, for the "Listen" selector — each is a monitorable tap (the
  // output is rendered as a voltage, so only analog ports qualify; a digital out is heard via the DA→speaker).
  const analogOutputs = $derived(
    session.scene.patch.devices.flatMap((d) => {
      const desc = session.catalog.find((c) => c.typeId === d.typeId);
      return (desc?.ports ?? [])
        .filter((p) => p.direction === "output" && p.domain === "analog")
        .map((p) => ({
          device: d.id,
          port: p.id,
          key: `${d.id}:${p.id}`,
          label: `${desc?.name} · ${p.label}`,
        }));
    }),
  );
  // The selector's current value ("device:port") — the scene's output tap.
  const tapKey = $derived(
    `${session.scene.patch.output.device}:${session.scene.patch.output.port}`,
  );
  function setTap(key: string): void {
    const tap = analogOutputs.find((o) => o.key === key);
    if (!tap) return;
    session.proposeTopology("change monitored output", (scene) => {
      scene.patch.output = { device: tap.device, port: tap.port };
    });
  }

  // --- Bench gear (add / remove) --------------------------------------------------------------------
  // The supporting cast is no longer fixed: any catalog device can join the bench. Add appends an unwired
  // instance to the stack; remove drops it (never the DUT — the bench is about it — and `removeDevice`
  // itself guards the monitored tap). Both change the runnable patch, so both hot-swap.
  function addDevice(typeId: string): void {
    const id = newDeviceId(typeId);
    session.proposeTopology(`add ${typeId}`, (scene) => addBenchDevice(scene, typeId, id));
  }
  function removeBenchDevice(id: string): void {
    if (id === BENCH_DEVICE) return;
    if (focusedDevice === id) focusedDevice = null;
    session.proposeTopology(`remove ${id}`, (scene) => removeDevice(scene, id));
  }
  // Close the containing <details> menu after a chip click (so it doesn't linger open over the stage).
  function closeMenu(e: Event): void {
    (e.currentTarget as HTMLElement | null)?.closest("details")?.removeAttribute("open");
  }

  // --- Keyboard / keybed ----------------------------------------------------------------------------
  // Every bench device with an events (MIDI) input — the keybed's possible targets (the synth source, the
  // DUT if it's an instrument, and anything else added). "Send to" picks which one(s) the notes play.
  function descOf(deviceId: string) {
    return session.descriptorOf(deviceId);
  }
  const eventInputs = $derived(
    session.scene.patch.devices
      .map((d) => ({ id: d.id, desc: descOf(d.id) }))
      .filter((d) => d.desc?.ports.some((p) => p.direction === "input" && p.domain === "events"))
      .map((d) => ({ id: d.id, name: d.desc?.name ?? d.id })),
  );
  // "Send to": "all" (every event input) or a single device id. Falls back to "all" if the chosen device
  // goes away (e.g. a route change to a DUT without a MIDI input).
  let sendTo = $state<string>("all");
  $effect(() => {
    if (sendTo !== "all" && !eventInputs.some((d) => d.id === sendTo)) sendTo = "all";
  });
  // A cable-driven event input ignores host notes, so drop it from the broadcast (matches the scene view's
  // keybed-disable rule); an explicitly-selected single target is still sent (the user asked for it).
  const noteTargets = $derived(
    sendTo === "all"
      ? eventInputs
          .filter((d) => {
            const desc = descOf(d.id);
            return desc ? !eventsInputDriven(session.scene, desc, d.id) : false;
          })
          .map((d) => d.id)
      : [sendTo],
  );
  const playNote = wireKeyboardInput(session, () => noteTargets);

  // Web MIDI (hardware controllers): the scene view wires this on start; the bench must too, or a
  // plugged-in controller does nothing here. Request access once the engine is up (so notes have
  // somewhere to go) and route every note through the same `playNote` fan-out QWERTY/keybed use. A
  // cable-driven target is dropped by `noteTargets`, so MIDI follows the same "Send to" rules.
  let midiWired = false;
  $effect(() => {
    if (!session.ready || midiWired) return;
    midiWired = true;
    session.wireMidi(playNote);
  });

  let keybedOpen = $state(true);
  // The debug surface is a collapsible right-hand drawer (view-only state — pins persist in the scene,
  // but whether the drawer is open is ephemeral). Open by default so the instrumentation is visible.
  let debugOpen = $state(true);

  // --- Device focus mode (sit down at a device) -----------------------------------------------------
  // The same large interaction surface the scene view opens — for the 8i6 it's the Focusrite
  // Control routing matrix, which is how you actually route an input to an analog output on the bench.
  // Reuses the shared focusUi / isFocusable machinery; note input follows focus to the focused device.
  const FOCUS_FACE_WIDTH_PX = 720;
  let focusedDevice = $state<string | null>(null);
  let focusSurfaceEl = $state<HTMLElement | undefined>();
  const focused = $derived.by(() => {
    if (focusedDevice === null) return null;
    const device = session.scene.patch.devices.find((d) => d.id === focusedDevice);
    const desc = device ? descOf(device.id) : undefined;
    if (!device || !desc || !isFocusable(desc)) return null;
    return { device, desc };
  });
  // Move keyboard focus into the surface when it opens (a basic focus-trap), mirroring the scene view.
  $effect(() => {
    if (focusedDevice !== null) focusSurfaceEl?.focus();
  });
</script>

<svelte:window
  onpointerdowncapture={resumeOnce}
  onpointermove={(e) => patch.hover(e)}
  onkeydown={onKeyDown}
/>

<main class="workbench" class:drawer-open={!!requested && debugOpen}>
  <Notice {session} />
  <EditNotice {session} {patch} />
  {#if !session.ready}
    {#if session.engine.kind !== "failed"}
      <p class="booting">Booting engine… <span class="muted">{session.status}</span></p>
    {/if}
  {:else if requested}
    <header class="head">
      <span class="name">{requested.name}</span>
      <span class="muted">{requested.typeId}</span>
      <!-- Open is now a per-device chip in each device's hover header (BenchStage), mirroring the scene
           view — no special global button. -->
      <!-- Add gear to the bench (the supporting cast is no longer fixed) — the same catalog palette the
           scene view uses, tucked in a drawer. Each chip appends an unwired instance to the stack. -->
      <details class="menu">
        <summary>+ Add</summary>
        <div class="menu-panel palette">
          {#each session.catalog as d (d.typeId)}
            <button
              type="button"
              class="add-chip"
              onclick={(e) => {
                addDevice(d.typeId);
                closeMenu(e);
              }}
            >
              {d.name}
            </button>
          {/each}
        </div>
      </details>
      <!-- Listen: which analog output feeds the monitor (the audible tap). Patching is jack-only, so this
           picks the tap without overloading a jack click. -->
      <label class="listen">
        Listen
        <select
          aria-label="monitored output"
          value={tapKey}
          onchange={(e) => setTap(e.currentTarget.value)}
        >
          {#each analogOutputs as o (o.key)}
            <option value={o.key}>{o.label}</option>
          {/each}
        </select>
      </label>
      <!-- Always-visible drawer toggle (the collapsed drawer has no on-stage handle to find). -->
      <button
        type="button"
        class="debug-toggle"
        aria-expanded={debugOpen}
        onclick={() => (debugOpen = !debugOpen)}
      >
        {debugOpen ? "▸" : "◂"} Debug
      </button>
      <button type="button" class="back" onclick={() => navigate("/")}>← scene view</button>
    </header>
    {#if benchMismatch}
      <div class="mismatch">
        The bench still shows {session.descriptorOf(BENCH_DEVICE)?.name ?? "another device"}.
        <button type="button" onclick={loadBench}>Load {requested.name}</button>
      </div>
    {/if}
    <BenchStage
      {session}
      desc={requested}
      {patch}
      offsetFor={benchOffset}
      drag={benchDrag}
      onPreviewCandidate={previewPlacement}
      onPreviewCommit={commitPlacementPreview}
      onPreviewCancel={clearPlacementPreview}
      onRemove={removeBenchDevice}
      onOpen={(id) => (focusedDevice = id)}
      bind:api={benchApi}
    />
    {#if eventInputs.length > 0}
      <!-- Play the rig via the shared keybed + QWERTY (same session.playNote / heldNotes as the scene
           view). "Send to" targets the MIDI inputs; the strip is sticky at the bottom and collapsible. -->
      <div class="keybed-row" class:collapsed={!keybedOpen}>
        <div class="keybed-head">
          <button
            type="button"
            class="collapse"
            aria-expanded={keybedOpen}
            onclick={() => (keybedOpen = !keybedOpen)}
          >
            {keybedOpen ? "▾" : "▸"} Keyboard
          </button>
          <label class="send-to">
            Send to
            <select value={sendTo} onchange={(e) => (sendTo = e.currentTarget.value)}>
              <option value="all">All MIDI inputs</option>
              {#each eventInputs as d (d.id)}
                <option value={d.id}>{d.name}</option>
              {/each}
            </select>
          </label>
        </div>
        {#if keybedOpen}
          <Keybed held={session.heldNotes} onNote={playNote} disabled={noteTargets.length === 0} />
        {/if}
      </div>
    {/if}
    <!-- The audio debug surface lives in a collapsible right-hand drawer so it doesn't add to
         the bench's vertical stack: always-on header (level/tap/latency/losses) + MIDI monitor + a
         filter+pin watch-list over the rig's params/configs/readouts. Reads the shared session. Toggled
         from the always-visible header "Debug" button; the × here just collapses it. -->
    {#if debugOpen}
      <aside class="debug-drawer">
        <div class="drawer-head">
          <span class="drawer-title">Debug</span>
          <button
            type="button"
            class="drawer-close"
            aria-label="collapse debug panel"
            onclick={() => (debugOpen = false)}>›</button
          >
        </div>
        <DebugPanel {session} />
      </aside>
    {/if}
    {#if focused}
      {@const f = focused}
      {@const Surface = focusUi(f.device.typeId)}
      <!-- Device focus overlay — the same large surface the scene view opens. For the 8i6
           this is the Focusrite Control routing matrix; click the backdrop or press Esc to leave. -->
      <div
        class="focus-backdrop"
        role="button"
        tabindex="-1"
        aria-label="close focus"
        onclick={(e) => {
          if (e.target === e.currentTarget) focusedDevice = null;
        }}
        onkeydown={(e) => {
          if (e.key === "Enter") focusedDevice = null;
        }}
      >
        <div
          class="focus-surface"
          bind:this={focusSurfaceEl}
          role="dialog"
          aria-modal="true"
          aria-label={`${f.desc.name} — focus`}
          tabindex="-1"
        >
          <header class="focus-head">
            <span class="focus-name">{f.desc.name}</span>
            <button type="button" class="focus-close" onclick={() => (focusedDevice = null)}>
              Close
            </button>
          </header>
          {#snippet focusFace()}
            <Surface
              device={f.device.id}
              typeId={f.device.typeId}
              name={f.desc.name}
              params={f.desc.params}
              ports={f.desc.ports}
              readouts={f.desc.readouts}
              configs={f.desc.configs}
              matrix={f.desc.matrix}
              recorder={f.desc.recorder}
              valueFor={(id) => session.paramValue(f.device.id, f.desc, id)}
              readingFor={(id) => session.readingFor(f.device.id, id)}
              onParam={(p, v) => session.onParamInput(f.device.id, p, v)}
              configFor={(k) => session.configValue(f.device.id, f.desc, k)}
              onConfig={(k, v) => session.onConfigInput(f.device.id, k, v)}
              heldNotes={session.heldNotes}
              notesDriven={eventsInputDriven(session.scene, f.desc, f.device.id)}
              onNote={(on, note) => session.playNote(f.device.id, on, note)}
              daw={session.dawUi(f.device.id)}
            />
          {/snippet}
          <!-- The focus copy is its own non-patchable face instance (its jacks share the bench's keys). -->
          <div
            class="focus-body"
            data-face-instance={faceInstanceId({ kind: "focus", windowId: "bench" }, f.device.id)}
            data-face-state="presented"
            data-interaction="disabled"
          >
            {#if hasFocusSurface(f.device.typeId)}
              {@render focusFace()}
            {:else}
              {@const fp = footprint(f.desc.formFactor)}
              {@const zoom = FOCUS_FACE_WIDTH_PX / fp.width}
              <div
                class="focus-zoom-sizer"
                style:width="{fp.width * zoom}px"
                style:height="{fp.height * zoom}px"
              >
                <div
                  class="focus-zoom"
                  style:width="{fp.width}px"
                  style:height="{fp.height}px"
                  style:transform="scale({zoom})"
                >
                  {@render focusFace()}
                </div>
              </div>
            {/if}
          </div>
        </div>
      </div>
    {/if}
  {:else}
    <!-- Catalog index: the bare /devices route, or an unknown typeId. -->
    <header class="head">
      <span class="name">Device workbench</span>
      {#if typeId}<span class="muted">unknown device “{typeId}”</span>{/if}
      <button type="button" class="back" onclick={() => navigate("/")}>← scene view</button>
    </header>
    <ul class="index">
      {#each session.catalog as d (d.typeId)}
        <li>
          <button type="button" class="dev" onclick={() => navigate(`/devices/${d.typeId}`)}>
            {d.name} <span class="muted">{d.typeId}</span>
          </button>
        </li>
      {/each}
    </ul>
  {/if}
</main>

<style>
  .workbench {
    padding: 1.5rem 2rem;
    font: 15px/1.5 var(--ae-font-ui);
    color: var(--ae-text-secondary);
  }
  /* The header pins to the top while the bench scrolls beneath it (bg hides content passing under). */
  .head {
    position: sticky;
    top: 0;
    z-index: 5;
    display: flex;
    align-items: baseline;
    gap: 0.8rem;
    padding: 0.75rem 0;
    margin-bottom: 0.5rem;
    background: var(--ae-bg-room);
  }
  .name {
    font-size: 1.2rem;
    color: var(--ae-text-strong);
  }
  .mismatch {
    display: flex;
    align-items: center;
    gap: 0.8rem;
    margin-bottom: 0.5rem;
    font-size: 0.85rem;
    color: var(--ae-text-strong);
  }
  .mismatch button {
    font: inherit;
    padding: 0.2rem 0.7rem;
    cursor: pointer;
    color: var(--ae-text-strong);
    background: var(--ae-bg-chip);
    border: 1px solid var(--ae-line-chip);
    border-radius: var(--ae-radius-control);
  }
  .muted {
    color: var(--ae-text-muted);
    font-size: 0.85rem;
  }
  /* "+ Add" gear palette — a chip-triggered drawer, mirroring the scene view's toolbar menu. */
  .menu {
    position: relative;
  }
  .menu > summary {
    list-style: none;
    cursor: pointer;
    user-select: none;
    padding: 0.4em 1em;
    font-size: 0.85rem;
    color: var(--ae-text-strong);
    background: var(--ae-bg-chip);
    border: 1px solid var(--ae-line-chip);
    border-radius: var(--ae-radius-control);
  }
  .menu > summary::-webkit-details-marker {
    display: none;
  }
  .menu[open] > summary,
  .menu > summary:hover {
    background: var(--ae-bg-panel);
  }
  .menu-panel {
    position: absolute;
    top: calc(100% + 0.35rem);
    z-index: 20;
    display: flex;
    gap: 0.5rem;
    padding: 0.6rem;
    background: var(--ae-bg-panel);
    border: 1px solid var(--ae-line-panel);
    border-radius: var(--ae-radius-control);
    box-shadow: 0 8px 24px rgb(0 0 0 / 0.35);
  }
  .palette {
    flex-wrap: wrap;
    align-items: center;
    /* Lay out at the chips' natural (single-row) width, capped by max-width so they wrap into a wide
       grid. Without an explicit width the absolutely-positioned panel shrinks to fit its `.menu`
       containing block (the "+ Add" summary), collapsing every chip onto its own narrow line. */
    width: max-content;
    max-width: 24rem;
  }
  .add-chip {
    font: inherit;
    font-size: 0.75rem;
    padding: 0.2rem 0.6rem;
    border: 1px solid var(--ae-line-chip);
    border-radius: 12px;
    background: var(--ae-bg-chip);
    color: var(--ae-text-strong);
    cursor: pointer;
  }
  .add-chip:hover {
    background: var(--ae-bg-panel);
  }
  /* Device focus overlay — fixed full-viewport modal (the bench has no single relative stage container to
     anchor to like the scene view), above the debug drawer (z 20). */
  .focus-backdrop {
    position: fixed;
    inset: 0;
    z-index: 40;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 2rem;
    background: rgb(0 0 0 / 0.55);
    cursor: default;
  }
  .focus-surface {
    display: flex;
    flex-direction: column;
    gap: 0.8rem;
    max-width: min(90%, 900px);
    max-height: 90%;
    overflow: auto;
    padding: 1rem 1.2rem 1.4rem;
    background: var(--ae-bg-panel);
    border: 1px solid var(--ae-line-panel);
    border-radius: var(--ae-radius-panel);
    box-shadow: var(--ae-shadow-card);
  }
  .focus-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 1rem;
  }
  .focus-name {
    font-size: 1rem;
    font-weight: 600;
    color: var(--ae-text-strong);
  }
  .focus-close {
    font: inherit;
    font-size: 0.72rem;
    padding: 0.2rem 0.7rem;
    color: var(--ae-text-strong);
    background: var(--ae-bg-chip);
    border: 1px solid var(--ae-line-chip);
    border-radius: var(--ae-radius-control);
    cursor: pointer;
  }
  .focus-body {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 1.2rem;
  }
  .focus-body :global(.panel) {
    width: 100%;
    min-height: 220px;
  }
  .focus-zoom-sizer {
    position: relative;
    flex: none;
  }
  .focus-zoom {
    transform-origin: top left;
  }
  .focus-zoom :global(.panel) {
    width: 100%;
    height: 100%;
    min-height: 0;
  }

  /* The Debug toggle in the header is the always-visible open/close control (chip-styled like the other
     header buttons). */
  .debug-toggle {
    font: inherit;
    padding: 0.4em 1em;
    cursor: pointer;
    color: var(--ae-text-strong);
    background: var(--ae-bg-chip);
    border: 1px solid var(--ae-line-chip);
    border-radius: var(--ae-radius-control);
  }
  .debug-toggle[aria-expanded="true"] {
    background: var(--ae-bg-panel);
  }
  /* The debug surface is a collapsible right-hand drawer, pinned to the viewport so it never joins the
     bench's vertical stack. When open, `.workbench.drawer-open` reserves space (padding-right) so the
     header controls and stage aren't covered; the drawer scrolls independently. */
  .workbench.drawer-open {
    padding-right: 23rem;
  }
  .debug-drawer {
    position: fixed;
    top: 0;
    right: 0;
    bottom: 0;
    z-index: 20; /* above the sticky header/keybed (z 5) and any dragged stage device (z 10) */
    width: 21rem;
    overflow-y: auto;
    padding: 1rem 1.1rem 2rem;
    background: var(--ae-bg-room);
    border-left: 1px solid var(--ae-line-panel);
    box-shadow: -10px 0 28px rgba(0, 0, 0, 0.22);
  }
  .drawer-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    margin-bottom: 0.7rem;
  }
  .drawer-title {
    font-size: 0.85rem;
    text-transform: uppercase;
    letter-spacing: var(--ae-legend-spacing);
    color: var(--ae-text-muted);
  }
  .drawer-close {
    font: inherit;
    font-size: 1.1rem;
    line-height: 1;
    cursor: pointer;
    padding: 0.1em 0.5em;
    color: var(--ae-text-strong);
    background: var(--ae-bg-chip);
    border: 1px solid var(--ae-line-chip);
    border-radius: var(--ae-radius-control);
  }
  /* The play strip pins to the bottom while the bench scrolls: a head bar (collapse + "Send to") plus the
     shared on-screen keybed (hidden when collapsed). */
  .keybed-row {
    position: sticky;
    bottom: 0;
    z-index: 5;
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
    padding: 0.6rem 0;
    margin-top: 1rem;
    background: var(--ae-bg-room);
  }
  .keybed-head {
    display: flex;
    align-items: center;
    gap: 1rem;
  }
  .collapse {
    font: inherit;
    cursor: pointer;
    padding: 0.3em 0.8em;
    color: var(--ae-text-strong);
    background: var(--ae-bg-chip);
    border: 1px solid var(--ae-line-chip);
    border-radius: var(--ae-radius-control);
  }
  .send-to {
    display: inline-flex;
    align-items: center;
    gap: 0.4em;
    font-size: 0.85rem;
    color: var(--ae-text-muted);
    text-transform: uppercase;
    letter-spacing: var(--ae-legend-spacing);
  }
  .send-to select {
    font: inherit;
    text-transform: none;
    letter-spacing: normal;
    padding: 0.3em 0.5em;
    color: var(--ae-text-strong);
    background: var(--ae-bg-chip);
    border: 1px solid var(--ae-line-chip);
    border-radius: var(--ae-radius-control);
  }
  /* "Listen" tap selector — pushed to the right, beside the back button. */
  .listen {
    margin-left: auto;
    display: inline-flex;
    align-items: center;
    gap: 0.4em;
    font-size: 0.85rem;
    color: var(--ae-text-muted);
    text-transform: uppercase;
    letter-spacing: var(--ae-legend-spacing);
  }
  .listen select {
    font: inherit;
    text-transform: none;
    letter-spacing: normal;
    padding: 0.3em 0.5em;
    color: var(--ae-text-strong);
    background: var(--ae-bg-chip);
    border: 1px solid var(--ae-line-chip);
    border-radius: var(--ae-radius-control);
  }
  .back {
    font: inherit;
    font: inherit;
    padding: 0.4em 1em;
    cursor: pointer;
    color: var(--ae-text-strong);
    background: var(--ae-bg-chip);
    border: 1px solid var(--ae-line-chip);
    border-radius: var(--ae-radius-control);
  }
  .index {
    list-style: none;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 0.3rem;
    max-width: 30rem;
  }
  .dev {
    width: 100%;
    text-align: left;
    font: inherit;
    padding: 0.5em 0.9em;
    cursor: pointer;
    color: var(--ae-text-strong);
    background: var(--ae-bg-chip);
    border: 1px solid var(--ae-line-chip);
    border-radius: var(--ae-radius-control);
  }
  .dev:hover {
    background: var(--ae-bg-panel);
  }
</style>
