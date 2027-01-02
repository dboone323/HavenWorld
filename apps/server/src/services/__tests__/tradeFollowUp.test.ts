import { TradeManager } from '../TradeManager';
import { roomManager } from '../RoomManager';
import { prisma } from '../../prisma';
import * as sockets from '../../sockets';
import { createTestUser, createTestItem, defaultTestAvatar } from '../../../__tests__/helpers/factories';
import { truncateAllTables } from '../../../__tests__/helpers/dbHelpers';
import { SOCKET_EVENTS } from '../../../../../packages/shared/src/events';
import { getDailyQuests } from '../../../../../packages/shared/src/quests';

/**
 * #126: a committed swap must be reported independently of post-swap
 * progression, and that progression must be recoverable and idempotent.
 *
 * Failures are injected at the database level with triggers, so the production
 * code path runs unmodified: the swap commits, then a follow-up write raises.
 *
 * Two follow-up kinds are covered:
 *  - ACHIEVEMENT: a real post-commit failure during the swap (trigger on the
 *    achievements insert), leaving the row owed; replay awards it exactly once.
 *  - QUEST_PROGRESS: the owed row is replayed against a deterministic daily
 *    rotation (2027-01-02 serves `quest_trade_medium`, goal 1, 50 coins), so
 *    the coin reward is asserted exactly once with no dependence on the
 *    machine's current date.
 */

type Event = { event: string; payload: any };

const emittedByUser = new Map<string, Event[]>();

const fakeIo = {
  to: (room: string) => ({
    emit: (event: string, payload: any) => {
      const list = emittedByUser.get(room) ?? [];
      list.push({ event, payload });
      emittedByUser.set(room, list);
    },
  }),
};

const QUEST_ID = 'quest_trade_medium';
const REWARD_COINS = 50;
const TRADE_DAY = new Date('2027-01-02T00:00:00Z');
const REPLAY_TIME = new Date('2027-01-02T12:00:00Z');

function eventsOfType(userId: string, event: string): Event[] {
  return (emittedByUser.get(`user:${userId}`) ?? []).filter((e) => e.event === event);
}

async function seedQuestRow(
  userId: string,
  progress = 0,
  questId: string = QUEST_ID,
  questDate: Date = TRADE_DAY,
  rewardCoins: number = REWARD_COINS
) {
  await prisma.dailyQuestProgress.upsert({
    where: { userId_questId_questDate: { userId, questId, questDate } },
    create: {
      userId,
      questId,
      progress,
      goal: 1,
      rewardCoins,
      rewardGems: 0,
      questDate,
    },
    update: { progress, completed: false },
  });
}

async function injectAchievementFailure() {
  await prisma.$executeRawUnsafe(`
    CREATE OR REPLACE FUNCTION tmp_fail_achievement() RETURNS trigger AS $$
    BEGIN
      RAISE EXCEPTION 'injected post-commit achievement failure';
    END;
    $$ LANGUAGE plpgsql;
  `);
  await prisma.$executeRawUnsafe(`
    CREATE TRIGGER tmp_fail_achievement_trigger
    BEFORE INSERT ON achievements
    FOR EACH ROW
    EXECUTE FUNCTION tmp_fail_achievement();
  `);
}

async function dropAchievementFailure() {
  await prisma.$executeRawUnsafe(`DROP TRIGGER IF EXISTS tmp_fail_achievement_trigger ON achievements;`);
  await prisma.$executeRawUnsafe(`DROP FUNCTION IF EXISTS tmp_fail_achievement();`);
}

async function injectQuestFailure() {
  await prisma.$executeRawUnsafe(`
    CREATE OR REPLACE FUNCTION tmp_fail_quest() RETURNS trigger AS $$
    BEGIN
      RAISE EXCEPTION 'injected post-commit progression failure';
    END;
    $$ LANGUAGE plpgsql;
  `);
  await prisma.$executeRawUnsafe(`
    CREATE TRIGGER tmp_fail_quest_trigger
    BEFORE UPDATE ON daily_quest_progress
    FOR EACH ROW
    EXECUTE FUNCTION tmp_fail_quest();
  `);
}

async function dropQuestFailure() {
  await prisma.$executeRawUnsafe(`DROP TRIGGER IF EXISTS tmp_fail_quest_trigger ON daily_quest_progress;`);
  await prisma.$executeRawUnsafe(`DROP FUNCTION IF EXISTS tmp_fail_quest();`);
}

