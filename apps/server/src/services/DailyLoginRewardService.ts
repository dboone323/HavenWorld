import { Prisma } from '@prisma/client';
import { prisma } from '../prisma';

/**
 * Canonical daily-login reward.
 *
 * One calendar rule, one durable receipt per (user, UTC calendar day), and
 * eligibility + receipt + streak + credit all in a single serializable
 * transaction. The unique index on (userId, claimDate) is the final arbiter:
 * a concurrent or repeated request can never create a second receipt, and a
 * failure anywhere in the transaction rolls the receipt, streak and credit
 * back together.
 *
 * Calendar rule: the day boundary is UTC midnight. A streak advances only when
 * the previous receipt is the immediately preceding UTC calendar day; any gap
 * (including a skipped day) resets the streak to day 1. This is the rule every
 * existing daily-login path used for its day key (toISOString/getUTC* UTC) and
 * it replaces the old 48-hour window, which paid a streak increment across a
 * skipped calendar day.
 */
export interface DailyClaimReceipt {
  id: string;
  userId: string;
  /** UTC calendar day key, YYYY-MM-DD. */
  claimDate: string;
  streakDay: number;
  coins: number;
  gems: number;
  createdAt: string;
}

export interface DailyClaimResult {
  /** false when this call credited the reward; true when it returned an existing receipt. */
  alreadyClaimed: boolean;
  streak: number;
  /** Credited by this call (0 when already claimed today). */
  coinsAwarded: number;
  gemsAwarded: number;
  coinBalance: number;
  receipt: DailyClaimReceipt;
}

const COINS_PER_STREAK_DAY = 20;
/** The weekly milestone: day 7 pays the cap; later days stay at the cap. */
const MAX_REWARD_STREAK_DAY = 7;
const MAX_ATTEMPTS = 5;

export function dailyRewardForStreak(streakDay: number): { coins: number; gems: number } {
  const day = Math.min(Math.max(streakDay, 1), MAX_REWARD_STREAK_DAY);
  return { coins: day * COINS_PER_STREAK_DAY, gems: 0 };
}

/** UTC calendar day key for a Date, e.g. "2027-01-01". */
export function utcDayKey(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function utcDayAgo(date: Date, days: number): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()) - days * 86400000);
}

function receiptDto(receipt: {
  id: string;
  userId: string;
  claimDate: string;
  streakDay: number;
  coins: number;
  gems: number;
  createdAt: Date;
}): DailyClaimReceipt {
  return {
    id: receipt.id,
    userId: receipt.userId,
    claimDate: receipt.claimDate,
    streakDay: receipt.streakDay,
    coins: receipt.coins,
    gems: receipt.gems,
    createdAt: receipt.createdAt.toISOString(),
  };
}

function errorCode(err: unknown): string | undefined {
  return (err as { code?: string } | null)?.code;
}

function isUniqueViolation(err: unknown): boolean {
  return errorCode(err) === 'P2002';
}

function isRetryableConflict(err: unknown): boolean {
  // P2034: write conflict / serialization failure under SERIALIZABLE.
  // P2002: a unique-constraint race (e.g. the streak row or the receipt won by
  // a concurrent claimer); the winner is re-read and returned, otherwise the
  // transaction is retried.
  const code = errorCode(err);
  return code === 'P2034' || code === 'P2002';
}

function toResult(
  receipt: DailyLoginClaimRecord,
  coinBalance: number,
  alreadyClaimed: boolean,
): DailyClaimResult {
  return {
    alreadyClaimed,
    streak: receipt.streakDay,
    coinsAwarded: alreadyClaimed ? 0 : receipt.coins,
    gemsAwarded: alreadyClaimed ? 0 : receipt.gems,
    coinBalance,
    receipt: receiptDto(receipt),
  };
}

type DailyLoginClaimRecord = {
  id: string;
  userId: string;
  claimDate: string;
  streakDay: number;
  coins: number;
  gems: number;
  createdAt: Date;
};

export class DailyLoginRewardService {
  /**
   * Claim (or return) the user's daily-login reward for the current UTC day.
   *
   * The caller passes `now` so tests can drive calendar days without mocks in
   * production code; the routes pass `new Date()`.
   */
  static async claim(userId: string, now: Date = new Date()): Promise<DailyClaimResult> {
    const claimDate = utcDayKey(now);
    const yesterdayKey = utcDayKey(utcDayAgo(now, 1));

    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      try {
        return await prisma.$transaction(
          async (tx) => {
            // Fast path: a receipt for today already exists (repeat, or the
            // winner of a concurrent race that committed before we started).
            const existing = await tx.dailyLoginClaim.findUnique({
              where: { userId_claimDate: { userId, claimDate } },
              include: { user: { select: { havenCoins: true, havenGems: true } } },
            });
            if (existing) {
              return toResult(existing, existing.user.havenCoins, true);
            }

            const streak = await tx.dailyLoginStreak.findUnique({ where: { userId } });
            const previousDay = streak ? utcDayKey(streak.lastLoginDate) : null;
            const streakDay = previousDay === yesterdayKey ? streak!.currentStreak + 1 : 1;
            const reward = dailyRewardForStreak(streakDay);

            if (streak) {
              await tx.dailyLoginStreak.update({
                where: { userId },
                data: {
                  currentStreak: streakDay,
                  longestStreak: Math.max(streak.longestStreak, streakDay),
                  lastLoginDate: now,
                },
              });
            } else {
              await tx.dailyLoginStreak.create({
                data: {
                  userId,
                  currentStreak: streakDay,
                  longestStreak: streakDay,
                  lastLoginDate: now,
                },
              });
            }

            // The unique (userId, claimDate) index is the idempotency arbiter.
            // If this loses a race the transaction aborts and the catch handles
            // it; a second receipt cannot exist.
            const receipt = await tx.dailyLoginClaim.create({
              data: {
                userId,
                claimDate,
                streakDay,
                coins: reward.coins,
                gems: reward.gems,
              },
            });

            const updated = await tx.user.update({
              where: { id: userId },
              data: {
                havenCoins: { increment: reward.coins },
                havenGems: { increment: reward.gems },
              },
              select: { havenCoins: true, havenGems: true },
            });

            return {
              alreadyClaimed: false,
              streak: streakDay,
              coinsAwarded: reward.coins,
              gemsAwarded: reward.gems,
              coinBalance: updated.havenCoins,
              receipt: receiptDto(receipt),
            };
          },
          { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
        );
      } catch (err) {
        if (isUniqueViolation(err)) {
          // Another request won the race and committed its receipt. Return that
          // exact receipt instead of crediting a second time.
          const winner = await prisma.dailyLoginClaim.findUnique({
            where: { userId_claimDate: { userId, claimDate } },
            include: { user: { select: { havenCoins: true, havenGems: true } } },
          });
          if (winner) return toResult(winner, winner.user.havenCoins, true);
        }
        if (isRetryableConflict(err) && attempt < MAX_ATTEMPTS - 1) {
          // Backoff so concurrent claimers do not hot-loop on the same rows.
          await new Promise((resolve) => setTimeout(resolve, 10 * (attempt + 1) + Math.floor(Math.random() * 20)));
          continue;
        }
        throw err;
      }
    }

    throw new Error('Daily login claim conflicted after retries; please retry.');
  }
}