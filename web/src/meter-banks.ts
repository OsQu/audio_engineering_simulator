// A computer's readouts grouped into its meter banks, by the bank and lane each descriptor names.

import type { MeterGroup, ReadoutDescriptor } from "./catalog";

/** One bank of meters: its engraved caption and the readouts it holds, in exposed order. */
export interface MeterBank {
  group: MeterGroup;
  caption: string;
  ids: number[];
}

const CAPTIONS: Record<MeterGroup, string> = {
  send: "USB Sends",
  track: "Tracks",
  return: "USB Returns",
};

/** Group `readouts` by meter bank, in order of first appearance. Readouts outside a bank are left out. */
export function meterBanks(readouts: readonly ReadoutDescriptor[]): MeterBank[] {
  const banks = new Map<MeterGroup, MeterBank>();
  for (const { id, meter } of readouts) {
    if (!meter) continue;
    const { group } = meter;
    const bank = banks.get(group) ?? { group, caption: CAPTIONS[group], ids: [] };
    bank.ids.push(id);
    banks.set(group, bank);
  }
  return [...banks.values()];
}

/** The peak readout of each lane in `group`, indexed by lane. */
export function peakIds(readouts: readonly ReadoutDescriptor[], group: MeterGroup): number[] {
  const ids: number[] = [];
  for (const { id, meter } of readouts) {
    if (meter?.group === group && meter.measure === "peak") ids[meter.lane] = id;
  }
  return ids;
}
