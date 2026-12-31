import { Router, Request, Response, type CookieOptions } from 'express';
import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import { z } from 'zod';
import { prisma } from '../prisma';
import { redis } from '../redis';
import { inventoryService } from '../services/InventoryService';
import { AnalyticsService } from '../services/AnalyticsService';
import { AchievementService } from '../services/AchievementService';
import type { InviteCode } from '@prisma/client';
import { EmailService } from '../services/EmailService';
import { setCsrfCookie, generateCsrfToken } from '../middleware/csrf';
import { generateAccessToken, generateRefreshToken } from '../auth/tokens';
import { requireAuth, type AuthRequest } from '../middleware/auth';
import { captureSecurityEvent } from '../monitoring/sentry';
import { logger } from '../monitoring/logger';

const router = Router();

// Constant-time hash for invalid usernames to prevent timing attacks / user enumeration
const DUMMY_HASH = '$2b$12$dummyhashfortimingnormalizationXXXXXXXXXXXXXXXXXXXXXX';

// ── Zod validation schemas ───────────────────────────────────────────────────
const registerSchema = z.object({
  username: z
    .string()
    .min(3, 'Username must be at least 3 characters')
    .max(20, 'Username cannot exceed 20 characters')
    .regex(/^[a-zA-Z0-9_]+$/, 'Username may only contain letters, numbers, and underscores'),
  email: z.string().email('Invalid email address'),
  password: z
    .string()
    .min(8, 'Password must be at least 8 characters')
    .regex(/[A-Z]/, 'Password must contain at least one uppercase letter')
    .regex(/[0-9]/, 'Password must contain at least one number'),
  inviteCode: z.string().optional(),
  ageConfirmed: z.literal(true, {
    message: 'You must confirm you are at least 13 years of age.',
  }),
});

const loginSchema = z.object({
  email: z.string().email().optional(),
  username: z.string().optional(),
  password: z.string().min(1),
}).refine((data) => data.email || data.username, {
  message: 'Either email or username must be provided.',
});

/**
 * Refresh cookie options.
 *
 * Production is cross-site: the client is served from Cloudflare Pages
 * (havenworld-game.pages.dev) and calls the API on 147-224-184-148.nip.io.
 * SameSite=Strict suppresses the httpOnly refresh cookie on those cross-site
 * refresh requests, so the session dies when the access token expires and on
 * reload. SameSite=None; Secure is required for a cross-site refresh cookie;
 * HttpOnly still keeps it unreachable from JavaScript. Dev/test are same-site
 * and keep Strict.
 */
export function refreshCookieOptions(): CookieOptions {
  const isProduction = process.env.NODE_ENV === 'production';
  return {
    httpOnly: true,
    secure: isProduction,
    sameSite: (isProduction ? 'none' : 'strict') as CookieOptions['sameSite'],
    maxAge: 7 * 24 * 60 * 60 * 1000,
    path: '/api/auth',
  };
}

/**
 * Issues a fresh access/refresh token pair, persists the refresh token
 * (Postgres row + Redis marker) and sets the httpOnly refresh cookie.
 * Shared by login AND register so every session-establishing flow behaves
 * identically — register previously set no cookies, which logged users out
 * the moment their 15-minute access token expired.
 * Returns the access token for the JSON response body.
 */
async function issueSession(
  res: Response,
  user: { id: string; username: string; role: string }
): Promise<string> {
  const accessToken = generateAccessToken(user.id, user.username, user.role);
  const refreshToken = await generateRefreshToken(user.id);
  await redis.setEx(`refresh:${user.id}`, 7 * 24 * 3600, refreshToken);
  res.cookie('refresh_token', refreshToken, refreshCookieOptions());
  return accessToken;
}

/**
 * Sends the account-verification email via Resend. Shared by /register and
 * /resend-verification. Fails open: without Resend credentials nothing is
 * sent and the caller's flow continues (register auto-verifies in that case).
 */
async function sendVerificationEmail(
  email: string,
  username: string,
  token: string
): Promise<void> {
  await EmailService.sendVerificationEmail(email, username, token);
}

