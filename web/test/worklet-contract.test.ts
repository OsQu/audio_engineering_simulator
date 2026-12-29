// The page and the worklet share no code: processor-impl.js is appended to the wasm-bindgen glue as a
// classic script. So this runs the real processor source against the real `startEngine` over an
// in-memory port, with a stand-in for the wasm engine, and checks that each side understands what the
// other sends — message names, payload fields and versions.

import { readFileSync } from "node:fs";
import { compileFunction } from "node:vm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type ControlMessage,
  type EngineHandlers,
  type ReadyMessage,
  startEngine,
} from "../src/engine";
import {
  TOPOLOGY_BUILD_VERSION,
  TOPOLOGY_PROTOCOL_VERSION,
  type TopologyRequestMetadata,
} from "../src/topology-protocol";
import { engineContract } from "./fixtures/engine-contract";

const read = (path: string): string => readFileSync(new URL(path, import.meta.url), "utf8");
const PROCESSOR = read("../worklet/processor-impl.js");
const ENGINE = read("../src/engine.ts");
const BINDINGS = read("../../crates/wasm-bindings/src/lib.rs");

const names = (source: string, pattern: RegExp): string[] =>
  [...new Set([...source.matchAll(pattern)].map((m) => m[1]))].sort();

/** One end of a MessagePort pair. Messages are cloned as the real port does, and wait for a listener. */
class FakePort {
  private peer?: FakePort;
  private listener: ((e: { data: unknown }) => void) | null = null;
  private waiting: unknown[] = [];

  static pair(): [FakePort, FakePort] {
    const [a, b] = [new FakePort(), new FakePort()];
    a.peer = b;
    b.peer = a;
    return [a, b];
  }
  set onmessage(listener: ((e: { data: unknown }) => void) | null) {
    this.listener = listener;
    if (listener) for (const data of this.waiting.splice(0)) listener({ data });
  }
  postMessage(message: unknown): void {
    this.peer?.receive(structuredClone(message));
  }
  close(): void {}
  private receive(data: unknown): void {
    if (this.listener) this.listener({ data });
    else this.waiting.push(data);
  }
}

const DESCRIPTORS = { daw: engineContract.sizedComputer.descriptor };
const LOSSES = [-0.5, null];
const PENDING_LOSSES = [-1.5, null];

/** Stands in for the wasm `SceneEngine`: records the control calls and returns canned readings. */
class FakeSceneEngine {
  static calls: unknown[][] = [];
  static recording = true;
  static rejectPatch = false;
  static buildError: string | null = null;
  signal_path_latency_ms = 1.25;
  constructor(patch: unknown, soundfonts: unknown) {
    if (FakeSceneEngine.buildError) throw new Error(FakeSceneEngine.buildError);
    FakeSceneEngine.calls.push(["new", patch, soundfonts]);
    const call =
      (name: string) =>
      (...args: unknown[]): void => {
        FakeSceneEngine.calls.push([name, ...args]);
      };
    // The wasm control surface; the worklet reaches it by these names only.
    for (const name of names(PROCESSOR, /this\.engine\.(\w+)/g)) {
      if (!(name in this)) Object.assign(this, { [name]: call(name) });
    }
  }
  out_len = () => 128;
  out_ptr = () => 0;
  record_ptr = () => 0;
  render_quantum = () => {};
  connection_losses = () => LOSSES;
  device_descriptors = () => DESCRIPTORS;
  pending_device_descriptors = () => DESCRIPTORS;
  pending_connection_losses = () => PENDING_LOSSES;
  pending_signal_path_latency_ms = () => 2.5;
  readouts = () => [["daw", [-6, -9]]];
  event_drops = () => 3;
  param_drops = () => 4;
  track_count = () => 1;
  playhead = () => 256;
  is_rolling = () => true;
  is_recording = () => FakeSceneEngine.recording;
  drain_record = () => (FakeSceneEngine.recording ? 4 : 0);
  load_patch = (patch: unknown) => {
    if (FakeSceneEngine.rejectPatch) throw new Error("bad patch");
    FakeSceneEngine.calls.push(["load_patch", patch]);
  };
}

