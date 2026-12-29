// A routing matrix's cells, read off the params that carry a crosspoint.

import type { ParamDescriptor } from "./catalog";

/** One matrix cell: the param that is its gain, and the lanes it joins (indices into the matrix axes). */
export interface MatrixCell {
  id: number;
  input: number;
  output: number;
}

/** The matrix cells among `params`, in param order. */
export function matrixCells(params: readonly ParamDescriptor[]): MatrixCell[] {
  return params.flatMap(({ id, crosspoint }) => (crosspoint ? [{ id, ...crosspoint }] : []));
}
