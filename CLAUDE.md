# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

---

## 1. The crates

`docs/IMPLEMENTATION_PLAN.md` is the authoritative source for story/epic progress and what's next — don't
duplicate that state here. The workspace layout:

- **`crates/engine`** — the headless voltage engine: units/buffers, electrical local-solve, FIR
  converters, the `Node`/`Graph`/`compile`/`Schedule` core, the AD/DA + carrier seam, DSP nodes, and
  the two input lanes (events + control params). Serde-free and UI-free.
- **`crates/devices`** — the product/content layer: the device **catalog** (builder + UI descriptor),
  the serializable **scene/`Patch` IR**, and `build_patch`. Depends on `engine` + serde.
- **`crates/capture`** — the implicit off-sim-clock capture (speaker volts → host samples); shared by
  `harness` and `wasm-bindings`.
- **`crates/wasm-bindings`** — `SceneEngine` (the real-time, scene-driven surface the AudioWorklet
  drains) + the `catalog`/`parse_patch` JS bridge.
- **`crates/harness`** — native offline WAV render driver + a terminal waveform-plot demo binary.
- **`web/`** — the Vite + TypeScript + Svelte browser harness that hosts the engine in an AudioWorklet.

### Commands

Toolchain note in §2 applies (prefix with `source "$HOME/.cargo/env" &&`). Aliases live in
`.cargo/config.toml`.

```sh
cargo build                       # build the workspace
cargo test                        # all Rust tests
cargo test -p engine             # one crate's tests
cargo test <name>                # one test by name substring
cargo lint                        # clippy, all targets, warnings-as-errors
cargo wasm                        # wasm32 portability check (engine + capture + bindings)
cargo docs                        # doc build, broken-intra-doc-link / bare-URL lints denied
cargo fmt --check                 # formatting check (drop --check to apply)
```

Full pre-push gate (mirrors CI):
`scripts/check-plan-refs.sh && cargo fmt --check && cargo lint && cargo test && cargo wasm && cargo docs`.

Browser harness (the web project is **pnpm**-managed — `pnpm-lock.yaml`): `cd web && pnpm install &&
pnpm run wasm && pnpm run dev` (then open `http://localhost:5173/`). **In an fx run** the setup hook has
already done the install + wasm build, and 5173 belongs to whoever got there first — start the server on
the leased port instead: `cd web && pnpm run dev --port "$VITE_PORT"` (see `fx.toml`). `pnpm run wasm` rebuilds the WASM
artifact via `web/build-wasm.sh` (wraps `wasm-pack`); `pnpm run check` runs Biome; `pnpm run typecheck`
runs `svelte-check`; `pnpm run test` runs Vitest.

**Hot loop (Story 6.4):** for engine-Rust iteration, run `pnpm run wasm:watch` alongside `pnpm run dev`.
It watches `crates/` (via `cargo watch` — install once with `cargo install cargo-watch`) and re-runs
`build-wasm.sh` on every Rust save; a Vite plugin full-reloads the page when the rebuilt artifact lands.
The device bench (`/devices/<typeId>`) restores itself from the URL (repatch, params, **pins**) and needs
**one click** to sound again (browser autoplay suspends audio on each reload — not a bug).

