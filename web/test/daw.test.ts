import { describe, expect, it, vi } from "vitest";
import { DawController, planPlaybackFeed } from "../src/daw";
import type { ControlMessage } from "../src/engine";
import { StorageClient, type StorageWorker } from "../src/storage-client";
import type { StorageRequest } from "../src/storage-protocol";

describe("planPlaybackFeed", () => {
  // Small chunk/highwater so the arithmetic is easy to read: feed 4-byte chunks up to 8 bytes ahead.
  const CHUNK = 4;
  const HIGH = 8;

  it("pre-fills up to the high-water mark at the start (nothing consumed yet)", () => {
    const plan = planPlaybackFeed(100, 0, 0, 0, CHUNK, HIGH);
    // occupancy = fed - 0 must stay < 8 → feed two 4-byte chunks (fed reaches 8, then stops).
    expect(plan.chunks).toEqual([
      [0, 4],
      [4, 8],
    ]);
    expect(plan.cursor).toBe(8);
    expect(plan.fed).toBe(8);
  });

  it("tops up only as the playhead consumes (steady state)", () => {
    // Already fed 8, consumed 4 → occupancy 4 < 8, room for one more chunk (fed→12, occ→8).
    const plan = planPlaybackFeed(100, 8, 8, 4, CHUNK, HIGH);
    expect(plan.chunks).toEqual([[8, 12]]);
    expect(plan.cursor).toBe(12);
    expect(plan.fed).toBe(12);
  });

  it("feeds nothing when the ring is already full to high-water", () => {
    const plan = planPlaybackFeed(100, 8, 8, 0, CHUNK, HIGH); // occupancy 8, not < 8
    expect(plan.chunks).toEqual([]);
    expect(plan.cursor).toBe(8);
    expect(plan.fed).toBe(8);
  });

  it("stops at the end of the take (last chunk is short)", () => {
    // 10-byte take, cursor 8, plenty of room → feed the final 2 bytes and no more.
    const plan = planPlaybackFeed(10, 8, 8, 8, CHUNK, HIGH);
    expect(plan.chunks).toEqual([[8, 10]]);
    expect(plan.cursor).toBe(10);
  });

  it("catches up after an underrun (consumed outran fed)", () => {
    // fed 8, consumed 16 → occupancy negative; feed until occupancy reaches high-water again.
    const plan = planPlaybackFeed(100, 8, 8, 16, CHUNK, HIGH);
    // Need fed - 16 < 8 to stop → fed must reach 24: from 8, that's four 4-byte chunks (8→24).
    expect(plan.chunks).toEqual([
      [8, 12],
      [12, 16],
      [16, 20],
      [20, 24],
    ]);
    expect(plan.fed).toBe(24);
  });

  it("is a no-op once the whole take has been fed", () => {
    const plan = planPlaybackFeed(10, 10, 10, 0, CHUNK, HIGH);
    expect(plan.chunks).toEqual([]);
    expect(plan.cursor).toBe(10);
  });
});

/** A storage worker that holds each request until the test answers it. */
class HeldWorker implements StorageWorker {
  onmessage: StorageWorker["onmessage"] = null;
  requests: StorageRequest[] = [];
  takes = new Map<string, Uint8Array>();
  failing = new Set<string>();

  postMessage(msg: StorageRequest): void {
    this.requests.push(msg);
  }

  /** Answer every request made so far, in order, then let the controller act on the answers. */
  async answer(): Promise<void> {
    for (const msg of this.requests.splice(0)) {
      if (msg.cmd === "append") continue;
      const key = `${msg.deviceId}:${msg.track}`;
      const data = this.failing.has(key)
        ? ({ id: msg.id, ok: false, error: "locked" } as const)
        : ({ id: msg.id, ok: true, pcm: this.takes.get(key) ?? new Uint8Array(0) } as const);
      this.onmessage?.({ data } as Parameters<NonNullable<StorageWorker["onmessage"]>>[0]);
    }
    await new Promise((resolve) => setTimeout(resolve));
  }
}

const HIGHWATER_FRAMES = 4096; // 16 KiB of mono f32

/** `frames` samples whose value is their own index, so any slip shows up as a wrong number. */
function ramp(frames: number): Uint8Array {
  return new Uint8Array(Float32Array.from({ length: frames }, (_, i) => i).buffer);
}

