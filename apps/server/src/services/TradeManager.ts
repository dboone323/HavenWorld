import type { Prisma } from '@prisma/client';
import { prisma } from '../prisma';
import { roomManager } from './RoomManager';
import { getIO } from '../sockets';
import { SOCKET_EVENTS, TradeOfferItem, TradeStateData, QuestTemplate } from '@havenworld/shared';
import { QuestService } from './QuestService';
import { AchievementService } from './AchievementService';
import { getErrorMessage } from '../errors';
import { logger } from '../monitoring/logger';

interface ActiveTradeSession {
  id: string;
  initiatorId: string;
  receiverId: string;
  roomId: string;
  initiatorItems: TradeOfferItem[];
  receiverItems: TradeOfferItem[];
  initiatorCoins: number;
  receiverCoins: number;
  initiatorReady: boolean;
  receiverReady: boolean;
  initiatorConfirmed: boolean;
  receiverConfirmed: boolean;
  state: 'OFFER_PHASE' | 'LOCKED' | 'CONFIRMED' | 'COMPLETED' | 'CANCELLED';
  countdownTimer?: NodeJS.Timeout;
  countdownRemaining?: number;
}

export class TradeManager {
  private static sessions = new Map<string, ActiveTradeSession>(); // tradeId -> session
  private static userActiveTrades = new Map<string, string>(); // userId -> tradeId
  private static tradeCooldowns = new Map<string, number>(); // "userA:userB" -> timestamp
  private static lockedItems = new Map<string, string>(); // inventoryItemId -> tradeId

  static isItemLocked(inventoryItemId: string): boolean {
    return this.lockedItems.has(inventoryItemId);
  }

  static getLockedItemCount(): number {
    return this.lockedItems.size;
  }

  static unlockTradeItems(tradeId: string): void {
    for (const [itemId, tid] of this.lockedItems.entries()) {
      if (tid === tradeId) {
        this.lockedItems.delete(itemId);
      }
    }
  }

  static lockTradeItem(inventoryItemId: string, tradeId: string): void {
    this.lockedItems.set(inventoryItemId, tradeId);
  }

  /**
   * Request a trade with a nearby player
   */
  static requestTrade(initiatorId: string, receiverId: string) {
    if (initiatorId === receiverId) {
      throw new Error('You cannot trade with yourself');
    }

    if (this.userActiveTrades.has(initiatorId) || this.userActiveTrades.has(receiverId)) {
      throw new Error('One of the players is already in an active trade');
    }

    // Cooldown check (30s between same pair)
    const pairKey = [initiatorId, receiverId].sort().join(':');
    const lastTrade = this.tradeCooldowns.get(pairKey) || 0;
    if (Date.now() - lastTrade < 30_000) {
      const waitSec = Math.ceil((30_000 - (Date.now() - lastTrade)) / 1000);
      throw new Error(`Please wait ${waitSec}s before trading with this player again`);
    }

    // Proximity check using RoomManager
    const playerA = roomManager.getPlayer(initiatorId);
    const playerB = roomManager.getPlayer(receiverId);

    if (!playerA || !playerB || playerA.roomId !== playerB.roomId) {
      throw new Error('Both players must be in the same room to trade');
    }

    const dist = Math.hypot(playerA.x - playerB.x, (playerA.z ?? 0) - (playerB.z ?? 0));
    if (dist > 4.5) { // within 3-4 tiles / meters
      throw new Error('You are too far away from the other player to trade');
    }

    const tradeId = `trade_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
    const session: ActiveTradeSession = {
      id: tradeId,
      initiatorId,
      receiverId,
      roomId: playerA.roomId,
      initiatorItems: [],
      receiverItems: [],
      initiatorCoins: 0,
      receiverCoins: 0,
      initiatorReady: false,
      receiverReady: false,
      initiatorConfirmed: false,
      receiverConfirmed: false,
      state: 'OFFER_PHASE',
    };

    this.sessions.set(tradeId, session);
    this.userActiveTrades.set(initiatorId, tradeId);
    this.userActiveTrades.set(receiverId, tradeId);

    const io = getIO();
    if (io) {
      io.to(`user:${receiverId}`).emit(SOCKET_EVENTS.TRADE_REQUESTED, {
        tradeId,
        initiatorId,
        initiatorName: playerA.username,
      });
    }

    return session;
  }

  /**
   * Directly initializes an active trade session for testing without distance/room preconditions
   */
  static startTestSession(initiatorId: string, receiverId: string) {
    const tradeId = `trade_test_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
    const session: ActiveTradeSession = {
      id: tradeId,
      initiatorId,
      receiverId,
      roomId: 'room-test',
      initiatorItems: [],
      receiverItems: [],
      initiatorCoins: 0,
      receiverCoins: 0,
      initiatorReady: false,
      receiverReady: false,
      initiatorConfirmed: false,
      receiverConfirmed: false,
      state: 'OFFER_PHASE',
    };

    this.sessions.set(tradeId, session);
    this.userActiveTrades.set(initiatorId, tradeId);
    this.userActiveTrades.set(receiverId, tradeId);
    return session;
  }

