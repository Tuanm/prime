// The rule for a deletion that is too big to publish without being asked: what counts as one, and how it is said. Pure, so the primary's
// publish, a push's plan and the caller's check agree.

/** A snapshot deletes more than this share of the files the fleet holds, and more than `MASS_DELETE_MIN` of them, or it is a mass deletion. */
export const MASS_DELETE_SHARE = 0.5;
export const MASS_DELETE_MIN = 200;

/** Whether deleting `deleted` of the `held` files is a mass deletion: more than half of them, and more than 200. */
export function isMassDeletion(held: number, deleted: number): boolean {
  return deleted > MASS_DELETE_MIN && held > 0 && deleted > held * MASS_DELETE_SHARE;
}

/** The share, rounded up, so that it never reads as less than the rule says ("more than half" is never "50%"). */
export function deletedPercent(held: number, deleted: number): number {
  return held > 0 ? Math.ceil((deleted / held) * 100) : 100;
}