/** A stand-in for the engine's side of the message contract: rings, playhead and seek echo. */
class FakeEngine {
  sent: ControlMessage[] = [];
  #rings = new Map<string, number[]>();
  #rolling = new Set<string>();
  #playhead = new Map<string, number>();
  #cue = new Map<string, number>();

  receive = (msg: ControlMessage): void => {
    this.sent.push(msg);
    if (msg.type === "transport" && msg.action === "play") this.#rolling.add(msg.device);
    if (msg.type === "transport" && msg.action === "stop") {
      this.#rolling.delete(msg.device);
      this.#clear(msg.device);
    }
    if (msg.type === "seek") {
      this.#clear(msg.device);
      this.#playhead.set(msg.device, msg.pos);
      this.#cue.set(msg.device, msg.cue);
      for (const { track, bytes } of msg.preroll) this.#feed(msg.device, track, bytes);
    }
    if (msg.type === "feedPlayback") this.#feed(msg.device, msg.track, msg.bytes);
  };

  #clear(device: string): void {
    for (const [key, ring] of this.#rings) if (key.startsWith(`${device}:`)) ring.length = 0;
  }

  #feed(device: string, track: number, bytes: Uint8Array): void {
    const key = `${device}:${track}`;
    const ring = this.#rings.get(key) ?? [];
    for (const v of new Float32Array(bytes.slice().buffer)) ring.push(v);
    expect(ring.length * 4).toBeLessThanOrEqual(1 << 15); // the engine would drop the chunk
    this.#rings.set(key, ring);
  }

  isRolling(device: string): boolean {
    return this.#rolling.has(device);
  }

  /** Render `frames` of one track; an empty ring plays silence. */
  render(device: string, track: number, frames: number): number[] {
    if (!this.isRolling(device)) return new Array(frames).fill(0);
    this.#playhead.set(device, (this.#playhead.get(device) ?? 0) + frames);
    const got = this.#rings.get(`${device}:${track}`)?.splice(0, frames) ?? [];
    return [...got, ...new Array(frames - got.length).fill(0)];
  }

  report(device: string): [string, number, number] {
    return [device, this.#playhead.get(device) ?? 0, this.#cue.get(device) ?? 0];
  }
}

function rig(takes: Record<string, Uint8Array>) {
  const worker = new HeldWorker();
  worker.takes = new Map(Object.entries(takes));
  const engine = new FakeEngine();
  const daw = new DawController(engine.receive, new StorageClient(worker));
  return { worker, engine, daw };
}