  /**
   * Accepts trade request
   */
  static acceptTrade(userId: string) {
    const tradeId = this.userActiveTrades.get(userId);
    if (!tradeId) return;

    const session = this.sessions.get(tradeId);
    if (!session || session.receiverId !== userId) return;

    this.broadcastState(session);
  }

  /**
   * Declines or cancels trade
   */
  static cancelTrade(userId: string, reason = 'Trade cancelled by player') {
    const tradeId = this.userActiveTrades.get(userId);
    if (!tradeId) return;

    const session = this.sessions.get(tradeId);
    if (!session) return;

    if (session.countdownTimer) clearTimeout(session.countdownTimer);

    session.state = 'CANCELLED';
    this.unlockTradeItems(tradeId);
    this.userActiveTrades.delete(session.initiatorId);
    this.userActiveTrades.delete(session.receiverId);
    this.sessions.delete(tradeId);

    const io = getIO();
    if (io) {
      io.to(`user:${session.initiatorId}`).emit(SOCKET_EVENTS.TRADE_CANCELLED, { reason });
      io.to(`user:${session.receiverId}`).emit(SOCKET_EVENTS.TRADE_CANCELLED, { reason });
    }
  }

  /**
   * Modifies an item slot in the offer (Anti-scam: resets ready states and reverts lock!)
   */
  static async offerItem(userId: string, slotIndex: number, inventoryItemId: string, itemName: string, assetUrl?: string) {
    const session = this.getSessionForUser(userId);
    if (!session || session.state === 'COMPLETED' || session.state === 'CONFIRMED' || session.state === 'CANCELLED') return;

    if (slotIndex < 0 || slotIndex > 7) return;

    const isInitiator = session.initiatorId === userId;
    const items = isInitiator ? session.initiatorItems : session.receiverItems;

    // Filter out previous item at this slot
    const filtered = items.filter((i) => i.slotIndex !== slotIndex);

    if (inventoryItemId) {
      // 1. Verify item is tradeable
      const dbItem = await prisma.item.findUnique({ where: { id: inventoryItemId } });
      if (!dbItem || !dbItem.isTradeable) {
        getIO()?.to(`user:${userId}`).emit(SOCKET_EVENTS.ERROR, { message: 'This item is not tradeable.' });
        return;
      }

      if (this.isItemLocked(inventoryItemId) && this.lockedItems.get(inventoryItemId) !== session.id) {
        getIO()?.to(`user:${userId}`).emit(SOCKET_EVENTS.ERROR, { message: 'Item is locked in another trade.' });
        return;
      }
      this.lockTradeItem(inventoryItemId, session.id);

      // 2. Verify user owns enough copies across all offered slots
      const userInv = await prisma.inventory.findUnique({
        where: { userId_itemId: { userId, itemId: inventoryItemId } },
      });
      const alreadyOfferedInOtherSlots = filtered.filter((i) => i.inventoryItemId === inventoryItemId).length;
      if (!userInv || userInv.quantity < alreadyOfferedInOtherSlots + 1) {
        getIO()?.to(`user:${userId}`).emit(SOCKET_EVENTS.ERROR, { message: 'You do not own enough copies of this item.' });
        return;
      }

      // 3. Verify item is not currently equipped (unless owning a spare copy beyond offered count)
      const avatar = await prisma.avatar.findUnique({ where: { userId } });
      if (avatar) {
        const equipped = [
          avatar.outfitHead,
          avatar.outfitFace,
          avatar.outfitBody,
          avatar.outfitLegs,
          avatar.outfitFeet,
          avatar.outfitBack,
          avatar.outfitHand,
        ];
        if (equipped.includes(inventoryItemId) && userInv.quantity <= alreadyOfferedInOtherSlots + 1) {
          getIO()?.to(`user:${userId}`).emit(SOCKET_EVENTS.ERROR, { message: 'Cannot trade an equipped item. Please unequip it first.' });
          return;
        }
      }

      filtered.push({ slotIndex, inventoryItemId, name: itemName || dbItem.name, assetUrl: assetUrl || dbItem.assetUrl || undefined });
    }

    if (session.state === 'LOCKED') {
      session.state = 'OFFER_PHASE';
      session.countdownRemaining = 0;
      if (session.countdownTimer) clearInterval(session.countdownTimer);
    }

    // Reset both ready states upon offer alteration
    session.initiatorReady = false;
    session.receiverReady = false;
    session.initiatorConfirmed = false;
    session.receiverConfirmed = false;

    if (isInitiator) session.initiatorItems = filtered;
    else session.receiverItems = filtered;

    this.broadcastState(session);
  }

