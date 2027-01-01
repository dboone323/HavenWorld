import { describe, it, expect } from 'vitest';
import {
  QUEST_PANEL_BASE_TOP,
  QUEST_PANEL_GAP,
  QUEST_PANEL_MARGIN,
  resolveQuestPanelLayout,
} from '../questPanelLayout';

describe('resolveQuestPanelLayout (HUD/chat layout contract)', () => {
  it('keeps the normal top when the HUD fits above the chat panel', () => {
    const layout = resolveQuestPanelLayout({
      hudHeight: 241,
      chatTop: 555, // 1280x800 viewport
      viewportHeight: 800,
    });
    expect(layout.constrained).toBe(false);
    expect(layout.top).toBe(QUEST_PANEL_BASE_TOP);
    expect(layout.maxHeight).toBeNull();
  });

  it('lifts the HUD above the chat when a short viewport would overlap', () => {
    // 1280x500: chat top 255, HUD 241 tall -> natural bottom 309 overlaps.
    const layout = resolveQuestPanelLayout({
      hudHeight: 241,
      chatTop: 255,
      viewportHeight: 500,
    });
    expect(layout.constrained).toBe(true);
    expect(layout.top + (layout.maxHeight ?? 0)).toBeLessThanOrEqual(255 - QUEST_PANEL_GAP);
    expect(layout.top).toBeGreaterThanOrEqual(QUEST_PANEL_MARGIN);
  });

  it('caps the height instead of overlapping when the HUD is taller than the space above the chat', () => {
    // 1280x400: only ~139px above the chat; the 241px HUD must scroll.
    const layout = resolveQuestPanelLayout({
      hudHeight: 241,
      chatTop: 155,
      viewportHeight: 400,
    });
    expect(layout.constrained).toBe(true);
    expect(layout.top).toBe(QUEST_PANEL_MARGIN);
    expect(layout.maxHeight).toBeLessThan(241);
    expect(layout.top + (layout.maxHeight ?? 0)).toBeLessThanOrEqual(155 - QUEST_PANEL_GAP);
  });

  it('never places the HUD below the chat top, even at a very short viewport', () => {
    const layout = resolveQuestPanelLayout({
      hudHeight: 400,
      chatTop: 120,
      viewportHeight: 300,
    });
    expect(layout.top).toBeGreaterThanOrEqual(QUEST_PANEL_MARGIN);
    expect(layout.top + (layout.maxHeight ?? 0)).toBeLessThanOrEqual(120 - QUEST_PANEL_GAP);
  });

  it('uses the viewport height to clamp a chat panel reported below the fold', () => {
    const layout = resolveQuestPanelLayout({
      hudHeight: 241,
      chatTop: 900,
      viewportHeight: 800,
    });
    // chat top is clamped to 800; the HUD still fits above 800-8.
    expect(layout.constrained).toBe(false);
    expect(layout.top).toBe(QUEST_PANEL_BASE_TOP);
  });
});