import { Prisma, PrismaClient, type DailyQuestProgress } from '@prisma/client';
import { prisma } from '../prisma';
import { getDailyQuests, QuestTemplate } from '@havenworld/shared';
import { getIO } from '../sockets';
import { SOCKET_EVENTS } from '@havenworld/shared';

export interface QuestProgressCompletion {
  questId: string;
  title: string;
  progress: number;
  goal: number;
  completed: boolean;
  rewardCoins: number;
  rewardGems: number;
  awarded: boolean;
}

export interface IncrementProgressOptions {
  /**
   * Run the progress/reward update inside the caller's transaction. Pass this
   * when the caller also pays out in the same transaction; opening a nested
   * transaction here would commit the quest reward separately from the
   * payment, so a later failure (or a nested/outer lock wait) can leave a
   * completed quest credited without its payout. The caller emits socket
   * events after its outer transaction commits via `emitCompletions`.
   */
  tx?: Prisma.TransactionClient;
  /**
   * Emit socket events for the completions. Defaults to true; pass false when
   * the caller owns an outer transaction and will emit after it commits.
   */
  emitEvents?: boolean;
}

type QuestDb = Prisma.TransactionClient | PrismaClient;

export class QuestService {
  /**
   * Initializes or returns daily quests for the user for the current UTC day
   */
  static async getUserDailyQuests(userId: string, date: Date = new Date()) {
    const today = date;
    const startOfUtcDay = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate()));

    const dailyTemplates = getDailyQuests(today);

    // Fetch existing records for today
    const existing = await prisma.dailyQuestProgress.findMany({
      where: {
        userId,
        questDate: startOfUtcDay,
      },
    });

    const existingMap = new Map<string, DailyQuestProgress>(existing.map((e) => [e.questId, e]));

    // Ensure all 3 templates have a record in the database
    const results = [];
    for (const tmpl of dailyTemplates) {
      let record = existingMap.get(tmpl.id);
      if (!record) {
        record = await prisma.dailyQuestProgress.create({
          data: {
            userId,
            questId: tmpl.id,
            progress: 0,
            goal: tmpl.goal,
            completed: false,
            rewardCoins: tmpl.rewardCoins,
            rewardGems: tmpl.rewardGems,
            questDate: startOfUtcDay,
          },
        });
      }
      results.push({
        id: record.id,
        questId: tmpl.id,
        title: tmpl.title,
        description: tmpl.description,
        difficulty: tmpl.difficulty,
        progress: record.progress,
        goal: record.goal,
        completed: record.completed,
        rewardCoins: record.rewardCoins,
        rewardGems: record.rewardGems,
      });
    }

    return results;
  }

  /**
   * Increments progress for any active quests matching the specified action type.
   *
   * When `tx` is supplied, the progress write and reward are applied to that
   * transaction and returned as completions; the caller commits/rolls back the
   * whole unit of work and emits events after commit. Without `tx`, this keeps
   * the previous standalone behavior: a nested transaction commits the reward
   * and the socket events are emitted immediately.
   */
  static async incrementProgress(
    userId: string,
    actionType: QuestTemplate['actionType'],
    amount = 1,
    date: Date = new Date(),
    options: IncrementProgressOptions = {}
  ): Promise<QuestProgressCompletion[]> {
    const { tx, emitEvents = true } = options;
    const db = tx ?? prisma;
    const today = date;
    const startOfUtcDay = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate()));

    const dailyTemplates = getDailyQuests(today);
    const matchingTemplates = dailyTemplates.filter((t) => t.actionType === actionType);
    if (matchingTemplates.length === 0) return [];

    const completions: QuestProgressCompletion[] = [];

    for (const tmpl of matchingTemplates) {
      const record = await db.dailyQuestProgress.findUnique({
        where: {
          userId_questId_questDate: {
            userId,
            questId: tmpl.id,
            questDate: startOfUtcDay,
          },
        },
      });

      if (!record || record.completed) continue;

      const newProgress = Math.min(record.goal, record.progress + amount);
      const isNowCompleted = newProgress >= record.goal;

      const applyCompletion = async (client: QuestDb) => {
        // Commit the progress write and the reward together. A failed reward
        // write must roll back the completion, otherwise a completed quest could
        // be persisted without its credit. The conditional `completed: false`
        // guard makes repeat/concurrent calls award once: only the caller that
        // flips the row from false to true earns the reward.
        const updated = await client.dailyQuestProgress.updateMany({
          where: { id: record.id, completed: false },
          data: {
            progress: newProgress,
            completed: isNowCompleted,
          },
        });

        if (updated.count === 0) {
          // Another request already completed this quest; re-read it and treat
          // this call as a no-op for reward/event purposes.
          const current = await client.dailyQuestProgress.findUnique({
            where: { id: record.id },
            select: { progress: true, completed: true },
          });
          return {
            progress: current?.progress ?? newProgress,
            completed: current?.completed ?? isNowCompleted,
            awarded: false,
          };
        }

        if (isNowCompleted) {
          const updateData: { havenGems?: { increment: number }; havenCoins?: { increment: number } } = {};
          if (record.rewardGems > 0) updateData.havenGems = { increment: record.rewardGems };
          if (record.rewardCoins > 0) updateData.havenCoins = { increment: record.rewardCoins };

          if (Object.keys(updateData).length > 0) {
            await client.user.update({ where: { id: userId }, data: updateData });
          }
        }

        return {
          progress: newProgress,
          completed: isNowCompleted,
          awarded: isNowCompleted,
        };
      };

      // With an explicit tx, the update runs inside the caller's transaction:
      // the payment and the quest reward commit or roll back together. Without
      // one, keep the standalone nested transaction so direct callers keep the
      // previous atomicity and event behavior.
      const completion = tx
        ? await applyCompletion(tx)
        : await prisma.$transaction((txClient) => applyCompletion(txClient));

      completions.push({
        questId: tmpl.id,
        title: tmpl.title,
        progress: completion.progress,
        goal: record.goal,
        completed: completion.completed,
        rewardCoins: record.rewardCoins,
        rewardGems: record.rewardGems,
        awarded: completion.awarded,
      });
    }

    if (emitEvents) this.emitCompletions(userId, completions);
    return completions;
  }

  /** Emit progress/completion events for updates whose transaction committed. */
  static emitCompletions(userId: string, completions: QuestProgressCompletion[]): void {
    const io = getIO();
    if (!io) return;

    for (const completion of completions) {
      io.to(`user:${userId}`).emit(SOCKET_EVENTS.QUEST_PROGRESS_UPDATE, {
        questId: completion.questId,
        progress: completion.progress,
        goal: completion.goal,
        completed: completion.completed,
      });

      if (completion.awarded) {
        io.to(`user:${userId}`).emit(SOCKET_EVENTS.QUEST_COMPLETE, {
          questId: completion.questId,
          title: completion.title,
          rewardCoins: completion.rewardCoins,
          rewardGems: completion.rewardGems,
        });
      }
    }
  }
}