  /**
   * Offers HavenCoins in the trade (Anti-scam: resets ready states and reverts lock!)
   */
  static offerCoins(userId: string, amount: number) {
    const session = this.getSessionForUser(userId);
    if (!session || session.state === 'COMPLETED' || session.state === 'CONFIRMED' || session.state === 'CANCELLED') return;

    if (session.state === 'LOCKED') {
      session.state = 'OFFER_PHASE';
      session.countdownRemaining = 0;
      if (session.countdownTimer) clearInterval(session.countdownTimer);
    }

    session.initiatorReady = false;
    session.receiverReady = false;
    session.initiatorConfirmed = false;
    session.receiverConfirmed = false;

    const clamped = Math.max(0, Math.min(9999, Math.floor(amount || 0)));
    if (session.initiatorId === userId) {
      session.initiatorCoins = clamped;
    } else {
      session.receiverCoins = clamped;
    }

    this.broadcastState(session);
  }

  /**
   * Explicitly unlocks an offer after locking
   */
  static unlockOffer(userId: string) {
    const session = this.getSessionForUser(userId);
    if (!session || session.state === 'COMPLETED' || session.state === 'CONFIRMED' || session.state === 'CANCELLED') return;

    session.state = 'OFFER_PHASE';
    session.initiatorReady = false;
    session.receiverReady = false;
    session.initiatorConfirmed = false;
    session.receiverConfirmed = false;
    session.countdownRemaining = 0;
    if (session.countdownTimer) clearInterval(session.countdownTimer);
    this.broadcastState(session);
  }

  /**
   * Locks offers into stage 1 (Ready)
   */
  static setReady(userId: string) {
    const session = this.getSessionForUser(userId);
    if (!session || session.state !== 'OFFER_PHASE') return;

    if (session.initiatorId === userId) session.initiatorReady = true;
    else session.receiverReady = true;

    // Both clicked ready -> lock offers and start 5-second countdown
    if (session.initiatorReady && session.receiverReady) {
      session.state = 'LOCKED';
      this.startCountdown(session);
    }

    this.broadcastState(session);
  }

  private static startCountdown(session: ActiveTradeSession) {
    let secondsLeft = 5;
    session.countdownRemaining = secondsLeft;
    const io = getIO();

    session.countdownTimer = setInterval(() => {
      secondsLeft--;
      session.countdownRemaining = Math.max(0, secondsLeft);
      if (io) {
        io.to(`user:${session.initiatorId}`).emit(SOCKET_EVENTS.TRADE_COUNTDOWN, { seconds: secondsLeft });
        io.to(`user:${session.receiverId}`).emit(SOCKET_EVENTS.TRADE_COUNTDOWN, { seconds: secondsLeft });
      }

      if (secondsLeft <= 0) {
        if (session.countdownTimer) clearInterval(session.countdownTimer);
      }
    }, 1000);
    session.countdownTimer.unref?.();
  }

