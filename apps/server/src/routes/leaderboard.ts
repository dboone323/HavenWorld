import { Router } from 'express';
import { requireAuth } from '../middleware/auth';
import { LeaderboardService } from '../services/LeaderboardService';
import { getErrorMessage } from '../errors';

const router = Router();
type LeaderboardCategory = Parameters<typeof LeaderboardService.getLeaderboard>[0];

// GET /api/leaderboard?category=RICHEST_PLAYERS | MASTER_CHEFS | MASTER_ANGLERS | TOP_DECORATORS
router.get('/', requireAuth, async (req, res) => {
  const category = (
    typeof req.query.category === 'string' && req.query.category
      ? req.query.category
      : 'RICHEST_PLAYERS'
  ) as LeaderboardCategory;

  try {
    const rankings = await LeaderboardService.getLeaderboard(category);
    return res.json(rankings);
  } catch (err: unknown) {
    return res.status(400).json({ error: getErrorMessage(err, 'Failed to retrieve leaderboard') });
  }
});

export default router;