// ── POST /api/auth/register ───────────────────────────────────────────────────
router.post('/register', async (req: Request, res: Response) => {
  // 1. Validate input
  const parsed = registerSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      error: 'Validation failed',
      fields: parsed.error.flatten().fieldErrors,
    });
  }
  const { username, email, password, inviteCode } = parsed.data;

  // 2. Check invite code (only when ALPHA_INVITE_ONLY=true)
  let inviteRecord: InviteCode | null = null;
  if (process.env.ALPHA_INVITE_ONLY === 'true') {
    if (!inviteCode) {
      return res.status(403).json({
        error: 'An invite code is required during alpha.',
        code: 'INVITE_REQUIRED',
      });
    }
    inviteRecord = await prisma.inviteCode.findUnique({
      where: { code: inviteCode.toUpperCase() },
    });
    if (
      !inviteRecord ||
      !inviteRecord.isActive ||
      inviteRecord.usedById ||
      new Date() > inviteRecord.expiresAt
    ) {
      return res.status(403).json({
        error: 'Invalid or expired invite code.',
        code: 'INVITE_INVALID',
      });
    }
  }

  // 3. Check username uniqueness (case-insensitive)
  const existingUsername = await prisma.user.findFirst({
    where: { username: { equals: username, mode: 'insensitive' } },
  });
  if (existingUsername) {
    return res.status(409).json({
      error: 'Username already taken.',
      code: 'USERNAME_TAKEN',
    });
  }

  // 4. Check email uniqueness
  const existingEmail = await prisma.user.findUnique({
    where: { email: email.toLowerCase() },
  });
  if (existingEmail) {
    return res.status(409).json({
      error: 'An account with this email already exists.',
      code: 'EMAIL_TAKEN',
    });
  }

  // 5. Hash password (12 rounds)
  const passwordHash = await bcrypt.hash(password, 12);
  const emailVerifyToken = crypto.randomBytes(32).toString('hex');

  // Alpha accounts must be immediately usable: an invite-gated test account
  // cannot be expected to complete an email round-trip before entering the
  // world. Outside alpha, enforce verification only when delivery is configured.
  const alphaInviteOnly = process.env.ALPHA_INVITE_ONLY === 'true';
  const emailDeliveryConfigured = Boolean(process.env.RESEND_API_KEY && process.env.EMAIL_FROM);
  const autoVerify = alphaInviteOnly || !emailDeliveryConfigured;
  if (autoVerify) {
    logger.warn(
      alphaInviteOnly
        ? '[Auth] Alpha invite-only mode is active; new accounts are auto-verified.'
        : '[Auth] RESEND_API_KEY/EMAIL_FROM not set - email verification is disabled; new accounts are auto-verified.'
    );
  }

  // 6. Create user, avatar, personal room in a transaction
  const user = await prisma.$transaction(async (tx) => {
    const newUser = await tx.user.create({
      data: {
        username,
        email: email.toLowerCase(),
        passwordHash,
        emailVerifyToken: autoVerify ? null : emailVerifyToken,
        emailVerified: autoVerify,
      },
    });

    // Create default avatar
    await tx.avatar.create({
      data: {
        userId: newUser.id,
        bodyType: 'default',
        skinTone: 'light',
        hairStyle: 'hair-short-01',
        hairColor: 'brown',
        eyeStyle: 'eyes-default',
        outfitBody: 'shirt-white',
        outfitLegs: 'pants-blue',
        outfitFeet: 'shoes-white',
      },
    });

    // Create personal loft
    await tx.room.create({
      data: {
        name: `${username}'s Loft`,
        description: `${username}'s personal space in HavenWorld.`,
        ownerId: newUser.id,
        isPublic: false,
        maxOccupants: 10,
        width: 10,
        height: 8,
        backgroundKey: 'map-personal-room',
        theme: 'personal',
      },
    });

    return newUser;
  });

  // 7. Grant default free items to inventory
  await inventoryService.grantDefaultItems(user.id);
  void AchievementService.checkAndAward(user.id, 'LOGIN');

  // 8. Mark invite code as used
  if (inviteRecord) {
    await prisma.inviteCode.update({
      where: { id: inviteRecord.id },
      data: {
        usedById: user.id,
        usedAt: new Date(),
        isActive: false,
      },
    });
  }

  // 9. Send verification email via Resend (shared with /resend-verification)
  await sendVerificationEmail(email, username, emailVerifyToken);

  // 10. Establish the session immediately (same as login). Previously register
  //     set no cookies at all, so a fresh registration silently expired with
  //     the 15-minute access token and the user was hard-logged-out.
  const accessToken = await issueSession(res, {
    id: user.id,
    username: user.username,
    role: user.role,
  });
  const csrfToken = generateCsrfToken();
  setCsrfCookie(res, csrfToken);

  return res.status(201).json({
    message: autoVerify
      ? 'Account created! Email verification is disabled on this server, so you can log in right away.'
      : 'Account created! Check your email to verify before logging in.',
    emailVerificationRequired: !autoVerify,
    accessToken,
    csrfToken,
  });
});

