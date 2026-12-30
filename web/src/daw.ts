// DAW orchestration on the main thread: the record relay and the playback feed loop that
// sit between the worklet (which owns the engine, rings, transport, and WAV codec) and the OPFS storage
// worker (which owns the take files). The worklet drains recorded PCM and reports the playhead; this
// routes those to storage and keeps each playing track's ring topped up ahead of the playhead.
//
// How much to feed each tick is the pure `planPlaybackFeed`. `DawController` is the stateful shell around
// it: it owns each computer's transport commands, so moving the transport and refilling its rings can't
// come apart.

import type { ControlMessage } from "./engine";
import type { StorageClient } from "./storage-client";

/** Bytes per playback frame: one mono f32. */
const FRAME_BYTES = 4;
/** Bytes per feed chunk. 4 KiB = 1024 mono frames. */
const FEED_CHUNK_BYTES = 4096;
/** Keep each playback ring filled to about here (half the engine's 32 KiB ring) — enough slack that a
 *  ~47×/s top-up never underruns, without racing far ahead of the playhead. */
const FEED_HIGHWATER_BYTES = 16384;

/** The result of planning one playback top-up: the byte ranges to feed, and the advanced cursor/fed. */
export interface FeedPlan {
  /** `[start, end)` byte ranges of the take's PCM to feed this tick, in order. */
  chunks: [number, number][];
  /** New read cursor (next unfed byte). */
  cursor: number;
  /** New total bytes fed into the ring since playback started. */
  fed: number;
}

/**
 * Plan how much of a take to feed into its playback ring this tick, keeping ring occupancy near the
 * high-water mark. `consumedBytes` is how much the engine has consumed since playback started
 * (`(playhead − playStart) × 4` for mono f32); ring occupancy is `fed − consumedBytes`. Feeds
 * `chunkBytes` at a time until occupancy reaches `highwaterBytes` or the take is exhausted. Pure.
 */
export function planPlaybackFeed(
  pcmLength: number,
  cursor: number,
  fed: number,
  consumedBytes: number,
  chunkBytes = FEED_CHUNK_BYTES,
  highwaterBytes = FEED_HIGHWATER_BYTES,
): FeedPlan {
  const chunks: [number, number][] = [];
  let c = cursor;
  let f = fed;
  while (c < pcmLength && f - consumedBytes < highwaterBytes) {
    const end = Math.min(c + chunkBytes, pcmLength);
    chunks.push([c, end]);
    f += end - c;
    c = end;
  }
  return { chunks, cursor: c, fed: f };
}

/** One track's playback stream — its loaded PCM plus how far it's been fed. */
interface PlayStream {
  track: number;
  pcm: Uint8Array;
  cursor: number;
  /** Bytes fed since the last {@link DawController} cue. */
  fed: number;
}

/** One computer's playback, from the play press until stop. */
interface Playback {
  /** The tracks' takes, or `null` while they load (the transport isn't rolling yet). They stay in
   *  memory once fully fed, so a rewind can replay them without a reload. */
  streams: PlayStream[] | null;
  /** Playhead value playback last (re)started from, so occupancy tracks bytes consumed since then. */
  from: number;
  /** Id of the seek that put it there; transport reports with another id predate it. */
  cue: number;
  /** Track → a take recorded since its stream was loaded. The current pass keeps sounding the old one;
   *  the next cue switches over. */
  rerecorded: Map<number, Uint8Array>;
}

/**
 * Routes recorded PCM to the storage worker and runs each computer's transport and playback. Constructed
 * on engine `ready` with the worklet `send` and the {@link StorageClient}. The record path is a straight
 * relay (the worklet brackets each take with started/stopped headers); playback is topped up by the
 * transport ticks the worklet posts.
 */
export class DawController {
  #send: (msg: ControlMessage) => void;
  #storage: StorageClient;
  /** Device id → its playback. Absent means stopped. */
  #playing = new Map<string, Playback>();
  /** Device id → where its stopped transport was put by a seek. Absent means the start. */
  #parked = new Map<string, number>();
  #lastCue = 0;

  constructor(send: (msg: ControlMessage) => void, storage: StorageClient) {
    this.#send = send;
    this.#storage = storage;
  }

  // --- Record relay: the worklet owns the lifecycle + headers; we just forward to storage. ----------

  /** A track began capturing — open its take file with the placeholder header. */
  recordStarted(device: string, track: number, header: Uint8Array): void {
    void this.#storage.begin(device, track, header);
  }

  /** A drained PCM chunk — append it to the take. */
  recorded(device: string, track: number, bytes: Uint8Array): void {
    this.#storage.append(device, track, bytes);
  }

