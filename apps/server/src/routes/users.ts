import { Router } from 'express';
import { z } from 'zod';
import bcrypt from 'bcryptjs';
import { requireAuth, AuthRequest } from '../middleware/auth';
import { prisma } from '../prisma';
import { inventoryService } from '../services/InventoryService';
import { getIO } from '../sockets';
import { roomManager } from '../services/RoomManager';
import { AchievementService } from '../services/AchievementService';
import {
  SOCKET_EVENTS,
  OUTFIT_SLOTS,
  normalizeGender,
  STARTER_WARDROBE_ITEM_IDS,
  EXCLUDED_SLOT_VALUES,
} from '@havenworld/shared';

const router = Router();

// GET /api/users/me — current user profile
router.get('/me', requireAuth, async (req: AuthRequest, res) => {
  const user = await prisma.user.findUnique({
    where: { id: req.user!.userId },
    include: {
      avatar: true,
      ownedRooms: {
        where: { backgroundKey: 'map-personal-room' },
        take: 1,
      },
    },
  });
  if (!user) return res.status(404).json({ error: 'User not found.' });

  const personalRoom =
    user.ownedRooms?.[0] ??
    (await prisma.room.findFirst({
      where: { ownerId: user.id },
    }));

  return res.json({
    id: user.id,
    username: user.username,
    email: user.email,
    role: user.role,
    status: user.status,
    createdAt: user.createdAt,
    lastLoginAt: user.lastLoginAt,
    havenCoins: user.havenCoins,
    havenGems: user.havenGems,
    isVIP: user.isVIP,
    avatar: user.avatar
      ? {
          ...user.avatar,
          eyes: user.avatar.eyeStyle,
          hair: user.avatar.hairStyle,
        }
      : null,
    coinBalance: user.havenCoins,
    personalRoom: personalRoom ? { id: personalRoom.id, name: personalRoom.name } : null,
  });
});

const deleteAccountSchema = z.object({
  password: z.string().min(1, 'Password is required to confirm account deletion.'),
});

// DELETE /api/users/me — permanently delete account and owned data in a transaction
router.delete('/me', requireAuth, async (req: AuthRequest, res) => {
  const parsed = deleteAccountSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      error: 'Password is required to confirm account deletion.',
      fields: parsed.error.flatten().fieldErrors,
    });
  }

  const userId = req.user!.userId;
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { id: true, passwordHash: true },
  });

  if (!user) {
    return res.status(404).json({ error: 'User not found.' });
  }

  const isPasswordValid = await bcrypt.compare(parsed.data.password, user.passwordHash);
  if (!isPasswordValid) {
    return res.status(401).json({ error: 'Incorrect password.' });
  }

  // Permanently delete user and all owned data in an atomic transaction
  await prisma.$transaction(async (tx) => {
    // 1. Delete inventory & avatar
    await tx.inventory.deleteMany({ where: { userId } });
    await tx.avatar.deleteMany({ where: { userId } });

    // 2. Delete messages authored by user
    await tx.chatMessage.deleteMany({ where: { senderId: userId } });
    await tx.directMessage.deleteMany({
      where: { OR: [{ senderId: userId }, { receiverId: userId }] },
    });

    // 3. Delete user's room furniture and owned rooms (including layouts)
    await tx.roomFurniture.deleteMany({ where: { placedBy: userId } });
    const ownedRooms = await tx.room.findMany({
      where: { ownerId: userId },
      select: { id: true },
    });
    if (ownedRooms.length > 0) {
      const roomIds = ownedRooms.map((r) => r.id);
      await tx.roomFurniture.deleteMany({ where: { roomId: { in: roomIds } } });
      await tx.roomDecorator.deleteMany({ where: { roomId: { in: roomIds } } });
      await tx.roomAccessLog.deleteMany({ where: { roomId: { in: roomIds } } });
      await tx.guestbookEntry.deleteMany({ where: { roomId: { in: roomIds } } });
      await tx.loftAccess.deleteMany({ where: { roomId: { in: roomIds } } });
      await tx.chatMessage.deleteMany({ where: { roomId: { in: roomIds } } });
      await tx.room.deleteMany({ where: { id: { in: roomIds } } });
    }

    // 4. Clean up invites, transactions, relationships, reports, tokens
    await tx.inviteCode.updateMany({ where: { usedById: userId }, data: { usedById: null } });
    await tx.inviteCode.deleteMany({ where: { createdBy: userId } });
    await tx.transactionLog.deleteMany({
      where: { OR: [{ senderId: userId }, { receiverId: userId }] },
    });
    await tx.tipTransaction.deleteMany({
      where: { OR: [{ senderId: userId }, { receiverId: userId }] },
    });
    await tx.tradeLog.deleteMany({
      where: { OR: [{ initiatorId: userId }, { receiverId: userId }] },
    });
    await tx.giftTransaction.deleteMany({
      where: { OR: [{ senderId: userId }, { receiverId: userId }] },
    });
    await tx.report.deleteMany({
      where: { OR: [{ reporterId: userId }, { reportedUserId: userId }] },
    });
    await tx.friend.deleteMany({
      where: { OR: [{ requesterId: userId }, { addresseeId: userId }] },
    });
    await tx.refreshToken.deleteMany({ where: { userId } });

    // 5. Delete the user record
    await tx.user.delete({ where: { id: userId } });
  });

  // Disconnect active socket if connected
  try {
    const io = getIO();
    io?.in(`user:${userId}`).disconnectSockets(true);
  } catch {
    // Sockets may not be active in all test environments
  }

  res.clearCookie('refresh_token');
  return res.json({ message: 'Your account and all associated data have been permanently deleted.' });
});