// ── GET /api/auth/verify ──────────────────────────────────────────────────────
router.get('/verify', async (req: Request, res: Response) => {
  const { token } = req.query;
  if (!token || typeof token !== 'string') {
    return res.status(400).json({
      error: 'Verification token is missing.',
      code: 'TOKEN_MISSING',
    });
  }

  const user = await prisma.user.findFirst({
    where: { emailVerifyToken: token },
  });

  if (!user) {
    return res.status(400).json({
      error: 'Invalid or expired verification token.',
      code: 'TOKEN_INVALID',
    });
  }

  await prisma.user.update({
    where: { id: user.id },
    data: {
      emailVerified: true,
      emailVerifyToken: null,
    },
  });

  const clientUrl = process.env.CLIENT_URL || 'https://havenworld-game.pages.dev';
  return res.redirect(`${clientUrl}?verified=true`);
});

// ── POST /api/auth/login ───────────────────────────────────────────────────────
router.post('/login', async (req: Request, res: Response) => {
  const parsed = loginSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      error: 'Invalid request.',
      code: 'VALIDATION_ERROR',
    });
  }

  const { email, username, password } = parsed.data;

  // Find by email or username
  const user = await prisma.user.findFirst({
    where: email
      ? { email: email.toLowerCase() }
      : { username: { equals: username, mode: 'insensitive' } },
    include: {
      avatar: true,
      ownedRooms: {
        where: { backgroundKey: 'map-personal-room' },
        take: 1,
      },
    },
  });

  // Always perform bcrypt compare to ensure constant-time response (prevents user enumeration)
  const hashToCompare = user?.passwordHash ?? DUMMY_HASH;
  const passwordValid = await bcrypt.compare(password, hashToCompare);

  if (!user || !passwordValid) {
    return res.status(401).json({
      error: 'AUTHENTICATION_FAILED',
      message: 'Invalid email or password.',
      code: 'INVALID_CREDENTIALS',
    });
  }

  if (!user.emailVerified) {
    return res.status(403).json({
      error: 'Please verify your email address before logging in.',
      code: 'EMAIL_NOT_VERIFIED',
    });
  }

  if (user.status === 'BANNED' || user.isBanned) {
    return res.status(403).json({
      error: 'This account has been suspended.',
      code: 'ACCOUNT_BANNED',
    });
  }

  let personalRoom = user.ownedRooms?.[0];
  if (!personalRoom) {
    personalRoom = await prisma.room.create({
      data: {
        name: `${user.username}'s Loft`,
        description: `${user.username}'s personal space in HavenWorld.`,
        ownerId: user.id,
        isPublic: false,
        maxOccupants: 10,
        width: 10,
        height: 8,
        backgroundKey: 'map-personal-room',
        theme: 'personal',
      },
    });
  }

  // Issue access token + DB-backed refresh token via the shared session
  // helper (sets the httpOnly refresh cookie + Redis marker — same as /register)
  const accessToken = await issueSession(res, {
    id: user.id,
    username: user.username,
    role: user.role,
  });

  // Update last login timestamp and open a new analytics session
  const sessionId = crypto.randomUUID();
  await prisma.user.update({
    where: { id: user.id },
    data: { lastLoginAt: new Date(), sessionId },
  });

  void AnalyticsService.trackEvent('LOGIN', {
    userId: user.id,
    sessionId,
    payload: { role: user.role },
  });
  void AchievementService.checkAndAward(user.id, 'LOGIN');

  // Refresh cookie already set by issueSession(); now set the non-httpOnly
  // CSRF cookie used for double-submit header checks
  setCsrfCookie(res, generateCsrfToken());

  return res.json({
    accessToken,
    user: {
      id: user.id,
      username: user.username,
      role: user.role,
      avatar: user.avatar,
      personalRoom: {
        id: personalRoom.id,
        name: personalRoom.name,
      },
    },
  });
});

