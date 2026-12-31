import request from 'supertest';
import { app } from '../../src/index';
import { prisma } from '../../src/prisma';
import { createTestUser } from '../helpers/factories';
import { truncateAllTables } from '../helpers/dbHelpers';
import { generateTestToken } from '../helpers/jwtHelpers';

describe('Daily login claim returns committed coin balance (#127)', () => {
  beforeEach(async () => {
    await truncateAllTables();
  });

  it('returns the new balance after a first claim', async () => {
    const user = await createTestUser();
    await prisma.user.update({
      where: { id: user.id },
      data: { havenCoins: 100 },
    });
    const token = generateTestToken(user.id, '15m', { role: user.role });

    const res = await request(app)
      .post('/api/users/daily-claim')
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(res.body.alreadyClaimed).toBe(false);
    expect(res.body.coinsAwarded).toBe(20);
    expect(res.body.coinBalance).toBe(120);
  });

  it('returns the current balance when the day is already claimed', async () => {
    const user = await createTestUser();
    await prisma.user.update({
      where: { id: user.id },
      data: { havenCoins: 100 },
    });
    const token = generateTestToken(user.id, '15m', { role: user.role });

    const first = await request(app)
      .post('/api/users/daily-claim')
      .set('Authorization', `Bearer ${token}`);
    expect(first.status).toBe(200);
    expect(first.body.coinBalance).toBe(120);

    const second = await request(app)
      .post('/api/users/daily-claim')
      .set('Authorization', `Bearer ${token}`);
    expect(second.status).toBe(200);
    expect(second.body.alreadyClaimed).toBe(true);
    expect(second.body.coinsAwarded).toBe(0);
    expect(second.body.coinBalance).toBe(120);
  });
});