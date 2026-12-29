// A take played through the real storage worker, worklet and engine. Every block of the take has its own
// level, so the track's block-peak meter tells which block is sounding, next to the playhead reported
// from the same quantum.
import { expect, type Page, test } from "@playwright/test";
import { objectChrome, stageObject } from "./support/fixture-page";

const DEVICE = "dev"; // the bench's device under test
const BLOCK_FRAMES = 128;
const TAKE_BLOCKS = 3000; // 8 s
const HEADER_BYTES = 44;
/** Audio the page buffers ahead with each seek, so these blocks sound whatever the page is busy with. */
const PREROLL_FRAMES = 4096;

/** One transport report with the first track's block peak (dBFS), both from the same quantum. */
interface Report {
  cue: number;
  playhead: number;
  rolling: boolean;
  peakDb: number;
}
type DawWindow = Window & { dawReports: Report[] };

/** Store a take on the first track: block `k` holds the constant `(k + 1) / TAKE_BLOCKS`. */
async function storeTake(page: Page): Promise<void> {
  await page.goto("/"); // same origin, and nothing opens the take files before the engine starts
  await page.evaluate(
    async ({ device, blockFrames, blocks, headerBytes }) => {
      const pcm = Float32Array.from(
        { length: blocks * blockFrames },
        (_, i) => (Math.floor(i / blockFrames) + 1) / blocks,
      );
      const root = await navigator.storage.getDirectory();
      const takes = await root.getDirectoryHandle("takes", { create: true });
      const file = await takes.getFileHandle(`take-${device}-0.wav`, { create: true });
      const out = await file.createWritable();
      await out.write(new Uint8Array(headerBytes));
      await out.write(pcm);
      await out.close();
    },
    {
      device: DEVICE,
      blockFrames: BLOCK_FRAMES,
      blocks: TAKE_BLOCKS,
      headerBytes: HEADER_BYTES,
    },
  );
}

/** Record what the worklet reports about the device. Call before navigating to the bench. */
async function collectReports(page: Page): Promise<void> {
  await page.addInitScript((device) => {
    const reports: Report[] = [];
    (window as unknown as DawWindow).dawReports = reports;
    const listening = new WeakSet<MessagePort>();
    let readings: number[] = [];
    const listen = (port: MessagePort) => {
      listening.add(port);
      port.addEventListener("message", ({ data }) => {
        // Readouts come first, then the transports of the same quantum.
        if (data?.type === "readouts") {
          readings = data.readings.find(([id]: [string]) => id === device)?.[1] ?? [];
        } else if (data?.type === "transports") {
          for (const s of data.states) {
            // Meter order: a (peak, RMS) pair per send lane (2 on the bench), then per track.
            if (s.device === device) reports.push({ ...s, peakDb: readings[4] });
          }
        }
      });
    };
    const native = MessagePort.prototype.postMessage;
    MessagePort.prototype.postMessage = function (...args: unknown[]) {
      if ((args[0] as { type?: string })?.type && !listening.has(this)) listen(this);
      return Reflect.apply(native, this, args);
    };
  }, DEVICE);
}

const lastCue = (page: Page) =>
  page.evaluate(() => (window as unknown as DawWindow).dawReports.at(-1)?.cue ?? 0);

/** The rolling reports of the first pass started after cue `after`, once it has outrun its pre-roll. */
async function nextPass(page: Page, after: number): Promise<Report[]> {
  const pass = () =>
    page.evaluate((previous) => {
      const all = (window as unknown as DawWindow).dawReports;
      const rolling = all.filter((r) => r.rolling && r.cue > previous && r.playhead > 0);
      return rolling.filter((r) => r.cue === rolling[0].cue);
    }, after);
  await expect
    .poll(async () => (await pass()).at(-1)?.playhead ?? 0, { timeout: 15_000 })
    .toBeGreaterThan(4 * PREROLL_FRAMES);
  return pass();
}

/** Every pre-rolled block sounds exactly at its place, and the take goes on after the pre-roll. */
function expectFromTheTop(pass: Report[]): void {
  const heard = pass
    .filter((r) => r.playhead <= PREROLL_FRAMES)
    .map((r) => ({
      block: r.playhead / BLOCK_FRAMES,
      sounding: Math.round(10 ** (r.peakDb / 20) * TAKE_BLOCKS),
    }));
  expect(heard.length).toBeGreaterThan(1);
  expect(heard.map((h) => h.sounding)).toEqual(heard.map((h) => h.block));

  const topUp = pass.filter((r) => r.playhead > 3 * PREROLL_FRAMES);
  expect(topUp.some((r) => r.peakDb > -60)).toBe(true);
}

test("play, replay after stop, and rewind while rolling all sound from the take's first block", async ({
  page,
}) => {
  test.setTimeout(60_000); // audio plays in real time, and slower than that beside other workers
  await storeTake(page);
  await collectReports(page);
  await page.goto("/devices/computer");
  await stageObject(page, DEVICE).hover();
  await objectChrome(page, DEVICE)
    .getByRole("button", { name: /^open / })
    .click();
  const mixer = page.getByRole("dialog");
  const press = (name: string) => mixer.getByRole("button", { name, exact: true }).click();

  // The bench's computer has no tracks to play until its track list is first edited.
  await press("Add track");
  await expect(mixer.locator("button.mon")).toHaveCount(1);
  await mixer.locator("button.mon").click(); // only the take on the meter, not the input
  await expect(mixer.locator(".clip")).toHaveCount(1);

  let cue = await lastCue(page);
  await press("Play");
  expectFromTheTop(await nextPass(page, cue));

  await press("Stop");
  cue = await lastCue(page);
  await press("Play");
  expectFromTheTop(await nextPass(page, cue));

  cue = await lastCue(page);
  await press("Rewind to start");
  expectFromTheTop(await nextPass(page, cue));
});
