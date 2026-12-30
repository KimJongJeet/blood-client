/** Whether something can be seen, out of what an observer says about it. A page that is busy hears of several changes in one call, in
 *  the order in which they came: the last word counts. */
export const inSight = (seen: readonly Pick<IntersectionObserverEntry, "isIntersecting">[]): boolean => seen.length > 0 && seen[seen.length - 1].isIntersecting;