interface Processor {
  process: (inputs: Float32Array[][], outputs: Float32Array[][]) => boolean;
}

type ProcessorClass = new (options: unknown) => Processor;

/** The worklet's end of the port of the node under construction. */
let workletPort: FakePort;

/** Evaluate the processor source with the globals an AudioWorkletGlobalScope would give it. */
function loadProcessors(): Map<string, ProcessorClass> {
  const registered = new Map<string, ProcessorClass>();
  class AudioWorkletProcessor {
    port = workletPort;
  }
  const globals = {
    AudioWorkletProcessor,
    registerProcessor: (name: string, processor: ProcessorClass) => registered.set(name, processor),
    sampleRate: 48000,
    wasm_bindgen: {
      initSync: () => ({ memory: new WebAssembly.Memory({ initial: 1 }) }),
      SceneEngine: FakeSceneEngine,
      catalog: () => engineContract.catalog,
      cable_catalog: () => engineContract.cables,
      wav_header: (_rate: number, _channels: number, bytes: number) => new Uint8Array([bytes]),
    },
  };
  compileFunction(PROCESSOR, Object.keys(globals))(...Object.values(globals));
  return registered;
}

interface NodeOptions {
  processorOptions: { soundfonts: { id: string }[] };
}
let processor: Processor;
let nodeOptions: NodeOptions;
/** The page's node, whose `onprocessorerror` the browser would call. */
let pageNode: { onprocessorerror?: (e: { message: string }) => void };

beforeEach(() => {
  FakeSceneEngine.calls = [];
  FakeSceneEngine.recording = true;
  FakeSceneEngine.rejectPatch = false;
  FakeSceneEngine.buildError = null;
  const registered = loadProcessors();
  const node = { connect: () => {}, disconnect: () => {} };
  vi.stubGlobal(
    "AudioContext",
    class {
      sampleRate = 48000;
      baseLatency = 0;
      outputLatency = 0;
      audioWorklet = { addModule: async () => {} };
      createGain = () => ({ ...node, gain: { value: 1 } });
    },
  );
  vi.stubGlobal(
    "AudioWorkletNode",
    class {
      port: FakePort;
      onprocessorerror?: (e: { message: string }) => void;
      connect = node.connect;
      constructor(_audio: unknown, name: string, options: unknown) {
        const Registered = registered.get(name);
        if (!Registered) throw new Error(`no processor registered as "${name}"`);
        [this.port, workletPort] = FakePort.pair();
        nodeOptions = options as NodeOptions;
        pageNode = this;
        processor = new Registered(options);
      }
    },
  );
  vi.stubGlobal("fetch", async () => new Response(new Uint8Array([0])));
});
afterEach(() => vi.unstubAllGlobals());

/** Start the engine and hand back the page's handlers and its `send`, once the worklet is ready. */
async function start(options?: Parameters<typeof startEngine>[3]) {
  // Required: a handler added to the page has to be driven here too.
  const handlers = {
    onStatus: vi.fn(),
    onHealth: vi.fn(),
    onLevel: vi.fn(),
    onFailure: vi.fn(),
    onReady: vi.fn(),
    onReadouts: vi.fn(),
    onLosses: vi.fn(),
    onDeviceDescriptors: vi.fn(),
    onPatchAccepted: vi.fn(),
    onPatchRejected: vi.fn(),
    onTopologyAccepted: vi.fn(),
    onTopologyRejected: vi.fn(),
    onTopologyInstalled: vi.fn(),
    onTransports: vi.fn(),
    onRecordStarted: vi.fn(),
    onRecorded: vi.fn(),
    onRecordStopped: vi.fn(),
  } satisfies Required<EngineHandlers>;
  await startEngine(PATCH, handlers, 1, options);
  const [ready, send] = (handlers.onReady.mock.calls[0] ?? []) as [
    ReadyMessage,
    (message: ControlMessage) => void,
  ];
  return { handlers, ready, send };
}

const PATCH = { ...engineContract.patch, devices: [{ id: "daw", typeId: "computer" }] };
const TRANSACTION: TopologyRequestMetadata = {
  generation: 1,
  id: 2,
  baseRevision: 3,
  protocolVersion: TOPOLOGY_PROTOCOL_VERSION,
  buildVersion: TOPOLOGY_BUILD_VERSION,
};