// GET /api/users/gifts — Track 5.10 Offline Postcards & Mail
router.get('/gifts', requireAuth, async (req: AuthRequest, res) => {
  const userId = req.user!.userId;
  const gifts = await prisma.giftTransaction.findMany({
    where: { receiverId: userId },
    include: {
      sender: { select: { id: true, username: true } },
    },
    orderBy: { createdAt: 'desc' },
    take: 50,
  });

  return res.json(gifts);
});

// POST /api/users/daily-claim — claim daily login reward
router.post('/daily-claim', requireAuth, async (req: AuthRequest, res) => {
  const userId = req.user!.userId;
  const now = new Date();

  // Find or create daily login streak record
  let streak = await prisma.dailyLoginStreak.findUnique({
    where: { userId },
  });

  if (streak) {
    const lastDate = new Date(streak.lastLoginDate);
    const isSameDay =
      lastDate.getUTCFullYear() === now.getUTCFullYear() &&
      lastDate.getUTCMonth() === now.getUTCMonth() &&
      lastDate.getUTCDate() === now.getUTCDate();

    if (isSameDay) {
      const currentUser = await prisma.user.findUnique({
        where: { id: userId },
        select: { havenCoins: true },
      });
      return res.json({
        alreadyClaimed: true,
        streak: streak.currentStreak,
        coinsAwarded: 0,
        coinBalance: currentUser?.havenCoins ?? 0,
      });
    }

    // Check if streak was missed (more than 48h)
    const diffHours = (now.getTime() - lastDate.getTime()) / (1000 * 60 * 60);
    const newStreak = diffHours <= 48 ? streak.currentStreak + 1 : 1;
    const coinsAwarded = Math.min(newStreak, 7) * 20;

    streak = await prisma.dailyLoginStreak.update({
      where: { userId },
      data: {
        currentStreak: newStreak,
        longestStreak: Math.max(newStreak, streak.longestStreak),
        lastLoginDate: now,
      },
    });

    const updatedUser = await prisma.user.update({
      where: { id: userId },
      data: { havenCoins: { increment: coinsAwarded } },
      select: { havenCoins: true },
    });

    await AchievementService.checkAndAward(userId, 'STREAK_UPDATE', { streak: newStreak });

    return res.json({
      alreadyClaimed: false,
      streak: newStreak,
      coinsAwarded,
      coinBalance: updatedUser.havenCoins,
    });
  } else {
    const newStreak = 1;
    const coinsAwarded = 20;

    streak = await prisma.dailyLoginStreak.create({
      data: {
        userId,
        currentStreak: newStreak,
        longestStreak: newStreak,
        lastLoginDate: now,
      },
    });

    const updatedUser = await prisma.user.update({
      where: { id: userId },
      data: { havenCoins: { increment: coinsAwarded } },
      select: { havenCoins: true },
    });

    await AchievementService.checkAndAward(userId, 'STREAK_UPDATE', { streak: newStreak });

    return res.json({
      alreadyClaimed: false,
      streak: newStreak,
      coinsAwarded,
      coinBalance: updatedUser.havenCoins,
    });
  }
});

// GET /api/users/me/avatar — current user avatar config
router.get('/me/avatar', requireAuth, async (req: AuthRequest, res) => {
  const avatar = await prisma.avatar.findUnique({
    where: { userId: req.user!.userId },
  });
  if (!avatar) return res.status(404).json({ error: 'Avatar not found.' });
  return res.json({
    ...avatar,
    bodyType: avatar.bodyTypeVal,
    height: avatar.heightVal,
    build: avatar.buildVal,
    eyes: avatar.eyeStyle,
    eyeStyle: avatar.eyeStyle,
    hair: avatar.hairStyle,
    hairStyle: avatar.hairStyle,
  });
});

