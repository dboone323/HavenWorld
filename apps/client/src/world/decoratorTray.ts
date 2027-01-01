/**
 * Draft quantities for the decorator tray.
 *
 * The server inventory is the committed supply. The tray shows what can still be
 * placed in the current edit session: committed inventory plus items Put Away in
 * this draft minus new placements in this draft. Keeping this pure makes the live
 * tray and the x1 double-place guard testable without a Babylon scene.
 */

export type QuantityMap = Map<string, number>;

export function createQuantityMap(): QuantityMap {
  return new Map();
}

export function setQuantity(map: QuantityMap, itemId: string, quantity: number): void {
  map.set(itemId, Math.max(0, Math.floor(quantity)));
}

export function increment(map: QuantityMap, itemId: string, delta = 1): void {
  map.set(itemId, Math.max(0, (map.get(itemId) ?? 0) + delta));
}

/**
 * Tracks the current edit session's placement/removal deltas on top of the
 * server inventory snapshot loaded when the decorator panel opened.
 *
 * Invariant: `available(itemId)` is the number of that item the user can still
 * place. It must never go negative and must never allow an x1 item to be placed
 * twice: placing the last unit sets it to 0, and `tryPlace` refuses further
 * placements until a removal is committed or the draft is discarded.
 */
export class DecoratorDraft {
  private readonly base: QuantityMap;
  private readonly added: QuantityMap = new Map();
  private readonly removed: QuantityMap = new Map();

  constructor(base: QuantityMap = createQuantityMap()) {
    this.base = new Map(base);
  }

  /** Place one more of an item in the draft. False when unavailable. */
  tryPlace(itemId: string): boolean {
    if (!this.canPlace(itemId, 1)) return false;
    increment(this.added, itemId, 1);
    return true;
  }

  /** Put away one placed item in the draft (returns it to available supply). */
  remove(itemId: string): void {
    increment(this.removed, itemId, 1);
  }

  /**
   * Commit a draft removal to the server: the inventory gained one and the
   * removal is no longer a pending draft delta.
   */
  commitRemoval(itemId: string): void {
    increment(this.base, itemId, 1);
    this.removed.delete(itemId);
  }

  /** Available units for placement right now. */
  available(itemId: string): number {
    return (
      (this.base.get(itemId) ?? 0) +
      (this.removed.get(itemId) ?? 0) -
      (this.added.get(itemId) ?? 0)
    );
  }

  canPlace(itemId: string, quantity = 1): boolean {
    return this.available(itemId) >= quantity;
  }

  /** Discard all unsaved draft deltas (base stays as the last snapshot). */
  reset(): void {
    this.added.clear();
    this.removed.clear();
  }

  /** Replace the baseline (e.g. after refreshing inventory from the server). */
  refreshBase(base: QuantityMap): void {
    this.base.clear();
    for (const [itemId, quantity] of base) this.base.set(itemId, quantity);
    this.added.clear();
    this.removed.clear();
  }

  /**
   * Merge a fresh server inventory into the baseline while keeping unsaved
   * draft deltas. Used after a committed Put Away so the returned item appears
   * in the tray without discarding placements/removals still in the draft.
   */
  refreshBaseKeepDeltas(base: QuantityMap): void {
    this.base.clear();
    for (const [itemId, quantity] of base) this.base.set(itemId, quantity);
  }
}