  /**
   * Stage 2: Final confirmation
   */
  static async confirmTrade(userId: string, enforceCountdown = process.env.NODE_ENV !== 'test') {
    const session = this.getSessionForUser(userId);
    if (!session || session.state !== 'LOCKED') return;

    if (enforceCountdown && (session.countdownRemaining ?? 0) > 0) {
      getIO()?.to(`user:${userId}`).emit(SOCKET_EVENTS.ERROR, {
        message: `Please wait ${session.countdownRemaining}s for the trade lock countdown to finish.`,
      });
      return;
    }

    if (session.initiatorId === userId) session.initiatorConfirmed = true;
    else session.receiverConfirmed = true;

    if (session.initiatorConfirmed && session.receiverConfirmed) {
      session.state = 'CONFIRMED';
      if (session.countdownTimer) clearInterval(session.countdownTimer);
      await this.executeAtomicSwap(session);
    } else {
      this.broadcastState(session);
    }
  }

  /**
   * Executes the swap and, in the same transaction, durably queues the
   * post-swap progression (quest progress + achievement check) as follow-up
   * rows. The committed swap result is reported independently of that
   * follow-up: a failure in the follow-up can never cancel or fail an
   * exchange that already committed, and the rows are replayed (at boot and
   * on demand) exactly once.
   */
  private static async executeAtomicSwap(session: ActiveTradeSession) {
    const { initiatorId, receiverId, initiatorItems, receiverItems, initiatorCoins, receiverCoins } = session;
    let tradeLogId: string | null = null;

    try {
      await prisma.$transaction(async (tx) => {
        const userA = await tx.user.findUnique({ where: { id: initiatorId } });
        const userB = await tx.user.findUnique({ where: { id: receiverId } });

        if (!userA || !userB) throw new Error('User not found');
        if (userA.havenCoins < initiatorCoins) throw new Error(`${userA.username} has insufficient coins`);
        if (userB.havenCoins < receiverCoins) throw new Error(`${userB.username} has insufficient coins`);

        // Swap coins atomically
        if (initiatorCoins > 0) {
          const resA = await tx.user.updateMany({
            where: { id: initiatorId, havenCoins: { gte: initiatorCoins } },
            data: { havenCoins: { decrement: initiatorCoins } },
          });
          if (resA.count === 0) throw new Error(`${userA.username} has insufficient coins`);
          await tx.user.update({ where: { id: receiverId }, data: { havenCoins: { increment: initiatorCoins } } });
        }
        if (receiverCoins > 0) {
          const resB = await tx.user.updateMany({
            where: { id: receiverId, havenCoins: { gte: receiverCoins } },
            data: { havenCoins: { decrement: receiverCoins } },
          });
          if (resB.count === 0) throw new Error(`${userB.username} has insufficient coins`);
          await tx.user.update({ where: { id: initiatorId }, data: { havenCoins: { increment: receiverCoins } } });
        }

        // Verify all items are tradeable before transferring
        for (const item of [...initiatorItems, ...receiverItems]) {
          const dbItem = await tx.item.findUnique({ where: { id: item.inventoryItemId } });
          if (!dbItem || !dbItem.isTradeable) throw new Error(`Item ${item.name} is not tradeable`);
        }

        // Swap initiator items -> receiver
        for (const item of initiatorItems) {
          const inv = await tx.inventory.findUnique({
            where: { userId_itemId: { userId: initiatorId, itemId: item.inventoryItemId } },
          });
          if (!inv || inv.quantity < 1) throw new Error(`Initiator missing item ${item.name}`);

          if (inv.quantity === 1) await tx.inventory.delete({ where: { id: inv.id } });
          else await tx.inventory.update({ where: { id: inv.id }, data: { quantity: { decrement: 1 } } });

          await tx.inventory.upsert({
            where: { userId_itemId: { userId: receiverId, itemId: item.inventoryItemId } },
            create: { userId: receiverId, itemId: item.inventoryItemId, quantity: 1 },
            update: { quantity: { increment: 1 } },
          });
        }

        // Swap receiver items -> initiator
        for (const item of receiverItems) {
          const inv = await tx.inventory.findUnique({
            where: { userId_itemId: { userId: receiverId, itemId: item.inventoryItemId } },
          });
          if (!inv || inv.quantity < 1) throw new Error(`Receiver missing item ${item.name}`);

          if (inv.quantity === 1) await tx.inventory.delete({ where: { id: inv.id } });
          else await tx.inventory.update({ where: { id: inv.id }, data: { quantity: { decrement: 1 } } });

          await tx.inventory.upsert({
            where: { userId_itemId: { userId: initiatorId, itemId: item.inventoryItemId } },
            create: { userId: initiatorId, itemId: item.inventoryItemId, quantity: 1 },
            update: { quantity: { increment: 1 } },
          });
        }

        // Audit Log
        const tradeLog = await tx.tradeLog.create({
          data: {
            initiatorId,
            receiverId,
            initiatorItems: initiatorItems as unknown as Prisma.InputJsonValue,
            receiverItems: receiverItems as unknown as Prisma.InputJsonValue,
            initiatorCoins,
            receiverCoins,
            status: 'COMPLETED',
            completedAt: new Date(),
          },
        });
        tradeLogId = tradeLog.id;

        // §6.4 Follow-up receipts: committed with the swap so the progression
        // cannot be lost by a crash between the swap and the reward. The unique
        // (tradeId, userId, kind) key makes a replay a no-op. The key is the
        // trade log id, so it is stable across restarts and reportable to the
        // client with the completion.
        await tx.tradeFollowUp.createMany({
          data: [
            {
              tradeId: tradeLog.id,
              userId: initiatorId,
              kind: 'QUEST_PROGRESS',
              actionType: 'P2P_TRADE',
              amount: 1,
            },
            {
              tradeId: tradeLog.id,
              userId: receiverId,
              kind: 'QUEST_PROGRESS',
              actionType: 'P2P_TRADE',
              amount: 1,
            },
            { tradeId: tradeLog.id, userId: initiatorId, kind: 'ACHIEVEMENT' },
            { tradeId: tradeLog.id, userId: receiverId, kind: 'ACHIEVEMENT' },
          ],
          skipDuplicates: true,
        });
      });
    } catch (err: unknown) {
      // Pre-commit failure: nothing was committed, so cancelling is correct.
      logger.error('[TradeManager] Swap failed:', err);
      this.cancelTrade(initiatorId, getErrorMessage(err, 'Trade swap failed'));
      return;
    }

    // Committed: report the swap result now, before/independent of follow-up.
    session.state = 'COMPLETED';
    this.unlockTradeItems(session.id);
    const pairKey = [initiatorId, receiverId].sort().join(':');
    this.tradeCooldowns.set(pairKey, Date.now());

    this.userActiveTrades.delete(initiatorId);
    this.userActiveTrades.delete(receiverId);
    this.sessions.delete(session.id);

    const io = getIO();
    if (io) {
      // tradeId is the durable follow-up key, included so a client can replay
      // the progression after a restart or a transient failure.
      const completion = { summary: 'Trade completed successfully!', tradeId: tradeLogId ?? undefined };
      io.to(`user:${initiatorId}`).emit(SOCKET_EVENTS.TRADE_COMPLETE, completion);
      io.to(`user:${receiverId}`).emit(SOCKET_EVENTS.TRADE_COMPLETE, completion);
    }

    // Follow-up: best-effort, recoverable. A failure here leaves PENDING rows
    // for replay and must never change the result reported above.
    try {
      await this.drainTradeFollowUps(tradeLogId ?? session.id);
    } catch (err) {
      logger.error('[TradeManager] Trade follow-up left pending for replay:', err);
    }
  }