const avatarDataSchema = z.object({
  bodyType: z.union([z.number().min(0).max(1), z.string()]).optional(),
  height: z.number().min(0).max(1).optional(),
  build: z.number().min(0).max(1).optional(),
  bodyTypeVal: z.number().min(0).max(1).optional(),
  heightVal: z.number().min(0).max(1).optional(),
  buildVal: z.number().min(0).max(1).optional(),
  skinTone: z.string().max(64).optional(),
  skinColor: z.string().max(64).optional(),
  hairColor: z.string().max(64).optional(),
  eyeColor: z.string().max(64).optional(),
  topColor: z.string().max(64).optional(),
  bottomColor: z.string().max(64).optional(),
  hairStyle: z.string().max(64).optional(),
  hair: z.string().max(64).optional(),
  eyeStyle: z.string().max(64).optional(),
  eyes: z.string().max(64).optional(),
  gender: z.string().max(32).optional(),
  // Equipped wardrobe item ids (validated against inventory by the socket handler
  // and by the explicit inventory check below before they are persisted).
  outfitHead: z.string().nullable().optional(),
  outfitFace: z.string().nullable().optional(),
  outfitBody: z.string().nullable().optional(),
  outfitLegs: z.string().nullable().optional(),
  outfitFeet: z.string().nullable().optional(),
  outfitBack: z.string().nullable().optional(),
  outfitHand: z.string().nullable().optional(),
}).passthrough();

// PUT /api/users/me/avatar — save 3D avatar customization
router.put('/me/avatar', requireAuth, async (req: AuthRequest, res) => {
  const parsed = avatarDataSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: 'Invalid avatar data', issues: parsed.error.issues });
  }

  const userId = req.user!.userId;
  const d = parsed.data;

  // Wardrobe slots may only reference items the player owns or base starter wardrobe items.
  const requestedOutfitIds = OUTFIT_SLOTS.map((slot) => d[slot]).filter(
    (value): value is string =>
      typeof value === 'string' &&
      value.trim().length > 0 &&
      !EXCLUDED_SLOT_VALUES.has(value.trim().toLowerCase()) &&
      !STARTER_WARDROBE_ITEM_IDS.has(value)
  );
  if (new Set(requestedOutfitIds).size > 0) {
    const ownedCount = await prisma.inventory.count({
      where: { userId, itemId: { in: [...new Set(requestedOutfitIds)] } },
    });
    if (ownedCount !== new Set(requestedOutfitIds).size) {
      return res
        .status(403)
        .json({ error: 'One or more wardrobe items are not in your inventory.' });
    }
  }

  const effectiveSkin = d.skinTone || d.skinColor;
  const effectiveHair = d.hairStyle || d.hair;
  const effectiveEyes = d.eyeStyle || d.eyes;
  const bodyTypeStr = typeof d.bodyType === 'string' ? d.bodyType : undefined;
  const bodyTypeNum = typeof d.bodyType === 'number' ? d.bodyType : d.bodyTypeVal;
  const heightNum = d.height ?? d.heightVal;
  const buildNum = d.build ?? d.buildVal;

  const updated = await prisma.avatar.upsert({
    where: { userId },
    create: {
      userId,
      bodyType: bodyTypeStr ?? 'default',
      bodyTypeVal: bodyTypeNum ?? 0.5,
      heightVal: heightNum ?? 0.5,
      buildVal: buildNum ?? 0.5,
      skinTone: effectiveSkin ?? '#F5CBA7',
      hairColor: d.hairColor ?? '#1C1C1C',
      eyeColor: d.eyeColor ?? '#4A3728',
      topColor: d.topColor ?? '#4169E1',
      bottomColor: d.bottomColor ?? '#2E8B57',
      hairStyle: effectiveHair ?? 'hair-short-01',
      eyeStyle: effectiveEyes ?? 'eyes-default',
      gender: normalizeGender(d.gender),
      outfitHead: d.outfitHead ?? null,
      outfitFace: d.outfitFace ?? null,
      outfitBody: d.outfitBody ?? null,
      outfitLegs: d.outfitLegs ?? null,
      outfitFeet: d.outfitFeet ?? null,
      outfitBack: d.outfitBack ?? null,
      outfitHand: d.outfitHand ?? null,
    },
    update: {
      ...(bodyTypeStr !== undefined ? { bodyType: bodyTypeStr } : {}),
      ...(bodyTypeNum !== undefined ? { bodyTypeVal: bodyTypeNum } : {}),
      ...(heightNum !== undefined ? { heightVal: heightNum } : {}),
      ...(buildNum !== undefined ? { buildVal: buildNum } : {}),
      ...(effectiveSkin ? { skinTone: effectiveSkin } : {}),
      ...(d.hairColor ? { hairColor: d.hairColor } : {}),
      ...(d.eyeColor ? { eyeColor: d.eyeColor } : {}),
      ...(d.topColor ? { topColor: d.topColor } : {}),
      ...(d.bottomColor ? { bottomColor: d.bottomColor } : {}),
      ...(effectiveHair ? { hairStyle: effectiveHair } : {}),
      ...(effectiveEyes ? { eyeStyle: effectiveEyes } : {}),
      gender: d.gender ? normalizeGender(d.gender) : undefined,
      outfitHead: d.outfitHead,
      outfitFace: d.outfitFace,
      outfitBody: d.outfitBody,
      outfitLegs: d.outfitLegs,
      outfitFeet: d.outfitFeet,
      outfitBack: d.outfitBack,
      outfitHand: d.outfitHand,
    },
  });

  roomManager.updatePlayerAvatar(userId, d);

  const io = getIO();
  if (io) {
    // getPlayerRoom() is keyed by socket id — look the player up by user id.
    const currentRoom = roomManager.getPlayer(userId)?.roomId;
    if (currentRoom) {
      io.to(currentRoom).emit(SOCKET_EVENTS.AVATAR_UPDATE, {
        userId,
        avatarData: d,
      });
    }
  }

  return res.json({ success: true, avatar: updated });
});

