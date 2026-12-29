import type { DeviceDescriptor } from "../../src/catalog";

/** What each id of one kind means: id → label. */
type Meanings = Record<string, string>;

/** The ids a saved patch may use, per device. */
export type SavedIds = Record<
  string,
  { params: Meanings; inputs: Meanings; outputs: Meanings; configs: Meanings }
>;

const labelled = (items: { id: number; label: string }[]): Meanings =>
  Object.fromEntries(items.map((item) => [item.id, item.label]));

export function savedIdsOf(devices: Record<string, DeviceDescriptor>): SavedIds {
  return Object.fromEntries(
    Object.entries(devices).map(([name, d]) => [
      name,
      {
        params: labelled(d.params),
        inputs: labelled(d.ports.filter((p) => p.direction === "input")),
        outputs: labelled(d.ports.filter((p) => p.direction === "output")),
        configs: Object.fromEntries(d.configs.map((c) => [c.key, c.label])),
      },
    ]),
  );
}

/** One line per id in `before` that is gone from `after` or labelled differently there. Ids only
 *  `after` has are fine: no existing save uses them. */
export function movedIds(before: SavedIds, after: SavedIds): string[] {
  return Object.entries(before).flatMap(([device, kinds]) => {
    const now = after[device];
    if (!now) return [`${device}: (gone)`];
    return (Object.keys(kinds) as (keyof typeof kinds)[]).flatMap((kind) =>
      Object.entries(kinds[kind])
        .filter(([id, label]) => now[kind][id] !== label)
        .map(([id, label]) => `${device} ${kind} ${id}: ${label} → ${now[kind][id] ?? "(gone)"}`),
    );
  });
}