/**
 * The P2P_TRADE achievement needs 10 completed trades. Seed nine completed
 * audit rows so the trade under test completes the set.
 */
async function seedCompletedTrades(userId: string, count: number) {
  const counterparty = await createTestUser({ havenCoins: 0 });
  for (let i = 0; i < count; i++) {
    await prisma.tradeLog.create({
      data: {
        initiatorId: userId,
        receiverId: counterparty.id,
        initiatorItems: [],
        receiverItems: [],
        initiatorCoins: 0,
        receiverCoins: 0,
        status: 'COMPLETED',
        completedAt: new Date(),
      },
    });
  }
}

async function setupTrade(opts: { initiatorCoins: number; receiverCoins: number; itemForInitiator: boolean; itemForReceiver: boolean }) {
  const initiator = await createTestUser({ havenCoins: 500 });
  const receiver = await createTestUser({ havenCoins: 500 });

  let initiatorItem: Awaited<ReturnType<typeof createTestItem>> | null = null;
  let receiverItem: Awaited<ReturnType<typeof createTestItem>> | null = null;

  if (opts.itemForInitiator) {
    initiatorItem = await createTestItem({ name: 'Trade Item A', isTradeable: true });
    await prisma.inventory.create({ data: { userId: initiator.id, itemId: initiatorItem.id, quantity: 1 } });
  }
  if (opts.itemForReceiver) {
    receiverItem = await createTestItem({ name: 'Trade Item B', isTradeable: true });
    await prisma.inventory.create({ data: { userId: receiver.id, itemId: receiverItem.id, quantity: 1 } });
  }

  roomManager.joinRoom('room_trade', 'sock_a', {
    id: initiator.id,
    username: 'TradeA',
    x: 0,
    y: 0,
    z: 0,
    rotY: 0,
    direction: 'down',
    isMoving: false,
    avatar: defaultTestAvatar,
  });
  roomManager.joinRoom('room_trade', 'sock_b', {
    id: receiver.id,
    username: 'TradeB',
    x: 1,
    y: 0,
    z: 1,
    rotY: 0,
    direction: 'down',
    isMoving: false,
    avatar: defaultTestAvatar,
  });

  TradeManager.requestTrade(initiator.id, receiver.id);
  TradeManager.acceptTrade(receiver.id);
  if (initiatorItem) await TradeManager.offerItem(initiator.id, 0, initiatorItem.id, initiatorItem.name);
  if (receiverItem) await TradeManager.offerItem(receiver.id, 0, receiverItem.id, receiverItem.name);
  if (opts.initiatorCoins > 0) TradeManager.offerCoins(initiator.id, opts.initiatorCoins);
  if (opts.receiverCoins > 0) TradeManager.offerCoins(receiver.id, opts.receiverCoins);
  TradeManager.setReady(initiator.id);
  TradeManager.setReady(receiver.id);

  return { initiator, receiver, initiatorItem, receiverItem };
}

async function completeTrade(initiator: { id: string }, receiver: { id: string }) {
  await TradeManager.confirmTrade(initiator.id);
  await TradeManager.confirmTrade(receiver.id);
}

async function lastTradeLog(initiatorId: string, receiverId: string) {
  return prisma.tradeLog.findFirst({
    where: { initiatorId, receiverId },
    orderBy: { completedAt: 'desc' },
  });
}

