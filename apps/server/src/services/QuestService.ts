import { prisma } from '../prisma';
import { type DailyQuestProgress } from '@prisma/client';
import { getDailyQuests, QuestTemplate } from '@havenworld/shared';
import { getIO } from '../sockets';
import { SOCKET_EVENTS } from '@havenworld/shared';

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
   * Increments progress for any active quests matching the specified action type
   */
  static async incrementProgress(
    userId: string,
    actionType: QuestTemplate['actionType'],
    amount = 1,
    date: Date = new Date()
  ) {
    const today = date;
    const startOfUtcDay = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate()));

    const dailyTemplates = getDailyQuests(today);
    const matchingTemplates = dailyTemplates.filter((t) => t.actionType === actionType);

    if (matchingTemplates.length === 0) return;

    for (const tmpl of matchingTemplates) {
      const record = await prisma.dailyQuestProgress.findUnique({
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

      // Commit the progress write and the reward together. A failed reward
      // write must roll back the completion, otherwise a completed quest could
      // be persisted without its credit. The conditional `completed: false`
      // guard makes repeat/concurrent calls award once: only the caller that
      // flips the row from false to true earns the reward.
      const completion = await prisma.$transaction(async (tx) => {
        const updated = await tx.dailyQuestProgress.updateMany({
          where: { id: record.id, completed: false },
          data: {
            progress: newProgress,
            completed: isNowCompleted,
          },
        });

        if (updated.count === 0) {
          // Another request already completed this quest; re-read it and treat
          // this call as a no-op for reward/event purposes.
          const current = await tx.dailyQuestProgress.findUnique({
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
            await tx.user.update({ where: { id: userId }, data: updateData });
          }
        }

        return {
          progress: newProgress,
          completed: isNowCompleted,
          awarded: isNowCompleted,
        };
      });

      const io = getIO();
      if (io) {
        io.to(`user:${userId}`).emit(SOCKET_EVENTS.QUEST_PROGRESS_UPDATE, {
          questId: tmpl.id,
          progress: completion.progress,
          goal: record.goal,
          completed: completion.completed,
        });
      }

      if (completion.awarded && io) {
        io.to(`user:${userId}`).emit(SOCKET_EVENTS.QUEST_COMPLETE, {
          questId: tmpl.id,
          title: tmpl.title,
          rewardCoins: record.rewardCoins,
          rewardGems: record.rewardGems,
        });
      }
    }
  }
}