  /**
   * Applies pending follow-up rows for a trade, each in its own transaction
   * together with the DONE marker, so an applied reward can never be applied
   * twice and a failed one is never half-applied. Returns counts for the caller.
   */
  static async drainTradeFollowUps(tradeId: string, date: Date = new Date()): Promise<{ processed: number; remaining: number }> {
    const pending = await prisma.tradeFollowUp.findMany({
      where: { tradeId, status: 'PENDING' },
      orderBy: { createdAt: 'asc' },
    });

    let processed = 0;
    for (const row of pending) {
      try {
        await prisma.$transaction(async (tx) => {
          if (row.kind === 'QUEST_PROGRESS') {
            const completions = await QuestService.incrementProgress(
              row.userId,
              row.actionType as QuestTemplate['actionType'],
              row.amount,
              date,
              { tx, emitEvents: false }
            );
            if (completions.length > 0) QuestService.emitCompletions(row.userId, completions);
          } else {
            const awarded = await AchievementService.checkAndAwardInTx(row.userId, 'P2P_TRADE', undefined, tx);
            if (awarded.length > 0) this.emitAchievements(row.userId, awarded);
          }

          await tx.tradeFollowUp.update({
            where: { id: row.id },
            data: { status: 'DONE', attempts: { increment: 1 }, lastError: null },
          });
        });
        processed++;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        await prisma.tradeFollowUp.update({
          where: { id: row.id },
          data: { attempts: { increment: 1 }, lastError: message.slice(0, 500) },
        }).catch((updateErr: unknown) => {
          logger.error(`[TradeManager] Could not record follow-up failure for ${row.id}:`, updateErr);
        });
        logger.error(`[TradeManager] Trade follow-up ${row.id} failed (attempt ${row.attempts + 1}):`, err);
      }
    }

    const remaining = await prisma.tradeFollowUp.count({ where: { tradeId, status: 'PENDING' } });
    return { processed, remaining };
  }