`pnpm run format` is the one formatter to run before handing off web changes: it runs Biome
(`format:biome`, everything except `.svelte`) then Prettier (`format:svelte`, the `.svelte` files —
Biome doesn't format Svelte). Run it after editing any web file.

## 2. How we work (the task loop)

Work happens in one of two modes. **Factory mode** applies whenever you're running as an fx ticket run —
you're in an fx worktree with a ticket key (`AES-<n>`) and a `.work/<KEY>/` folder. Otherwise it's
**interactive mode** (the user is in the session with you). When unsure, assume interactive.

### 2a. Factory mode (fx runs)

The ticket is the authorization: approving/queuing it authorizes its listed scope, the tasks it implies,
and one commit per task. The user's verification gate moves from "every commit" to the PR.

1. **Plan in `.work/<KEY>/plan.md`** (intent, approach, slices table, decisions) and keep
   `.work/<KEY>/worklog.md` current (dated entries: did / learned / next). For Story work, also
   write/refresh the Story's program-design companion file as usual.
2. **Design review only when asked.** If the ticket says to get the design reviewed (or the work crosses
   a stop condition below), write the design, then ask through the **fx inbox** and wait — not in chat.
   Record the answer and its inbox id in `plan.md` ("Decisions (approved, I-<id>)").
   Otherwise proceed through the tasks without stopping between them.
3. **Gate each task green** (`cargo fmt --check && cargo lint && cargo test && cargo wasm && cargo docs`,
   plus `pnpm run format`/`check`/`typecheck`/`test` when `web/` changed), then **commit it** on the
   ticket branch: one focused commit per task, subject `<KEY>: Task X.Y.Z — <what>`. Don't fold
   pre-existing unrelated changes into it.
4. **Never push, merge, rebase onto `main`, or open the PR yourself** — `fx ship`/`fx merge` do that. Finish
   by writing the PR draft in `.work/<KEY>/pr.md` and committing it (`<KEY>: PR draft + worklog`).
5. **Stop and ask via the inbox** on: an architectural gap or change to a §5 non-negotiable, a material
   scope change beyond the ticket, a shared contract/schema change the ticket didn't plan for, or a
   failing gate you can't fix within scope. Record the open question in `plan.md` before asking.
6. **System-modifying commands** (package installs, `brew`, global config): request them through the
   inbox with the exact command; don't run them. Project-local tooling — `cargo`, `pnpm install`,
   `pnpm run wasm`, the dev server on `$VITE_PORT` — is normal work.
7. Browser checks: drive the page yourself (Playwright) against `$VITE_PORT`; there's no human to paste
   screenshots. For visual-approval gates (e.g. `add-audio-equipment`), post the evidence to the inbox and
   wait for approval.

### 2b. Interactive mode

This governs every body of work when the user is in the session:

1. **Create tasks** for the work before starting.
2. **Draft the task's program design first, and do not start implementing until the user has gone
   through it with you.** Before each task, write/refresh its program-design entry in the Story's
   companion file, then **stop and review it together** — the user must sign off on the shape of the
   code before any implementation begins. Do not roll from drafting the design straight into writing
   code unless the user has separately given permission to proceed without the review.
3. After completing a task, make sure it **compiles, lints, and passes tests** before reporting it done.
4. **Do not commit.** Stop and let the user verify what was done.
5. **Discuss and follow up** on any changes together — the user commits the code himself.
6. When the user says he has verified and committed, **review his commit message** to confirm it
   accurately reflects the work.

In interactive mode, never run `git commit` unless explicitly asked. Committing is the user's
verification gate, not a mechanical step.

**System-modifying commands are the user's to run** — package installs, `brew`, global toolchain/config
changes, network installers. Surface the exact command and let the user run it (via `! <command>`).
Editing repo files and running project-local tooling (`cargo build`/`test`, etc.) is normal work.

> Toolchain note: this tool's non-interactive shell doesn't source `~/.zshenv`, so `cargo` isn't on
> PATH by default. Prefix cargo invocations with `source "$HOME/.cargo/env" &&`. Rust is managed by
> rustup (stable 1.96+); the `wasm32-unknown-unknown` target is installed.

## 3. Source of truth: read the plans first

Two documents govern everything. Keep them authoritative; update them when a decision changes.

| Doc | Role |
| --- | --- |
| `docs/PROJECT_PLAN.md` | The *what and why* — vision, domain model, engine design, staged roadmap (§9), risks. |
| `docs/IMPLEMENTATION_PLAN.md` | The *order and granularity* — Epic → Story → Task. Epic 1 is detailed to Task level; later epics stay coarse on purpose. |

Before working a task: find it in `IMPLEMENTATION_PLAN.md` and honor its **Goal / Watch out / Validate**
notes — they encode decisions and traps not recoverable from code. Each Story ends with a **Validate**
gate; don't start the next Story until it's green.

`docs/osku_rust_concepts.md` and `docs/osku_physics_concepts.md` are the user's running learning
references (Rust, and audio/electrical physics) — **tracked in git** (the `osku_` prefix marks them as
his personal references kept in-repo for easy access). In interactive mode, when you explain a **new**
Rust or physics concept to the user, append it to the matching file (organized by its existing numbered sections, in the same
terse house style — update the Contents list when adding a section), so each stays a complete
cross-context reference. Factory runs don't edit these files; they're refreshed afterwards (e.g.
via `guided-reading` on a merged Story).

## 4. What this project is

A headless-first, voltage-native audio-engineering simulator. The central idea: in the analog domain the
signal **is a real oversampled voltage waveform in volts**, not a buffer with metadata. Levels, impedance
loss, clipping, noise, DC, phantom power, and hum must **emerge from the voltage physics** — never be
flagged or special-cased. Digital samples exist only *after* a modeled AD converter. **Derive everything
from the physical (volts) model, never the reverse.**

## 5. Architecture decisions — non-negotiable

Settled in design; these constrain every epic. Violating one is a bug, not a style choice.

- **Engine in Rust** (native for dev/test, `wasm32` + SIMD for the browser). **UI in TypeScript**, a pure
  consumer of the published engine API — never reaching into engine internals.
- **Two distinct signal types, never conflated:** `VoltageBuffer` (oversampled, linear volts, analog) vs
  `SampleBuffer` (digital, dBFS). AD/DA converters are the *only* bridge. (`SampleBuffer` and the digital
  domain don't exist until Story 1.6.)
- **Block-based, pull-based core:** `compile(graph) -> Schedule`, then `schedule.process(...)` — one code
  path for offline *and* real-time. Offline render is a test harness; **real-time interactive is the north star.**
- **Local solve only:** Thévenin source + voltage divider + cable R·C. No global nodal/SPICE solve — pro
  devices buffer their I/O, so connections solve locally. The schedule is a partitionable DAG.
- **Two input lanes:** smoothed continuous **control params** (knobs, de-zippered) and sample-accurate
  timestamped **events** (note-on/off, gate). Keep them genuinely separate.
- **Deterministic given a seed** (noise, hum phase) so tests and golden-file renders are stable.

## 6. Rust engineering conventions

These flow from the decisions above and should hold from day one.

### Crate layout (Task 1.1.1)
A Cargo workspace: `engine` (core lib) now, plus placeholder `wasm-bindings` and a render/CLI
test-harness crate so the shape doesn't churn later. Platform-specific code is gated and kept out of
`engine` core; the core stays portable to `wasm32`.

Module files use the **`<name>.rs` + `<name>/` folder** style (e.g. `signal.rs` alongside
`signal/buffer.rs`), not `mod.rs`. Leaf modules are just `<name>.rs`.

### Type design
- **Units are newtypes.** `Volts` (and peers) are distinct types, not bare `f32`. No implicit numeric
  conversion between domains — conversions are explicit, named helpers (e.g. `dbu_to_volts`), tested
  against hand calcs.
- **The signal-type split is the spine of correctness.** Never add a path that turns a `VoltageBuffer`
  into a `SampleBuffer` (or shares their rate) outside an AD/DA converter.
- **Buffers store linear values.** dB / dBFS are *measurement units* produced by conversion helpers,
  never a storage format. A buffer holding dB is a category error.

### Hot-path discipline (the `process` path)
Non-negotiable because a panic or glitch in a WASM AudioWorklet kills the audio stream. Win this from
day one while still headless — retrofitting it is painful.
- **No allocation.** Pre-allocate all buffers/scratch in a pool/arena at `compile` time; `process` only
  reads and writes them. No `Vec` growth, `Box`, `format!`, or collection building in the loop.
- **No panics.** No `unwrap`/`expect`/`panic!`/indexing that can panic, no `Result` returns. All fallible
  validation happens at construct/compile time; `process` is total.
- **Lock-free.** Cross-thread lanes (params, events, schedule swap) use lock-free structures; no `Mutex`
  on the audio path.
- **Flush denormals**, and prefer branch-light arithmetic in inner loops.
- Validation, allocation, and error reporting live in **graph construction and `compile`** — the two
  places that *are* allowed to be fallible and allocate.

### Determinism
All randomness flows through the seeded `Rng` (uniform + Gaussian, splittable per-device), built on
`rand_pcg` + `rand_distr` with `default-features = false` and seeded explicitly via `seed_from_u64`.
**No `thread_rng`, no ambient `Instant::now`/`SystemTime`** in the engine — they break reproducibility
and WASM portability. Same seed ⇒ identical output.

> Do **not** add `rand` with default features: it pulls `getrandom`, which fails to compile on
> `wasm32-unknown-unknown` (and we never want ambient entropy anyway). Keep `default-features = false`.

### Testing
- `approx` for float assertions; never `==` on floats.
- Analog-domain tests assert a number **computed by hand, with the hand calc in a comment** — tests are
  the oracle there (you can't hear cable loss or impedance ratios).
- Determinism makes golden-file render tests viable later (Epic 2).

### No project-plan ids in code
Plan ids — `Story 8.1`, `Task 5.7.8`, `Epic 4`, bare ids like `pre-4.6`, `PROJECT_PLAN §5.6`, and the
personal `osku_*` notes — belong in `docs/` and commit messages, **never in source, comments or test
names**. Comments say what the code does and why, in the present tense; history lives in git. Name a
design concept ("the clock-domain rule") instead of citing a plan section. `scripts/check-plan-refs.sh`
enforces this in CI and the pre-push gate.

## 7. Numeric & rate model — settled

- **One fundamental clock: the analog rate** — the proxy for "continuous." A parameter, never a constant.
  There is **no global oversample factor and no global digital base rate.** Digital sample rates are
  **per-converter, emergent**, stamped onto data by the AD that produced it. Crossing any clock boundary
  (analog→digital, or digital→digital between mismatched converters) is a *resample*. Don't build a type
  that can express a global analog↔digital rate relationship — there isn't one.
- **Scalar policy:** `f32` storage; reach for `f64` only where precision demands it (accumulators —
  summing nodes, filter state, the AD anti-alias filter).

## 8. Workflow conventions

- **Branches:** one per **Story**, `e<epic>-s<story>/<short-story-slug>` (e.g. `e1-s2/electrical-primitives`).
  A Story's Tasks are commits on that branch; PR (or fast-forward) to `main` and delete on merge once
  the Story's *Validate* gate is green. **In factory mode fx owns the branch and worktree** — work on the
  branch you were started on; don't create, rename or delete branches. Story ordering ("don't start the
  next Story until Validate is green") is expressed as ticket `blocked_by`/stacking, not checked by hand.
- **Cargo aliases** (in `.cargo/config.toml`) shortcut the commands with fiddly flags:
  - `cargo lint` → clippy, all targets, warnings-as-errors
  - `cargo wasm` → wasm32 portability check (engine + bindings)
  - `cargo docs` → doc build with broken-intra-doc-link and bare-URL lints denied (via
    `[build] rustdocflags`, which apply only to rustdoc — never rustc)
  - `cargo test` and `cargo fmt --check` are used as-is (already short; `fmt` isn't aliasable)
  - **Full pre-push gate** (mirrors CI): `scripts/check-plan-refs.sh && cargo fmt --check && cargo lint && cargo test && cargo wasm && cargo docs`
- **CI** (`.github/workflows/ci.yml`) runs those same five gates plus `Swatinem/rust-cache`. WASM
  release profile is `panic = "abort"`; crate-level lints deny `clippy::all` and `unsafe_code`.

## 9. Validation philosophy

Audio is the ground-truth oracle for DSP (you can hear wrong dynamics/filters). **Tests are the oracle for
the analog domain** — cable loss, impedance ratios, noise floors, and calibration can't be heard reliably,
so they're asserted numerically against hand calculations.

## 10. Known traps (hard-won; read before touching the area)

- **Catalog vs web split.** The Rust `devices` catalog holds *specs* (ports, params, ranges, connector,
  form-factor dims); `web/` holds *rendering* (`skin.ts` finish/cap/`ioFace`, `focus.ts` surfaces). Don't
  add UI-presentation fields to catalog entries.
- **WASM is not rebuilt by the gates.** Any change crossing `catalog()`/`cable_catalog()`/`parse_patch`
  is invisible in the browser until `pnpm run wasm` (or `wasm:watch`) rebuilds `web/public/`. Rebuild
  before browser-checking, and mention it in the handoff/PR.
- **Rust ↔ web contract fixtures.** Changing the catalog, cables or `Patch` makes
  `web/test/fixtures/engine-contract.json` stale; refresh it with
  `UPDATE_WEB_CONTRACT=1 cargo test -p devices --test web_contract`, then run `pnpm run test`. If a param,
  port or config id changed meaning, bump `SCHEMA_VERSION` and run `UPDATE_SAVED_IDS=1 pnpm run test saved-ids`.
- **`$state` → `postMessage`.** Svelte 5 `$state` values are Proxies; posting them to the worklet throws
  `DataCloneError`. Pass `$state.snapshot(...)` (see `plainPatch()` in `web/src/session.svelte.ts`) at every boundary.
- **Biome.** `/biome.json` is strict JSON — a comment silently drops Biome to default config. One config
  at the repo root (`"root": true`); `.svelte` is excluded (svelte-check + Prettier own it; Biome's
  on-save fix corrupts Svelte files).
- **"Global CSS leak" in dev** is usually a stale vite-plugin-svelte style module, not a source bug: curl
  `…/X.svelte?svelte&type=style&lang.css` and look for `.s-<hash>`; restart Vite / clear
  `web/node_modules/.vite`. Don't paper over it with defensive selectors.
- **Screenshots of the running sim can hang** tools that wait for idle (continuous rAF + worklet + HMR).
  For geometry/rendering bugs prefer a temporary `TEMP DEBUG` text/overlay dump of computed values over
  pixel-reading; remove it in the fix.
- **Tree drift.** A stopped agent may have left edits; `git status`/`git diff` before debugging behavior
  that contradicts the code you remember.