// ── POST /api/auth/resend-verification ───────────────────────────────────────
// Re-issues the verification token for an unverified account. Always answers
// 200 with the same generic message so the endpoint can't be used to probe
// which emails are registered. Rate-limited by authRateLimiter (/api/auth/).
const resendVerificationSchema = z.object({
  email: z.string().email('Invalid email address'),
});

router.post('/resend-verification', async (req: Request, res: Response) => {
  const parsed = resendVerificationSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: 'Invalid email address.' });
  }
  const email = parsed.data.email.toLowerCase();

  const user = await prisma.user.findUnique({ where: { email } });
  if (user && !user.emailVerified) {
    const token = crypto.randomBytes(32).toString('hex');
    await prisma.user.update({
      where: { id: user.id },
      data: { emailVerifyToken: token },
    });
    await sendVerificationEmail(user.email, user.username, token);
  }

  return res.json({
    success: true,
    message:
      'If that address has an unverified account, a new verification email is on its way.',
  });
});

// ── POST /api/auth/change-password ───────────────────────────────────────────
// Requires the CURRENT password plus a Bearer access token (Bearer requests
// are CSRF-exempt by design). On success every refresh session is revoked —
// all devices, including this one — because a password change is a credential
// compromise response.
const changePasswordSchema = z.object({
  currentPassword: z.string().min(1, 'Current password is required'),
  newPassword: z
    .string()
    .min(8, 'Password must be at least 8 characters')
    .max(128, 'Password cannot exceed 128 characters')
    .regex(/[A-Z]/, 'Password must contain at least one uppercase letter')
    .regex(/[0-9]/, 'Password must contain at least one number'),
});

router.post('/change-password', requireAuth, async (req: AuthRequest, res: Response) => {
  const parsed = changePasswordSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      error: 'Validation failed',
      fields: parsed.error.flatten().fieldErrors,
    });
  }

  const user = await prisma.user.findUnique({ where: { id: req.user!.userId } });
  if (!user) {
    return res.status(401).json({ error: 'AUTH_REQUIRED' });
  }

  const valid = await bcrypt.compare(
    parsed.data.currentPassword,
    user.passwordHash ?? DUMMY_HASH
  );
  if (!valid) {
    return res.status(403).json({
      error: 'Current password is incorrect.',
      code: 'CURRENT_PASSWORD_INVALID',
    });
  }

  const passwordHash = await bcrypt.hash(parsed.data.newPassword, 12);
  await prisma.user.update({ where: { id: user.id }, data: { passwordHash } });

  const { count } = await prisma.refreshToken.deleteMany({ where: { userId: user.id } });
  await redis.del(`refresh:${user.id}`);
  res.clearCookie('refresh_token', { ...refreshCookieOptions(), maxAge: 0 });
  res.clearCookie('refreshToken', { ...refreshCookieOptions(), maxAge: 0 });

  return res.json({
    success: true,
    devicesLoggedOut: count,
    message: 'Password updated. All sessions have been signed out.',
  });
});

