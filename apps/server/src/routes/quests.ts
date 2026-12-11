import { Router } from 'express';
import { requireAuth, AuthRequest } from '../middleware/auth';
import { QuestService } from '../services/QuestService';
import { getErrorMessage } from '../errors';

const router = Router();

// GET /api/quests — return user's active daily quests for today
router.get('/', requireAuth, async (req: AuthRequest, res) => {
  try {
    const quests = await QuestService.getUserDailyQuests(req.user!.userId);
    return res.json(quests);
  } catch (err: unknown) {
    return res.status(500).json({ error: getErrorMessage(err, 'Failed to load daily quests') });
  }
});

export default router;
