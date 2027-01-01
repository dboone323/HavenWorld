import request from 'supertest';
import { app } from '../../src/index';
import { prisma } from '../../src/prisma';
import {
  DailyLoginRewardService,
  utcDayKey,
} from '../../src/services/DailyLoginRewardService';
import { createTestUser } from '../helpers/factories';
import { truncateAllTables } from '../helpers/dbHelpers';
import { generateTestToken } from '../helpers/jwtHelpers';

const USER_CLAIM = '/api/users/daily-claim';
const SHOP_CLAIM = '/api/shop/claim-daily';

describe('Daily login atomicity (#123)', () => {
  beforeEach(async () => {
    await truncateAllTables();
  });

  function tokenFor(user: { id: string; role: string }): string {
    return generateTestToken(user.id, '15m', { role: user.role });
  }

  async function claim(path: string, token: string) {
    return request(app).post(path).set('Authorization', `Bearer ${token}`);
  }

  it('credits once and returns the same receipt on a repeat claim', async () => {
    const user = await createTestUser({ havenCoins: 0, havenGems: 0 });
    const token = tokenFor(user);

    const first = await claim(USER_CLAIM, token);
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({
      alreadyClaimed: false,
      streak: 1,
      coinsAwarded: 20,
      gemsAwarded: 0,
      coinBalance: 20,
    });
    expect(first.body.receipt.claimDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(first.body.receipt.coins).toBe(20);

    const second = await claim(USER_CLAIM, token);
    expect(second.status).toBe(200);
    expect(second.body.alreadyClaimed).toBe(true);
    expect(second.body.coinsAwarded).toBe(0);
    expect(second.body.receipt.id).toBe(first.body.receipt.id);
    // The receipt still describes what the day actually paid; this call paid 0.
    expect(second.body.receipt.coins).toBe(20);
    expect(second.body.coinBalance).toBe(20);

    const persisted = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(persisted.havenCoins).toBe(20);
    expect(await prisma.dailyLoginClaim.count({ where: { userId: user.id } })).toBe(1);
  });

  it('credits exactly once under concurrent claims and all responses share one receipt', async () => {
    const user = await createTestUser({ havenCoins: 0, havenGems: 0 });
    const token = tokenFor(user);

    const responses = await Promise.all(
      Array.from({ length: 8 }, () => claim(USER_CLAIM, token)),
    );

    expect(responses.map((r) => r.status)).toEqual(new Array(8).fill(200));
    const receiptIds = new Set(responses.map((r) => r.body.receipt.id));
    expect(receiptIds.size).toBe(1);

    const crediting = responses.filter((r) => r.body.coinsAwarded > 0);
    expect(crediting).toHaveLength(1);
    expect(crediting[0].body.coinsAwarded).toBe(20);

    const persisted = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(persisted.havenCoins).toBe(20);
    expect(await prisma.dailyLoginClaim.count({ where: { userId: user.id } })).toBe(1);
  });

  it('rolls back the receipt and streak when the credit fails, then retries once', async () => {
    const user = await createTestUser({ havenCoins: 0, havenGems: 0 });
    // Force the coin credit to fail with a 32-bit integer overflow after the
    // eligibility/claim work has been done, mirroring a real write failure.
    await prisma.user.update({
      where: { id: user.id },
      data: { havenCoins: 2147483647 },
    });
    const token = tokenFor(user);

    const failed = await claim(USER_CLAIM, token);
    expect(failed.status).toBe(500);

    // No receipt, no streak advance, no credit: the transaction rolled back.
    expect(await prisma.dailyLoginClaim.count({ where: { userId: user.id } })).toBe(0);
    expect(await prisma.dailyLoginStreak.findUnique({ where: { userId: user.id } })).toBeNull();
    const afterFailure = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(afterFailure.havenCoins).toBe(2147483647);

    // A retry after the failure pays exactly once, as a fresh first claim.
    await prisma.user.update({ where: { id: user.id }, data: { havenCoins: 0 } });
    const retry = await claim(USER_CLAIM, token);
    expect(retry.status).toBe(200);
    expect(retry.body.alreadyClaimed).toBe(false);
    expect(retry.body.coinsAwarded).toBe(20);
    expect(retry.body.receipt.streakDay).toBe(1);
    expect(retry.body.coinBalance).toBe(20);
    expect(await prisma.dailyLoginClaim.count({ where: { userId: user.id } })).toBe(1);
    const retried = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(retried.havenCoins).toBe(20);
  });

  it('advances consecutive UTC days and caps the weekly milestone at 140', async () => {
    const user = await createTestUser({ havenCoins: 0, havenGems: 0 });
    let day = new Date('2026-03-01T12:00:00Z');
    const expected = [20, 40, 60, 80, 100, 120, 140];

    for (let i = 0; i < expected.length; i++) {
      const result = await DailyLoginRewardService.claim(user.id, day);
      expect(result.alreadyClaimed).toBe(false);
      expect(result.streak).toBe(i + 1);
      expect(result.coinsAwarded).toBe(expected[i]);
      expect(result.receipt.claimDate).toBe(utcDayKey(day));
      day = new Date(day.getTime() + 86400000);
    }

    // Day 8 is past the weekly milestone: streak advances, payout caps.
    const day8 = await DailyLoginRewardService.claim(user.id, day);
    expect(day8.streak).toBe(8);
    expect(day8.coinsAwarded).toBe(140);

    const persisted = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(persisted.havenCoins).toBe(700); // 20+40+60+80+100+120+140+140

    const receipts = await prisma.dailyLoginClaim.findMany({
      where: { userId: user.id },
      orderBy: { claimDate: 'asc' },
    });
    expect(receipts).toHaveLength(8);
    expect(new Set(receipts.map((r) => r.claimDate)).size).toBe(8);
  });

  it('resets the streak to day 1 after a skipped calendar day', async () => {
    const user = await createTestUser({ havenCoins: 0, havenGems: 0 });
    const day1 = new Date('2026-03-01T12:00:00Z');
    const day3 = new Date('2026-03-03T12:00:00Z'); // skips 2026-03-02

    const first = await DailyLoginRewardService.claim(user.id, day1);
    expect(first.streak).toBe(1);
    expect(first.coinsAwarded).toBe(20);

    const skipped = await DailyLoginRewardService.claim(user.id, day3);
    // The old 48h window treated the 48h gap as consecutive and paid 60/3.
    expect(skipped.alreadyClaimed).toBe(false);
    expect(skipped.streak).toBe(1);
    expect(skipped.coinsAwarded).toBe(20);

    const persisted = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(persisted.havenCoins).toBe(40);
    expect(await prisma.dailyLoginClaim.count({ where: { userId: user.id } })).toBe(2);
  });

  it('serves the same receipt from the shop and user entry points when they race', async () => {
    const user = await createTestUser({ havenCoins: 0, havenGems: 0 });
    const token = tokenFor(user);

    const responses = await Promise.all([
      claim(USER_CLAIM, token),
      claim(SHOP_CLAIM, token),
    ]);

    expect(responses.every((r) => r.status === 200)).toBe(true);
    const receiptIds = new Set(responses.map((r) => r.body.receipt.id));
    expect(receiptIds.size).toBe(1);
    expect(responses.filter((r) => r.body.coinsAwarded > 0)).toHaveLength(1);

    const persisted = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(persisted.havenCoins).toBe(20);
    expect(await prisma.dailyLoginClaim.count({ where: { userId: user.id } })).toBe(1);
  });

  it('reports the same day reward from the shop route on a sequential second entry point', async () => {
    const user = await createTestUser({ havenCoins: 0, havenGems: 0 });
    const token = tokenFor(user);

    const shopFirst = await claim(SHOP_CLAIM, token);
    expect(shopFirst.status).toBe(200);
    expect(shopFirst.body.coinsAwarded).toBe(20);
    expect(shopFirst.body.currentStreak).toBe(1);

    const usersAfter = await claim(USER_CLAIM, token);
    expect(usersAfter.status).toBe(200);
    expect(usersAfter.body.alreadyClaimed).toBe(true);
    expect(usersAfter.body.coinsAwarded).toBe(0);
    expect(usersAfter.body.receipt.id).toBe(shopFirst.body.receipt.id);
    expect(usersAfter.body.receipt.coins).toBe(20);

    const usersFirst = await claim(SHOP_CLAIM, token);
    expect(usersFirst.status).toBe(200);
    expect(usersFirst.body.alreadyClaimed).toBe(true);
    expect(usersFirst.body.coinsAwarded).toBe(0);
    expect(usersFirst.body.receipt.id).toBe(shopFirst.body.receipt.id);
  });
});