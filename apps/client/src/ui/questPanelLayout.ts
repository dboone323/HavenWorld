/**
 * Layout contract for the Daily Quests HUD (#quest-hud) vs. the chat panel
 * (#chat-panel).
 *
 * Both panels anchor to the right edge: the HUD at the top and the chat panel
 * at the bottom. Nothing else constrains their vertical relationship, so on a
 * short viewport the HUD can grow into the chat panel's box. The chat panel
 * owns the bottom strip; the HUD must stay above it (with a small gap) and
 * must never be painted under it. When the HUD cannot fit above the chat, it
 * moves up and caps its height (the list scrolls) rather than overlapping.
 *
 * Kept as a pure function so the arithmetic is unit-testable without a real
 * layout engine (jsdom returns zero rects).
 */

export const QUEST_PANEL_GAP = 8;
export const QUEST_PANEL_MARGIN = 8;
export const QUEST_PANEL_BASE_TOP = 68;

export interface QuestPanelLayoutInput {
  /** Border-box height of the expanded HUD (includes padding/border). */
  hudHeight: number;
  /** Viewport-relative top edge of the chat panel. */
  chatTop: number;
  /** Viewport height (fallback clamp for the chat top). */
  viewportHeight: number;
  baseTop?: number;
  gap?: number;
  margin?: number;
}

export interface QuestPanelLayout {
  /** Top offset to apply to the HUD. */
  top: number;
  /** Cap for the HUD height (border-box); null when unconstrained. */
  maxHeight: number | null;
  constrained: boolean;
}

/**
 * Resolve a non-overlapping HUD position.
 *
 * The HUD keeps its normal top when it fits above the chat panel. Otherwise it
 * is lifted so its bottom sits `gap` above the chat top; if the HUD is taller
 * than the space above the chat (and the top margin), it keeps the top margin
 * and caps its height so the list scrolls instead of overlapping.
 */
export function resolveQuestPanelLayout(input: QuestPanelLayoutInput): QuestPanelLayout {
  const gap = input.gap ?? QUEST_PANEL_GAP;
  const margin = input.margin ?? QUEST_PANEL_MARGIN;
  const baseTop = input.baseTop ?? QUEST_PANEL_BASE_TOP;
  const hudHeight = Math.max(0, input.hudHeight);
  const chatTop = Math.min(input.chatTop, input.viewportHeight);
  const limit = chatTop - gap;

  if (baseTop + hudHeight <= limit) {
    return { top: baseTop, maxHeight: null, constrained: false };
  }

  const top = Math.max(margin, limit - hudHeight);
  const maxHeight = Math.min(hudHeight, Math.max(0, limit - top));
  return { top, maxHeight, constrained: true };
}