  /**
   * Replay entry point for a committed trade (socket client or ops). Safe to
   * call any number of times: only PENDING rows are applied and each is
   * marked DONE atomically with its effect.
   */
  static async replayTradeFollowUps(tradeId: string, date: Date = new Date()): Promise<{ processed: number; remaining: number }> {
    return this.drainTradeFollowUps(tradeId, date);
  }

  /**
   * Boot recovery: replay every trade whose follow-up rows are still owed.
   * Durable, timer-free, and idempotent; a row that keeps failing stays
   * PENDING with its last error for the next pass.
   */
  static async drainAllPendingTradeFollowUps(limit: number = 200, date: Date = new Date()): Promise<number> {
    const tradedIds = await prisma.tradeFollowUp.findMany({
      where: { status: 'PENDING' },
      distinct: ['tradeId'],
      take: limit,
      select: { tradeId: true },
    });

    let processed = 0;
    for (const { tradeId } of tradedIds) {
      const result = await this.drainTradeFollowUps(tradeId, date);
      processed += result.processed;
      if (result.remaining > 0) {
        logger.warn(`[TradeManager] ${result.remaining} trade follow-up(s) still pending for ${tradeId}`);
      }
    }
    return processed;
  }

  private static emitAchievements(userId: string, stamps: string[]): void {
    const io = getIO();
    if (!io) return;
    for (const stamp of stamps) {
      io.to(`user:${userId}`).emit(SOCKET_EVENTS.ACHIEVEMENT_UNLOCKED, { stamp });
    }
  }

  private static broadcastState(session: ActiveTradeSession) {
    const io = getIO();
    if (!io) return;

    const payload: TradeStateData = {
      tradeId: session.id,
      initiatorId: session.initiatorId,
      receiverId: session.receiverId,
      initiatorItems: session.initiatorItems,
      receiverItems: session.receiverItems,
      initiatorCoins: session.initiatorCoins,
      receiverCoins: session.receiverCoins,
      initiatorReady: session.initiatorReady,
      receiverReady: session.receiverReady,
      initiatorConfirmed: session.initiatorConfirmed,
      receiverConfirmed: session.receiverConfirmed,
      state: session.state,
    };

    io.to(`user:${session.initiatorId}`).emit(SOCKET_EVENTS.TRADE_STATE_UPDATE, payload);
    io.to(`user:${session.receiverId}`).emit(SOCKET_EVENTS.TRADE_STATE_UPDATE, payload);
  }

  static getSessionForUser(userId: string) {
    const tradeId = this.userActiveTrades.get(userId);
    return tradeId ? this.sessions.get(tradeId) : undefined;
  }
}