const render = (quanta: number): void => {
  for (let i = 0; i < quanta; i++) processor.process([], [[new Float32Array(128)]]);
};

describe("names", () => {
  it("the page handles exactly the messages the worklet posts", () => {
    const posted = names(PROCESSOR, /\btype: "(\w+)"/g);
    expect(posted).toContain("ready");
    const lifecycle = names(ENGINE, /\bcase "(\w+)":/g);
    const routed = names(ENGINE, /^ {2}(\w+): \(h, m\) =>/gm);
    expect([...lifecycle, ...routed].sort()).toEqual(posted);
  });

  it("the worklet handles exactly the messages the page sends", () => {
    expect(names(PROCESSOR, /\bcase "(\w+)":/g)).toEqual(Object.keys(CONTROL).sort());
  });

  it("both sides declare the same topology protocol and build versions", () => {
    const declared = (name: string) => PROCESSOR.match(new RegExp(`const ${name} = (.+);`))?.[1];
    expect(declared("TOPOLOGY_PROTOCOL_VERSION")).toBe(String(TOPOLOGY_PROTOCOL_VERSION));
    expect(declared("TOPOLOGY_BUILD_VERSION")).toBe(JSON.stringify(TOPOLOGY_BUILD_VERSION));
  });

  it("the bindings export every method the worklet uses", () => {
    const surface =
      BINDINGS.match(/#\[wasm_bindgen\]\nimpl SceneEngine \{([\s\S]*?)\n\}/)?.[1] ?? "";
    const attributes = String.raw`(?:\s*#\[[^\]]*\])*\s*`;
    const getters = names(
      surface,
      new RegExp(String.raw`#\[wasm_bindgen\(getter\)\]${attributes}pub fn (\w+)`, "g"),
    );
    const methods = names(surface, /pub fn (\w+)/g).filter((name) => !getters.includes(name));
    expect(methods).toEqual(expect.arrayContaining(names(PROCESSOR, /this\.engine\.(\w+)\(/g)));
    expect(getters).toEqual(
      expect.arrayContaining(names(PROCESSOR, /this\.engine\.(\w+)\b(?!\()/g)),
    );

    const exported = names(
      BINDINGS,
      new RegExp(String.raw`#\[wasm_bindgen\]${attributes}pub (?:fn|struct) (\w+)`, "g"),
    );
    const used = names(PROCESSOR, /\bwasm_bindgen\.(\w+)/g).filter((name) => name !== "initSync");
    expect(exported).toEqual(expect.arrayContaining(used));
  });
});

describe("bring-up", () => {
  it("reports ready with the same protocol and build versions as the page", async () => {
    const { ready } = await start();
    expect(ready).toEqual({
      type: "ready",
      len: 128,
      signalPathLatencyMs: 1.25,
      catalog: engineContract.catalog,
      cables: engineContract.cables,
      losses: LOSSES,
      deviceDescriptors: DESCRIPTORS,
      topologyProtocolVersion: TOPOLOGY_PROTOCOL_VERSION,
      topologyBuildVersion: TOPOLOGY_BUILD_VERSION,
    } satisfies ReadyMessage);
  });

  it("supplies the SoundFont banks the catalog needs, under the ids Rust looks up", async () => {
    await start();
    const supplied = nodeOptions.processorOptions.soundfonts.map((font) => font.id);
    expect(supplied).toEqual(engineContract.soundfonts.map((font) => font.id));
    expect(FakeSceneEngine.calls[0]).toEqual([
      "new",
      PATCH,
      nodeOptions.processorOptions.soundfonts,
    ]);
  });

  it("says which versions disagree instead of starting", async () => {
    const { handlers } = await start({ topologyProtocolVersion: 99 });
    expect(handlers.onReady).not.toHaveBeenCalled();
    const reason = `topology protocol mismatch: UI 99, worklet ${TOPOLOGY_PROTOCOL_VERSION}`;
    expect(handlers.onStatus).toHaveBeenCalledWith(reason);
    expect(handlers.onFailure).toHaveBeenCalledExactlyOnceWith(reason, false);
  });

  it("reports an engine the worklet couldn't build as the patch's failure", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    FakeSceneEngine.buildError = "bad cable";
    const { handlers } = await start();
    expect(handlers.onReady).not.toHaveBeenCalled();
    expect(handlers.onFailure).toHaveBeenCalledExactlyOnceWith("bad cable", true);
  });

  it("reports a dead processor once", async () => {
    const { handlers } = await start();
    expect(handlers.onFailure).not.toHaveBeenCalled();
    pageNode.onprocessorerror?.({ message: "unreachable" });
    pageNode.onprocessorerror?.({ message: "again" });
    expect(handlers.onFailure).toHaveBeenCalledExactlyOnceWith("unreachable", false);
  });
});

/** Every message the page can send, with the engine call it should become, and any that must follow it. */
const CONTROL: {
  [K in ControlMessage["type"]]: {
    message: Extract<ControlMessage, { type: K }>;
    call: unknown[];
    followedBy?: unknown[][];
  }[];
} = {
  param: [
    {
      message: { type: "param", device: "daw", paramId: 5, value: 0.5 },
      call: ["set_param", "daw", 5, 0.5],
    },
  ],
  noteOn: [
    {
      message: { type: "noteOn", device: "daw", note: 69, velocity: 100 },
      call: ["note_on", "daw", 69, 100],
    },
  ],
  noteOff: [
    { message: { type: "noteOff", device: "daw", note: 69 }, call: ["note_off", "daw", 69] },
  ],
  loadPatch: [{ message: { type: "loadPatch", patch: PATCH }, call: ["load_patch", PATCH] }],
  transport: [
    {
      message: { type: "transport", device: "daw", action: "play" },
      call: ["transport_play", "daw"],
    },
    {
      message: { type: "transport", device: "daw", action: "stop" },
      call: ["transport_stop", "daw"],
    },
    {
      message: { type: "transport", device: "daw", action: "recordOn" },
      call: ["transport_record_enable", "daw", true],
    },
    {
      message: { type: "transport", device: "daw", action: "recordOff" },
      call: ["transport_record_enable", "daw", false],
    },
  ],
  seek: [
    {
      message: {
        type: "seek",
        device: "daw",
        pos: 7,
        cue: 3,
        preroll: [
          { track: 0, bytes: new Uint8Array([1, 2]) },
          { track: 1, bytes: new Uint8Array([3, 4]) },
        ],
      },
      call: ["transport_seek", "daw", 7],
      // Seeking empties the rings, so the refill comes after it.
      followedBy: [
        ["feed_playback", "daw", 0, new Uint8Array([1, 2])],
        ["feed_playback", "daw", 1, new Uint8Array([3, 4])],
      ],
    },
  ],
  trackInput: [
    {
      message: { type: "trackInput", device: "daw", track: 1, lane: 2 },
      call: ["set_track_input", "daw", 1, 2],
    },
  ],
  trackArm: [
    {
      message: { type: "trackArm", device: "daw", track: 1, armed: true },
      call: ["set_track_armed", "daw", 1, true],
    },
  ],
  trackMonitor: [
    {
      message: { type: "trackMonitor", device: "daw", track: 1, on: true },
      call: ["set_track_monitoring", "daw", 1, true],
    },
  ],
  trackLevel: [
    {
      message: { type: "trackLevel", device: "daw", track: 1, level: 0.5 },
      call: ["set_track_level", "daw", 1, 0.5],
    },
  ],
  feedPlayback: [
    {
      message: { type: "feedPlayback", device: "daw", track: 1, bytes: new Uint8Array([1, 2]) },
      call: ["feed_playback", "daw", 1, new Uint8Array([1, 2])],
    },
  ],
};

describe("page → worklet", () => {
  it.each(Object.values(CONTROL).flat())("$message.type → $call.0", async ({
    message,
    call,
    followedBy = [],
  }) => {
    const { send } = await start();
    FakeSceneEngine.calls = [];
    send(message);
    expect(FakeSceneEngine.calls).toEqual([call, ...followedBy]);
  });
});

describe("worklet → page", () => {
  it("a topology edit is accepted, then installed at the next quantum", async () => {
    const { handlers, send } = await start();
    send({ type: "loadPatch", transaction: TRANSACTION, patch: PATCH });
    expect(handlers.onTopologyAccepted).toHaveBeenCalledExactlyOnceWith(TRANSACTION, {
      deviceDescriptors: DESCRIPTORS,
      losses: PENDING_LOSSES,
      signalPathLatencyMs: 2.5,
    });
    expect(handlers.onTopologyInstalled).not.toHaveBeenCalled();

    render(1);
    expect(handlers.onLosses).toHaveBeenCalledExactlyOnceWith(LOSSES);
    expect(handlers.onDeviceDescriptors).toHaveBeenCalledExactlyOnceWith(DESCRIPTORS);
    expect(handlers.onTopologyInstalled).toHaveBeenCalledExactlyOnceWith(TRANSACTION);
  });

  it("a topology edit from another protocol version is refused", async () => {
    const { handlers, send } = await start();
    FakeSceneEngine.calls = [];
    send({
      type: "loadPatch",
      transaction: { ...TRANSACTION, protocolVersion: 99 },
      patch: PATCH,
    });
    expect(FakeSceneEngine.calls).toEqual([]);
    expect(handlers.onStatus).toHaveBeenLastCalledWith(
      `topology protocol mismatch: UI 99, worklet ${TOPOLOGY_PROTOCOL_VERSION}`,
    );
  });

  it("a patch by request id is accepted", async () => {
    const { handlers, send } = await start();
    send({ type: "loadPatch", requestId: 8, patch: PATCH });
    expect(handlers.onPatchAccepted).toHaveBeenCalledExactlyOnceWith(8);
  });

  it("a bad patch is rejected with the engine's reason, however it was sent", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { handlers, send } = await start();
    FakeSceneEngine.rejectPatch = true;
    send({ type: "loadPatch", transaction: TRANSACTION, patch: PATCH });
    expect(handlers.onTopologyRejected).toHaveBeenCalledExactlyOnceWith(TRANSACTION, "bad patch");
    send({ type: "loadPatch", requestId: 8, patch: PATCH });
    expect(handlers.onPatchRejected).toHaveBeenCalledExactlyOnceWith(8, "bad patch");
    send({ type: "loadPatch", patch: PATCH });
    expect(handlers.onStatus).toHaveBeenLastCalledWith("worklet error: bad patch");
    expect(handlers.onFailure).not.toHaveBeenCalled(); // the running engine is fine
  });

  it("meters, transport and health arrive while rendering", async () => {
    const { handlers, send } = await start();
    send({ type: "seek", device: "daw", pos: 0, cue: 3, preroll: [] }); // its cue comes back below
    render(96);
    expect(handlers.onLevel).toHaveBeenLastCalledWith(0);
    expect(handlers.onReadouts).toHaveBeenLastCalledWith([["daw", [-6, -9]]]);
    expect(handlers.onTransports).toHaveBeenLastCalledWith([
      { device: "daw", playhead: 256, rolling: true, recording: true, cue: 3 },
    ]);
    expect(handlers.onHealth).toHaveBeenCalledExactlyOnceWith({
      type: "health",
      quanta: 96,
      overruns: expect.any(Number),
      maxMs: expect.any(Number),
      budgetMs: expect.closeTo(128 / 48, 5), // one 128-frame quantum at 48 kHz, in ms
      eventDrops: 3,
      paramDrops: 4,
    });
  });

  it("a take is opened, streamed and finalized with its length", async () => {
    const { handlers } = await start();
    render(8); // the rings drain every 4 quanta: two chunks of 4 bytes
    FakeSceneEngine.recording = false;
    render(4);
    const header = (dataBytes: number) => new Uint8Array([dataBytes]);
    expect(handlers.onRecordStarted).toHaveBeenCalledExactlyOnceWith("daw", 0, header(0));
    expect(handlers.onRecorded.mock.calls).toEqual([
      ["daw", 0, new Uint8Array(4)],
      ["daw", 0, new Uint8Array(4)],
    ]);
    expect(handlers.onRecordStopped).toHaveBeenCalledExactlyOnceWith("daw", 0, header(8));
  });
});
