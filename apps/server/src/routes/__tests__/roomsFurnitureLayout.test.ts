import request from 'supertest';
import { app } from '../../index';
import { prisma } from '../../prisma';
import { truncateAllTables } from '../../../__tests__/helpers/dbHelpers';
import { createTestUser, createTestRoom, createTestItem } from '../../../__tests__/helpers/factories';
import { generateTestToken } from '../../../__tests__/helpers/jwtHelpers';
import { ItemCategory } from '@prisma/client';

interface SetupResult {
  user: Awaited<ReturnType<typeof createTestUser>>;
  item: Awaited<ReturnType<typeof createTestItem>>;
  room: Awaited<ReturnType<typeof createTestRoom>>;
  placed: Array<{ id: string }>;
  token: string;
}

async function setup(
  opts: { roomChairs: number; inventory: number },
  itemId = 'auto'
): Promise<SetupResult> {
  const user = await createTestUser({
    username: `layout_${Date.now()}_${Math.floor(Math.random() * 1e6)}`,
    email: `layout_${Date.now()}_${Math.floor(Math.random() * 1e6)}@test.local`,
  });
  const item =
    itemId === 'auto'
      ? await createTestItem({
          name: 'Wooden Chair',
          category: ItemCategory.FURNITURE,
          spriteKey: 'chair',
          price: 0,
        })
      : await prisma.item.upsert({
          where: { id: itemId },
          update: {},
          create: {
            id: itemId,
            name: 'Wooden Chair',
            category: ItemCategory.FURNITURE,
            spriteKey: 'chair',
            price: 0,
          },
        });
  const room = await createTestRoom(user.id, { name: 'Test Loft', privacy: 'FRIENDS_ONLY', isPublic: false });

  if (opts.inventory > 0) {
    await prisma.inventory.create({
      data: { userId: user.id, itemId: item.id, quantity: opts.inventory },
    });
  }

  const placed: Array<{ id: string }> = [];
  for (let i = 0; i < opts.roomChairs; i++) {
    const pf = await prisma.roomFurniture.create({
      data: {
        roomId: room.id,
        itemId: item.id,
        placedBy: user.id,
        x: i,
        y: 0,
        z: 0,
        rotation: 0,
      },
    });
    placed.push({ id: pf.id });
  }

  return { user, item, room, placed, token: generateTestToken(user.id) };
}

function buildLayout(
  itemId: string,
  placed: Array<{ id: string }>,
  extraCount: number,
  prefix = 'new'
): Array<Record<string, unknown>> {
  return [
    ...placed.map((p) => ({
      id: p.id,
      itemId,
      x: 0,
      y: 0,
      z: 0,
      rotY: 0,
      scaleX: 1,
      scaleY: 1,
      scaleZ: 1,
    })),
    ...Array.from({ length: extraCount }, (_, i) => ({
      id: `${prefix}_${i}`,
      itemId,
      x: 10 + i,
      y: 0,
      z: 0,
      rotY: 0,
      scaleX: 1,
      scaleY: 1,
      scaleZ: 1,
    })),
  ];
}

async function putLayout(roomId: string, token: string, layout: Array<Record<string, unknown>>) {
  return request(app)
    .post(`/api/rooms/${roomId}/furniture/layout`)
    .set('Authorization', `Bearer ${token}`)
    .send({ layout });
}

async function chairCount(roomId: string, itemId: string): Promise<number> {
  return prisma.roomFurniture.count({ where: { roomId, itemId } });
}

async function inventoryQty(userId: string, itemId: string): Promise<number> {
  const row = await prisma.inventory.findUnique({
    where: { userId_itemId: { userId, itemId } },
  });
  return row?.quantity ?? 0;
}

describe('POST /api/rooms/:id/furniture/layout — x1 inventory atomicity', () => {
  beforeEach(async () => {
    await truncateAllTables();
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it('rejects a layout that would duplicate an x1 item the user already has in the room', async () => {
    // Owned 2 total: 1 placed, 1 in inventory. The old owner "starter allowance"
    // turned a +2 request into 3 chairs and deleted the inventory row.
    const { user, item, room, placed, token } = await setup({ roomChairs: 1, inventory: 1 });

    const res = await putLayout(room.id, token, buildLayout(item.id, placed, 2));

    expect(res.status).toBe(403);
    expect(res.body.code).toBe('ITEM_NOT_OWNED');
    expect(res.body.missingItemIds).toContain(item.id);

    // Nothing changed: one chair still placed, one still in inventory.
    expect(await chairCount(room.id, item.id)).toBe(1);
    expect(await inventoryQty(user.id, item.id)).toBe(1);
  });

  it('allows a legitimate single placement and then rejects the next one (x1)', async () => {
    const { user, item, room, token } = await setup({ roomChairs: 0, inventory: 1 });

    const first = await putLayout(room.id, token, buildLayout(item.id, [], 1));
    expect(first.status).toBe(200);
    expect(await chairCount(room.id, item.id)).toBe(1);
    expect(await inventoryQty(user.id, item.id)).toBe(0);

    // The only remaining unit is now placed; a second new chair must be refused.
    const current = await prisma.roomFurniture.findMany({ where: { roomId: room.id, itemId: item.id } });
    const second = await putLayout(
      room.id,
      token,
      buildLayout(item.id, current, 1, 'new_second')
    );
    expect(second.status).toBe(403);
    expect(second.body.code).toBe('ITEM_NOT_OWNED');
    expect(await chairCount(room.id, item.id)).toBe(1);
    expect(await inventoryQty(user.id, item.id)).toBe(0);
  });

  it('decrements inventory atomically under concurrent double-place requests', async () => {
    const { user, item, room, token } = await setup({ roomChairs: 0, inventory: 1 });

    const [a, b] = await Promise.all([
      putLayout(room.id, token, buildLayout(item.id, [], 1, 'race_a')),
      putLayout(room.id, token, buildLayout(item.id, [], 1, 'race_b')),
    ]);

    const statuses = [a.status, b.status].sort();
    expect(statuses).toEqual([200, 403]);
    // Exactly one unit was spent; the loser rolled back with no partial write.
    expect(await chairCount(room.id, item.id)).toBe(1);
    expect(await inventoryQty(user.id, item.id)).toBe(0);
  });

  it('returns inventory to the user when the last placed item is removed', async () => {
    const { user, item, room, token } = await setup({ roomChairs: 1, inventory: 0 });

    const res = await putLayout(room.id, token, []); // empty layout removes the placed chair
    expect(res.status).toBe(200);
    expect(await chairCount(room.id, item.id)).toBe(0);
    expect(await inventoryQty(user.id, item.id)).toBe(1);
  });

  it('allows a true starter grant only when the owner has zero of the item in inventory and room', async () => {
    const { user, item, room, token } = await setup({ roomChairs: 0, inventory: 0 }, 'furniture-chair');

    const res = await putLayout(room.id, token, buildLayout(item.id, [], 1));
    expect(res.status).toBe(200);
    expect(await chairCount(room.id, item.id)).toBe(1);
    expect(await inventoryQty(user.id, item.id)).toBe(0);

    // The same starter item is now in the room, so a second placement must be
    // refused instead of being granted free again.
    const current = await prisma.roomFurniture.findMany({ where: { roomId: room.id, itemId: item.id } });
    const again = await putLayout(room.id, token, buildLayout(item.id, current, 1, 'new_second'));
    expect(again.status).toBe(403);
    expect(again.body.code).toBe('ITEM_NOT_OWNED');
    expect(await chairCount(room.id, item.id)).toBe(1);
  });
});