// Runtime checks that a JSON value matches a TypeScript interface. An interface is erased at runtime,
// so each shape restates its fields — and the compiler rejects a shape that doesn't name exactly the
// interface's fields, with the right types.

/** Checks one value, returning a line per mismatch. */
export interface Check<T> {
  (value: unknown, path: string): string[];
  /** Ties the check to exactly `T`: a wider or narrower check is a type error. Never set. */
  readonly checks?: (value: T) => T;
}

/** A {@link Check} for an object that also remembers which fields it has seen. */
export interface ObjectCheck<T> extends Check<T> {
  /** Fields no checked value has carried. */
  unseen(): string[];
}

const describeValue = (value: unknown): string => JSON.stringify(value) ?? "nothing";

function primitive<T>(type: "string" | "number" | "boolean"): Check<T> {
  return (value, path) =>
    typeof value === type ? [] : [`${path}: expected a ${type}, got ${describeValue(value)}`];
}
export const string = primitive<string>("string");
export const number = primitive<number>("number");
export const boolean = primitive<boolean>("boolean");

/** A string-literal union, given as a record so that every member has to be listed. */
export const oneOf =
  <T extends string>(members: Record<T, true>): Check<T> =>
  (value, path) =>
    typeof value === "string" && Object.hasOwn(members, value)
      ? []
      : [`${path}: ${describeValue(value)} is not one of ${Object.keys(members).join(", ")}`];

export const array =
  <T>(item: Check<T>): Check<T[]> =>
  (value, path) =>
    Array.isArray(value)
      ? value.flatMap((v, i) => item(v, `${path}[${i}]`))
      : [`${path}: expected an array, got ${describeValue(value)}`];

/** A field that may be absent. `null` is not absence: the interfaces don't allow it. */
export const optional =
  <T>(inner: Check<T>): Check<T | undefined> =>
  (value, path) =>
    value === undefined ? [] : inner(value, path);

/** An object with exactly these fields. */
export function object<T extends object>(
  fields: { [K in keyof T]-?: Check<T[K]> },
): ObjectCheck<T> {
  const names = Object.keys(fields) as (keyof T & string)[];
  const seen = new Set<string>();
  const check = (value: unknown, path: string): string[] => {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      return [`${path}: expected an object, got ${describeValue(value)}`];
    }
    const record = value as Record<string, unknown>;
    for (const key of Object.keys(record)) seen.add(key);
    const unknown = Object.keys(record).filter((key) => !Object.hasOwn(fields, key));
    return [
      ...unknown.map((key) => `${path}.${key}: not a field of the TypeScript type`),
      ...names.flatMap((key) => fields[key](record[key], `${path}.${key}`)),
    ];
  };
  return Object.assign(check, { unseen: () => names.filter((key) => !seen.has(key)) });
}
