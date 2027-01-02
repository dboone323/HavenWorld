import { createServer } from 'http';
import { Server as SocketIOServer } from 'socket.io';
import type { Socket } from 'socket.io-client';
import { SOCKET_EVENTS } from '@havenworld/shared';
import { registerSocketHandlers } from '../index';
import { prisma } from '../../prisma';
import { QuestService } from '../../services/QuestService';
import { createTestUser } from '../../../__tests__/helpers/factories';
import { truncateAllTables } from '../../../__tests__/helpers/dbHelpers';
import { createAuthenticatedSocket, waitForEvent, closeAllSockets } from '../../../__tests__/helpers/socketHelpers';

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

const MARGHERITA = {
  recipe: 'margherita' as const,
  ingredients: ['dough', 'sauce', 'mozzarella'],
  durationMs: 2000,
};

/**
 * #139 regression: the pizza submit handler must ack the completing order
 * only after the payment and quest reward commit, and the completion event
 * must fire exactly once. The old nested quest transaction made the 8th
 * submit wait out the interactive timeout / ack only after a separate
 * commit, so this test fails on the old handler (no ack) and on the old
 * transaction behaviour (timeout or mismatched balance).
 */
describe('Pizza completion socket response (#139)', () => {
  let httpServer: ReturnType<typeof createServer>;
  let ioServer: SocketIOServer;
  let serverUrl: string;
  let sockets: Socket[] = [];
  const createdUserIds: string[] = [];

  beforeAll(async () => {
    httpServer = createServer();
    ioServer = new SocketIOServer(httpServer, { cors: { origin: '*' } });
    registerSocketHandlers(ioServer);
    await new Promise<void>((resolve) => httpServer.listen(0, resolve));
    serverUrl = `http://localhost:${(httpServer.address() as { port: number }).port}`;
  });

  afterEach(async () => {
    await closeAllSockets(sockets);
    sockets = [];
    // Give disconnect handlers a tick to finish before truncating, so their
    // user updates do not race the cleanup.
    await new Promise((resolve) => setTimeout(resolve, 100));
    await truncateAllTables();
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    ioServer.close();
    if (createdUserIds.length > 0) {
      await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
    }
  });

  async function makeUser(havenCoins = 1000) {
    const user = await createTestUser({ havenCoins, havenGems: 0 });
    createdUserIds.push(user.id);
    await QuestService.getUserDailyQuests(user.id);
    return user;
  }

  function submitAndAck(socket: Socket, payload: typeof MARGHERITA) {
    return new Promise<{ ok: boolean; result?: any; error?: any }>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('ack timeout after 8s')), 8000);
      socket.emit(SOCKET_EVENTS.PIZZA_ORDER_SUBMIT, payload, (err: any, res: any) => {
        clearTimeout(timer);
        if (err) resolve({ ok: false, error: err });
        else resolve({ ok: true, result: res });
      });
    });
  }

  it('acks the 8th completing pizza after commit and emits the quest completion once', async () => {
    const user = await makeUser(1000);
    const socket = await createAuthenticatedSocket(serverUrl, user.id, sockets, {
      username: user.username,
    });
    const completeEvent = waitForEvent(socket, SOCKET_EVENTS.QUEST_COMPLETE, 8000);

    for (let i = 1; i <= 7; i++) {
      const { ok, result } = await submitAndAck(socket, MARGHERITA);
      expect(ok).toBe(true);
      expect(result.tier).toBe('PERFECT');
      expect(result.coinsEarned).toBe(i <= 2 ? 30 : 45);
      expect(result.questCompletion).not.toBeNull();
      expect(result.questCompletion?.awarded).toBe(false);
      expect(result.questCompletion?.completed).toBe(false);
    }

    const before = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(before.havenCoins).toBe(1285);

    const { ok, result } = await submitAndAck(socket, MARGHERITA);
    expect(ok).toBe(true);
    expect(result.tier).toBe('PERFECT');
    expect(result.coinsEarned).toBe(45);
    expect(result.questCompletion?.awarded).toBe(true);
    expect(result.questCompletion?.questId).toBe('quest_pizza_hard');
    expect(result.questCompletion?.rewardCoins).toBe(150);

    const questEvent = await completeEvent;
    expect(questEvent.questId).toBe('quest_pizza_hard');
    expect(questEvent.rewardCoins).toBe(150);
    expect(questEvent.rewardGems).toBe(1);

    // The ack must arrive only after the payment and reward committed together.
    const after = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(after.havenCoins).toBe(before.havenCoins + 45 + 150);
    expect(after.havenGems).toBe(before.havenGems + 1);

    // A repeat pizza pays the normal 45 and must not re-award the quest.
    const repeat = await submitAndAck(socket, MARGHERITA);
    expect(repeat.ok).toBe(true);
    expect(repeat.result?.coinsEarned).toBe(45);
    expect(repeat.result?.questCompletion).toBeNull();

    const afterRepeat = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(afterRepeat.havenCoins).toBe(before.havenCoins + 45 + 150 + 45);
    expect(afterRepeat.havenGems).toBe(before.havenGems + 1);
  });
});