  /** A track stopped capturing — finalize its take's header, and have a playback in progress pick the new
   *  take up at its next cue. Resolves once written. */
  async recordStopped(device: string, track: number, header: Uint8Array): Promise<void> {
    const finished = this.#storage.finish(device, track, header);
    const playback = this.#playing.get(device);
    // Asked for right behind the finish: storage runs them in order, before any later recording.
    if (playback) void this.#reload(device, track, playback);
    await finished;
  }

  async #reload(device: string, track: number, playback: Playback): Promise<void> {
    playback.rerecorded.set(track, await this.#loadTake(device, track));
  }

  // --- Transport + playback -------------------------------------------------------------------------

  /**
   * Play `tracks` of `device` from its current position. The transport starts only once the takes are
   * loaded and their first audio is in the rings, so they sound from the exact playhead. A no-op while
   * the device already plays: punching a recording in must not disturb the tracks playing back.
   */
  async play(device: string, tracks: number[]): Promise<void> {
    if (this.#playing.has(device)) return;
    const playback: Playback = {
      streams: null,
      from: this.#parked.get(device) ?? 0,
      cue: 0,
      rerecorded: new Map(),
    };
    this.#playing.set(device, playback);
    const takes = await Promise.all(tracks.map((track) => this.#loadTake(device, track)));
    if (this.#playing.get(device) !== playback) return; // stopped while loading
    playback.streams = takes.map((pcm, i) => ({ track: tracks[i], pcm, cursor: 0, fed: 0 }));
    this.#cue(device, playback);
    this.#send({ type: "transport", device, action: "play" });
  }

  /** Stop `device` and return it to the start. Other computers keep playing. */
  stop(device: string): void {
    this.#playing.delete(device);
    this.#send({ type: "transport", device, action: "stop" });
    this.seek(device, 0);
  }

  /** Move `device`'s playhead to `pos` (digital samples). If it's playing, it plays on from there. */
  seek(device: string, pos: number): void {
    this.#parked.set(device, pos);
    const playback = this.#playing.get(device);
    if (playback) {
      playback.from = pos;
      this.#cue(device, playback);
    } else {
      this.#send({ type: "seek", device, pos, cue: ++this.#lastCue, preroll: [] });
    }
  }

  /** Forget the rolling transports of `devices`: a scene swap removed their recorders or replaced them
   *  with fresh ones, stopped at the start. A play that is still loading goes ahead, on the new
   *  recorder. Every other recorder carried on, and so does its playback. */
  recordersRestarted(devices: readonly string[]): void {
    for (const device of devices) {
      this.#parked.delete(device);
      if (this.#playing.get(device)?.streams) this.#playing.delete(device);
    }
  }

  /** Drop all playback, pending loads included, without telling the engine — it's being torn down. */
  dispose(): void {
    this.#playing.clear();
  }

  /** Top up every playing stream of `device` from a transport report — the transport-tick driver. */
  pump(device: string, playhead: number, cue: number): void {
    const playback = this.#playing.get(device);
    if (!playback?.streams || cue !== playback.cue) return;
    const consumed = Math.max(0, playhead - playback.from) * FRAME_BYTES;
    for (const stream of playback.streams) {
      for (const bytes of takeFeed(stream, consumed)) {
        this.#send({ type: "feedPlayback", device, track: stream.track, bytes });
      }
    }
  }

  /** Put the engine's playhead at `playback.from` and refill the rings with the audio from there. Both
   *  travel in one message, so no block can render between the seek and the refill. */
  #cue(device: string, playback: Playback): void {
    playback.cue = ++this.#lastCue;
    const preroll = (playback.streams ?? []).flatMap((stream) => {
      stream.pcm = playback.rerecorded.get(stream.track) ?? stream.pcm;
      stream.cursor = Math.min(playback.from * FRAME_BYTES, stream.pcm.byteLength);
      stream.fed = 0;
      return takeFeed(stream, 0).map((bytes) => ({ track: stream.track, bytes }));
    });
    this.#send({ type: "seek", device, pos: playback.from, cue: playback.cue, preroll });
  }

  /** Load a track's take. An unreadable take plays as silence rather than blocking the transport. */
  async #loadTake(device: string, track: number): Promise<Uint8Array> {
    try {
      return await this.#storage.load(device, track);
    } catch (err) {
      console.error(`could not load the take of ${device} track ${track}:`, err);
      return new Uint8Array(0);
    }
  }
}

/** Take the chunks `stream` is due now that `consumed` bytes have played, advancing it past them. */
function takeFeed(stream: PlayStream, consumed: number): Uint8Array[] {
  const plan = planPlaybackFeed(stream.pcm.byteLength, stream.cursor, stream.fed, consumed);
  stream.cursor = plan.cursor;
  stream.fed = plan.fed;
  return plan.chunks.map(([start, end]) => stream.pcm.slice(start, end));
}
