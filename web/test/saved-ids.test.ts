// A saved scene addresses params and ports by position, and configs by key. If one of those comes to
// mean something else, an old save loads without an error and sets the wrong knob or patches the wrong
// jack. SCHEMA_VERSION is what discards such saves, so this pins the ids each version was saved with.

import { readFileSync, writeFileSync } from "node:fs";
import process from "node:process";
import { describe, expect, it } from "vitest";
import type { DeviceDescriptor } from "../src/catalog";
import { SCHEMA_VERSION } from "../src/scene-store";
import { engineContract } from "./fixtures/engine-contract";
import { movedIds, type SavedIds, savedIdsOf } from "./support/saved-ids";

const FILE = new URL("./fixtures/saved-ids.json", import.meta.url);
const REFRESH = "UPDATE_SAVED_IDS=1 pnpm run test saved-ids";

const bumpMessage = (moved: string[]): string =>
  [
    "Ids that saved scenes use now mean something else:",
    ...moved.slice(0, 10).map((line) => `  ${line}`),
    ...(moved.length > 10 ? [`  … and ${moved.length - 10} more`] : []),
    `Bump SCHEMA_VERSION in web/src/scene-store.ts (now ${SCHEMA_VERSION}), then run \`${REFRESH}\`.`,
    "If a label was only reworded, edit that label in web/test/fixtures/saved-ids.json instead.",
  ].join("\n");

it("no saved id changes meaning without a SCHEMA_VERSION bump", () => {
  const recorded = JSON.parse(readFileSync(FILE, "utf8")) as {
    schemaVersion: number;
    devices: SavedIds;
  };
  const { catalog, sizedComputer } = engineContract;
  const current = {
    schemaVersion: SCHEMA_VERSION,
    devices: savedIdsOf({
      ...Object.fromEntries(catalog.map((d) => [d.typeId, d])),
      // Its crossbar has one track by default, which can't show the track × return order.
      "computer (2 tracks, 6 returns)": sizedComputer.descriptor,
    }),
  };

  const moved = movedIds(recorded.devices, current.devices);
  if (recorded.schemaVersion === SCHEMA_VERSION) expect(moved, bumpMessage(moved)).toEqual([]);

  if (process.env.UPDATE_SAVED_IDS) {
    writeFileSync(FILE, `${JSON.stringify(current, null, 2)}\n`);
    return;
  }
  expect(
    recorded,
    `saved-ids.json is out of date (new ids or a new SCHEMA_VERSION). Run \`${REFRESH}\`.`,
  ).toEqual(current);
});

describe("movedIds", () => {
  const device = (...labels: string[]): SavedIds =>
    savedIdsOf({
      amp: {
        params: labels.map((label, id) => ({ id, label })),
        ports: [],
        configs: [],
      } as unknown as DeviceDescriptor,
    });
  const before = device("Gain", "Power");

  it("reports every id an inserted param shifts", () => {
    expect(movedIds(before, device("Gain", "Tone", "Power"))).toEqual([
      "amp params 1: Power → Tone",
    ]);
  });

  it("reports a removed param and a removed device", () => {
    expect(movedIds(before, device("Gain"))).toEqual(["amp params 1: Power → (gone)"]);
    expect(movedIds(before, {})).toEqual(["amp: (gone)"]);
  });

  it("accepts an appended param and a new device, which old saves never mention", () => {
    expect(movedIds(before, device("Gain", "Power", "Tone"))).toEqual([]);
    expect(movedIds({}, before)).toEqual([]);
  });
});