// ── POST /api/auth/forgot-password ───────────────────────────────────────────
const forgotPasswordSchema = z.object({
  email: z.string().email('Invalid email address'),
});

router.post('/forgot-password', async (req: Request, res: Response) => {
  const parsed = forgotPasswordSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: 'Invalid email address.' });
  }

  const email = parsed.data.email.toLowerCase();
  const user = await prisma.user.findUnique({ where: { email } });

  // Uniform timing / anti-enumeration: always return same message
  if (user && user.status === 'ACTIVE' && !user.isBanned) {
    const resetToken = crypto.randomBytes(32).toString('hex');
    // Store in Redis with 1 hour (3600 seconds) expiration
    await redis.setEx(`pwdreset:${resetToken}`, 3600, user.id);
    await EmailService.sendPasswordResetEmail(user.email, user.username, resetToken);
  }

  return res.json({
    success: true,
    message: 'If an account exists with that email, a password reset link has been sent.',
  });
});

// ── POST /api/auth/reset-password ─────────────────────────────────────────────
const resetPasswordSchema = z.object({
  token: z.string().min(1, 'Reset token is required'),
  newPassword: z
    .string()
    .min(8, 'Password must be at least 8 characters')
    .max(128, 'Password cannot exceed 128 characters')
    .regex(/[A-Z]/, 'Password must contain at least one uppercase letter')
    .regex(/[0-9]/, 'Password must contain at least one number'),
});

router.post('/reset-password', async (req: Request, res: Response) => {
  const parsed = resetPasswordSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      error: 'Validation failed',
      fields: parsed.error.flatten().fieldErrors,
    });
  }

  const { token, newPassword } = parsed.data;
  const userId = await redis.get(`pwdreset:${token}`);

  if (!userId) {
    return res.status(400).json({
      error: 'INVALID_OR_EXPIRED_TOKEN',
      message: 'Password reset link is invalid or has expired.',
    });
  }

  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user || user.status === 'BANNED' || user.isBanned) {
    await redis.del(`pwdreset:${token}`);
    return res.status(400).json({
      error: 'ACCOUNT_UNAVAILABLE',
      message: 'This account cannot be reset.',
    });
  }

  const passwordHash = await bcrypt.hash(newPassword, 12);
  await prisma.user.update({
    where: { id: user.id },
    data: { passwordHash },
  });

  // Consume token so it cannot be reused
  await redis.del(`pwdreset:${token}`);

  // Invalidate all active sessions across all devices
  await prisma.refreshToken.deleteMany({ where: { userId: user.id } });
  await redis.del(`refresh:${user.id}`);

  // Clear refresh and CSRF cookies on current client
  res.clearCookie('refresh_token', { ...refreshCookieOptions(), maxAge: 0 });
  res.clearCookie('refreshToken', { ...refreshCookieOptions(), maxAge: 0 });
  res.clearCookie('csrf_token');

  return res.json({
    success: true,
    message: 'Password has been successfully reset. Please log in with your new password.',
  });
});