describe("DawController playback", () => {
  it("rolls only once the takes are loaded, and starts on their first sample", async () => {
    const { worker, engine, daw } = rig({ "a:0": ramp(100), "a:1": ramp(50) });
    void daw.play("a", [0, 1, 2]);
    expect(engine.sent).toEqual([]);
    await worker.answer();
    expect(engine.isRolling("a")).toBe(true);
    expect(engine.render("a", 0, 3)).toEqual([0, 1, 2]);
    expect(engine.render("a", 1, 3)).toEqual([0, 1, 2]);
  });

  it("plays a long take without a gap, topped up from transport reports", async () => {
    const { worker, engine, daw } = rig({ "a:0": ramp(20_000) });
    void daw.play("a", [0]);
    await worker.answer();
    const heard: number[] = [];
    while (heard.length < 20_000) {
      heard.push(...engine.render("a", 0, 1000));
      daw.pump(...engine.report("a"));
    }
    expect(heard).toEqual(Array.from({ length: 20_000 }, (_, i) => i));
  });

  it("starts from the top again after play, stop, play", async () => {
    const { worker, engine, daw } = rig({ "a:0": ramp(20_000) });
    void daw.play("a", [0]);
    await worker.answer();
    engine.render("a", 0, 1000);
    daw.pump(...engine.report("a"));
    daw.stop("a");
    expect(engine.isRolling("a")).toBe(false);
    void daw.play("a", [0]);
    await worker.answer();
    expect(engine.render("a", 0, 3)).toEqual([0, 1, 2]);
  });

  it("starts at the playhead after a seek while stopped", async () => {
    const { worker, engine, daw } = rig({ "a:0": ramp(1000), "a:1": ramp(10) });
    daw.seek("a", 500);
    void daw.play("a", [0, 1]);
    await worker.answer();
    expect(engine.render("a", 0, 3)).toEqual([500, 501, 502]);
    expect(engine.render("a", 1, 3)).toEqual([0, 0, 0]); // the playhead is past this take
  });

  it("plays on from the new position after a seek while rolling, even past a fully fed take", async () => {
    const { worker, engine, daw } = rig({ "a:0": ramp(1000) });
    void daw.play("a", [0]);
    await worker.answer();
    engine.render("a", 0, 2000);
    daw.pump(...engine.report("a"));
    daw.seek("a", 10);
    expect(engine.isRolling("a")).toBe(true);
    expect(engine.render("a", 0, 3)).toEqual([10, 11, 12]);
  });

  it("ignores a transport report posted before the seek", async () => {
    const { worker, engine, daw } = rig({ "a:0": ramp(40_000) });
    void daw.play("a", [0]);
    await worker.answer();
    for (let i = 0; i < 20; i++) {
      engine.render("a", 0, 1000);
      daw.pump(...engine.report("a"));
    }
    const stale = engine.report("a"); // playhead 20 000
    daw.seek("a", 0);
    const before = engine.sent.length;
    daw.pump(...stale);
    expect(engine.sent.length).toBe(before);
    expect(engine.render("a", 0, 2)).toEqual([0, 1]);
  });

  it("feeds nothing and never rolls when stopped during the load", async () => {
    const { worker, engine, daw } = rig({ "a:0": ramp(100) });
    void daw.play("a", [0]);
    daw.stop("a");
    const before = engine.sent.length;
    await worker.answer();
    daw.pump(...engine.report("a"));
    expect(engine.sent.length).toBe(before);
    expect(engine.isRolling("a")).toBe(false);
  });

  it("starts once when stopped and played again during the load", async () => {
    const { worker, engine, daw } = rig({ "a:0": ramp(100) });
    void daw.play("a", [0]);
    daw.stop("a");
    void daw.play("a", [0]);
    await worker.answer();
    const plays = engine.sent.filter((m) => m.type === "transport" && m.action === "play");
    expect(plays).toHaveLength(1);
    expect(engine.render("a", 0, 2)).toEqual([0, 1]);
  });

  it("uses the latest position when seeked during the load", async () => {
    const { worker, engine, daw } = rig({ "a:0": ramp(100) });
    void daw.play("a", [0]);
    daw.seek("a", 40);
    await worker.answer();
    expect(engine.render("a", 0, 2)).toEqual([40, 41]);
  });

  it("leaves another computer playing when one stops", async () => {
    const { worker, engine, daw } = rig({ "a:0": ramp(20_000), "b:0": ramp(20_000) });
    void daw.play("a", [0]);
    void daw.play("b", [0]);
    await worker.answer();
    daw.stop("a");
    engine.render("b", 0, HIGHWATER_FRAMES);
    daw.pump(...engine.report("b"));
    expect(engine.render("b", 0, 2)).toEqual([HIGHWATER_FRAMES, HIGHWATER_FRAMES + 1]);
  });

  it("leaves running playback alone when play is pressed again (punching in)", async () => {
    const { worker, engine, daw } = rig({ "a:0": ramp(1000) });
    void daw.play("a", [0]);
    await worker.answer();
    engine.render("a", 0, 100);
    void daw.play("a", [0]);
    await worker.answer();
    expect(engine.render("a", 0, 2)).toEqual([100, 101]);
  });

  it("still rolls when a take can't be read", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const { worker, engine, daw } = rig({ "a:1": ramp(10) });
    worker.failing.add("a:0");
    void daw.play("a", [0, 1]);
    await worker.answer();
    expect(engine.render("a", 1, 2)).toEqual([0, 1]);
    expect(error).toHaveBeenCalledOnce();
    error.mockRestore();
  });

  it("can play again after a scene swap replaced a rolling recorder", async () => {
    const { worker, engine, daw } = rig({ "a:0": ramp(1000) });
    void daw.play("a", [0]);
    await worker.answer();
    engine.render("a", 0, 100);
    daw.recordersRestarted(["a"]);
    void daw.play("a", [0]);
    await worker.answer();
    expect(engine.render("a", 0, 2)).toEqual([0, 1]);
  });

  it("keeps feeding a recorder that carried on through a scene swap", async () => {
    const { worker, engine, daw } = rig({ "a:0": ramp(3 * HIGHWATER_FRAMES), "b:0": ramp(1000) });
    void daw.play("a", [0]);
    void daw.play("b", [0]);
    await worker.answer();
    engine.render("a", 0, HIGHWATER_FRAMES);
    daw.recordersRestarted(["b"]);
    daw.pump(...engine.report("a"));
    expect(engine.render("a", 0, 2)).toEqual([HIGHWATER_FRAMES, HIGHWATER_FRAMES + 1]);
  });

  it("sends nothing after dispose, even when a load lands later", async () => {
    const { worker, engine, daw } = rig({ "a:0": ramp(10) });
    void daw.play("a", [0]);
    daw.dispose();
    await worker.answer();
    expect(engine.sent).toEqual([]);
  });
});

