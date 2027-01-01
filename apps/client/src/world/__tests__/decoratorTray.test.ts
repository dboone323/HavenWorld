import { describe, it, expect } from 'vitest';
import { DecoratorDraft } from '../decoratorTray';

describe('DecoratorDraft tray supply', () => {
  it('starts at the server inventory snapshot', () => {
    const draft = new DecoratorDraft(new Map([['furniture-chair', 1]]));
    expect(draft.available('furniture-chair')).toBe(1);
    expect(draft.canPlace('furniture-chair')).toBe(true);
  });

  it('decrements the live tray when an item is placed and blocks the second placement', () => {
    const draft = new DecoratorDraft(new Map([['furniture-chair', 1]]));

    expect(draft.tryPlace('furniture-chair')).toBe(true);
    expect(draft.available('furniture-chair')).toBe(0);
    expect(draft.canPlace('furniture-chair')).toBe(false);

    // The x1 guard: a second placement must not consume imaginary stock.
    expect(draft.tryPlace('furniture-chair')).toBe(false);
    expect(draft.available('furniture-chair')).toBe(0);
  });

  it('restores supply when an existing placement is Put Away in the draft', () => {
    // 1 in inventory, 1 in the room: putting the room chair away gives 2 available.
    const draft = new DecoratorDraft(new Map([['furniture-chair', 1]]));
    draft.remove('furniture-chair');
    expect(draft.available('furniture-chair')).toBe(2);
    expect(draft.tryPlace('furniture-chair')).toBe(true);
    expect(draft.available('furniture-chair')).toBe(1);
  });

  it('commits a removal to the server baseline so it is not double-counted', () => {
    const draft = new DecoratorDraft(new Map([['furniture-chair', 1]]));
    draft.remove('furniture-chair');
    draft.commitRemoval('furniture-chair');
    expect(draft.available('furniture-chair')).toBe(2);
    expect(draft.canPlace('furniture-chair')).toBe(true);
  });

  it('discards draft deltas without touching the server baseline', () => {
    const draft = new DecoratorDraft(new Map([['furniture-chair', 1]]));
    draft.tryPlace('furniture-chair');
    draft.remove('furniture-chair');
    expect(draft.available('furniture-chair')).toBe(1);
    draft.reset();
    expect(draft.available('furniture-chair')).toBe(1);
  });

  it('never goes negative and respects multi-unit quantities', () => {
    const draft = new DecoratorDraft(new Map([['furniture-table', 3]]));
    expect(draft.tryPlace('furniture-table')).toBe(true);
    expect(draft.tryPlace('furniture-table')).toBe(true);
    expect(draft.tryPlace('furniture-table')).toBe(true);
    expect(draft.available('furniture-table')).toBe(0);
    expect(draft.tryPlace('furniture-table')).toBe(false);
    draft.remove('furniture-table');
    expect(draft.available('furniture-table')).toBe(1);
  });
});