// ── POST /api/auth/refresh ────────────────────────────────────────────────────
router.post('/refresh', async (req: Request, res: Response) => {
  const incomingToken = req.cookies?.refresh_token || req.cookies?.refreshToken;
  if (!incomingToken) {
    return res.status(401).json({
      error: 'REFRESH_TOKEN_MISSING',
      message: 'No refresh token provided.',
    });
  }

  // Find token in PostgreSQL
  const storedToken = await prisma.refreshToken.findUnique({
    where: { token: incomingToken },
    include: {
      user: {
        select: { id: true, username: true, role: true, status: true, isBanned: true },
      },
    },
  });

  // Token not found (already rotated or invalid) → possible reuse attack
  if (!storedToken) {
    const reusedFamilyId = await redis
      .get(`revoked:${incomingToken}`)
      .catch(() => null);
    if (reusedFamilyId) {
      // Confirmed replay of a rotated token: revoke EVERY token still alive
      // in its rotation family so neither attacker nor victim can keep
      // rotating. (familyId is only ever set at creation + inherited.)
      const { count } = await prisma.refreshToken.deleteMany({
        where: { familyId: reusedFamilyId },
      });
      await redis.del(`revoked:${incomingToken}`);
      captureSecurityEvent('TOKEN_REUSE_DETECTED', {
        familyId: reusedFamilyId,
        revokedTokenCount: count,
        ip: req.ip,
      });
      return res.status(401).json({ error: 'TOKEN_REUSE_DETECTED' });
    }

    captureSecurityEvent('TOKEN_REUSE_DETECTED', {
      reason: 'rotated token replayed but family map already expired',
      tokenPrefix: incomingToken.substring(0, 8) + '...',
      ip: req.ip,
    });
    return res.status(401).json({ error: 'TOKEN_REUSE_DETECTED' });
  }

  // Token expired check
  if (storedToken.expiresAt < new Date()) {
    await prisma.refreshToken.delete({ where: { id: storedToken.id } });
    return res.status(401).json({ error: 'REFRESH_TOKEN_EXPIRED' });
  }

  // Banned user check
  if (storedToken.user.status === 'BANNED' || storedToken.user.isBanned) {
    await prisma.refreshToken.deleteMany({ where: { userId: storedToken.userId } });
    return res.status(403).json({ error: 'ACCOUNT_BANNED' });
  }

  // Record the rotated-out token → family mapping BEFORE deleting it, so a
  // later replay of this exact token is attributable to its rotation family
  // (TTL = 7d token lifetime + 1d grace).
  await redis.setEx(`revoked:${incomingToken}`, 8 * 24 * 3600, storedToken.familyId);

  // Atomic rotation inside transaction — familyId INHERITED so the whole
  // lineage shares one family (previously each rotation minted a fresh
  // familyId, making reuse revocation impossible).
  const [newRefreshToken] = await prisma.$transaction(async (tx) => {
    await tx.refreshToken.delete({ where: { id: storedToken.id } });
    const newToken = await generateRefreshToken(storedToken.userId, storedToken.familyId);
    return [newToken];
  });

  const newAccessToken = generateAccessToken(
    storedToken.user.id,
    storedToken.user.username,
    storedToken.user.role
  );

  await redis.setEx(`refresh:${storedToken.user.id}`, 7 * 24 * 3600, newRefreshToken);
  res.cookie('refresh_token', newRefreshToken, refreshCookieOptions());

  return res.json({ accessToken: newAccessToken });
});

// ── POST /api/auth/logout ─────────────────────────────────────────────────────
router.post('/logout', async (req: Request, res: Response) => {
  const token = req.cookies?.refresh_token || req.cookies?.refreshToken;
  if (token) {
    const stored = await prisma.refreshToken.findUnique({
      where: { token },
      select: { userId: true },
    });
    await prisma.refreshToken.deleteMany({ where: { token } });
    if (stored) {
      // Drop the Redis marker too — otherwise a stale key outlives the session
      await redis.del(`refresh:${stored.userId}`);
    }
  }
  res.clearCookie('refresh_token', { ...refreshCookieOptions(), maxAge: 0 });
  res.clearCookie('refreshToken', { ...refreshCookieOptions(), maxAge: 0 });
  res.clearCookie('csrf_token');
  return res.json({ success: true, message: 'Logged out successfully.' });
});

// ── POST /api/auth/logout-all ─────────────────────────────────────────────────
router.post('/logout-all', requireAuth, async (req: AuthRequest, res: Response) => {
  const userId = req.user?.userId;
  if (!userId) {
    return res.status(401).json({ error: 'AUTH_REQUIRED' });
  }

  const { count } = await prisma.refreshToken.deleteMany({
    where: { userId },
  });

  await redis.del(`refresh:${userId}`);
  res.clearCookie('refresh_token', { ...refreshCookieOptions(), maxAge: 0 });
  res.clearCookie('refreshToken', { ...refreshCookieOptions(), maxAge: 0 });
  res.clearCookie('csrf_token');

  return res.json({ success: true, devicesLoggedOut: count });
});

export default router;