describe('TradeManager committed swap vs follow-up (#126)', () => {
  jest.setTimeout(60000);

  beforeEach(() => {
    emittedByUser.clear();
    jest.spyOn(sockets, 'getIO').mockReturnValue(fakeIo as any);
  });

  afterEach(async () => {
    await dropAchievementFailure().catch(() => undefined);
    await dropQuestFailure().catch(() => undefined);
    await truncateAllTables();
  });

  it('reports the committed swap as successful and leaves the failed follow-up owed for replay', async () => {
    const { initiator, receiver } = await setupTrade({
      initiatorCoins: 100,
      receiverCoins: 0,
      itemForInitiator: false,
      itemForReceiver: true,
    });
    await seedCompletedTrades(initiator.id, 9);
    await seedCompletedTrades(receiver.id, 9);

    await injectAchievementFailure();
    await completeTrade(initiator, receiver);

    const initiatorAfter = await prisma.user.findUnique({ where: { id: initiator.id } });
    const receiverAfter = await prisma.user.findUnique({ where: { id: receiver.id } });
    const tradeLog = await lastTradeLog(initiator.id, receiver.id);
    expect(tradeLog).not.toBeNull();
    const rows = await prisma.tradeFollowUp.findMany({ where: { tradeId: tradeLog!.id }, orderBy: { createdAt: 'asc' } });

    // (b) the exchange committed: coins and the audit log are correct
    expect(tradeLog!.status).toBe('COMPLETED');
    expect(tradeLog!.initiatorCoins).toBe(100);
    expect(initiatorAfter?.havenCoins).toBe(400);
    expect(receiverAfter?.havenCoins).toBe(600);

    // (a) each player is told the swap succeeded - not that it failed
    expect(eventsOfType(initiator.id, SOCKET_EVENTS.TRADE_COMPLETE)).toHaveLength(1);
    expect(eventsOfType(receiver.id, SOCKET_EVENTS.TRADE_COMPLETE)).toHaveLength(1);
    expect(eventsOfType(initiator.id, SOCKET_EVENTS.TRADE_CANCELLED)).toHaveLength(0);
    expect(eventsOfType(receiver.id, SOCKET_EVENTS.TRADE_CANCELLED)).toHaveLength(0);

    // (c) the follow-up is durably recorded, not lost: the failed achievement
    // row is PENDING with the injected error; the other rows settled.
    expect(rows).toHaveLength(4);
    const pending = rows.filter((r) => r.status === 'PENDING');
    expect(pending).toHaveLength(2);
    expect(pending.every((r) => r.kind === 'ACHIEVEMENT')).toBe(true);
    expect(pending.every((r) => r.attempts === 1)).toBe(true);
    expect(pending.every((r) => r.lastError !== null)).toBe(true);
    expect(rows.filter((r) => r.status === 'DONE')).toHaveLength(2);

    // The replay entry point exists and is the recovery path.
    expect(typeof (TradeManager as any).replayTradeFollowUps).toBe('function');
  });

  it('replays the failed follow-up exactly once: achievement awarded once, replay does not double-grant', async () => {
    const { initiator, receiver } = await setupTrade({
      initiatorCoins: 100,
      receiverCoins: 0,
      itemForInitiator: false,
      itemForReceiver: true,
    });
    await seedCompletedTrades(initiator.id, 9);
    await seedCompletedTrades(receiver.id, 9);

    await injectAchievementFailure();
    await completeTrade(initiator, receiver);
    await dropAchievementFailure();

    const tradeId = (await lastTradeLog(initiator.id, receiver.id))!.id;
    expect(await prisma.achievement.count({ where: { userId: initiator.id, stamp: 'Trading Post' } })).toBe(0);

    const replay = await (TradeManager as any).replayTradeFollowUps(tradeId, REPLAY_TIME);
    expect(replay.remaining).toBe(0);

    // The milestone was earned by the replay and is stored exactly once.
    expect(await prisma.achievement.count({ where: { userId: initiator.id, stamp: 'Trading Post' } })).toBe(1);

    // A second replay applies nothing: no duplicate award.
    const second = await (TradeManager as any).replayTradeFollowUps(tradeId, REPLAY_TIME);
    expect(second.processed).toBe(0);
    expect(second.remaining).toBe(0);
    expect(await prisma.achievement.count({ where: { userId: initiator.id, stamp: 'Trading Post' } })).toBe(1);
    expect((await prisma.user.findUnique({ where: { id: initiator.id } }))?.havenCoins).toBe(400);
    expect((await prisma.user.findUnique({ where: { id: receiver.id } }))?.havenCoins).toBe(600);
  });

  it('replays owed quest progress and grants the coin reward exactly once', async () => {
    const { initiator, receiver } = await setupTrade({
      initiatorCoins: 100,
      receiverCoins: 0,
      itemForInitiator: false,
      itemForReceiver: true,
    });
    await seedQuestRow(initiator.id);
    await seedQuestRow(receiver.id);

    await completeTrade(initiator, receiver);
    const tradeId = (await lastTradeLog(initiator.id, receiver.id))!.id;

    // Simulate the failed post-commit write: the swap committed, the quest
    // rows are owed but not applied. (The failure itself is injected for real
    // in the achievement test; this isolates the reward-exactly-once path.)
    await prisma.tradeFollowUp.updateMany({
      where: { tradeId, kind: 'QUEST_PROGRESS' },
      data: { status: 'PENDING', attempts: 1, lastError: 'injected post-commit progression failure' },
    });

    const replay = await (TradeManager as any).replayTradeFollowUps(tradeId, REPLAY_TIME);
    expect(replay.processed).toBe(2);
    expect(replay.remaining).toBe(0);

    const initiatorAfter = await prisma.user.findUnique({ where: { id: initiator.id } });
    const receiverAfter = await prisma.user.findUnique({ where: { id: receiver.id } });
    const initiatorQuest = await prisma.dailyQuestProgress.findUnique({
      where: { userId_questId_questDate: { userId: initiator.id, questId: QUEST_ID, questDate: TRADE_DAY } },
    });
    const receiverQuest = await prisma.dailyQuestProgress.findUnique({
      where: { userId_questId_questDate: { userId: receiver.id, questId: QUEST_ID, questDate: TRADE_DAY } },
    });

    expect(initiatorQuest?.progress).toBe(1);
    expect(initiatorQuest?.completed).toBe(true);
    expect(receiverQuest?.progress).toBe(1);
    expect(receiverQuest?.completed).toBe(true);
    expect(initiatorAfter?.havenCoins).toBe(400 + REWARD_COINS);
    expect(receiverAfter?.havenCoins).toBe(600 + REWARD_COINS);

    // A second replay applies nothing: no double grant.
    const second = await (TradeManager as any).replayTradeFollowUps(tradeId, REPLAY_TIME);
    expect(second.processed).toBe(0);
    expect(second.remaining).toBe(0);
    expect((await prisma.user.findUnique({ where: { id: initiator.id } }))?.havenCoins).toBe(450);
    expect((await prisma.user.findUnique({ where: { id: receiver.id } }))?.havenCoins).toBe(650);
  });

  it('boot recovery drains pending follow-ups for committed trades', async () => {
    const { initiator, receiver } = await setupTrade({
      initiatorCoins: 0,
      receiverCoins: 100,
      itemForInitiator: true,
      itemForReceiver: false,
    });
    await seedCompletedTrades(initiator.id, 9);
    await seedCompletedTrades(receiver.id, 9);

    await injectAchievementFailure();
    await completeTrade(initiator, receiver);
    await dropAchievementFailure();

    const tradeId = (await lastTradeLog(initiator.id, receiver.id))!.id;
    expect(await prisma.tradeFollowUp.count({ where: { tradeId, status: 'PENDING' } })).toBe(2);

    const processed = await (TradeManager as any).drainAllPendingTradeFollowUps(200, REPLAY_TIME);
    expect(processed).toBe(2);

    expect(await prisma.tradeFollowUp.count({ where: { tradeId, status: 'PENDING' } })).toBe(0);
    expect(await prisma.achievement.count({ where: { userId: initiator.id, stamp: 'Trading Post' } })).toBe(1);
  });

  it('an unrelated trade still works and drains its own follow-up', async () => {
    // First trade: real post-commit failure, leaves a recoverable row.
    const first = await setupTrade({
      initiatorCoins: 50,
      receiverCoins: 0,
      itemForInitiator: false,
      itemForReceiver: true,
    });
    await seedCompletedTrades(first.initiator.id, 9);
    await injectAchievementFailure();
    await completeTrade(first.initiator, first.receiver);
    await dropAchievementFailure();

    // Unrelated pair: normal swap, no failure.
    const second = await setupTrade({
      initiatorCoins: 0,
      receiverCoins: 25,
      itemForInitiator: true,
      itemForReceiver: false,
    });
    await completeTrade(second.initiator, second.receiver);

    const secondLog = await lastTradeLog(second.initiator.id, second.receiver.id);
    expect(secondLog?.status).toBe('COMPLETED');
    expect(await prisma.tradeFollowUp.count({ where: { tradeId: secondLog!.id, status: 'PENDING' } })).toBe(0);

    // The unrelated exchange actually moved coins.
    const secondInit = await prisma.user.findUnique({ where: { id: second.initiator.id } });
    const secondRecv = await prisma.user.findUnique({ where: { id: second.receiver.id } });
    expect(secondInit?.havenCoins).toBe(525);
    expect(secondRecv?.havenCoins).toBe(475);

    // The first trade's pending row is still recoverable without touching the
    // unrelated trade.
    const firstLog = await lastTradeLog(first.initiator.id, first.receiver.id);
    const replay = await (TradeManager as any).replayTradeFollowUps(firstLog!.id, REPLAY_TIME);
    expect(replay.remaining).toBe(0);
    expect(await prisma.tradeFollowUp.count({ where: { tradeId: firstLog!.id, status: 'PENDING' } })).toBe(0);
  });

  const todayQuest = getDailyQuests(new Date()).find((q) => q.actionType === 'P2P_TRADE');
  const datedIt = todayQuest ? it : it.skip;

  datedIt('real post-commit quest failure: swap reported success, reward replayed exactly once', async () => {
    const { initiator, receiver } = await setupTrade({
      initiatorCoins: 100,
      receiverCoins: 0,
      itemForInitiator: false,
      itemForReceiver: true,
    });
    const questDate = new Date(Date.UTC(
      new Date().getUTCFullYear(),
      new Date().getUTCMonth(),
      new Date().getUTCDate()
    ));
    await seedQuestRow(initiator.id, 0, todayQuest!.id, questDate, todayQuest!.rewardCoins);
    await seedQuestRow(receiver.id, 0, todayQuest!.id, questDate, todayQuest!.rewardCoins);

    await injectQuestFailure();
    await completeTrade(initiator, receiver);
    await dropQuestFailure();

    // The swap committed and was reported successful; only the progress write failed.
    expect(eventsOfType(initiator.id, SOCKET_EVENTS.TRADE_COMPLETE)).toHaveLength(1);
    expect(eventsOfType(initiator.id, SOCKET_EVENTS.TRADE_CANCELLED)).toHaveLength(0);
    const tradeId = (await lastTradeLog(initiator.id, receiver.id))!.id;
    const pending = await prisma.tradeFollowUp.count({ where: { tradeId, status: 'PENDING' } });
    expect(pending).toBeGreaterThanOrEqual(1);

    const replay = await (TradeManager as any).replayTradeFollowUps(tradeId, questDate);
    expect(replay.remaining).toBe(0);

    const initiatorAfter = await prisma.user.findUnique({ where: { id: initiator.id } });
    const receiverAfter = await prisma.user.findUnique({ where: { id: receiver.id } });
    expect(initiatorAfter?.havenCoins).toBe(400 + todayQuest!.rewardCoins);
    expect(receiverAfter?.havenCoins).toBe(600 + todayQuest!.rewardCoins);

    const quest = await prisma.dailyQuestProgress.findUnique({
      where: {
        userId_questId_questDate: { userId: initiator.id, questId: todayQuest!.id, questDate },
      },
    });
    expect(quest?.completed).toBe(true);

    const second = await (TradeManager as any).replayTradeFollowUps(tradeId, questDate);
    expect(second.processed).toBe(0);
    expect((await prisma.user.findUnique({ where: { id: initiator.id } }))?.havenCoins).toBe(400 + todayQuest!.rewardCoins);
  });

  it('happy path marks every follow-up DONE without a failure', async () => {
    const { initiator, receiver } = await setupTrade({
      initiatorCoins: 0,
      receiverCoins: 40,
      itemForInitiator: true,
      itemForReceiver: false,
    });
    await completeTrade(initiator, receiver);

    const log = await lastTradeLog(initiator.id, receiver.id);
    expect(log?.status).toBe('COMPLETED');

    const rows = await prisma.tradeFollowUp.findMany({ where: { tradeId: log!.id } });
    expect(rows).toHaveLength(4);
    expect(rows.every((r) => r.status === 'DONE')).toBe(true);
    expect(rows.every((r) => r.lastError === null)).toBe(true);

    expect(eventsOfType(initiator.id, SOCKET_EVENTS.TRADE_COMPLETE)).toHaveLength(1);
    expect(eventsOfType(receiver.id, SOCKET_EVENTS.TRADE_COMPLETE)).toHaveLength(1);
    expect(eventsOfType(initiator.id, SOCKET_EVENTS.TRADE_CANCELLED)).toHaveLength(0);
  });
});