// GET /api/users/me/inventory — items in user's inventory with full item details
router.get('/me/inventory', requireAuth, async (req: AuthRequest, res) => {
  const typeFilter = req.query.type as string | undefined;
  if (typeFilter === 'furniture') {
    const furniture = await prisma.inventory.findMany({
      where: {
        userId: req.user!.userId,
        item: { category: 'FURNITURE' },
      },
      include: { item: true },
    });
    return res.json(
      furniture.map((f) => ({
        id: f.id,
        itemId: f.item.id,
        name: f.item.name,
        assetUrl: f.item.assetUrl || `/assets/furniture/${f.item.spriteKey}.glb`,
        quantity: f.quantity,
      }))
    );
  }

  const inventory = await inventoryService.getUserInventory(req.user!.userId);
  return res.json(
    inventory.map((entry) => ({
      id: entry.id,
      itemId: entry.itemId,
      name: entry.item.name,
      category: entry.item.category,
      rarity: entry.item.rarity,
      spriteKey: entry.item.spriteKey,
      assetUrl: entry.item.assetUrl,
      quantity: entry.quantity,
      isEquipped: entry.isEquipped,
      isTradeable: entry.item.isTradeable,
    }))
  );
});

// GET /api/users/me/pets — user's adopted pet companions
router.get('/me/pets', requireAuth, async (req: AuthRequest, res) => {
  const pets = await prisma.pet.findMany({
    where: { ownerId: req.user!.userId },
    orderBy: { createdAt: 'asc' },
  });
  return res.json(pets);
});

// GET /api/users/me/room — user's personal room ID
router.get('/me/room', requireAuth, async (req: AuthRequest, res) => {
  const room = await prisma.room.findFirst({
    where: { ownerId: req.user!.userId },
    select: { id: true, name: true, width: true, height: true },
  });
  if (!room) return res.status(404).json({ error: 'Personal room not found.' });
  return res.json(room);
});

// GET /api/users/id/:userId/room — get target user's personal room
router.get('/id/:userId/room', requireAuth, async (req: AuthRequest, res) => {
  const targetId = req.params.userId as string;
  const room = await prisma.room.findFirst({
    where: { ownerId: targetId },
    select: { id: true, name: true, width: true, height: true, accessMode: true },
  });
  if (!room) return res.status(404).json({ error: 'Personal room not found.' });
  return res.json(room);
});

// GET /api/users/:username — public profile of another user
router.get('/:username', requireAuth, async (req: AuthRequest, res) => {
  const username = req.params.username as string;
  const user = await prisma.user.findFirst({
    where: {
      username: { equals: username, mode: 'insensitive' },
    },
    select: {
      id: true,
      username: true,
      createdAt: true,
      ownedRooms: {
        where: { backgroundKey: 'map-personal-room' },
        select: { id: true, name: true, accessMode: true },
        take: 1,
      },
    },
  });
  if (!user) return res.status(404).json({ error: 'User not found.' });
  const personalRoom = user.ownedRooms?.[0] || null;
  return res.json({
    id: user.id,
    username: user.username,
    createdAt: user.createdAt,
    personalRoom,
  });
});

export default router;
