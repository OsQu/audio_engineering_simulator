// A computer's readouts grouped into its meter banks. The banks aren't in the descriptor as such: each
// readout's generated label names its bank and lane ("Send 1 Peak", "Track 2 RMS").

import type { ReadoutDescriptor } from "./catalog";

/** One bank of meters: its engraved caption and the readouts it holds, in exposed order. */
export interface MeterBank {
  caption: string;
  ids: number[];
}

const CAPTIONS: Record<string, string> = {
  Send: "USB Sends",
  Track: "Tracks",
  Return: "USB Returns",
};

/** Group `readouts` by the bank their label names, in order of first appearance. */
export function meterBanks(readouts: readonly ReadoutDescriptor[]): MeterBank[] {
  const banks = new Map<string, MeterBank>();
  for (const r of readouts) {
    const prefix = r.label.replace(/\s*\d.*$/, "");
    const bank = banks.get(prefix) ?? { caption: CAPTIONS[prefix] ?? prefix, ids: [] };
    bank.ids.push(r.id);
    banks.set(prefix, bank);
  }
  return [...banks.values()];
}
