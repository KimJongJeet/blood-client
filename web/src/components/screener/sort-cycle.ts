import type { Sort } from "./view";

/** Initial sort direction on first click of a column (`age` starts ascending / newest first; all others start descending). */
export const initialUpFor = (sort: Sort): boolean => sort === "age";

/**
 * 3-state column header sort cycle:
 * 1st click on a column -> sort in its initial direction (desc, or asc for `age`).
 * 2nd click -> flip direction (asc <-> desc).
 * 3rd click -> reset to neutral (`sort: null`), restoring the active tab's natural default order.
 */
export function nextSort(
  current: { sort: Sort | null; up: boolean },
  defaultOrder: { sort: Sort; up: boolean } | null,
  clicked: Sort,
): { sort: Sort | null; up: boolean } {
  const firstUp = initialUpFor(clicked);

  if (current.sort === clicked) {
    if (current.up === firstUp) return { sort: clicked, up: !firstUp };
    return { sort: null, up: false };
  }

  if (current.sort === null && defaultOrder?.sort === clicked) {
    return { sort: clicked, up: !defaultOrder.up };
  }

  return { sort: clicked, up: firstUp };
}