describe("DawController recording", () => {
  /** `frames` samples of `value`: one take, told apart from another by its level. */
  const flat = (frames: number, value: number) =>
    new Uint8Array(new Float32Array(frames).fill(value).buffer);

  /** Record over `a:0` while it plays `old`, and punch out with `fresh` in the file. */
  async function punchOut(old: Record<string, Uint8Array>, fresh: Uint8Array) {
    const r = rig(old);
    void r.daw.play("a", [0]);
    await r.worker.answer();
    r.daw.recordStarted("a", 0, new Uint8Array(44));
    r.engine.render("a", 0, 100);
    r.worker.takes.set("a:0", fresh);
    void r.daw.recordStopped("a", 0, new Uint8Array(44));
    return r;
  }

  it("plays the new take after record, punch out, rewind", async () => {
    const { worker, engine, daw } = await punchOut({ "a:0": flat(20_000, 1) }, flat(9_000, 2));
    await worker.answer();
    daw.seek("a", 0);
    expect(engine.render("a", 0, 2)).toEqual([2, 2]);
  });

  it("plays a first take after record, punch out, rewind", async () => {
    const { worker, engine, daw } = await punchOut({}, flat(9_000, 2));
    await worker.answer();
    daw.seek("a", 0);
    expect(engine.render("a", 0, 2)).toEqual([2, 2]);
  });

  it("finishes the current pass on the old take after a punch out", async () => {
    const { worker, engine, daw } = await punchOut({ "a:0": flat(20_000, 1) }, flat(20_000, 2));
    const before = engine.sent.length;
    await worker.answer();
    expect(engine.sent.length).toBe(before);
    for (let i = 0; i < 10; i++) {
      daw.pump(...engine.report("a"));
      expect(new Set(engine.render("a", 0, 1000))).toEqual(new Set([1]));
    }
  });

  it("picks up a take that finishes while the next play is loading", async () => {
    const { worker, engine, daw } = rig({ "a:0": flat(10, 1) });
    // The play's load is answered with the file as it was before the recording finished.
    void daw.play("a", [0, 1]);
    const [first, second] = worker.requests.splice(0);
    void daw.recordStopped("a", 0, new Uint8Array(44));
    const finishing = worker.requests.splice(0);
    worker.requests.push(first);
    await worker.answer();
    worker.takes.set("a:0", flat(10, 2));
    worker.requests.push(...finishing);
    await worker.answer();
    worker.requests.push(second);
    await worker.answer();
    expect(engine.render("a", 0, 2)).toEqual([2, 2]);
  });

  it("does not carry a reload over to a later play", async () => {
    const { worker, engine, daw } = await punchOut({ "a:0": flat(20, 1) }, flat(20, 2));
    const finishing = worker.requests.splice(0);
    daw.stop("a");
    worker.requests.push(...finishing);
    await worker.answer();
    worker.takes.set("a:0", flat(20, 3));
    void daw.play("a", [0]);
    await worker.answer();
    expect(engine.render("a", 0, 2)).toEqual([3, 3]);
  });

  it("relays a take to storage in order, without waiting for the file to open", async () => {
    const { worker, daw } = rig({});
    daw.recordStarted("a", 0, new Uint8Array(44));
    daw.recorded("a", 0, ramp(1));
    void daw.recordStopped("a", 0, new Uint8Array(44));
    expect(worker.requests.map((r) => r.cmd)).toEqual(["begin", "append", "finish"]);
  });
});
