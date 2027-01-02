import { MinigameService } from '../MinigameService';
import { QuestService } from '../QuestService';
import { prisma } from '../../prisma';
import { createTestUser } from '../../../__tests__/helpers/factories';
import { truncateAllTables } from '../../../__tests__/helpers/dbHelpers';
import { getDailyQuests } from '@havenworld/shared';

// Pin the daily rotation to a deterministic set that includes the 8-pizza
// hard quest. The real rotation for 2027-01-02 has no PIZZA_PERFECT quest,
// which made this suite depend on the UTC date; the production logic is not
// date-dependent, only the fixture was. The medium quest is deliberately
// non-pizza so only quest_pizza_hard advances and the coin assertions stay exact.
jest.mock('@havenworld/shared', () => {
  const actual = jest.requireActual<typeof import('@havenworld/shared')>('@havenworld/shared');
  const byId = (id: string) => actual.QUEST_POOL.find((q) => q.id === id)!;
  return {
    ...actual,
    getDailyQuests: () => [
      byId('quest_fish_easy'),
      byId('quest_trade_medium'),
      byId('quest_pizza_hard'),
    ],
  };
});

const PIZZA_QUEST_ID = 'quest_pizza_hard';
const MARGHERITA = {
  recipe: 'margherita' as const,
  ingredients: ['dough', 'sauce', 'mozzarella'],
  durationMs: 2000,
};
const startOfUtcDay = () => new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate()));

type PizzaResultWithQuest = Awaited<ReturnType<typeof MinigameService.submitPizzaOrder>> & {
  questCompletion?: {
    questId: string;
    title: string;
    progress: number;
    goal: number;
    completed: boolean;
    rewardCoins: number;
    rewardGems: number;
    awarded: boolean;
  } | null;
};

describe('MinigameService pizza completion atomicity (#139)', () => {
  beforeEach(async () => {
    await truncateAllTables();
  });

  afterAll(async () => {
    await truncateAllTables();
  });

  it(
    'commits the pizza payment and quest reward together when the 8th perfect pizza completes PIZZA_PERFECT',
    async () => {
      jest.setTimeout(15000);
      const user = await createTestUser({ havenCoins: 1000, havenGems: 0 });
      await QuestService.getUserDailyQuests(user.id);

      const pizzaTemplate = getDailyQuests(new Date()).find((t) => t.id === PIZZA_QUEST_ID);
      expect(pizzaTemplate).toBeDefined();
      expect(pizzaTemplate!.goal).toBe(8);
      expect(pizzaTemplate!.rewardCoins).toBe(150);
      expect(pizzaTemplate!.rewardGems).toBe(1);

      // Drive the first seven perfect orders so the eighth is the completion
      // and the combo multiplier is active (45 coins, matching the production
      // repro). The quest must be at 7/incomplete before the final submit.
      for (let i = 1; i <= 7; i++) {
        const result = await MinigameService.submitPizzaOrder(user.id, MARGHERITA);
        expect(result.tier).toBe('PERFECT');
        const quest = await prisma.dailyQuestProgress.findUnique({
          where: {
            userId_questId_questDate: {
              userId: user.id,
              questId: PIZZA_QUEST_ID,
              questDate: startOfUtcDay(),
            },
          },
        });
        expect(quest?.progress).toBe(i);
        expect(quest?.completed).toBe(false);
      }

      const before = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
      expect(before.havenCoins).toBe(1285); // 1000 + 30 + 30 + 45*5
      expect(before.havenGems).toBe(0);

      const startedAt = Date.now();
      const result = (await MinigameService.submitPizzaOrder(user.id, MARGHERITA)) as PizzaResultWithQuest;
      const elapsedMs = Date.now() - startedAt;

      expect(result.tier).toBe('PERFECT');
      // Combo 8 -> 30 * 1.5 = 45 (no bonus tip in the minigame service).
      expect(result.coinsEarned).toBe(45);
      expect(result.questCompletion?.awarded).toBe(true);
      expect(result.questCompletion?.questId).toBe(PIZZA_QUEST_ID);
      expect(result.questCompletion?.rewardCoins).toBe(150);
      expect(result.questCompletion?.rewardGems).toBe(1);

      // Regression guard: the old nested quest transaction made this submit
      // wait out the 5s interactive-transaction timeout and fail with
      // "Transaction already closed" while committing the quest reward alone.
      expect(elapsedMs).toBeLessThan(3000);

      const after = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
      expect(after.havenCoins).toBe(before.havenCoins + 45 + 150);
      expect(after.havenGems).toBe(before.havenGems + 1);

      const quest = await prisma.dailyQuestProgress.findUnique({
        where: {
          userId_questId_questDate: {
            userId: user.id,
            questId: PIZZA_QUEST_ID,
            questDate: startOfUtcDay(),
          },
        },
      });
      expect(quest?.progress).toBe(8);
      expect(quest?.completed).toBe(true);

      // A repeat pizza pays the normal 45 and must not re-award the quest.
      const beforeRepeat = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
      const repeat = (await MinigameService.submitPizzaOrder(user.id, MARGHERITA)) as PizzaResultWithQuest;
      expect(repeat.tier).toBe('PERFECT');
      expect(repeat.coinsEarned).toBe(45);
      expect(repeat.questCompletion).toBeNull();

      const afterRepeat = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
      expect(afterRepeat.havenCoins).toBe(beforeRepeat.havenCoins + 45);
      expect(afterRepeat.havenGems).toBe(beforeRepeat.havenGems);
      const repeatQuest = await prisma.dailyQuestProgress.findUnique({
        where: { id: quest!.id },
      });
      expect(repeatQuest?.progress).toBe(8);
      expect(repeatQuest?.completed).toBe(true);
    },
    15000
  );
});